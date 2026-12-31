#!/usr/bin/env python3
"""
The bridge's side of ROCO's wire protocol v2 (docs/protocol-v2.md): which client shows which topic, how much of it goes out, and
in what order. It knows nothing of DDS or ROS: a source calls set_channels, drop_channels and push. Standard library only.

It is read-only: the page can say hello, subscribe, unsubscribe and fetchAsset, and nothing it sends reaches a robot.

Everything runs on the asyncio loop's thread. A message to a client is put together only when that client can take one (next_frame,
called by BuiltinWebSocketServer's send loop), so nothing old waits behind an image. What waits is bounded for each client.
"""

import asyncio
import functools
import heapq
import itertools
import json
import os
import random
import socket
import struct
import sys
import time
import types
from collections import OrderedDict, deque
from typing import Dict, Hashable, List, NamedTuple, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roco_common import MAX_MESSAGE_BYTES, BuiltinWebSocketServer, _Client  # noqa: E402

PART_BYTES = 64 * 1024              # a larger message goes in parts of this size; also the size of a batch and of an `advertise`
RECORD_BYTES = 16 * 1024 * 1024     # a larger message is not sent
SUBSCRIPTIONS = 64                  # per client
MESSAGES_PER_S = 4000               # per client: the sum of maxHz it may ask for
BYTES_PER_S = 4_000_000             # per client, shared by need (level); provisional until it is measured with a real bridge
MIN_HZ, MAX_HZ, DEFAULT_HZ = 0.1, 1000.0, 50.0
SCHEMA_CHARS = 256 * 1024           # the page takes no longer definition
CHANNELS = 10_000                   # the page keeps no more

BATCH_WAIT_S = 0.005                # a batch leaves this long after its first record
LAG_S = 0.020                       # once its oldest record has waited this long behind an unsent message, only the newest ones stay
SLOW_FRAME_S = 0.001                # a message that left faster than this did not hold anything up
PENDING_RECORDS, PENDING_BYTES = 1000, 4 * 1024 * 1024   # small records waiting for one client
HELD_BYTES = 64 * 1024 * 1024       # large or over-budget messages waiting for one client, without the latched ones
SENDERS = 1000                      # rate gates of one subscription, and samples kept of one latched topic
LATCHED_BYTES = 16 * 1024 * 1024    # kept of one latched topic
LATCHED_TOTAL = 128 * 1024 * 1024   # kept of all latched topics, and waiting for one client (mostly the same bytes)
TEXT_BYTES = 4 * 1024 * 1024        # text that must not be lost, waiting for one client; more ends the connection
STUCK_S = 10.0                      # a client that took no bytes at all for this long is disconnected
LEVEL_S = 0.25                      # how often the byte budget is shared out again
U32 = 0xFFFFFFFF

_BATCH_HEAD = struct.Struct("<4sI")      # "RCB2", record count
_RECORD_HEAD = struct.Struct("<IIQ")     # payload length, subscription id, receive time (ns)
_PART_HEAD = struct.Struct("<4sIQII")    # "RCP2", subscription id, receive time (ns), whole length, offset


# ==============================================================================
# Senders
# ==============================================================================
_FIRST_NAME_TYPES = {"tf2_msgs/msg/TFMessage", "sensor_msgs/msg/JointState"}
_NAME_BYTES = 255


def first_name(msg_type: str, payload: bytes) -> Optional[bytes]:
    """The first child_frame_id of a TFMessage or the first joint name of a JointState, read from its CDR bytes; None for every other
    type and for anything unexpected. Several programs share /tf, and one program often sends several frames as separate messages, so
    a limit per topic or per publisher could hide a frame for minutes. This name tells them apart. It never raises."""
    if msg_type not in _FIRST_NAME_TYPES or len(payload) < 8 or payload[0] != 0 or payload[1] not in (0, 1):
        return None
    u32 = struct.Struct("<I" if payload[1] else ">I")

    def string(at: int) -> Tuple[bytes, int]:
        n = u32.unpack_from(payload, at)[0]      # the length counts the closing NUL
        end = at + 4 + n
        if not 1 <= n <= _NAME_BYTES + 1 or end > len(payload) or payload[end - 1] != 0:
            raise ValueError
        return payload[at + 4:end - 1], end + (-end & 3)   # what follows is 4-aligned; the 4-byte encapsulation keeps that true

    try:
        at = 4
        if msg_type == "tf2_msgs/msg/TFMessage":
            if u32.unpack_from(payload, at)[0] == 0:
                return None
            at += 4
        _, at = string(at + 8)                   # stamp (8 bytes), frame_id
        if msg_type == "sensor_msgs/msg/JointState":
            if u32.unpack_from(payload, at)[0] == 0:
                return None
            at += 4
        return bytes(string(at)[0]) or None
    except (struct.error, ValueError):
        return None


# ==============================================================================
# Rate and bytes
# ==============================================================================
class RateGate:
    """At most `max_hz` on average for each of `n` senders that share this gate. A message may come up to one period early, so a
    50 Hz topic with ordinary jitter passes whole at 50 Hz. Times are the receive times in seconds."""
    __slots__ = ("period", "n", "due")

    def __init__(self, max_hz: float, n: int = 1):
        self.due = float("-inf")
        self.set(max_hz, n)

    def set(self, max_hz: float, n: int):
        self.period, self.n = 1.0 / (max_hz * n), n

    def passes(self, t: float) -> bool:
        if self.due - t > (self.n + 1.001) * self.period:   # cannot happen with a clock that runs forward: it was set back
            self.due = float("-inf")
        if t < self.due - self.n * self.period:   # n of them may send at the same moment
            return False
        self.due = max(self.due, t) + self.period
        return True

    def idle(self, t: float) -> bool:
        """True when this gate answers like a new one, so it need not be kept."""
        return self.due <= t


def level(needs: List[float], cap: float) -> List[float]:
    """Shares `cap` by need: the smallest need is met first, whoever needs more than an equal part shares the rest evenly, and what
    nobody needs goes to all."""
    rates, left = [0.0] * len(needs), cap
    order = sorted(range(len(needs)), key=needs.__getitem__)
    for k, i in enumerate(order):
        rates[i] = min(needs[i], left / (len(order) - k))
        left -= rates[i]
    return [r + left / len(needs) for r in rates]


class ByteBudget:
    """The bytes of one subscription. A message may go when nothing is owed, and is then paid back, so one larger than the whole
    budget still goes. `share` (each LEVEL_S) sets how fast each subscription of a client is paid."""
    __slots__ = ("tokens", "rate", "at", "brought", "slots")

    def __init__(self, now: float):
        self.tokens = float(PART_BYTES)
        self.rate = 0.0
        self.at = now
        self.brought = 0                          # bytes since the last share
        self.slots: deque = deque(maxlen=round(1 / LEVEL_S))

    def refill(self, now: float):
        self.tokens = min(max(PART_BYTES, self.rate * LEVEL_S), self.tokens + self.rate * (now - self.at))
        self.at = now

    def open(self, now: float) -> bool:
        self.refill(now)
        return self.tokens > -1.0

    def opens_at(self, now: float) -> float:
        return now if self.tokens > -1.0 else now - self.tokens / self.rate if self.rate > 0 else now + LEVEL_S

    def need(self, equal: float) -> float:
        steady = sum(self.slots) / (max(1, len(self.slots)) * LEVEL_S) * 1.25 + equal / 10
        return max(steady, -self.tokens)          # what it owes counts too, or a large, rare message is paid back for minutes

    @staticmethod
    def share(budgets: "List[ByteBudget]", cap: float, now: float, measured: bool):
        """`measured`: LEVEL_S has gone by, so what came since the last time is one more slot of the last second."""
        for b in budgets:
            b.refill(now)
            if measured:
                b.slots.append(b.brought)
                b.brought = 0
        for b, rate in zip(budgets, level([b.need(cap / len(budgets)) for b in budgets], cap) if budgets else ()):
            b.rate = rate


# ==============================================================================
# What waits
# ==============================================================================
class Record(NamedTuple):
    sub: "Subscription"
    sender: Hashable
    ns: int
    payload: bytes
    latched: bool
    at: float            # when it was queued


class Newest:
    """The newest message of each sender. Of senders that are not known (None), as many as the topic has publishers."""

    def __init__(self):
        self.items: "OrderedDict[tuple, Record]" = OrderedDict()
        self.bytes = 0
        self.cut = False                          # more senders than SENDERS: the oldest was left out
        self._unknown: deque = deque()
        self._n = itertools.count()

    def __len__(self):
        return len(self.items)

    def put(self, rec: Record, publishers: int, last: bool = False) -> int:
        """Adds one and returns how many went for it. A replaced message keeps its turn, or goes to the end with `last`."""
        gone = 0
        if rec.sender is None:
            key = (None, next(self._n))
            self._unknown.append(key)
            while len(self._unknown) > max(1, publishers):
                self._remove(self._unknown.popleft())
                gone += 1
        else:
            key = (rec.sender,)
            if key in self.items:
                self.bytes -= len(self.items[key].payload)
                gone = 1
                if last:
                    del self.items[key]
        self.items[key] = rec
        self.bytes += len(rec.payload)
        while len(self.items) > SENDERS:
            self.cut = True
            self.pop()
            gone += 1
        return gone

    def _remove(self, key: tuple):
        self.bytes -= len(self.items.pop(key).payload)

    def head(self) -> Record:
        return next(iter(self.items.values()))

    def pop(self) -> Record:
        key, rec = self.items.popitem(last=False)
        self.bytes -= len(rec.payload)
        if key[0] is None:
            self._unknown.popleft()
        return rec

    def clear(self):
        self.items.clear()
        self._unknown.clear()
        self.bytes = 0


class Channel:
    def __init__(self, cid: int, topic: str, type_: str):
        self.id, self.topic, self.type = cid, topic, type_
        self.live = False
        self.json = ""                            # as `advertise` carries it
        self.publishers = 1
        self.transient = False
        self.latched = Newest()                   # only for a transient_local topic
        self.count = 0                            # messages, for rateHz
        self.marks: deque = deque(maxlen=4)       # (time, count), one a second


class Subscription:
    def __init__(self, sid: int, topic: Optional[str], max_hz: float, now: float):
        self.id, self.topic, self.max_hz = sid, topic, max_hz
        self.gates: Dict[Hashable, RateGate] = {}
        self.cleaned = 0.0                        # receive time of the last look for gates that are not needed
        self.budget = ByteBudget(now)
        self.waiting = Newest()                   # large messages, and small ones over the budget
        self.batched = 0                          # its records in the batch that is being collected
        self.served = 0                           # when its last large message began (a counter)
        self.forwarded = self.dropped_rate = self.dropped_bytes = self.dropped_lag = self.oversize = 0

    def stats(self) -> dict:
        return {"id": self.id, "forwarded": self.forwarded, "droppedByRate": self.dropped_rate, "droppedByBytes": self.dropped_bytes,
                "droppedByLag": self.dropped_lag, "oversize": self.oversize}


_SHARED = object()   # the one gate for the senders beyond SENDERS


class _State:
    """One v2 client."""

    def __init__(self, client, now: float):
        self.client = client
        self.subs: Dict[int, Subscription] = {}
        self.g1 = Subscription(0, None, MAX_HZ, now)
        self.must: deque = deque()                # text that is never replaced
        self.must_bytes = 0
        self.latest: "OrderedDict[str, str]" = OrderedDict()   # kind -> text; a newer one replaces it
        self.gone_ids: Dict[int, None] = {}       # to unadvertise
        self.to_list: Dict[int, None] = {}        # to advertise; put into words only when it is sent
        self.listed: set = set()                  # what the client knows
        self.batch: List[Record] = []
        self.batch_bytes = 0
        self.held: Dict[Subscription, None] = {}  # subscriptions with waiting messages
        self.sending: Optional[Tuple[Record, int]] = None      # a message in parts, and the next offset
        self.turn = 0
        self.busy = False                         # the last pull gave a message
        self.pulled_at = now
        self.pulls = 0
        self.moved = (0, 0)                       # (unsent bytes, pulls) at the last change, and when that was
        self.moved_at = now
        self.timer = None
        self.timer_at = float("inf")


# ==============================================================================
# The hub
# ==============================================================================
class Hub:
    """`server` is a BuiltinWebSocketServer whose on_client_message and on_client_gone lead here. `protocols` are the versions this
    bridge speaks; `greet_all` sends `stats` to clients that never said the v2 hello, too (a bridge with topics only)."""

    def __init__(self, server, protocols=(1, 2), greet_all: bool = False, clock=time.monotonic, later=None):
        self.server = server
        self.protocols = tuple(protocols)
        self.greet_all = greet_all
        self.clock = clock
        self._later = later or (lambda delay, fn: asyncio.get_running_loop().call_later(delay, fn))
        self.clients: Dict[object, _State] = {}   # by the server's client; also the `skip` of its broadcast
        self.topics: "OrderedDict[str, Channel]" = OrderedDict()   # live ones, and gone ones so their id comes back
        self._topic_of: "OrderedDict[int, str]" = OrderedDict()    # every id ever given, so a late subscribe to an old one still works
        self._live = 0
        self._subs: Dict[str, List[Tuple[_State, Subscription]]] = {}
        self._ids = itertools.count(1)
        self._serve = itertools.count(1)
        self._g1: Optional[Tuple[bytes, int]] = None
        self._last_t = 0.0                        # the newest message's receive time
        self._ticks = 0
        self._said: set = set()

    def _say_once(self, key: str, text: str):
        if key not in self._said:
            self._said.add(key)
            print(f"[ROCO v2] {text}")

    # -- what the page sends ------------------------------------------------------------------------------------------------
    def on_message(self, client, payload: bytes, is_text: bool) -> bool:
        """One message from a page. False: it is for the caller (anything from a v1 client, and replay_control)."""
        st = self.clients.get(client)
        try:
            if not is_text or len(payload) > MAX_MESSAGE_BYTES:
                raise ValueError
            msg = json.loads(payload.decode("utf-8"), parse_constant=lambda _: _bad())
        except (ValueError, RecursionError):      # not JSON, not UTF-8, NaN, or nested too deep
            msg = None
        kind = msg.get("type") if isinstance(msg, dict) else None
        if st is None:
            if kind != "hello":
                return False
            version = msg.get("protocol")
            if version == 2 and _is_int(version) and 2 in self.protocols:
                self._welcome(client)
            elif _is_int(version):
                if version in self.protocols:
                    return False
                self.error(client, "unsupported_protocol", f"this bridge speaks protocol {' and '.join(map(str, self.protocols))}")
            else:
                self.error(client, "bad_request", "hello: protocol must be a number")
            return True
        if not isinstance(kind, str):
            self.error(client, "bad_request", "not a JSON object with a type")
        elif kind == "replay_control":
            return False
        elif kind == "subscribe":
            self._subscribe(st, msg.get("subscriptions"))
        elif kind == "unsubscribe":
            self._unsubscribe(st, msg.get("ids"))
        elif kind == "fetchAsset":
            rid = msg.get("requestId")
            if not _is_u32(rid) or not isinstance(msg.get("uri"), str):
                self.error(client, "bad_request", "fetchAsset: requestId and uri are needed")
            else:
                self.error(client, "not_found", "this bridge serves no files", rid)
        elif kind == "hello":
            self.error(client, "bad_request", "hello was already answered")
        else:
            self.error(client, "unknown_type", f"this bridge is read-only and does not handle {kind[:40]!r}")
        return True

    def error(self, client, code: str, message: str, request_id: Optional[int] = None):
        msg = {"type": "error", "code": code, "message": message}
        if request_id is not None:
            msg["requestId"] = request_id
        st = self.clients.get(client)
        if st is None:
            self.server.send(client, json.dumps(msg))
        else:
            self._must(st, json.dumps(msg))

    def _welcome(self, client):
        now = self.clock()
        st = self.clients[client] = _State(client, now)
        self._must(st, json.dumps({"type": "welcome", "protocol": 2, "limits": {
            "clientMessage": MAX_MESSAGE_BYTES, "subscriptions": SUBSCRIPTIONS, "messagesPerSecond": MESSAGES_PER_S,
            "bytesPerSecond": BYTES_PER_S, "record": RECORD_BYTES}}))
        st.to_list.update((c.id, None) for c in self.topics.values() if c.live)
        if self._g1 is not None:                  # a paused replay sends no other
            self._collect(st, Record(st.g1, None, self._g1[1], self._g1[0], False, now))
        self.server.start_pull(client, lambda: self.next_frame(st))

    def _subscribe(self, st: _State, entries):
        def valid(e):
            return (isinstance(e, dict) and _is_u32(e.get("id")) and e["id"] > 0 and _is_u32(e.get("channel"))
                    and (isinstance(e.get("maxHz", 50), (int, float)) and not isinstance(e.get("maxHz", 50), bool)))

        if not isinstance(entries, list) or not all(map(valid, entries)):
            return self.error(st.client, "bad_request", "subscribe: each entry needs an id from 1, a channel, and maxHz as a number")
        for e in entries:
            if self.clients.get(st.client) is not st:
                return                            # an error below was one too many, and the client was dropped
            sid, hz = e["id"], e.get("maxHz", DEFAULT_HZ)
            topic = self._topic_of.get(e["channel"])
            if topic is None:
                self.error(st.client, "unknown_channel", f"subscription {sid}: there is no channel {e['channel']}")
            elif sid in st.subs:
                self.error(st.client, "duplicate_subscription", f"subscription {sid} is in use")
            elif any(s.topic == topic for s in st.subs.values()):   # else one short message hands out every latched sample 64 times
                self.error(st.client, "duplicate_subscription", f"subscription {sid}: this page already has a subscription to that topic")
            elif len(st.subs) >= SUBSCRIPTIONS:
                self.error(st.client, "too_many_subscriptions", f"subscription {sid}: at most {SUBSCRIPTIONS} at once")
            elif not MIN_HZ <= hz <= MAX_HZ:
                self.error(st.client, "rate_limit", f"subscription {sid}: maxHz must be from {MIN_HZ} to {MAX_HZ:.0f}")
            elif sum(s.max_hz for s in st.subs.values()) + hz > MESSAGES_PER_S:
                self.error(st.client, "rate_limit", f"subscription {sid}: over {MESSAGES_PER_S} messages a second in all")
            else:
                sub = st.subs[sid] = Subscription(sid, topic, float(hz), self.clock())
                self._subs.setdefault(topic, []).append((st, sub))
                self._share(st)
                channel = self.topics.get(topic)
                if channel is not None and channel.live:
                    for rec in list(channel.latched.items.values()):
                        self._offer(st, rec._replace(sub=sub, at=self.clock()), channel)

    def _unsubscribe(self, st: _State, ids):
        if not isinstance(ids, list) or not all(map(_is_u32, ids)):
            return self.error(st.client, "bad_request", "unsubscribe: ids must be a list of numbers")
        for sid in ids:
            sub = st.subs.pop(sid, None)
            if sub is not None:
                self._purge(st, sub)
                self._forget(sub)
        self._share(st)

    def _forget(self, sub: Subscription):
        left = [p for p in self._subs.get(sub.topic, ()) if p[1] is not sub]
        if left:
            self._subs[sub.topic] = left
        else:
            self._subs.pop(sub.topic, None)

    def client_gone(self, client):
        st = self.clients.pop(client, None)
        if st is None:
            return
        for sub in st.subs.values():
            self._forget(sub)
        if st.timer is not None:
            st.timer.cancel()

    # -- what the source says -----------------------------------------------------------------------------------------------
    def set_channels(self, channels: List[dict]) -> List[Optional[int]]:
        """Adds topics, or changes them, and returns their channel ids. Each dict has topic, type, encoding, schemaEncoding, schema,
        qos ({"reliability", "durability"}), publishers, and schemaError in place of a schema. The same topic with the same type
        keeps its id for as long as the bridge runs; with another type it gets a new one. Subscriptions go on in both cases."""
        ids: List[Optional[int]] = []
        for info in channels:
            topic, type_ = info["topic"], info["type"]
            c = self.topics.get(topic)
            if c is None or not c.live:
                if self._live >= CHANNELS:
                    self._say_once("channels", f"over {CHANNELS} topics: the rest is not listed")
                    ids.append(None)
                    continue
            if c is None or c.type != type_:
                if c is not None and c.live:
                    self.drop_channels([c.id])
                for st, sub in self._subs.get(topic, ()):
                    self._purge(st, sub)          # what still waits has the old type's bytes
                    sub.gates.clear()             # and the first message of the new type need not wait for its turn
                c = self.topics[topic] = Channel(next(self._ids), topic, type_)
            self._topic_of[c.id] = topic          # also for one that comes back after _forget_old
            info = dict(info)
            if len(info.get("schema") or "") > SCHEMA_CHARS:
                info.update(schema="", schemaError=f"The definition of {type_} is too long to show.")
            c.publishers = int(info.get("publishers", 1))
            c.transient = (info.get("qos") or {}).get("durability") == "transient_local"
            if not c.transient:
                c.latched.clear()                 # its publishers changed: what was kept is an old message now
            text = json.dumps({"id": c.id, **info}, separators=(",", ":"))
            if text != c.json or not c.live:
                self._live += not c.live
                c.json, c.live = text, True
                for st in self.clients.values():
                    st.gone_ids.pop(c.id, None)
                    st.to_list[c.id] = None
                    st.client.wake.set()
            self.topics.move_to_end(topic)
            ids.append(c.id)
        self._forget_old()
        return ids

    def _forget_old(self):
        """Topics that are gone for good would fill the memory of a bridge that runs for weeks."""
        for topic in list(itertools.islice(self.topics, max(0, len(self.topics) - 2 * CHANNELS))):
            if not self.topics[topic].live:
                del self.topics[topic]
        while len(self._topic_of) > 4 * CHANNELS:
            cid, topic = next(iter(self._topic_of.items()))
            c = self.topics.get(topic)
            if c is not None and c.id == cid and c.live:
                self._topic_of.move_to_end(cid)
            else:
                del self._topic_of[cid]

    def drop_channels(self, ids: List[int]):
        """The last publisher of these topics has gone. Subscriptions stay, and go on when the topic comes back."""
        for cid in ids:
            c = self.topics.get(self._topic_of.get(cid, ""))
            if c is None or c.id != cid or not c.live:
                continue
            c.live = False
            self._live -= 1
            self.reader_closed(cid)
            for st in self.clients.values():
                st.to_list.pop(cid, None)
                if cid in st.listed:
                    st.gone_ids[cid] = None
                    st.client.wake.set()

    def reader_closed(self, cid: int):
        """The source no longer reads this topic. Its latched samples come again when it does, so they are not kept."""
        c = self.topics.get(self._topic_of.get(cid, ""))
        if c is not None and c.id == cid:
            c.latched.clear()
            c.marks.clear()
            c.count = 0

    def wanted(self) -> set:
        """The ids of the listed topics that a page shows. The source reads these and no others."""
        return {c.id for c in (self.topics.get(t) for t in self._subs) if c is not None and c.live}

    def push(self, cid: int, recv_ns: int, payload: bytes, sender: Hashable = None, latched: bool = True):
        """One message of a topic. `sender` is any value that tells its senders apart, or None when that is not known. `latched` False: on
        a transient_local topic, this one is from a publisher that is not latched."""
        c = self.topics.get(self._topic_of.get(cid, ""))
        if c is None or c.id != cid or not c.live:
            return
        c.count += 1
        latched = c.transient and latched
        t = self._last_t = recv_ns / 1e9
        now = self.clock()
        if not c.marks:
            c.marks.append((now, c.count))
        rec = Record(None, sender, recv_ns, payload, latched, now)
        if latched and len(payload) <= RECORD_BYTES:
            c.latched.put(rec, c.publishers, last=True)
            while c.latched.bytes > LATCHED_BYTES:
                c.latched.cut = True
                c.latched.pop()
            if c.latched.cut:
                self._say_once(f"latched {c.topic}", f"{c.topic!r} is latched and has over {SENDERS} senders or over 16 MB: a page that opens later misses the oldest")
            self._trim_latched()
        for st, sub in self._subs.get(c.topic, ()):
            if len(payload) > RECORD_BYTES:
                sub.oversize += 1
            elif latched or self._gate(sub, sender, c, t).passes(t):
                self._offer(st, rec._replace(sub=sub), c)
            else:
                sub.dropped_rate += 1

    def _trim_latched(self):
        keep = [c.latched for c in (self.topics.get(t) for t in self._subs) if c is not None and len(c.latched)]
        while sum(n.bytes for n in keep) > LATCHED_TOTAL:
            self._say_once("latched", "the latched topics are over 128 MB in all: a page that opens later may miss some of them")
            max(keep, key=lambda n: n.bytes).pop()

    def _gate(self, sub: Subscription, sender: Hashable, c: Channel, t: float) -> RateGate:
        # without a sender, the topic's publishers share one gate, so it lets each of them have its rate
        n = max(1, c.publishers) if sender is None else 1
        gate = sub.gates.get(sender)
        if gate is None:
            if len(sub.gates) >= SENDERS and abs(t - sub.cleaned) > 0.1:
                self._clean_gates(sub, t)
            if len(sub.gates) >= SENDERS:
                self._say_once(f"gates {c.topic}", f"{c.topic!r} has over {SENDERS} senders at once: the others share one rate limit")
                sender = _SHARED
            gate = sub.gates.get(sender) or sub.gates.setdefault(sender, RateGate(sub.max_hz))
        gate.set(sub.max_hz, n)
        return gate

    @staticmethod
    def _clean_gates(sub: Subscription, t: float):
        sub.cleaned = t
        for key in [k for k, g in sub.gates.items() if g.idle(t)]:
            del sub.gates[key]

    def keep_g1(self, frame: bytes, recv_ns: int):
        """The G1 frame that a client gets right after its welcome."""
        self._g1 = (frame, recv_ns)

    def push_g1(self, frame: bytes, recv_ns: int):
        """The G1 frame, on subscription id 0 of every v2 client."""
        self.keep_g1(frame, recv_ns)
        now = self.clock()
        for st in self.clients.values():
            self._collect(st, Record(st.g1, None, recv_ns, frame, False, now))

    def push_text(self, kind: str, text: str, keep: bool):
        """A v1 text message for the v2 clients. With `keep` each one arrives; without, a newer one of its kind replaces it."""
        for st in list(self.clients.values()):
            self._text(st, kind, text, keep)

    def _text(self, st: _State, kind: str, text: str, keep: bool):
        if keep:
            st.latest.pop(kind, None)             # older than this one
            self._must(st, text)
        else:
            st.latest[kind] = text
            st.client.wake.set()

    def _must(self, st: _State, text: str):
        st.must.append(text)
        st.must_bytes += len(text)
        if st.must_bytes > TEXT_BYTES:
            self._drop(st, "over 4 MB of text waits for it")
        else:
            st.client.wake.set()

    def _drop(self, st: _State, why: str):
        self.client_gone(st.client)
        self.server.drop(st.client, why)

    # -- what waits for a client --------------------------------------------------------------------------------------------
    def _offer(self, st: _State, rec: Record, c: Channel):
        """A message that passed its rate limit: into the batch, or into the waiting ones when it is large or its topic owes."""
        sub, now = rec.sub, self.clock()
        sub.budget.brought += len(rec.payload)
        is_open = sub.budget.open(now)
        if len(rec.payload) <= PART_BYTES and is_open and not len(sub.waiting) and not self._in_parts(st, sub) and not (rec.latched and self._full(st)):
            sub.budget.tokens -= len(rec.payload)
            self._collect(st, rec)
            return
        lost = sub.waiting.put(rec, c.publishers)
        if is_open:                               # it waits for the link, not for its share
            sub.dropped_lag += lost
        else:
            sub.dropped_bytes += lost
        st.held[sub] = None
        # latched ones do not come again, so they have a bound of their own: as much as is kept of them
        while sum(s.waiting.bytes for s in st.held if s.waiting.head().latched == rec.latched) > (LATCHED_TOTAL if rec.latched else HELD_BYTES):
            most = max((s for s in st.held if s.waiting.head().latched == rec.latched), key=lambda s: s.waiting.bytes)
            most.waiting.pop()
            most.dropped_lag += 1
            if not len(most.waiting):
                del st.held[most]
        self._wake_at(st, sub.budget.opens_at(now))

    @staticmethod
    def _full(st: _State) -> bool:
        """No more latched samples into this batch: they wait, because _collect may only leave out others."""
        return len(st.batch) >= 0.9 * PENDING_RECORDS or st.batch_bytes >= 0.9 * PENDING_BYTES

    @staticmethod
    def _in_parts(st: _State, sub: Subscription) -> bool:
        return st.sending is not None and st.sending[0].sub is sub

    def _collect(self, st: _State, rec: Record):
        """Into the batch."""
        st.batch.append(rec)
        st.batch_bytes += len(rec.payload)
        rec.sub.batched += 1
        if len(st.batch) > PENDING_RECORDS or st.batch_bytes > PENDING_BYTES:
            self._cut(st)
            # Still (nearly) full: that many senders. The oldest go, a tenth at once, so this does not run for every message. Latched
            # ones stay; _full keeps them few enough.
            keep = []
            for i, r in enumerate(st.batch):
                if not r.latched and (len(st.batch) - i + len(keep) > 0.9 * PENDING_RECORDS or st.batch_bytes > 0.9 * PENDING_BYTES):
                    self._lose(st, r)
                else:
                    keep.append(r)
            st.batch = keep
        if st.batch_bytes >= PART_BYTES:
            st.client.wake.set()
        elif len(st.batch) == 1:
            self._wake_at(st, rec.at + BATCH_WAIT_S)

    @staticmethod
    def _lose(st: _State, r: Record):
        r.sub.dropped_lag += 1
        r.sub.batched -= 1
        st.batch_bytes -= len(r.payload)

    def _cut(self, st: _State):
        """The batch keeps the newest record of each sender (latched ones all stay)."""
        seen: Dict[tuple, int] = {}
        keep = []
        for r in reversed(st.batch):
            key = (r.sub.id, r.sender)
            n = seen[key] = seen.get(key, 0) + 1
            c = self.topics.get(r.sub.topic) if r.sender is None and r.sub.topic else None
            if r.latched or n <= (c.publishers if c is not None else 1):
                keep.append(r)
            else:
                self._lose(st, r)
        st.batch = keep[::-1]

    def _purge(self, st: _State, sub: Subscription):
        """Nothing of this subscription waits any more."""
        for r in st.batch:
            if r.sub is sub:
                st.batch_bytes -= len(r.payload)
        st.batch = [r for r in st.batch if r.sub is not sub]
        sub.batched = 0
        sub.waiting.clear()
        st.held.pop(sub, None)
        if self._in_parts(st, sub):
            st.sending = None

    def _wake_at(self, st: _State, at: float):
        now = self.clock()
        if at <= now:
            st.client.wake.set()
        elif at < st.timer_at:
            if st.timer is not None:
                st.timer.cancel()
            st.timer_at = at
            st.timer = self._later(at - now, lambda: self._timer(st))

    @staticmethod
    def _timer(st: _State):
        st.timer, st.timer_at = None, float("inf")
        st.client.wake.set()

    # -- the next message of a client ---------------------------------------------------------------------------------------
    def next_frame(self, st: _State):
        """What goes to this client next, or None. First the text that must not be lost, then the topic list; then one replaceable
        text, one batch and one part of a large message take turns, so none of them shuts out another."""
        if self.clients.get(st.client) is not st:
            return None
        now = self.clock()
        took = now - st.pulled_at if st.busy else 0.0
        st.pulls += 1
        frame = None
        if st.must:
            frame = st.must.popleft()
            st.must_bytes -= len(frame)
        elif st.gone_ids or st.to_list:
            frame = self._list_text(st)
        else:
            self._release(st, now)
            for k in range(3):
                turn = (st.turn + k) % 3
                frame = (self._latest, self._batch, self._part)[turn](st, now, took)
                if frame is not None:
                    st.turn = (turn + 1) % 3
                    break
        st.busy, st.pulled_at = frame is not None, now
        if frame is None:
            if st.batch:
                self._wake_at(st, st.batch[0].at + BATCH_WAIT_S)
            for sub in st.held:
                if not sub.batched:               # else the batch goes first, and that asks again
                    self._wake_at(st, max(sub.budget.opens_at(now), now + 1e-4))
        return frame

    def _list_text(self, st: _State) -> str:
        if st.gone_ids:
            ids = list(st.gone_ids)
            st.gone_ids.clear()
            st.listed.difference_update(ids)
            return json.dumps({"type": "unadvertise", "ids": ids})
        texts, size = [], 0
        for cid in list(st.to_list):
            text = self.topics[self._topic_of[cid]].json
            if texts and size + len(text) > PART_BYTES:
                break
            texts.append(text)
            size += len(text)
            del st.to_list[cid]
            st.listed.add(cid)
        return '{"type":"advertise","channels":[' + ",".join(texts) + "]}"

    def _release(self, st: _State, now: float):
        """Small messages that waited for their topic's share, now that it owes nothing."""
        for sub in list(st.held):
            while (len(sub.waiting) and len(sub.waiting.head().payload) <= PART_BYTES and not self._in_parts(st, sub) and sub.budget.open(now)
                   and not (sub.waiting.head().latched and self._full(st))):
                rec = sub.waiting.pop()._replace(at=now)
                sub.budget.tokens -= len(rec.payload)
                self._collect(st, rec)
            if not len(sub.waiting):
                del st.held[sub]

    @staticmethod
    def _latest(st: _State, _now: float, _took: float) -> Optional[str]:
        return st.latest.popitem(last=False)[1] if st.latest else None

    def _batch(self, st: _State, now: float, took: float) -> Optional[bytes]:
        if not st.batch or (st.batch_bytes < PART_BYTES and now < st.batch[0].at + BATCH_WAIT_S - 1e-4):
            return None
        if took >= SLOW_FRAME_S and now - st.batch[0].at > LAG_S:
            self._cut(st)
        out, size, n = [b""], 0, 0
        for r in st.batch:
            if n and size + len(r.payload) > PART_BYTES:
                break
            out += (_RECORD_HEAD.pack(len(r.payload), r.sub.id, r.ns), r.payload)
            size += len(r.payload)
            n += 1
            r.sub.batched -= 1
            r.sub.forwarded += 1
        del st.batch[:n]
        st.batch_bytes -= size
        out[0] = _BATCH_HEAD.pack(b"RCB2", n)
        return b"".join(out)

    def _part(self, st: _State, now: float, _took: float) -> Optional[bytes]:
        if st.sending is None:
            # the subscription that was served longest ago; never before its own earlier, smaller messages have left
            ready = [s for s in st.held if not s.batched and s.budget.open(now)]
            if not ready:
                return None
            sub = min(ready, key=lambda s: s.served)
            sub.served = next(self._serve)
            rec = sub.waiting.pop()
            if not len(sub.waiting):
                del st.held[sub]
            sub.budget.tokens -= len(rec.payload)
            st.sending = (rec, 0)
        rec, at = st.sending
        end = min(at + PART_BYTES, len(rec.payload))
        if end == len(rec.payload):
            st.sending = None
            rec.sub.forwarded += 1
        else:
            st.sending = (rec, end)
        return _PART_HEAD.pack(b"RCP2", rec.sub.id, rec.ns, len(rec.payload), at) + memoryview(rec.payload)[at:end]

    # -- once in a while ----------------------------------------------------------------------------------------------------
    def _share(self, st: _State, measured: bool = False):
        ByteBudget.share([s.budget for s in st.subs.values()], BYTES_PER_S, self.clock(), measured)

    def tick(self):
        """Every LEVEL_S."""
        self._ticks += 1
        for st in self.clients.values():
            self._share(st, measured=True)
            if st.held:
                st.client.wake.set()              # the shares are new, so the time they wait for is too
        if self._ticks % round(1 / LEVEL_S) == 0:
            self._second()

    def _second(self):
        now = self.clock()
        rates = {}
        for topic in self._subs:
            c = self.topics.get(topic)
            if c is not None and c.live:
                c.marks.append((now, c.count))
                (t0, n0), (t1, n1) = c.marks[0], c.marks[-1]
                rates[topic] = {"id": c.id, "rateHz": round((n1 - n0) / (t1 - t0), 2) if t1 > t0 else 0.0}
        for st in list(self.clients.values()):
            moved = (self.server.unsent(st.client), st.pulls)
            if moved != st.moved or moved[0] == 0:
                st.moved, st.moved_at = moved, now
            elif now - st.moved_at >= STUCK_S:
                self._drop(st, f"it took no data for {STUCK_S:.0f} s")
                continue
            for sub in st.subs.values():
                self._clean_gates(sub, self._last_t)
            self._text(st, "stats", json.dumps({
                "type": "stats", "channels": [rates[t] for t in dict.fromkeys(s.topic for s in st.subs.values()) if t in rates],
                "subscriptions": [s.stats() for s in ([st.g1] if self._g1 is not None else []) + list(st.subs.values())]}), keep=False)
        if self.greet_all:
            for client in list(self.server.clients.values()):
                if client not in self.clients:
                    self.server.send(client, '{"type":"stats","channels":[],"subscriptions":[]}')

    async def run_stats(self):
        """A task of its own, so a long replay jump does not look like a lost connection."""
        while True:
            await asyncio.sleep(LEVEL_S)
            try:
                self.tick()
            except Exception as e:
                self._say_once("tick", f"error in the statistics: {type(e).__name__}: {e}")


def _bad():
    raise ValueError("not a number JSON allows")


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_u32(v) -> bool:
    return _is_int(v) and 0 <= v <= U32


# ==============================================================================
# Self-test
# ==============================================================================
# Most of it runs in made-up time: a clock that jumps from event to event, clients whose link takes a given number of bytes a second,
# and a reader of the frames that shares no code with the hub. scripts/check_v2_mutants.py breaks one rule at a time and expects a failure.
class _Sim:
    def __init__(self, **hub):
        self.now = 1000.0
        self.heap: list = []
        self.n = itertools.count()
        self.clients: dict = {}                   # as the server has it
        self.dropped: list = []
        self.hub = Hub(self, clock=lambda: self.now, later=self.later, **hub)
        self.every(LEVEL_S, self.hub.tick)

    # what the hub needs of a server
    def send(self, client, data):
        client.v1.append(data)

    def start_pull(self, client, pull):
        client.pull = pull
        client.wake.set()

    def unsent(self, client):
        return client.in_flight                   # the whole message until it has left: real sockets look like that, too

    def drop(self, client, why):
        self.dropped.append((self.now, client, why))
        self.clients.pop(client, None)
        client.pull = None

    # the clock
    def at(self, t, fn):
        item = [t, next(self.n), fn]
        heapq.heappush(self.heap, item)
        return item

    def later(self, delay, fn):
        item = self.at(self.now + delay, fn)
        return types.SimpleNamespace(cancel=lambda: item.__setitem__(2, None))

    def every(self, period, fn, start=0.0, jitter=0.0, until=float("inf"), rng=None):
        t0 = self.now + start

        def run(k):
            if t0 + k * period < until:
                fn()
                again(k + 1)

        def again(k):
            t = t0 + k * period + (rng.uniform(-jitter, jitter) if jitter else 0.0)
            self.at(max(self.now, t), lambda: run(k))
        again(0)

    def run(self, seconds):
        end = self.now + seconds
        while self.heap and self.heap[0][0] <= end:
            t, _, fn = heapq.heappop(self.heap)
            self.now = max(self.now, t)
            if fn is not None:
                fn()
        self.now = end

    # shortcuts
    def client(self, rate=None, hello=True):
        c = _SimClient(self, rate)
        self.clients[c] = c
        if hello:
            c.say({"type": "hello", "protocol": 2})
        return c

    def channel(self, topic, latched=False, publishers=1, type_="check/msg/X", schema="float64 x\n"):
        return self.hub.set_channels([{"topic": topic, "type": type_, "encoding": "cdr", "schemaEncoding": "ros2msg", "schema": schema,
                                       "qos": {"reliability": "reliable", "durability": "transient_local" if latched else "volatile"},
                                       "publishers": publishers}])[0]

    def push(self, cid, size, tag=0, sender="a", latched=True):
        self.hub.push(cid, round(self.now * 1e9), _payload(tag, size), sender, latched)


@functools.lru_cache(maxsize=32)                # few, because some are large
def _payload(tag: int, size: int) -> bytes:
    return struct.pack("<I", tag) + bytes(size - 4)


class _Reader:
    """Reads the frames of a v2 client, strictly, and joins parts. Written from docs/protocol-v2.md, not from the hub."""

    def __init__(self):
        self.text: list = []                      # (time, message)
        self.got: list = []                       # (time, subscription, receive time in s, tag, length)
        self.whole: Optional[list] = None         # subscription, ns, whole length, bytes so far
        self.keep: Optional[list] = None          # a list here keeps the payloads
        self.sizes: list = []
        self.frames: list = []                    # when each frame came
        self.wrong: list = []

    def read(self, t, data):
        self.sizes.append(len(data))
        self.frames.append(t)
        if isinstance(data, str):
            self.text.append((t, json.loads(data)))
        elif data[:4] == b"RCB2":
            n, at = int.from_bytes(data[4:8], "little"), 8
            for _ in range(n):
                size, sub = int.from_bytes(data[at:at + 4], "little"), int.from_bytes(data[at + 4:at + 8], "little")
                self._one(t, sub, int.from_bytes(data[at + 8:at + 16], "little"), data[at + 16:at + 16 + size], size)
                at += 16 + size
            if at != len(data) or n == 0:
                self.wrong.append("a batch whose lengths do not add up")
        elif data[:4] == b"RCP2":
            sub, ns = int.from_bytes(data[4:8], "little"), int.from_bytes(data[8:16], "little")
            whole, off, part = int.from_bytes(data[16:20], "little"), int.from_bytes(data[20:24], "little"), data[24:]
            if off == 0:
                self.whole = [sub, ns, whole, bytearray()]
            w = self.whole
            if w is None or w[:3] != [sub, ns, whole] or len(w[3]) != off or not 0 < len(part) <= 65536 or off + len(part) > whole:
                self.wrong.append(f"a part that does not follow (offset {off} of {whole})")
                return
            w[3] += part
            if len(w[3]) == whole:
                self._one(t, sub, ns, bytes(w[3]), whole)
                self.whole = None
        else:
            self.wrong.append(f"a frame of an unknown kind {data[:4]!r}")

    def _one(self, t, sub, ns, payload, size):
        if len(payload) != size:
            self.wrong.append("a record longer than its batch")
        self.got.append((t, sub, ns / 1e9, int.from_bytes(payload[:4], "little"), size))
        if self.keep is not None:
            self.keep.append(payload)

    def errors(self):
        return [m["code"] for _, m in self.text if m["type"] == "error"]

    def of(self, kind):
        return [m for _, m in self.text if m["type"] == kind]

    def times(self, sub=None, tag=None):
        return [g[0] for g in self.got if (sub is None or g[1] == sub) and (tag is None or g[3] == tag)]


class _SimClient(_Reader):
    def __init__(self, sim, rate):
        super().__init__()
        self.sim, self.rate, self.v1, self.pull, self.in_flight = sim, rate, [], None, 0
        self.wake = types.SimpleNamespace(set=lambda: self.pull and sim.at(sim.now, self.next))

    def next(self):
        if self.in_flight or self.pull is None:
            return
        data = self.pull()
        if data is None:
            return
        self.in_flight = len(data)
        if self.rate != 0:                        # 0: takes nothing at all
            self.sim.at(self.sim.now + (len(data) / self.rate if self.rate else 0.0), lambda: self.left(data))

    def left(self, data):
        self.in_flight = 0
        if self in self.sim.clients:
            self.read(self.sim.now, data)
            self.next()

    def say(self, msg, is_text=True):
        data = msg if isinstance(msg, bytes) else json.dumps(msg).encode()
        return self.sim.hub.on_message(self, data, is_text)

    def show(self, cid, sid, hz=50):
        self.say({"type": "subscribe", "subscriptions": [{"id": sid, "channel": cid, "maxHz": hz}]})

    def stats(self, sid):
        return next(s for s in self.of("stats")[-1]["subscriptions"] if s["id"] == sid)


def _gap(times, start, end) -> float:
    marks = [start, *[t for t in times if start <= t <= end], end]
    return max(b - a for a, b in zip(marks, marks[1:]))


def _cdr(msg_type: str, frame: bytes, names, order="<") -> bytes:
    """The start of a TFMessage or JointState as a ROS publisher writes it (enough for first_name)."""
    out = bytearray(b"\x00\x01\x00\x00" if order == "<" else b"\x00\x00\x00\x00")

    def u32(v):
        out.extend(bytes(-len(out) % 4) + struct.pack(order + "I", v))

    def string(v):
        u32(len(v) + 1)
        out.extend(v + b"\0")
    if msg_type.startswith("tf2"):
        u32(len(names))
    u32(7), u32(8), string(frame)
    if msg_type.startswith("sensor"):
        u32(len(names))
    for name in names[:1] if msg_type.startswith("tf2") else names:
        string(name)
    return bytes(out)


IMAGE = 640 * 480 * 3


def _test_messages(check):
    print("\n--- Handshake, subscriptions and every error code ---")
    sim = _Sim()
    a = sim.channel("/a")
    c = sim.client(hello=False)
    check(not c.say({"type": "replay_control", "action": "play"}) and not c.say(b"\x00\x01", is_text=False) and not c.say(b"junk")
          and not c.say({"type": "subscribe"}) and not c.v1, "whatever a v1 client sends is left to the caller, unanswered")
    c.say({"type": "hello", "protocol": 3})
    c.say({"type": "hello"})
    c.say({"type": "hello", "protocol": True})
    check([json.loads(m)["code"] for m in c.v1] == ["unsupported_protocol", "bad_request", "bad_request"] and c.pull is None,
          "a hello for another version, without one, or with a wrong one is refused, and the client stays on v1")
    c.say({"type": "hello", "protocol": 2})
    sim.run(0.1)
    kinds = [m["type"] for _, m in c.text]
    check(kinds == ["welcome", "advertise"] and c.of("welcome")[0]["protocol"] == 2 and c.of("welcome")[0]["limits"]["subscriptions"] == 64
          and [x["topic"] for x in c.of("advertise")[0]["channels"]] == ["/a"], "welcome, then the topic list")
    c.text.clear()
    c.show(a, 1)
    sim.run(0.1)
    check(not c.errors() and sim.hub.wanted() == {a}, "a good subscribe is quiet, and the topic is wanted")
    b, *more = [sim.channel(f"/b{i}") for i in range(70)]
    sim.run(0.1)
    cases = [
        (b"{", "bad_request"), (b"[]", "bad_request"), (b"\xff\xfe", "bad_request"), (b"[" * 4000, "bad_request"), (b"", "bad_request"),
        ({"type": 7}, "bad_request"), ({"kind": "x"}, "bad_request"), (b'{"type":"subscribe","subscriptions":[{"id":9,"channel":1,"maxHz":NaN}]}', "bad_request"),
        ({"type": "subscribe"}, "bad_request"), ({"type": "subscribe", "subscriptions": [5]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": 0, "channel": a}]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": True, "channel": a}]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": 1.5, "channel": a}]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": 2 ** 32, "channel": a}]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": 9, "channel": a, "maxHz": "50"}]}, "bad_request"),
        ({"type": "subscribe", "subscriptions": [{"id": 9, "channel": 77}]}, "unknown_channel"),
        ({"type": "subscribe", "subscriptions": [{"id": 1, "channel": b}]}, "duplicate_subscription"),
        ({"type": "subscribe", "subscriptions": [{"id": 9, "channel": a}]}, "duplicate_subscription"),
        ({"type": "subscribe", "subscriptions": [{"id": 9, "channel": b, "maxHz": 0.05}]}, "rate_limit"),
        ({"type": "subscribe", "subscriptions": [{"id": 9, "channel": b, "maxHz": 10 ** 400}]}, "rate_limit"),
        (b'{"type":"subscribe","subscriptions":[{"id":9,"channel":2,"maxHz":1e999}]}', "rate_limit"),
        ({"type": "unsubscribe", "ids": "1"}, "bad_request"), ({"type": "unsubscribe", "ids": [-1]}, "bad_request"),
        ({"type": "hello", "protocol": 2}, "bad_request"),
        ({"type": "fetchAsset", "requestId": 4, "uri": "package://a/b.stl"}, "not_found"), ({"type": "fetchAsset", "uri": 1}, "bad_request"),
        ({"type": "publish", "topic": "/cmd_vel"}, "unknown_type"), ({"type": "\ud800" * 200}, "unknown_type"),
        ({"type": "advertise"}, "unknown_type"), ({"type": "callService"}, "unknown_type"), ({"type": "setParameters"}, "unknown_type"),
    ]
    bad = []
    for msg, code in cases:
        c.text.clear()
        c.say(msg)
        sim.run(0.1)
        if c.errors() != [code]:
            bad.append((str(msg)[:60], c.errors()))
    check(not bad, f"{len(cases)} broken or forbidden messages each get their one error {bad or ''}")
    c.text.clear()
    c.say(b"\x01\x02", is_text=False)
    c.say(b"x" * (MAX_MESSAGE_BYTES + 1))
    c.say({"type": "fetchAsset", "requestId": 4, "uri": "x"})
    sim.run(0.1)
    check(c.errors() == ["bad_request", "bad_request", "not_found"] and c.of("error")[-1]["requestId"] == 4,
          "a binary and an oversized message are refused; a fetchAsset error names its request")
    check(not c.say({"type": "replay_control", "action": "play"}), "replay_control of a v2 client is left to the caller")
    check(sim.hub.wanted() == {a} and len(sim.hub.clients[c].subs) == 1, "and none of it changed the one subscription")
    c.text.clear()
    c.say({"type": "subscribe", "subscriptions": [{"id": i, "channel": more[i], "maxHz": 1} for i in range(2, 67)]})
    sim.run(0.1)
    check(c.errors() == ["too_many_subscriptions"] * 2, "64 subscriptions, the next two are refused")
    c.say({"type": "unsubscribe", "ids": list(range(1, 65)) + [500]})
    c.text.clear()
    c.say({"type": "subscribe", "subscriptions": [{"id": i, "channel": more[i], "maxHz": 1000} for i in range(1, 6)]})
    sim.run(0.1)
    check(c.errors() == ["rate_limit"], "4000 messages a second in all, the fifth 1000 is refused")
    c.say({"type": "unsubscribe", "ids": [1, 2, 3, 4]})
    check(sim.hub.wanted() == set(), "nothing is wanted after the last unsubscribe")
    c.show(a, 9)
    sim.hub.client_gone(c)
    check(sim.hub.wanted() == set() and not sim.hub.clients and not sim.hub._subs, "a client that goes leaves nothing behind")
    only2 = _Sim(protocols=(2,), greet_all=True)
    old = only2.client(hello=False)
    old.say({"type": "hello", "protocol": 1})
    only2.run(3.1)
    check(json.loads(old.v1[0])["code"] == "unsupported_protocol" and [json.loads(m)["type"] for m in old.v1[1:]] == ["stats"] * 3,
          "a bridge with topics only refuses protocol 1, and sends `stats` each second to a client that says nothing")
    flood = _Sim()
    f = flood.client(rate=0)
    for _ in range(100_000):
        if flood.dropped:
            break
        f.say({"type": "publish"})
    check(bool(flood.dropped), "a client that sends nonsense and reads no answer is disconnected at 4 MB of answers")
    flood = _Sim()
    ids, f, k = [flood.channel(f"/t{i}") for i in range(500)], flood.client(rate=0), 0
    while not flood.dropped and k < 500:
        f.say({"type": "subscribe", "subscriptions": [{"id": 9, "channel": 0}] * 150 + [{"id": 100 + k, "channel": ids[k]}] * (flood.hub.clients[f].must_bytes > 3_900_000)})
        k += 1
    flood.hub.client_gone(f)
    check(bool(flood.dropped) and not flood.hub._subs and not flood.hub.wanted(), "also in the middle of a message whose last entry is good: no subscription is left behind")


def _test_rates(check):
    print("\n--- Rates and senders ---")
    rng = random.Random(4)
    for hz, jitter in ((50, 0.0002), (50, 0.002), (60, 0.002), (1000, 0.0002)):
        sim = _Sim()
        a, c = sim.channel("/a"), sim.client()
        c.show(a, 1, 50)
        sent = [0]
        sim.every(1 / hz, lambda: (sim.push(a, 100), sent.__setitem__(0, sent[0] + 1)), jitter=jitter, rng=rng)
        sim.run(60)
        t = c.times(1)
        most = max(sum(1 for y in t[i:i + 60] if y < x + 1) for i, x in enumerate(t))
        check(len(t) >= 0.99 * 50 * 60 and most <= 52, f"{hz} Hz with {jitter * 1000:g} ms of jitter at maxHz 50: {len(t) / 60:.1f} Hz, at most {most} in a second")
        s = c.stats(1)
        check(abs(s["forwarded"] + s["droppedByRate"] - sent[0]) <= hz, f"and what did not go is counted ({s['droppedByRate']})")
    gate = RateGate(50)
    gate.passes(1e9)
    check(sum(gate.passes(5e8 + i / 50) for i in range(100)) >= 99, "a clock that is set back does not silence a topic")

    def two(rate, frames, hz, publishers, size=300, seconds=120, max_hz=50):
        sim = _Sim()
        a, c = sim.channel("/tf", publishers=publishers), sim.client(rate)
        c.show(a, 1, max_hz)
        for i in range(frames):
            sender = (i % publishers, b"f%d" % i)
            sim.every(1 / hz * (1 + 1e-5 * i), lambda i=i, sender=sender: sim.push(a, size, i, sender), start=0.0003 * i, jitter=0.0005, rng=rng)
        sim.run(seconds)
        return max(_gap(c.times(1, i), 1000.0, sim.now) for i in range(frames)), sim, c

    for what, publishers in (("two publishers", 2), ("one publisher with two frames in messages of their own", 1)):
        fast, slow = two(None, 2, 50, publishers)[0], two(20_000, 2, 50, publishers)[0]
        check(fast < 1 and slow < 1, f"{what}: no frame is missing for more than {fast:.2f} s, {slow:.2f} s on a link that is too slow")
    gap = two(None, 120, 30, 1, seconds=20 if "--stop" in sys.argv else 120)[0]   # shorter for the mutants, which run it 70 times
    check(gap < 1, f"120 frames in messages of their own at 30 Hz: none missing for more than {gap:.2f} s")

    sim = _Sim()
    a, c = sim.channel("/tf"), sim.client()
    c.show(a, 1, 50)
    count = itertools.count(100)
    held = [0]

    def tracker():
        name = next(count)
        for k in range(5):
            sim.at(sim.now + k * 0.1, lambda: sim.push(a, 200, name, (1, name)))
        held[0] = max(held[0], len(sim.hub.clients[c].subs[1].gates))
    sim.every(0.5, tracker)
    for i in range(10):
        sim.every(1 / 50, lambda i=i: sim.push(a, 200, i, (2, i)), start=60 + i * 0.001, jitter=0.0005, rng=rng)
    sim.run(180)
    gap = max(_gap(c.times(1, i), 1061.0, sim.now) for i in range(10))
    seen = {g[3] for g in c.got if g[3] >= 100}
    check(gap < 1 and len(seen) >= next(count) - 102 and held[0] < 100,
          f"a tracker with a new name every 0.5 s hides nothing: {len(seen)} names, arm frames at most {gap:.2f} s apart, {held[0]} gates")

    sim = _Sim()
    a, c = sim.channel("/slow"), sim.client()
    c.show(a, 1, 0.1)
    sim.every(1 / 0.3, lambda: sim.push(a, 100), jitter=0.05, rng=rng)
    sim.run(300)
    check(29 <= len(c.got) <= 32, f"a 0.3 Hz topic at maxHz 0.1 comes {len(c.got)} times in 300 s")

    sim = _Sim()
    a, c = sim.channel("/names"), sim.client()
    c.show(a, 1, 0.1)
    for i in range(5000):
        sim.at(sim.now + i / 1000, lambda i=i: sim.push(a, 8, i, i))
    sim.run(6)
    check(len(sim.hub.clients[c].subs[1].gates) <= SENDERS + 1, "5000 senders at once: at most 1000 gates, the others share one")

    sim = _Sim()
    a, c = sim.channel("/scan", publishers=3), sim.client()
    c.show(a, 1, 10)
    for i in range(3):
        sim.every(0.1, lambda i=i: sim.push(a, 100, i, None), start=0.01 * i, jitter=0.002, rng=rng)
    sim.run(60)
    check(len(c.got) >= 0.98 * 1800, f"three publishers that cannot be told apart get three times maxHz ({len(c.got) / 60:.1f} of 30 Hz)")

    ok = [first_name(t, _cdr(t, b"x" * k, [b"n" * m, b"other"], o)) == (b"n" * m or None)
          for t in _FIRST_NAME_TYPES for k in range(9) for m in range(9) for o in "<>"]
    check(all(ok), f"first_name reads {len(ok)} made-up TFMessage and JointState starts, of both byte orders")
    check(all(first_name(t, _cdr(t, b"base", [b"n" * 255])) == b"n" * 255 and first_name(t, _cdr(t, b"base", [b"n" * 256])) is None
              and first_name(t, _cdr(t, b"base", [b"arm"]).replace(b"arm\0", b"arms")) is None for t in _FIRST_NAME_TYPES), "a name over 255 bytes, or without its end, is none")
    whole = [_cdr(t, b"base", [b"arm"]) for t in _FIRST_NAME_TYPES]
    broken = [(t, w[:i]) for t in _FIRST_NAME_TYPES for w in whole for i in range(len(w))]
    broken += [(t, w[:i] + b"\xff\xff\xff\xff" + w[i + 4:]) for t in _FIRST_NAME_TYPES for w in whole for i in range(len(w))]
    broken += [(t, bytes(rng.randrange(256) for _ in range(rng.randrange(80)))) for t in _FIRST_NAME_TYPES for _ in range(2000)]
    names = [first_name(t, w) for t, w in broken]
    check(all(n is None or 0 < len(n) <= 255 for n in names) and first_name("std_msgs/msg/String", whole[0]) is None
          and first_name("tf2_msgs/msg/TFMessage", _cdr("tf2", b"a", [])) is None, f"{len(broken)} cut or damaged ones never raise, and a name has at most 255 bytes")


def _test_bytes(check):
    print("\n--- The byte budget ---")
    rng = random.Random(5)
    check(level([10, 100, 1000], 300) == [10, 100, 190] and level([1, 1], 10) == [5, 5] and level([9, 9, 9], 9) == [3, 3, 3],
          "level: the smallest need first, the rest evenly, what is left to all")

    def shown(topics, seconds=60, rate=None, idle=0):
        """topics: (hz, size, jitter). Returns what each brought, as counts and gaps after the first 2 s."""
        sim = _Sim()
        c = sim.client(rate)
        for i in range(idle):
            c.show(sim.channel(f"/idle{i}"), 100 + i, 10)
        for i, (hz, size, jitter) in enumerate(topics, 1):
            cid = sim.channel(f"/t{i}")
            c.show(cid, i, max(hz, 1))
            sim.every(1 / hz, lambda cid=cid, size=size: sim.push(cid, size), start=0.001 * i, jitter=jitter, rng=rng)
        sim.run(seconds)
        subs = range(1, len(topics) + 1)
        return [len(c.times(i)) / seconds for i in subs], [_gap(c.times(i), 1002.0, sim.now) for i in subs], sim, c

    hz, _, sim, c = shown([(30, IMAGE, 0), (50, 1200, 0)])
    check(3.5 <= hz[0] <= 5 and hz[1] >= 49.5 and not c.wrong, f"a camera over the cap ({hz[0]:.1f} images/s) beside 50 Hz joints that lose nothing ({hz[1]:.1f} Hz)")
    s = c.stats(1)
    check(s["droppedByBytes"] > 1000 and s["droppedByRate"] < 20 and c.stats(2)["droppedByBytes"] == 0, f"the {s['droppedByBytes']} images that did not fit are counted")
    for jitter in (0, 0.0005):
        hz, gap, _, _ = shown([(30, IMAGE, jitter), (30, IMAGE, jitter), (100, 1200, jitter)])
        check(min(hz[:2]) >= 0.8 * max(hz[:2]) and hz[2] >= 99, f"two cameras get the same, {hz[0]:.2f} and {hz[1]:.2f} images/s ({'exact timing' if not jitter else 'with jitter'})")
    hz, _, _, _ = shown([(30, IMAGE, 0), (50, 11_000, 0.0005), (40, 8_000, 0.0005)], idle=21)
    check(hz[1] >= 0.95 * 50 and hz[2] >= 0.95 * 40 and hz[0] > 1, f"24 topics shown: camera {hz[0]:.1f}, 11 kB /tf {hz[1]:.1f} of 50 Hz, 8 kB scan {hz[2]:.1f} of 40 Hz")
    for idle in (1, 22):
        hz, gap, _, _ = shown([(30, IMAGE, 0), (0.2, 10_000_000, 0)], seconds=120, idle=idle)
        check(gap[1] <= 12 and hz[0] > 1.5, f"a 10 MB map every 5 s beside a camera, {idle + 2} topics shown: longest gap {gap[1]:.1f} s, {hz[0]:.1f} images/s")
    hz, gap, _, c = shown([(1, 16 * 1024 * 1024, 0), (50, 1200, 0)], seconds=60)
    check(hz[0] > 0.15 and hz[1] >= 49.5 and not c.wrong, f"16 MB messages, each over four times the budget, still come (one in {1 / max(hz[0], 1e-9):.1f} s)")

    sim = _Sim()
    a, c = sim.channel("/big"), sim.client()
    c.show(a, 1)
    c.keep = []
    data = [bytes(rng.getrandbits(8) for _ in range(1000)) * k for k in (65, 66, 131, 500)] + [bytes(65536), bytes(65537), b"", b"x"]
    for i, d in enumerate(data):
        sim.hub.push(a, 123_456_789_012_345_678 + i * 10 ** 9, d, "a")
        sim.run(3)
    check(c.keep == data and not c.wrong and max(c.sizes) <= 65536 + 24, "messages below, at and over 64 KB come back byte for byte, in frames of at most 64 KB")
    check(c.got[0][2] == 123_456_789_012_345_678 / 1e9, "with their receive time")
    sim.hub.push(a, 123_456_800 * 10 ** 9, bytes(RECORD_BYTES + 1), "a")
    sim.run(1.1)
    check(len(c.keep) == len(data) and c.stats(1)["oversize"] == 1, "one of 16 MB + 1 byte is counted and not sent")
    sim.hub.push(a, 123_456_801 * 10 ** 9, bytes(RECORD_BYTES), "a")
    c.rate = 1_000_000
    sim.run(1)
    c.say({"type": "unsubscribe", "ids": [1]})
    n = len(c.sizes)
    sim.run(1.9)
    check(all(size < 1000 for size in c.sizes[n + 1:]) and sim.hub.clients[c].sending is None, "unsubscribing ends a message that is on its way")

    # many senders, all large: what waits stays bounded
    sim = _Sim()
    c = sim.client(rate=1000)
    ids = [sim.channel(f"/cloud{i}") for i in range(4)]
    for i, cid in enumerate(ids):
        c.show(cid, i + 1, 1000)
    big = bytes(8 * 1024 * 1024)
    for k in range(200):
        sim.hub.push(ids[k % 4], k, big, k)
    held = sum(s.waiting.bytes for s in sim.hub.clients[c].held)
    check(held <= HELD_BYTES, f"200 senders of 8 MB on a slow link: {held >> 20} of 1600 MB wait")


def _test_order(check):
    print("\n--- What goes first, slow and stuck clients ---")
    rng = random.Random(6)
    for camera in (False, True):
        sim = _Sim()
        a, b, c = sim.channel("/fast"), sim.channel("/image"), sim.client(rate=125_000_000)
        c.show(a, 1, 1000)
        if camera:
            c.show(b, 2)
            sim.every(1 / 30, lambda: sim.push(b, IMAGE))
        n = [0]
        sim.every(0.001, lambda: (sim.push(a, 200), n.__setitem__(0, n[0] + 1)), jitter=0.0002, rng=rng)
        sim.run(20)
        lag = max(t - ns for t, sub, ns, _, _ in c.got if sub == 1)
        check(len(c.times(1)) >= n[0] - 10 and lag < 0.012, f"1000 Hz on a 1 Gbit/s link{' beside images' if camera else ''}: {len(c.times(1))} of {n[0]}, at most {lag * 1000:.1f} ms old")

    sim = _Sim()
    a = sim.channel("/a")
    slow, fast = sim.client(rate=200_000), sim.client()
    n = [0]
    for c in (slow, fast):
        c.show(a, 1, 1000)
    sim.every(0.002, lambda: (sim.push(a, 600), n.__setitem__(0, n[0] + 1)))
    sim.run(30)
    old = max(t - ns for t, sub, ns, _, _ in slow.got if sub == 1)
    s = slow.stats(1)
    check(old < 0.1 and s["droppedByLag"] > 100, f"a client at 200 kB/s for 300 kB/s gets the newest, at most {old * 1000:.0f} ms old ({s['droppedByLag']} left out and counted)")
    check(len(fast.times(1)) >= n[0] - 5 and fast.stats(1)["droppedByLag"] == 0, "while a second client loses nothing")
    order = [g[2] for g in slow.got]
    check(order == sorted(order), "and nothing comes out of order")

    # one topic that sends small and large messages
    for rate in (1_500_000, 3_000_000):
        sim = _Sim()
        a, c = sim.channel("/jpeg"), sim.client(rate)
        c.show(a, 1)
        k = itertools.count()
        sim.every(1 / 30, lambda: sim.push(a, 50_000 if next(k) % 3 else 90_000))
        sim.run(20)
        order = [g[2] for g in c.got]
        check(order == sorted(order) and len(order) > 250, f"pictures of 50 and 90 kB on one topic keep their order at {rate / 1e6} MB/s ({len(order)} came)")
    # one topic with ten senders at 5 Hz and one at 100 Hz, over the budget: all of them wait
    sim = _Sim()
    a, c = sim.channel("/m", publishers=11), sim.client()
    c.show(a, 1, 1000)
    for i in range(11):
        sim.every(0.01 if i == 10 else 0.2 + 0.001 * i, lambda i=i: sim.push(a, 100_000, i, i), start=0.003 * i)
    sim.run(20)
    each = [[g[2] for g in c.got if g[3] == i] for i in range(11)]
    check(all(e == sorted(e) for e in each), "large messages of eleven senders on one topic: each sender's own come in order")
    counts = [len(e) for e in each]
    check(min(counts) > 0.7 * sum(counts) / 11, f"and the one that sends 20 times as often is not kept out, nor are the others ({counts})")
    for rate in (None, 3_000_000):
        sim = _Sim()
        a, c = sim.channel("/jpeg"), sim.client(rate)
        c.show(a, 1)
        sim.run(1)
        for tag, size in ((1, 1000), (2, 90_000), (3, 1000)):
            sim.push(a, size, tag, tag)
        sim.run(1)
        check([g[3] for g in c.got] == [1, 2, 3], f"also small, large and small at the same moment ({'fast' if rate is None else 'slow'} link)")

    sim = _Sim()
    a = sim.channel("/a")
    stuck, fast = sim.client(rate=0), sim.client()
    for c in (stuck, fast):
        c.show(a, 1)
    sim.every(0.02, lambda: sim.push(a, 200))
    sim.run(30)
    check(len(sim.dropped) == 1 and sim.dropped[0][1] is stuck and 9.9 <= sim.dropped[0][0] - 1000 <= 12.1, f"a client that takes nothing is disconnected after {sim.dropped[0][0] - 1000 if sim.dropped else -1:.0f} s")
    check(len(fast.times(1)) >= 1495 and stuck not in sim.hub.clients, "the other one goes on")

    # 16 MB at 10 Mbit/s: 13 s in which the buffer looks the same every time
    sim = _Sim()
    a, b, c = sim.channel("/cloud"), sim.channel("/joints"), sim.client(rate=1_250_000)
    c.show(a, 1), c.show(b, 2)
    sim.every(20, lambda: sim.push(a, 16_000_000))
    sim.every(0.02, lambda: sim.push(b, 400))
    sim.run(40)
    gap = _gap(c.times(2), 1001, sim.now)
    check(not sim.dropped and len(c.times(1)) == 2 and gap < 0.2, f"16 MB messages at 10 Mbit/s keep the connection, joints at most {gap * 1000:.0f} ms apart")

    # the G1 frame beside aux at 1 Mbit/s, with alert events
    sim = _Sim()
    sim.hub.push_g1(_payload(7, 2092), 5)
    c = sim.client(rate=125_000)
    sim.run(0.2)
    check([g[1:] for g in c.got] == [(0, 5e-9, 7, 2092)] and c.text[0][1]["type"] == "welcome", "the newest G1 frame comes right after the welcome, on id 0")
    sim.every(0.02, lambda: sim.hub.push_g1(_payload(8, 2092), round(sim.now * 1e9)))
    aux = {"type": "aux", "pad": "x" * 2600}
    k = itertools.count()

    def send_aux():
        n = next(k)
        sim.hub.push_text("aux", json.dumps({**aux, "n": n, **({"alertEvents": [n]} if n % 40 == 0 else {})}), keep=n % 40 == 0)
    sim.every(0.02, send_aux)
    waits = [0]
    sim.every(0.1, lambda: waits.__setitem__(0, max(waits[0], sim.hub.clients[c].must_bytes)))
    sim.run(20)
    frames, texts = len(c.times(0)) / 20, c.of("aux")
    check(frames >= 20 and len(texts) / 20 >= 20, f"at 1 Mbit/s {frames:.0f} G1 frames and {len(texts) / 20:.0f} aux a second arrive")
    events = [m["n"] for m in texts if "alertEvents" in m]
    check(events == list(range(0, next(k), 40))[:len(events)] and len(events) >= 24 and waits[0] < 20_000, f"all {len(events)} alert events arrive, and the waiting text does not grow ({waits[0]} bytes)")
    ns = [m["n"] for m in texts]
    check(ns == sorted(ns), "an older aux never comes after a newer one")
    check(len(c.of("stats")) in (20, 21) and _gap([t for t, m in c.text if m["type"] == "stats"], 1001, sim.now) < 1.5, "stats come each second, on the full link too")
    sim = _Sim()
    c = sim.client()
    sim.run(0.1)
    for n in (1, 2):
        sim.hub.push_text("aux", json.dumps({"type": "aux", "n": n}), keep=n == 2)
    sim.run(0.1)
    check([m["n"] for m in c.of("aux")] == [2], "also when one with an alert event overtakes it")

    # both of 1000 records and 4 MB are bounds on what waits
    for size in (100, 60_000):
        sim = _Sim()
        ids, c = [sim.channel(f"/s{i}") for i in range(4)], sim.client(rate=0)
        rare = sim.channel("/rare")
        c.show(rare, 9, 1000)
        for i, cid in enumerate(ids):
            c.show(cid, i + 1, 900)
        sim.push(rare, 100, 5)
        most = [0, 0]
        for k in range(20_000):
            sim.at(sim.now + k / 4000, lambda k=k: (sim.push(ids[k % 4], size, 0, k % 7000), most.__setitem__(slice(None), [
                max(most[0], len(sim.hub.clients[c].batch)), max(most[1], sim.hub.clients[c].batch_bytes)])))
        sim.run(6)
        check(most[0] <= PENDING_RECORDS + 1 and most[1] <= PENDING_BYTES + size, f"a stuck client with 7000 senders of {size} bytes: at most {most[0]} records and {most[1] / 1e6:.1f} MB wait")


def _test_channels(check):
    print("\n--- Topics that come and go, latched topics, long lists ---")
    sim = _Sim()
    a, c = sim.channel("/a"), sim.client()
    c.show(a, 1)
    sim.every(0.02, lambda: sim.push(a, 100, 1))
    sim.run(1)
    before = len(c.got)
    sim.hub.drop_channels([a])
    check(sim.hub.wanted() == set(), "a topic without a publisher is not wanted")
    sim.run(1)
    check(before >= 48 and len(c.got) <= before + 1 and c.of("unadvertise") == [{"type": "unadvertise", "ids": [a]}], "it is unadvertised, and nothing more comes")
    check(sim.channel("/a") == a and sim.hub.wanted() == {a}, "back with the same type it has its old id, and is wanted without a new subscribe")
    sim.run(1)
    check(len(c.got) >= before + 48 and 0 <= len(c.got) - c.stats(1)["forwarded"] <= 50 and not c.errors(), "and its messages go on, on the same subscription")
    n = len(c.of("advertise"))
    sim.channel("/a")
    sim.run(0.1)
    check(len(c.of("advertise")) == n, "a topic that did not change is not listed again")
    sim.channel("/a", publishers=2)
    sim.run(0.1)
    check(c.of("advertise")[-1]["channels"][0]["publishers"] == 2 and c.of("advertise")[-1]["channels"][0]["id"] == a, "one more publisher: listed again with the new number")
    c.rate = 100_000
    sim.push(a, 900_000, 1)
    sim.run(1)
    for _ in range(5):
        sim.push(a, 900_000, 1, "b")
    new = sim.channel("/a", type_="check/msg/Y")
    listed = sim.now
    sim.push(new, 100, 2)
    sim.run(12)
    at = next(t for t, m in c.text if m["type"] == "advertise" and m["channels"][0]["id"] == new)
    check(new != a and c.of("unadvertise")[-1]["ids"] == [a] and [g[3] for g in c.got if g[0] >= at] == [2] and at - listed < 2 and not c.wrong,
          "with another type it has a new id, and no old message comes after that")
    c.say({"type": "unsubscribe", "ids": [1]})
    c.show(a, 2)
    sim.push(new, 100, 3)
    sim.run(1)
    check(not c.errors() and c.times(2, 3), "a subscribe that crossed the change, to the old id, still works")

    # latched
    sim = _Sim()
    static, early = sim.channel("/tf_static", latched=True, publishers=12), sim.client()
    early.show(static, 1, 0.1)
    for i in range(12):
        sim.at(sim.now + 1, lambda i=i: sim.push(static, 200, i, (i, b"frame")))
    sim.run(3)
    late = sim.client(rate=20_000)
    late.show(static, 1, 0.1)
    sim.run(3)
    check([sorted(g[3] for g in c.got) for c in (early, late)] == [list(range(12))] * 2, "12 static publishers all reach a client that was there and one that comes later")
    for tag in (100, 101, 102):
        sim.push(static, 200, tag, (0, b"frame"))
    sim.run(1)
    check(early.got[-1][3] == 102 and late.got[-1][3] == 102, "one that sends three times at once: the last one, which holds all frames, is not lost")
    busy = sim.client(rate=20_000)
    busy.show(static, 1)
    sim.run(1)
    busy.got.clear()
    sim.hub.push_text("aux", json.dumps({"type": "aux", "pad": "x" * 2000}), keep=True)   # holds the link for 0.1 s
    sim.at(sim.now + 0.01, lambda: [sim.push(static, 200, tag, (0, b"frame")) for tag in (100, 101, 102)])
    sim.run(1)
    check([g[3] for g in busy.got] == [100, 101, 102] and busy.stats(1)["droppedByLag"] == 0, "and none of the three is left out behind a message that takes long")
    third = sim.client()
    third.show(static, 1)
    sim.run(1)
    check(sorted(g[3] for g in third.got) == [*range(1, 12), 102], "a third client gets the newest of each, once")
    fast = sim.client()
    fast.show(static, 1, 5)
    for i in range(100):
        sim.at(sim.now + i / 100, lambda i=i: sim.push(static, 200, 1000 + i, (99, b"moving"), latched=False))
    sim.run(2)
    moving = [g[3] for g in fast.got if g[3] >= 1000]
    after = sim.client()
    after.show(static, 1)
    sim.run(1)
    check(4 <= len(moving) <= 7 and sorted(g[3] for g in after.got) == [*range(1, 12), 102],
          f"a publisher on that topic that is not latched keeps to the page's 5 Hz ({len(moving)} in 1 s), and a later page gets the latched ones only")
    sim.hub.reader_closed(static)
    fourth = sim.client()
    fourth.show(static, 1)
    sim.run(1)
    check(not fourth.got, "after the reader was closed nothing old is sent")
    sim.push(static, 200, 50, (0, b"frame"))
    sim.channel("/tf_static", latched=False)
    fifth = sim.client()
    fifth.show(static, 1)
    sim.run(1)
    check(not fifth.got, "nor when the topic is not latched any more")
    sim = _Sim()
    maps = sim.channel("/maps", latched=True, publishers=4)
    first, cam = sim.client(), sim.channel("/camera")
    first.show(maps, 1), first.show(cam, 2)
    sim.every(1 / 30, lambda: sim.push(cam, IMAGE))
    sim.run(2)
    for i in range(4):
        sim.push(maps, 200_000, i, None)
    sim.run(3)
    second = sim.client(rate=1_000_000)
    second.show(maps, 1)
    sim.run(5)
    check([sorted(g[3] for g in c.got if g[1] == 1) for c in (first, second)] == [[0, 1, 2, 3]] * 2, "4 latched messages of 200 kB from publishers that cannot be told apart, beside a camera: all arrive, also later")
    for i in range(2000):
        sim.push(maps, 100_000, i, i)
    kept = sim.hub.topics["/maps"].latched
    check(len(kept) <= SENDERS and kept.bytes <= LATCHED_BYTES and kept.cut, f"a latched topic with 2000 senders: {len(kept)} samples and {kept.bytes / 1e6:.0f} MB are kept")

    for topics, senders, size in ((2, 600, 100), (3, 1000, 60), (40, 60, 5000), (8, 1, 15_000_000)):
        for rate in (None, 1_250_000):
            sim = _Sim()
            ids, early = [sim.channel(f"/s{i}", latched=True, publishers=senders) for i in range(topics)], sim.client(rate)
            fast = sim.channel("/fast")
            for i, cid in enumerate(ids):
                early.show(cid, i + 1)
            early.show(fast, 99, 1000)
            sim.every(0.001, lambda: sim.push(fast, 100, 0, next(sim.n)), until=sim.now + 2)
            sim.at(sim.now + 0.5, lambda: [sim.push(cid, size, j, j) for j in range(senders) for cid in ids])
            enough = 5 + topics * senders * size / 1_250_000 * 1.1
            sim.run(enough)
            late = sim.client(rate)
            for i, cid in enumerate(ids):
                late.show(cid, i + 1)
            sim.run(enough)
            got = [sum(g[1] != 99 for g in c.got) for c in (early, late)]
            check(got == [topics * senders] * 2 and not sim.dropped, f"{topics} latched topics with {senders} senders of {size} bytes, {'a fast link' if rate is None else '10 Mbit/s'}: each sample arrives, early and late {got}")
    sim = _Sim()
    many, c = sim.channel("/latched", latched=True, publishers=1000), sim.client(rate=0)
    c.show(many, 1)
    big = bytes(4_000_000)
    for k in range(3000):
        sim.hub.push(many, k, big, k)
    held = sum(s.waiting.bytes for s in sim.hub.clients[c].held)
    check(held <= LATCHED_TOTAL, f"latched samples of 3000 senders for a client that takes nothing: {held >> 20} MB wait")
    sim = _Sim()
    ids, c = [sim.channel(f"/s{i}", latched=True, publishers=1000) for i in range(5)], sim.client(rate=0)
    for i, cid in enumerate(ids):
        c.show(cid, i + 1)
        for k in range(1000):
            sim.push(cid, 60, k, k)
    st = sim.hub.clients[c]
    waiting = sum(len(s.waiting) for s in st.held)
    check(len(st.batch) <= PENDING_RECORDS and len(st.batch) + waiting >= 4900, f"5000 small ones for such a client: {len(st.batch)} in its batch, {waiting} wait")

    # a long list
    sim = _Sim()
    infos = [{"topic": f"/robot/topic_{i}", "type": "check/msg/X", "schema": "x" * (2694 if i != 1000 else 200_000), "publishers": 1} for i in range(2000)]
    sim.hub.set_channels(infos)
    c = sim.client(rate=250_000)
    sim.run(40)
    lists = c.of("advertise")
    topics = [x["topic"] for m in lists for x in m["channels"]]
    sizes = sorted(len(json.dumps(m, separators=(",", ":"))) for m in lists)
    sizes = [0, 0, *sizes]
    check(topics == [i["topic"] for i in infos] and sizes[-2] <= PART_BYTES + 100 and not sim.dropped,
          f"2000 topics at 2 Mbit/s: {len(lists)} messages of at most {sizes[-2] // 1024} KB, one definition of 200 kB alone, no disconnect")
    t = [t for t, m in c.text]
    check(_gap(t, 1000, t[-1]) < 2.9, "and never 3 s without a message")
    for i in infos:
        i["publishers"] = 2
    for _ in range(20):
        sim.hub.set_channels(infos)
        infos[0]["publishers"] += 1
        sim.run(0.05)
    sim.run(60)
    check(len(c.of("advertise")) < 3 * len(lists) and c.of("advertise")[-1] and not sim.dropped, "changes while the list is on its way do not pile up")
    sim = _Sim()
    long = sim.hub.set_channels([{"topic": "/long", "type": "t", "schema": "x" * (SCHEMA_CHARS + 1)}])[0]
    c = sim.client()
    sim.run(0.1)
    got = c.of("advertise")[0]["channels"][0]
    check(got["id"] == long and got["schema"] == "" and "too long" in got["schemaError"], "a definition the page would refuse is replaced by the reason")
    away = sim.channel("/away")
    sim.hub.drop_channels([away])
    ids = [sim.channel(f"/flap{i % 3}", type_=f"t{i}") for i in range(50_000)]
    check(len(set(ids)) == 50_000 and len(sim.hub._topic_of) <= 4 * CHANNELS and sim.hub._live == 4, "50 000 type changes never reuse an id, and the old ones are forgotten")
    again, c = sim.channel("/away"), sim.client()
    c.show(again, 1)
    sim.run(0.1)
    sim.push(again, 100)
    sim.run(0.1)
    check(again == away and len(c.got) == 1 and not c.errors(), "a topic that was away meanwhile comes back with its id and its data")
    sim.hub.drop_channels([again])
    more = sim.hub.set_channels([{"topic": f"/n{i}", "type": "t"} for i in range(CHANNELS + 5)])
    check(more.count(None) == 9 and sim.hub._live == CHANNELS, "at most 10 000 topics are listed")
    sim.hub.drop_channels([i for i in more if i])
    for r in range(3):
        sim.hub.drop_channels(sim.hub.set_channels([{"topic": f"/r{r}/{i}", "type": "t"} for i in range(9000)]))
    check(len(sim.hub.topics) <= 2 * CHANNELS + 4 and sim.hub._live == 4, "topics that are gone for good do not fill the memory")


async def _test_send_loop(check):
    """The part of roco_common.py that asks for messages, with a writer that takes everything."""
    sent: list = []

    async def drain():
        pass
    transport = types.SimpleNamespace(set_write_buffer_limits=lambda high: None, abort=lambda: sent.append("aborted"))
    client = _Client(types.SimpleNamespace(write=sent.append, drain=drain, transport=transport))
    answers = [None, "a", None]

    def pull():
        answer = answers.pop(0) if answers else None
        if len(answers) == 2:
            client.wake.set()                     # its time came while pull() was looking
        return answer
    BuiltinWebSocketServer.start_pull(client, pull)
    task = asyncio.ensure_future(BuiltinWebSocketServer._send_loop(client))
    for _ in range(20):
        await asyncio.sleep(0)
    check(sent == [b"\x81\x01a"], "a wake-up that comes while the next message is looked for is not lost")
    task.cancel()

    # a client that was dropped, with more of its messages already here
    said, gone, reader = [], [], asyncio.StreamReader()

    async def nothing():
        pass

    def on_client_message(c, payload, _is_text):
        said.append(payload)
        server.drop(c, "the self-test drops it")
    server = BuiltinWebSocketServer("127.0.0.1", 0, None, on_client_message=on_client_message, on_client_gone=gone.append)
    reader.feed_data(b"GET / HTTP/1.1\r\nSec-WebSocket-Key: a\r\n\r\n" + (b"\x81\x82" + bytes(4) + b"{}") * 50)
    reader.feed_eof()
    writer = type("Writer", (types.SimpleNamespace,), {"__hash__": object.__hash__})   # the server keeps its clients by writer
    await server._handle_client(reader, writer(write=sent.append, drain=drain, transport=transport, close=lambda: None, wait_closed=nothing,
                                               get_extra_info=lambda name: None))
    check(len(said) == 1 and len(gone) == 1 and server.dropped_slow == 1, f"what a dropped client had sent before is not read any more ({len(said)} of 50)")


async def _test_sockets(check):
    """The real server on loopback, with clients that read slowly. Everything runs side by side."""
    loop = asyncio.get_running_loop()
    hub = None
    server = BuiltinWebSocketServer("127.0.0.1", 0, None, on_connect=lambda: ['{"type":"hello","protocols":[1,2]}'],
                                    on_client_message=lambda *a: hub.on_message(*a), on_client_gone=lambda c: hub.client_gone(c))
    hub = Hub(server)
    await server.start()
    port = server.server.sockets[0].getsockname()[1]
    ids = {n: hub.set_channels([{"topic": f"/{n}", "type": "t"}])[0] for n in ("image", "cloud", "joints")}

    async def client(mbit, rcvbuf, shows):
        """Connects, says the v2 hello, subscribes, and reads at a steady rate (0: never) until it is cancelled."""
        s = socket.socket()
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
        s.setblocking(False)
        await loop.sock_connect(s, ("127.0.0.1", port))
        await loop.sock_sendall(s, b"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                                   b"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
        for m in ({"type": "hello", "protocol": 2}, {"type": "subscribe", "subscriptions": [{"id": i + 1, "channel": ids[n]} for i, n in enumerate(shows)]}):
            data = json.dumps(m).encode()
            await loop.sock_sendall(s, bytes([0x81, 0xFE]) + struct.pack("!H", len(data)) + bytes(4) + data)
        r = _Reader()
        r.sock, r.closed, r.start, buf, head = s, None, time.monotonic(), bytearray(), False
        have = 0.0
        while mbit == 0:
            await asyncio.sleep(1)
        while True:
            await asyncio.sleep(0.01)
            allowed = int((time.monotonic() - r.start) * mbit * 125_000 - have)
            while allowed > 0:
                try:
                    data = s.recv(min(allowed, 65536))
                except BlockingIOError:
                    # a link does not save up what it did not use
                    have = (time.monotonic() - r.start) * mbit * 125_000
                    break
                except ConnectionError:
                    data = b""
                if not data:
                    r.closed = time.monotonic()
                    return
                have += len(data)
                allowed -= len(data)
                buf += data
            now = time.monotonic()
            if not head and b"\r\n\r\n" in buf:
                del buf[:buf.index(b"\r\n\r\n") + 4]
                head = True
            while head and len(buf) >= 2:
                n, at = buf[1], 2
                if n == 126:
                    n, at = int.from_bytes(buf[2:4], "big"), 4
                elif n == 127:
                    n, at = int.from_bytes(buf[2:10], "big"), 10
                if len(buf) < at + n:
                    break
                body = bytes(buf[at:at + n])
                r.read(now, body.decode() if buf[0] == 0x81 else body)
                del buf[:at + n]
            readers[key(mbit, rcvbuf)] = r

    readers: dict = {}

    async def until(cond, seconds=2.0):
        """Waits for the very thing that is checked, but not so long that a hub which is late with it passes."""
        end = time.monotonic() + seconds
        while not cond() and time.monotonic() < end:
            await asyncio.sleep(0.01)
        return cond()

    def key(mbit, rcvbuf):
        return f"{mbit} Mbit/s, {rcvbuf // 1024} kB"
    cases = [(m, b, ("cloud" if m == 50 else "image", "joints")) for m in (1, 5, 30, 50) for b in (16 * 1024, 256 * 1024)]
    tasks = [asyncio.ensure_future(client(*c)) for c in cases]
    stats = asyncio.ensure_future(hub.run_stats())
    events, most_text = {}, 0                     # events: number -> when it was sent
    image, cloud, joints = _payload(1, IMAGE), _payload(2, RECORD_BYTES), _payload(3, 1200)
    try:
        await until(lambda: len(readers) == 8 and all(r.of("welcome") for r in readers.values()), 10)
        t0 = time.monotonic()
        for k in itertools.count():
            now = time.monotonic() - t0
            if now > 12:
                break
            ns = time.time_ns()
            hub.push(ids["joints"], ns, joints, "a")
            if k % 12 == 0:
                hub.push(ids["image"], ns, image, "a")
            if k % 50 == 0:
                hub.push(ids["cloud"], ns, cloud, "a")
                events[k] = ns / 1e9
            hub.push_text("aux", json.dumps({"type": "aux", "n": k, "pad": "x" * 1000, "alertEvents": [k] if k % 50 == 0 else []}), keep=k % 50 == 0)
            most_text = max([most_text, *(st.must_bytes for st in hub.clients.values())])
            await asyncio.sleep(max(0, t0 + (k + 1) * 0.02 - time.monotonic()))
        end = time.monotonic()
        # What was sent last is still in the buffers of a slow link: 4 s of data and more at 1 Mbit/s.
        await until(lambda: all(r.closed or any(m["n"] == max(events) for m in r.of("aux")) for r in readers.values()), 30)
        for name, r in sorted(readers.items(), key=lambda x: float(x[0].split()[0])):
            # A part is a WebSocket message of its own, so the page sees that the connection lives. The first image goes into the empty
            # buffers of the sockets before there is anything to send in between, so at the start small topics wait for those buffers once.
            silent = _gap(r.frames, r.start, end)
            first, gap = _gap(r.times(2), r.start, r.start + 5), _gap(r.times(2), r.start + 5, end)
            came = [(t, m["n"]) for t, m in r.text if m["type"] == "aux" and m["alertEvents"]]
            # the buffers hold up everything alike, so an event is late when joints that were sent long after it came before it
            late = max((ns - events[n] for t, n in came for at, sub, ns, _, _ in r.got if sub == 2 and at < t), default=99)
            big, small = sum(t <= end for t in r.times(1)), sum(t <= end for t in r.times(2))
            check(r.closed is None and not r.wrong and silent < 3 and gap < 3 and big >= 1 - name.startswith("1 "),
                  f"{name}: connected, {big} large messages, {small / (end - r.start):.0f} joints/s (at most {gap:.2f} s apart, {first:.2f} s at the start), never over {silent:.2f} s without a frame")
            check([n for _, n in came] == list(events) and len(events) >= 10, f"{name}: alert events in order, none left out ({len(came)} of {len(events)})")
            check(late < 1, f"{name}: and none of them waits behind the joints (at most {late:.2f} s)")
        check(len(readers) == 8 and most_text < 20_000, f"the text that waits does not grow ({most_text} bytes)")
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for r in readers.values():
            r.sock.close()
        check(await until(lambda: not hub.clients and not hub._subs and not server.clients), "clients that go leave nothing behind, also in the middle of a large message")

        # a page that subscribes and unsubscribes without a pause, to a topic with 1000 latched samples, beside one that reads
        static = hub.set_channels([{"topic": "/static", "type": "t", "qos": {"durability": "transient_local"}}])[0]
        for i in range(1000):
            hub.push(static, time.time_ns(), bytes(150), i)
        readers.clear()
        quiet = asyncio.ensure_future(client(100, 256 * 1024, ("joints",)))
        there = await until(lambda: any(r.of("welcome") for r in readers.values()), 10)
        _, w = await asyncio.open_connection("127.0.0.1", port)
        w.write(b"GET / HTTP/1.1\r\nHost: localhost\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
        both = b""
        for m in ({"type": "subscribe", "subscriptions": [{"id": i, "channel": static} for i in range(1, 65)]}, {"type": "unsubscribe", "ids": list(range(1, 65))}):
            data = json.dumps(m, separators=(",", ":")).encode()
            both += bytes([0x81, 0xFE]) + struct.pack("!H", len(data)) + bytes(4) + data
        hello = b'{"type":"hello","protocol":2}'
        w.write(bytes([0x81, 0x80 | len(hello)]) + bytes(4) + hello + both * 60)
        waits, t0 = [], time.monotonic()
        while time.monotonic() - t0 < 2:
            hub.push(ids["joints"], time.time_ns(), joints, "a")
            t = time.monotonic()
            await asyncio.sleep(0.01)
            waits.append(time.monotonic() - t)
        gap = _gap(next(iter(readers.values())).times(1), t0 + 0.5, t0 + 2) if there else 99
        check(gap < 0.5, f"beside a page that subscribes and unsubscribes without a pause another one goes on (at most {gap * 1000:.0f} ms apart; the loop was away for {max(waits) * 1000:.0f} ms)")
        quiet.cancel()
        w.transport.abort()
        for r in readers.values():
            r.sock.close()
        hub.drop_channels([static])
        await until(lambda: not hub.clients)

        # reconnects, and one that never reads
        before = server.dropped_slow
        tasks = [asyncio.ensure_future(client(0, 16 * 1024, ("image", "joints")))]
        await until(lambda: hub._subs, 10)
        t0, seen = time.monotonic(), 0
        while server.dropped_slow == before and time.monotonic() - t0 < 14:
            again = asyncio.ensure_future(client(100, 256 * 1024, ("joints",)))
            readers.clear()
            for _ in range(20):
                hub.push(ids["joints"], time.time_ns(), joints, "a")
                hub.push(ids["image"], time.time_ns(), image, "a")
                await asyncio.sleep(0.02)
            seen += all(r.of("welcome") and len(r.times(1)) > 5 for r in readers.values()) and len(readers) == 1
            again.cancel()
            for r in readers.values():
                r.sock.close()
        waited = time.monotonic() - t0
        check(server.dropped_slow == before + 1 and 9 < waited < 13, f"a client that never reads is disconnected after {waited:.0f} s")
        check(seen >= 15, f"while another one connected, got its topic and went {seen} times")
        for t in tasks:
            t.cancel()
        check(await until(lambda: not hub.clients and not hub._subs), "and nothing is left of them")
    finally:
        stats.cancel()
        for t in tasks:
            t.cancel()
        await server.stop()


def run_self_test(sockets: bool = True) -> bool:
    ok = True

    def check(cond, what):
        nonlocal ok
        print(f"  [{'✓' if cond else '✗'}] {what}")
        ok = ok and bool(cond)
        if not ok and "--stop" in sys.argv:
            sys.exit(1)

    print("=" * 72 + "\nroco_v2 self-test\n" + "=" * 72)
    for test in (_test_messages, _test_rates, _test_bytes, _test_order, _test_channels):
        test(check)
    print("\n--- The send loop ---")
    asyncio.run(_test_send_loop(check))
    if sockets:
        print("\n--- Real sockets on loopback ---")
        asyncio.run(asyncio.wait_for(_test_sockets(check), 90.0))
    print("\n" + ("All checks passed." if ok else "FAILED."))
    return ok


if __name__ == "__main__":
    if "--self-test" not in sys.argv:
        sys.exit("roco_v2 is a part of ROCO's bridges. To test it: python3 roco_v2.py --self-test [--no-sockets]")
    sys.exit(0 if run_self_test("--no-sockets" not in sys.argv) else 1)
