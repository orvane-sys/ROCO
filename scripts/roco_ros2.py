#!/usr/bin/env python3
"""
Read-only ROS 2 bridge for the ROCO dashboard: it lists the topics of a DDS domain and sends the page the ones it shows, over
protocol v2 (docs/protocol-v2.md, roco_v2.py). Start it with `roco ros2`, in a terminal where ROS 2 is sourced.

It never publishes, calls a service or sets a parameter: no DDS writer can be created in this process (read_only_guard).
It reads a topic only while a page shows it, and forwards the bytes as they came; the page decodes them with the .msg files
that are installed on this computer.

The native path reads DDS directly with cyclonedds-python 0.10.x and needs no ROS code. It works beside Cyclone DDS and
Fast DDS. The rclpy path uses the ROS install's own rclpy, for everything else: Jazzy and Lyrical, whose Python has no
cyclonedds-python 0.10.x, a discovery server, and an RMW that is not DDS. It asks for the topics only once
a second, and it does not know which publisher sent a message.
"""

import argparse
import asyncio
import contextlib
import ctypes
import fnmatch
import functools
import glob
import importlib
import importlib.metadata
import importlib.util
import json
import os
import re
import secrets
import signal
import sys
import threading
import time
import types
from collections import deque
from typing import Callable, Dict, Iterable, Iterator, List, NamedTuple, Optional, Sequence, Set, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roco_common import LOOPBACK_HOSTS, AccessPolicy, BuiltinWebSocketServer, unsupported_platform  # noqa: E402
from roco_dds_bridge import _exit_when_stdin_closes, dashboard_url, stop_on_ctrl_c  # noqa: E402
from roco_v2 import Hub, first_name  # noqa: E402

TAG = "[ROCO ROS2]"
KEEP_LAST, KEEP_LATCHED = 10, 100       # samples DDS keeps for ROCO until the thread takes them; all publishers of a topic share these places
KEEP_MANY = 1000                        # for small messages that many programs send to one topic, often several at once
MANY_SENDERS = {"tf2_msgs/msg/TFMessage", "sensor_msgs/msg/JointState", "diagnostic_msgs/msg/DiagnosticArray", "rcl_interfaces/msg/Log"}
LINGER_S = 1.0                          # a reader is closed this long after the last page let go of its topic: a new rate is a new subscription
HANDOFF_BYTES = 64 * 1024 * 1024        # taken from DDS and not yet handed to the hub; when full, DDS keeps only the newest
POLL_S = 1.0                            # rclpy path: how often the ROS graph is asked for its topics
POLL_SLICE_S = 0.005                    # and for how long at a time, before the data has its turn again
HELD_S = 0.02                           # rclpy path, mixed publishers: a message waits this long for its copy from the latched reader
HANDOFF_SLICE_S = 0.005                 # the loop hands on for this long, then lets the clients have a turn
RECORD_COST = 512                       # counted for each message on top of its bytes
NAME_CHARS = 256                        # DDS itself allows no longer topic name
FILE_BYTES = 256 * 1024                 # a larger .msg file is not read
MAX_DOMAIN = 232
LATCHED = {"Durability.TransientLocal", "Durability.Transient", "Durability.Persistent"}   # what a transient_local reader accepts

# Loopback only, as ROS_LOCALHOST_ONLY=1 asks. Without MaxAutoParticipantIndex at most 9 programs that use Cyclone fit on `lo`. Cyclone cannot
# hear the multicast greeting of a Fast DDS program there and calls out only every 8 s by itself, so such a program that starts later than ROCO
# would stay unseen for up to that long.
LOOPBACK_CONFIG = ('<CycloneDDS><Domain><General><Interfaces><NetworkInterface address="127.0.0.1"/></Interfaces></General>'
                   "<Discovery><MaxAutoParticipantIndex>100</MaxAutoParticipantIndex><SPDPInterval>1 s</SPDPInterval></Discovery></Domain></CycloneDDS>")


class Refused(Exception):
    """ROCO does not start, and the text says why and what to do."""


# ==============================================================================
# Read-only guard
# ==============================================================================
def _forbidden(*_args, **_kwargs):
    raise RuntimeError("roco_ros2 is read-only: creating a DDS writer is forbidden in this process")


def read_only_guard():
    """Makes every way in which cyclonedds creates a writer raise. It runs before any participant exists."""
    from cyclonedds import pub

    pub.DataWriter.__init__ = _forbidden
    pub.DataWriter._create_writer = _forbidden
    pub.Publisher.__init__ = _forbidden
    pub.Publisher._create_publisher = _forbidden


def rclpy_read_only_guard():
    """The same for rclpy: every publisher, service, client and action is made by one of these, and so is anything built on them. It runs
    before any node exists. The RMW itself still writes `ros_discovery_info`, which tells the ROS graph this node's name and what it reads."""
    from rclpy.impl.implementation_singleton import rclpy_implementation

    for name in ("Publisher", "Client", "Service", "ActionClient", "ActionServer", "TypeDescriptionService", "LifecycleStateMachine"):
        if hasattr(rclpy_implementation, name):
            setattr(rclpy_implementation, name, _forbidden)


# ==============================================================================
# Names and definitions
# ==============================================================================
_DDS_TOPIC = re.compile(r"rt((?:/[!-.0-~]+)+)")         # printable ASCII without spaces; services and actions have other prefixes
_ROS_NAME = re.compile(r"(?:/[A-Za-z_][A-Za-z0-9_]*)+")
_DDS_TYPE = re.compile(r"([A-Za-z][A-Za-z0-9_]*)::(msg|srv|action)::dds_::([A-Za-z][A-Za-z0-9_]*)_")
_ROS_TYPE = re.compile(r"([A-Za-z][A-Za-z0-9_]*)/(msg|srv|action)/([A-Za-z][A-Za-z0-9_]*)")
_FIELD = re.compile(r"([A-Za-z][A-Za-z0-9_]*(?:/[A-Za-z][A-Za-z0-9_]*)*)[<\[\s]")
_PRIMITIVES = {"bool", "byte", "char", "float32", "float64", "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64",
               "string", "wstring", "time", "duration"}


def ros_topic(dds_topic: str) -> Optional[str]:
    """`rt/tf` is ROS's `/tf`. None for a service, for a name no terminal or page should get, and for DDS topics outside ROS."""
    m = _DDS_TOPIC.fullmatch(dds_topic) if len(dds_topic) <= NAME_CHARS else None
    return m.group(1) if m else None


def ros_type(dds_type: str) -> str:
    """`sensor_msgs::msg::dds_::Image_` is ROS's `sensor_msgs/msg/Image`. Any other type keeps its own name."""
    m = _DDS_TYPE.fullmatch(dds_type)
    return "/".join(m.groups()) if m else dds_type


def is_ros_name(topic: str) -> bool:
    """rclpy refuses to ask about any other name, though DDS allows it."""
    return len(topic) <= NAME_CHARS and _ROS_NAME.fullmatch(topic) is not None


def is_hidden(topic: str) -> bool:
    return any(part.startswith("_") for part in topic.split("/"))


def topic_filter(patterns: Sequence[str]) -> Callable[[str], bool]:
    """Which topics are listed: all, or those that fit a pattern of --topics. One with a part that starts with `_` is hidden, as in
    `ros2 topic list`, unless the pattern itself names such a part."""
    globs = [p if p.startswith("/") else "/" + p for p in patterns]

    def listed(topic: str) -> bool:
        if is_hidden(topic):
            return any(is_hidden(g) and fnmatch.fnmatchcase(topic, g) for g in globs)
        return not globs or any(fnmatch.fnmatchcase(topic, g) for g in globs)
    return listed


class Definitions:
    """The text of a message type with all types it uses, in the `ros2msg` form that the page reads. Type names come from the network,
    so only plain ones reach the file system."""

    def __init__(self, env):
        self.prefixes = [p for p in env.get("AMENT_PREFIX_PATH", "").split(os.pathsep) if p]
        self._known: Dict[str, Tuple[str, str]] = {}

    def get(self, type_: str) -> Tuple[str, str]:
        """(text, ""), or ("", a sentence that says what is missing). It never raises."""
        found = self._known.get(type_)
        if found is None:
            if len(self._known) >= 10_000:
                self._known.clear()
            try:
                found = (self._join(type_), "")
            except Refused as e:
                found = ("", str(e))
            self._known[type_] = found
        return found

    def _join(self, type_: str) -> str:
        m = _ROS_TYPE.fullmatch(type_)
        if m is None:
            raise Refused(f"`{type_}` is not a ROS 2 message type.")
        if m.group(2) != "msg":
            raise Refused("ROCO does not show the messages of services and actions.")
        root = (m.group(1), m.group(3))
        texts: Dict[Tuple[str, str], str] = {}
        todo = deque([root])
        while todo:
            key = todo.popleft()
            if key not in texts:
                texts[key] = self._read(*key)
                todo.extend(self._uses(key[0], texts[key]))
        head = texts.pop(root)
        if not head.strip():
            head = "# This message has no fields.\n"        # an empty text would mean that there is no definition
        return head + "".join(f"\n{'=' * 80}\nMSG: {pkg}/{name}\n{text}" for (pkg, name), text in texts.items())

    def _uses(self, pkg: str, text: str) -> List[Tuple[str, str]]:
        out = []
        for line in text.splitlines():
            m = _FIELD.match(line.strip())
            if m and m.group(1) not in _PRIMITIVES:
                parts = m.group(1).split("/")
                if len(parts) > 1:
                    out.append((parts[0], parts[-1]))
                elif parts[0] == "Header" and self._path(pkg, "Header") is None:
                    out.append(("std_msgs", "Header"))
                else:
                    out.append((pkg, parts[0]))
        return out

    def _path(self, pkg: str, name: str) -> Optional[str]:
        for prefix in self.prefixes:                        # the first package of that name counts, as in ROS
            if os.path.isdir(os.path.join(prefix, "share", pkg)):
                path = os.path.join(prefix, "share", pkg, "msg", name + ".msg")
                return path if os.path.isfile(path) else None
        return None

    def _read(self, pkg: str, name: str) -> str:
        path = self._path(pkg, name)
        if path is None:
            if not self.prefixes:
                raise Refused("ROS 2 is not sourced in this terminal. Source it (and your workspace) and start ROCO again.")
            home = next((p for p in self.prefixes if os.path.isdir(os.path.join(p, "share", pkg))), None)
            if home is None:
                raise Refused(f"The package `{pkg}` is not in this terminal's ROS setup. Source its workspace and start ROCO again.")
            if os.path.isfile(os.path.join(home, "share", pkg, "msg", name + ".idl")):
                raise Refused(f"`{pkg}/msg/{name}` is installed as an .idl file only, which ROCO cannot read yet.")
            raise Refused(f"The installed package `{pkg}` has no message `{name}`. The publisher may use another version of it.")
        try:
            with open(path, "rb") as f:
                raw = f.read(FILE_BYTES + 1)
        except OSError as e:
            raise Refused(f"The definition of `{pkg}/msg/{name}` cannot be read ({e.strerror}).")
        if len(raw) > FILE_BYTES:
            raise Refused(f"The definition of `{pkg}/msg/{name}` is too long to show.")
        return raw.decode("utf-8", "replace")


# ==============================================================================
# Which path
# ==============================================================================
CYCLONE_RMW = "rmw_cyclonedds_cpp"
FAST_RMWS = ("rmw_fastrtps_cpp", "rmw_fastrtps_dynamic_cpp")


def ros_cyclone_version(env) -> Tuple[Optional[str], Optional[str]]:
    """(version, folder) of the Cyclone DDS that ROS programs of this terminal load: the first folder of LD_LIBRARY_PATH with a libddsc.
    The version is None when that folder does not say it, and the folder is None when no folder has the library."""
    for entry in env.get("LD_LIBRARY_PATH", "").split(os.pathsep):
        folder = entry or "."                               # what the loader does with an empty entry
        libs = sorted(glob.glob(os.path.join(glob.escape(folder), "libddsc.so*")))
        if not libs:
            continue
        soname = os.path.join(folder, "libddsc.so.0")       # the file the RMW asks for
        for lib in ([soname] if soname in libs else []) + libs:
            m = re.fullmatch(r"libddsc\.so\.(\d+\.\d+\.\d+)", os.path.basename(os.path.realpath(lib)))
            if m:
                return m.group(1), folder
        try:
            with open(os.path.join(folder, "cmake", "CycloneDDS", "CycloneDDSConfigVersion.cmake")) as f:
                m = re.search(r'set\(PACKAGE_VERSION "(\d+\.\d+\.\d+)"\)', f.read(FILE_BYTES))
        except (OSError, UnicodeDecodeError):
            m = None
        return (m.group(1) if m else None), folder
    return None, None


def cyclonedds_python() -> Optional[str]:
    """The version of cyclonedds-python, or None when it is not installed."""
    if importlib.util.find_spec("cyclonedds") is None:
        return None
    try:
        return importlib.metadata.version("cyclonedds")
    except importlib.metadata.PackageNotFoundError:
        return "unknown"


def loaded_cyclones() -> Set[str]:
    """The folders of the Cyclone DDS libraries in this process, once cyclonedds-python is imported. Empty for a wheel, which brings its own.
    One that was built here loads what CYCLONEDDS_HOME or LD_LIBRARY_PATH gives it, whatever its own version says."""
    from cyclonedds import __library__

    if getattr(__library__, "in_wheel", False):
        return set()
    with open("/proc/self/maps") as f:
        return {os.path.dirname(line.split(maxsplit=5)[5].strip()) for line in f if "/libddsc" in line} or {"?"}


def refuse_other_cyclone(folders: Iterable[str]):
    for folder in folders:
        version = ros_cyclone_version({"LD_LIBRARY_PATH": folder})[0]
        if not is_010(version):
            raise Refused(f"cyclonedds-python loads the Cyclone DDS in {folder!r}, which is {'version ' + version if version else 'of an unknown version'}, not 0.10. "
                          "Mixing versions on one network has crashed programs, so ROCO does not start. Install the ready-made package: pip install 'cyclonedds==0.10.2'")


def is_010(version: Optional[str]) -> bool:
    return version is not None and version.startswith("0.10.")


def choose_path(env, wanted: Optional[str], have: Optional[str], ros_cyclone: Tuple[Optional[str], Optional[str]]) -> Tuple[str, str]:
    """("native" or "rclpy", why). `wanted` is --path, `have` the version of cyclonedds-python. Raises Refused for a combination that must
    not join the network: Cyclone 0.10.x and 11.x on one domain made a running program crash."""
    rmw = env.get("RMW_IMPLEMENTATION") or FAST_RMWS[0]     # Humble's own default
    version, folder = ros_cyclone
    if rmw == CYCLONE_RMW and not is_010(version) and wanted != "rclpy":
        what = (f"the Cyclone DDS in {folder!r} is version {version}" if version else
                f"the Cyclone DDS in {folder!r} does not say its version" if folder else "no Cyclone DDS library is on LD_LIBRARY_PATH")
        raise Refused(f"RMW_IMPLEMENTATION is {CYCLONE_RMW}, but {what}. ROCO reads DDS with version 0.10, and mixing it with another "
                      "version on one network has crashed programs, so it does not start. Source ROS 2 in this terminal first; "
                      "if it is sourced, use --path rclpy.")
    if wanted == "rclpy":
        return "rclpy", "--path rclpy"
    if not is_010(have):
        why = f"cyclonedds-python {have} is not 0.10.x" if have else "cyclonedds-python 0.10.x is not installed"
        if wanted == "native":
            raise Refused(f"--path native: {why}. Install it with: pip install 'cyclonedds==0.10.2'")
        return "rclpy", why
    if wanted == "native":
        return "native", "--path native"
    if rmw != CYCLONE_RMW and rmw not in FAST_RMWS:
        return "rclpy", f"RMW_IMPLEMENTATION is {rmw!r}"
    if env.get("ROS_DISCOVERY_SERVER"):
        return "rclpy", "ROS_DISCOVERY_SERVER is set"
    if env.get("FASTRTPS_DEFAULT_PROFILES_FILE") or env.get("FASTDDS_DEFAULT_PROFILES_FILE"):
        return "rclpy", "a Fast DDS profile file is set"
    if env.get("ROS_SECURITY_ENABLE", "").lower() == "true":
        return "rclpy", "ROS_SECURITY_ENABLE is true"
    return "native", f"cyclonedds-python {have}, {rmw}"


def domain_id(given: Optional[int], env) -> int:
    text = str(given) if given is not None else env.get("ROS_DOMAIN_ID") or "0"
    if not re.fullmatch(r"[0-9]{1,3}", text) or int(text) > MAX_DOMAIN:
        raise Refused(f"the DDS domain must be a number from 0 to {MAX_DOMAIN}, not {text[:40]!r}")
    return int(text)


# ==============================================================================
# Topics
# ==============================================================================
class Publication(NamedTuple):
    topic: str
    dds_type: str
    reliable: bool
    latched: bool


class TopicState(NamedTuple):
    dds_type: str
    publishers: int
    reliable: bool          # every publisher offers it; else a reader that asks for it gets nothing from the others
    latched: bool           # at least one publisher is latched
    mixed: bool = False     # and at least one is not: that takes a second reader, because a latched one gets nothing from it


class TopicTable:
    """The publishers of the domain, by their key, and what ROCO lists of them. It knows nothing of DDS."""

    def __init__(self, listed: Callable[[str], bool]):
        self.listed = listed
        self.topics: Dict[str, TopicState] = {}
        self._publishers: Dict[object, str] = {}                    # key: topic
        self._of: Dict[str, Dict[object, Publication]] = {}         # topic: its publishers, in the order they were seen
        self._changed: Set[str] = set()
        self._said: Set[str] = set()

    def seen(self, key, p: Publication):
        if not self.listed(p.topic):
            return
        if self._publishers.get(key, p.topic) != p.topic:
            self.gone(key)
        self._publishers[key] = p.topic
        self._of.setdefault(p.topic, {})[key] = p
        self._changed.add(p.topic)

    def gone(self, key):
        """By key alone: the last word about a publisher has no topic name."""
        topic = self._publishers.pop(key, None)
        if topic is not None:
            del self._of[topic][key]
            self._changed.add(topic)

    def is_latched(self, key) -> bool:
        topic = self._publishers.get(key)
        return topic is not None and self._of[topic][key].latched

    def changes(self) -> Tuple[List[str], List[str]]:
        """(topics that are new or changed, topics that have gone) since the last call."""
        new, gone = [], []
        for topic in sorted(self._changed):
            publishers = self._of.get(topic)
            old = self.topics.get(topic)
            if not publishers:
                self._of.pop(topic, None)
                if self.topics.pop(topic, None) is not None:
                    gone.append(topic)
                continue
            types = [p.dds_type for p in publishers.values()]
            type_ = old.dds_type if old is not None and old.dds_type in types else types[0]
            mine = [p for p in publishers.values() if p.dds_type == type_]
            if len(mine) < len(types) and topic not in self._said:
                self._said.add(topic)
                other = next(t for t in types if t != type_)
                print(f"{TAG} {topic!r} has publishers of two types: ROCO shows {ros_type(type_)!r}, not {ros_type(other)!r}")
            latched = {p.latched for p in mine}
            state = TopicState(type_, len(mine), all(p.reliable for p in mine), True in latched, len(latched) == 2)
            if state != old:
                self.topics[topic] = state
                new.append(topic)
        self._changed.clear()
        return new, gone


def receive_times(stamps: Sequence[Tuple[object, int]], since: int, now: int) -> List[int]:
    """When the samples of one take arrived, in ns. `stamps` is (publisher, time it was sent) for each. After a stall several samples
    of a publisher come at once: the newest gets `now`, the others are put back by the difference of their own times. The two clocks are never
    compared, and no time is before `since` (the take before), after `now`, or before an earlier sample of the same publisher."""
    newest: Dict[object, int] = {}
    for who, sent in stamps:
        newest[who] = max(newest.get(who, sent), sent)
    last: Dict[object, int] = {}
    out = []
    for who, sent in stamps:
        t = last[who] = max(last.get(who, since), min(now, now - (newest[who] - sent)))
        out.append(t)
    return out


# ==============================================================================
# From the reading thread to the asyncio loop
# ==============================================================================
class Handoff:
    """One queue for everything the reading thread says, so the order holds: a topic is listed before its data comes. The thread stops
    taking data while it is `full`; DDS then keeps the newest samples and no publisher is held back."""

    def __init__(self, loop: asyncio.AbstractEventLoop, handle: Callable, fault: Callable[[BaseException], None]):
        self.loop, self.handle, self.fault = loop, handle, fault
        self._queue: deque = deque()
        self._lock = threading.Lock()
        self._bytes = 0
        self._running = False           # _drain is on its way or at work

    @property
    def full(self) -> bool:
        return self._bytes >= HANDOFF_BYTES

    def put(self, size: int, *event):
        with self._lock:
            self._queue.append((size + RECORD_COST, event))
            self._bytes += size + RECORD_COST
            start, self._running = not self._running, True
        if start:
            self.loop.call_soon_threadsafe(self._drain)

    def _drain(self):
        end = time.perf_counter() + HANDOFF_SLICE_S
        try:
            while True:
                with self._lock:
                    if not self._queue:
                        self._running = False
                        return
                    size, event = self._queue.popleft()
                    self._bytes -= size
                self.handle(*event)
                if time.perf_counter() > end:
                    self.loop.call_soon(self._drain)
                    return
        except Exception as e:
            self.fault(e)


# ==============================================================================
# The native path
# ==============================================================================
@functools.lru_cache(maxsize=1024)
def placeholder(dds_type: str):
    """A class cyclonedds accepts for a reader of any type: only its name counts, because ROCO takes the raw bytes. It carries no type
    information: a publisher that sends its own (as Unitree's do) would compare the two and refuse the reader. Always the same class for a
    type: with more than 32 different ones of one name in a participant, Cyclone's table of types takes all the memory there is."""
    from cyclonedds.idl import make_idl_struct, types

    cls = make_idl_struct("RocoRaw", dds_type, {"x": types.uint8})
    cls.__idl__.populate()
    cls.__idl__.fill_type_data = lambda: None
    return cls


def take_publications(reader, dds_error=(), limit: int = 1000) -> Tuple[list, int]:
    """(what the built-in reader has, how many of them could not be read). One at a time: when a name is not UTF-8, the whole take fails, and
    everything taken with it is lost. A `dds_error` is about the reader and not about one name, so it is raised."""
    out, bad = [], 0
    for _ in range(limit):
        try:
            got = reader.take(N=1)
        except dds_error:
            raise
        except Exception:
            bad += 1
            continue
        if not got:
            break
        out += got
    return out, bad


class _Reader(NamedTuple):
    state: tuple            # (type, reliable, latched, mixed) it was made for
    keep: int
    topic: object           # the DDS entities
    readers: List[tuple]    # (reader, its condition, latched): one, or two when the publishers are mixed


class Source(threading.Thread):
    """Reads one domain on a thread of its own; NativeSource and RclpySource say how. It hands on, through `out`:
        ("channels", what set_channels takes, names that have gone)   ("data", topic, receive time in ns, bytes, sender, latched)
        ("closed", topic)                                             ("fault", exception), the last word when it breaks"""

    def __init__(self, listed: Callable[[str], bool], definitions: Definitions, out: Handoff):
        super().__init__(name="ros2-reader", daemon=True)
        self.out, self.definitions = out, definitions
        self.table = TopicTable(listed)
        self._readers: Dict[str, _Reader] = {}
        self._taken: Dict[str, int] = {}            # topic: time of the last take, in ns
        self._unused: Dict[str, float] = {}         # topic: when its reader is closed
        self._failed: Dict[str, tuple] = {}         # topic: the state no reader could be made for
        self._wanted: frozenset = frozenset()
        self._stop_now = False
        self._bad_names = 0

    # -- called from the loop -----------------------------------------------------------------------------------------------
    def want(self, topics: Iterable[str]):
        """The topics that a page shows. Only these are read."""
        self._wanted = frozenset(topics)
        self._ring()

    def stop(self):
        self._stop_now = True
        self._ring()
        self.join(3.0)

    # -- the thread ---------------------------------------------------------------------------------------------------------
    def run(self):
        try:
            while not self._stop_now:
                self._wait(self._pause())
                if self.out.full:
                    time.sleep(0.002)               # the loop is behind; the wait set would not wait
                else:
                    self._data()                    # before the topics: the last message of a publisher that has just gone
                self._topics()
                self._open_and_close()
        except Exception as e:
            if not self._stop_now:
                self.out.put(0, "fault", e)
        finally:
            self._leave()

    def _pause(self) -> float:
        return max(0.0, min([1.0] + [t - time.monotonic() for t in self._unused.values()]))

    def _report(self, bad: int):
        """What the last look at the publishers has changed. `bad` publishers had a name that cannot be listed."""
        if bad and not self._bad_names:
            print(f"{TAG} a publisher with a topic or type name that ROS does not allow is left out")
        self._bad_names += bad
        new, gone = self.table.changes()
        if new or gone:
            self.out.put(0, "channels", [self._channel(t) for t in new], gone)

    def _channel(self, topic: str) -> dict:
        state = self.table.topics[topic]
        type_ = ros_type(state.dds_type)
        text, error = self.definitions.get(type_)
        return {"topic": topic, "type": type_, "encoding": "cdr", "schemaEncoding": "ros2msg", "schema": text,
                **({"schemaError": error} if error else {}), "publishers": state.publishers,
                "qos": {"reliability": "reliable" if state.reliable else "best_effort",
                        "durability": "transient_local" if state.latched else "volatile"}}

    def _open_and_close(self):
        wanted, now = self._wanted, time.monotonic()
        for topic in list(self._readers):
            t = self.table.topics.get(topic)
            # gone, or its publishers offer something else now
            stale = t is None or self._readers[topic].state != (t.dds_type, t.reliable, t.latched, t.mixed)
            if topic in wanted:
                self._unused.pop(topic, None)
                if stale:
                    self._close(topic)
            elif stale or now >= self._unused.setdefault(topic, now + LINGER_S):
                self._close(topic)
                self.out.put(0, "closed", topic)    # it is not opened again below, so the hub must forget what it kept
        self._failed = {topic: state for topic, state in self._failed.items() if topic in wanted and topic in self.table.topics}
        for topic in wanted:
            t = self.table.topics.get(topic)
            state = (t.dds_type, t.reliable, t.latched, t.mixed) if t is not None else None
            if state is None or topic in self._readers or self._failed.get(topic) == state:
                continue
            try:
                self._readers[topic] = self._open(topic, state)
            except Exception as e:                  # one topic that cannot be read must not stop the others
                self._failed[topic] = state
                print(f"{TAG} cannot read {topic!r} ({ros_type(state[0])!r}): {'' if isinstance(e, Refused) else type(e).__name__ + ': '}{e}")

    @staticmethod
    def _keep(state: tuple) -> int:
        return KEEP_MANY if ros_type(state[0]) in MANY_SENDERS else KEEP_LATCHED if state[2] else KEEP_LAST


class NativeSource(Source):
    """With one DDS participant of its own."""

    def __init__(self, domain: int, listed: Callable[[str], bool], definitions: Definitions, env, out: Handoff):
        super().__init__(listed, definitions, out)
        read_only_guard()
        refuse_other_cyclone(loaded_cyclones())
        from cyclonedds._clayer import ddspy_take
        from cyclonedds.builtin import BuiltinDataReader, BuiltinTopicDcpsPublication
        from cyclonedds.core import DDSException, GuardCondition, InstanceState, ReadCondition, SampleState, ViewState, WaitSet
        from cyclonedds.domain import Domain, DomainParticipant

        self.rmw = env.get("RMW_IMPLEMENTATION") or FAST_RMWS[0]
        self._take, self._condition, self._dds_error = ddspy_take, ReadCondition, DDSException
        self._any = ViewState.Any | InstanceState.Any | SampleState.Any
        self._alive = InstanceState.Alive
        try:
            self._domain = (Domain(domain, LOOPBACK_CONFIG) if env.get("ROS_LOCALHOST_ONLY") == "1" and not env.get("CYCLONEDDS_URI")
                            else None)              # else Cyclone reads CYCLONEDDS_URI itself
            self._participant = DomainParticipant(domain)
        except DDSException:
            raise Refused(f"cannot join DDS domain {domain}. Cyclone's own message above says more. Usual reasons: CYCLONEDDS_URI names a "
                          "network interface this computer does not have, or more than about 9 programs run on the loopback interface "
                          "(raise MaxAutoParticipantIndex in CYCLONEDDS_URI).")
        self._publications = BuiltinDataReader(self._participant, BuiltinTopicDcpsPublication)
        self._wake = GuardCondition(self._participant)
        self._waitset = WaitSet(self._participant)
        self._waitset.attach(self._wake)
        self._discovery = ReadCondition(self._publications, self._any)
        self._waitset.attach(self._discovery)

    def _wait(self, seconds: float):
        self._waitset.wait(int(seconds * 1e9))
        self._wake.take()

    def _leave(self):
        self._participant.__del__()                 # with everything in it, so publishers hear at once that the readers are gone

    def _ring(self):
        with contextlib.suppress(self._dds_error):      # the thread has ended, and its DDS entities with it
            self._wake.set(True)

    def _data(self):
        for topic, r in self._readers.items():
            got = []
            for reader, _, latched in r.readers:
                samples = self._take(reader._ref, r.keep)
                if isinstance(samples, int):
                    raise RuntimeError(f"reading {topic!r} failed with DDS error {samples}")
                # the reader beside a latched one hears the latched publishers too: theirs would come twice
                got += [(data, info, latched) for data, info in samples
                        if info.valid_data and (len(r.readers) == 1 or latched or not self.table.is_latched(info.publication_handle))]
            now = time.time_ns()
            if got:
                times = receive_times([(i.publication_handle, i.source_timestamp) for _, i, _ in got], self._taken.get(topic, now), now)
                type_ = ros_type(r.state[0])
                for (data, info, latched), t in zip(got, times):
                    self.out.put(len(data), "data", topic, t, data, (info.publication_handle, first_name(type_, data)), latched)
            self._taken[topic] = now

    def _topics(self):
        samples, bad = take_publications(self._publications, self._dds_error)
        for s in samples:
            key = s.sample_info.instance_handle         # the samples of this publisher name it as their publication_handle
            topic = ros_topic(s.topic_name) if s.sample_info.valid_data else None
            if s.sample_info.instance_state != self._alive:
                self.table.gone(key)
            elif topic is not None and len(s.type_name) <= NAME_CHARS and s.type_name.isprintable():
                kinds = {type(policy).__name__ for policy in s.qos}
                self.table.seen(key, Publication(topic, s.type_name, "Reliability.Reliable" in kinds,
                                                       bool(kinds & LATCHED)))
            elif s.sample_info.valid_data and s.topic_name.startswith("rt/"):
                bad += 1
        self._report(bad)

    def _open(self, topic: str, state: tuple) -> _Reader:
        from cyclonedds.qos import Policy, Qos
        from cyclonedds.sub import DataReader
        from cyclonedds.topic import Topic

        dds_type, reliable, any_latched, mixed = state
        keep = self._keep(state)
        dds_topic = Topic(self._participant, "rt" + topic, placeholder(dds_type))
        readers = []
        for latched in (True, False) if mixed else (any_latched,):
            qos = Qos(Policy.Reliability.Reliable(0) if reliable else Policy.Reliability.BestEffort,
                      Policy.Durability.TransientLocal if latched else Policy.Durability.Volatile, Policy.History.KeepLast(keep))
            reader = DataReader(self._participant, dds_topic, qos=qos)
            readers.append((reader, self._condition(reader, self._any), latched))
        for _, condition, _ in readers:
            self._waitset.attach(condition)
        return _Reader(state, keep, dds_topic, readers)

    def _close(self, topic: str):
        r = self._readers.pop(topic)
        self._unused.pop(topic, None)
        self._taken.pop(topic, None)
        for reader, condition, _ in r.readers:              # now, not when Python gets to it: the name may come back with another type
            self._waitset.detach(condition)
            condition.__del__()
            reader.__del__()
        r.topic.__del__()


# ==============================================================================
# The rclpy path
# ==============================================================================
def import_rclpy(env):
    """ROS's own rclpy. Refused when this Python cannot load it, with the reason."""
    rmw = env.get("RMW_IMPLEMENTATION")
    if rmw and env.get("AMENT_PREFIX_PATH"):
        try:
            ctypes.CDLL(f"lib{os.path.basename(rmw)}.so")       # ROS loads it the same way, but ends the whole process when it fails
        except OSError as e:
            raise Refused(f"RMW_IMPLEMENTATION asks for {rmw}, and that cannot be loaded: {last_line(e)}. Install it, or unset the variable.")
    try:
        import rclpy
        from rclpy.impl.implementation_singleton import rclpy_implementation
        rclpy_implementation.Subscription           # loaded, and not only found
        return rclpy
    except (ImportError, AttributeError) as e:
        if not env.get("AMENT_PREFIX_PATH"):
            raise Refused("the rclpy path needs ROS 2. Source it (and your workspace) in this terminal and start ROCO again.")
        mine = f"{sys.version_info.major}.{sys.version_info.minor}"
        homes = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if os.path.isdir(os.path.join(p, "rclpy"))]
        other = next((m.group(1) for m in (re.search(r"python(3\.\d+)", p) for p in homes) if m), mine)
        if other != mine:
            raise Refused(f"this ROS 2 needs Python {other}, but ROCO runs with Python {mine}. Install it with that one: "
                          f"pipx install --python python{other} roco-telemetry")
        own = sys.prefix != sys.base_prefix and isinstance(e, ModuleNotFoundError)     # a venv, as pipx makes one, hides what apt installed
        raise Refused(f"ROS's rclpy cannot be loaded: {last_line(e)}" + (". ROS uses Python packages of the system, and ROCO's own environment hides "
                      "them. Install it with: pipx install --force --system-site-packages roco-telemetry" if own else ""))


def last_line(e: BaseException) -> str:
    return (str(e).strip().splitlines() or [type(e).__name__])[-1][:300]


def read_only_node(rclpy, name: str, context):
    """A node without publishers and services. Every rclpy node makes a publisher for /parameter_events, whatever its options say: this one
    gets a stub in its place, which sends nothing."""
    from rclpy.node import Node
    from rclpy.parameter import Parameter

    class ReadOnlyNode(Node):
        ready = False

        def create_publisher(self, *_args, **_kwargs):
            if self.ready:
                _forbidden()
            return types.SimpleNamespace(publish=lambda _msg: None)

        create_client = create_service = _forbidden

    # the type description service is newer than Humble, which ignores its parameter
    node = ReadOnlyNode(name, context=context, enable_rosout=False, start_parameter_services=False, use_global_arguments=False,
                        parameter_overrides=[Parameter("start_type_description_service", value=False)])
    node.ready = True
    return node


class _Mixed:
    """The messages of a topic with latched and other publishers. The volatile reader hears both kinds, and rclpy does not say who sent a
    message: one that the latched reader got, too, is known by its time and its bytes. Each waits HELD_S for that copy."""

    def __init__(self):
        self.copies: Dict[tuple, float] = {}        # what the latched reader got in the last second
        self.waiting: List[tuple] = []              # (since when, message, its times)

    def sort(self, volatile: list, latched: list, now: float) -> List[tuple]:
        """What goes on now, as (message, its times, latched)."""
        def key(data, info):
            return info["source_timestamp"], hash(data)
        while self.copies and now - next(iter(self.copies.values())) > 1.0:
            del self.copies[next(iter(self.copies))]
        self.copies.update((key(data, info), now) for data, info in latched)
        self.waiting = [w for w in self.waiting + [(now, data, info) for data, info in volatile] if key(*w[1:]) not in self.copies]
        ready = [w for w in self.waiting if now - w[0] >= HELD_S]
        self.waiting = self.waiting[len(ready):]
        return [(data, info, True) for data, info in latched] + [(data, info, False) for _, data, info in ready]


class RclpySource(Source):
    """With a node of ROS's own rclpy, and without its executor, which costs about four times as much for each message."""

    def __init__(self, domain: int, listed: Callable[[str], bool], definitions: Definitions, env, out: Handoff, any_cyclone: bool = False):
        super().__init__(listed, definitions, out)
        rclpy = import_rclpy(env)
        rclpy_read_only_guard()
        from rclpy.impl.implementation_singleton import rclpy_implementation

        self._impl = rclpy_implementation
        self._known: Dict[str, Dict[object, Publication]] = {}      # topic: its publishers at the last look
        self._said_no_list = False
        self._look: Optional[Iterator] = None                       # the look at the graph that is going on
        self._next_look = 0.0
        self._mixed: Dict[str, _Mixed] = {}
        self._set = None                                            # rclpy's wait set, made anew when the readers change
        try:
            self.rmw = rclpy.get_rmw_implementation_identifier()    # what is loaded, which need not be what was asked for
            if self.rmw == CYCLONE_RMW and not any_cyclone:
                version = ros_cyclone_version(env)[0]
                if not is_010(version):
                    raise Refused(f"ROS loads {CYCLONE_RMW} with Cyclone DDS {version or 'of an unknown version'}, not 0.10. Mixing versions on one "
                                  "network has crashed programs, so ROCO does not start. If no program there uses 0.10, start it with --path rclpy.")
            self._ros = rclpy.context.Context()
            # without the second argument each start leaves a log file in ~/.ros/log
            rclpy.init(args=["--ros-args", "--disable-external-lib-logs"], context=self._ros, domain_id=domain,
                       signal_handler_options=rclpy.signals.SignalHandlerOptions.NO)
            self._node = read_only_node(rclpy, f"roco_{secrets.token_hex(4)}", self._ros)
        except RuntimeError as e:
            twice = (" CYCLONEDDS_URI and ROS_LOCALHOST_ONLY=1 are both set, and Cyclone DDS does not start when both select the loopback "
                     "interface: unset one of them." if env.get("CYCLONEDDS_URI") and env.get("ROS_LOCALHOST_ONLY") == "1" else "")
            raise Refused(f"ROS cannot join domain {domain}: {last_line(e)}.{twice} The lines above may say more.")
        self._wake = self._node.create_guard_condition(lambda: None)

    def _ring(self):
        with contextlib.suppress(self._impl.InvalidHandle, self._impl.RCLError):    # the thread has ended, and its node with it
            self._wake.trigger()

    def _pause(self) -> float:
        if any(m.waiting for m in self._mixed.values()):
            return HELD_S
        return min(super()._pause(), max(0.0, self._next_look - time.monotonic()))

    def _wait(self, seconds: float):
        subs = [sub for r in self._readers.values() for sub, _, _ in r.readers]
        if self._set is None:
            self._set = self._impl.WaitSet(len(subs), 1, 0, 0, 0, 0, self._ros.handle)
        self._set.clear_entities()
        for sub in subs:
            self._set.add_subscription(sub.handle)
        self._set.add_guard_condition(self._wake.handle)
        self._set.wait(int(seconds * 1e9))

    def _leave(self):
        self._set = None
        self._node.destroy_node()
        self._ros.try_shutdown()

    @staticmethod
    def _drain(sub, most: int) -> List[tuple]:
        out = []
        while len(out) < most:
            got = sub.handle.take_message(sub.msg_type, True)
            if got is None:
                break
            out.append(got)
        return out

    def _data(self):
        for topic, r in list(self._readers.items()):
            try:
                if len(r.readers) == 1:
                    sub, _, latched = r.readers[0]
                    got = [(data, info, latched) for data, info in self._drain(sub, r.keep)]
                else:                               # the volatile one first: what it has, the latched one has, too
                    latched_sub, volatile_sub = (sub for sub, _, _ in r.readers)
                    volatile = self._drain(volatile_sub, r.keep)
                    got = self._mixed[topic].sort(volatile, self._drain(latched_sub, r.keep), time.monotonic())
            except RuntimeError as e:               # ROS's errors are all of this kind. One topic that cannot be read must not stop the others
                self._close(topic)
                self._failed[topic] = r.state
                self.out.put(0, "closed", topic)
                print(f"{TAG} stopped reading {topic!r} ({ros_type(r.state[0])!r}): {last_line(e)!r}")
                continue
            self._hand_on(topic, r, got)

    def _hand_on(self, topic: str, r: _Reader, got: List[tuple]):
        now = time.time_ns()
        if got:
            type_ = ros_type(r.state[0])
            names = [first_name(type_, data) for data, _, _ in got]
            # some RMWs say when a message came, by this computer's clock; the others only when it was sent
            times = receive_times([("rmw", i["received_timestamp"]) if i["received_timestamp"] > 0 else (name, i["source_timestamp"])
                                   for (_, i, _), name in zip(got, names)], self._taken.get(topic, now), now)
            for (data, _, latched), name, t in zip(got, names, times):
                self.out.put(len(data), "data", topic, t, data, name, latched)
        self._taken[topic] = now

    def _topics(self):
        """A look at the graph, once in POLL_S. With thousands of topics it is done in slices, so the data never waits long."""
        if self._look is None:
            if time.monotonic() < self._next_look:
                return
            self._look = self._look_around()
        end = time.perf_counter() + POLL_SLICE_S
        for _ in self._look:
            if time.perf_counter() > end:
                return
        self._look, self._next_look = None, time.monotonic() + POLL_S

    def _names(self) -> Tuple[Optional[Dict[str, List[str]]], int]:
        """(all topics with their types, how many names could not be read). None: ROS gives no list at all."""
        try:
            return dict(self._node.get_topic_names_and_types()), 0
        except (RuntimeError, ValueError):          # one name that is not UTF-8 spoils the whole list, so each program is asked by itself
            names: Dict[str, List[str]] = {}
            try:
                nodes = self._node.get_node_names_and_namespaces()
            except (RuntimeError, ValueError):      # the name of a program is not UTF-8 either: what is known already is still looked at
                if not self._said_no_list:
                    self._said_no_list = True
                    print(f"{TAG} ROS cannot list the topics now: a program on this network has a name that is not text. Topics that are not "
                          "listed yet appear only when that program has stopped")
                return None, 1
            for node, namespace in nodes:
                with contextlib.suppress(RuntimeError, ValueError):
                    for topic, types_ in self._node.get_publisher_names_and_types_by_node(node, namespace):
                        names.setdefault(topic, []).extend(types_)
            return names, 1

    def _look_around(self) -> Iterator[None]:
        names, bad = self._names()
        listed = names or {}
        for topic in sorted(listed.keys() | self._known.keys()):          # one that has gone has no publishers now
            if not is_ros_name(topic):
                bad += 1
                continue
            if not self.table.listed(topic):
                continue
            before = self._known.get(topic, {})
            try:
                found = [(bytes(i.endpoint_gid), i.topic_type, i.qos_profile.reliability.name == "RELIABLE",
                          i.qos_profile.durability.name == "TRANSIENT_LOCAL") for i in self._node.get_publishers_info_by_topic(topic)]
            except Exception:                       # one publisher whose type or program has a name that is not UTF-8 spoils the whole answer
                bad += 1
                if names is None or any(isinstance(key, bytes) for key in before):
                    continue                        # what is known of the topic, or was taken for it, stays
                # what they offer is not known, so it is read in the way that suits every publisher: best effort, latched and not
                found = [((topic, type_, latched), type_, False, latched) for type_ in listed.get(topic, ()) for latched in (True, False)]
            now = {}
            for key, type_, reliable, latched in found:
                if type_ and len(type_) <= NAME_CHARS and type_.isprintable():
                    now[key] = Publication(topic, type_, reliable, latched)
                else:
                    bad += 1
            self._known.pop(topic, None)
            for key, publication in now.items():
                if before.get(key) != publication:
                    self.table.seen(key, publication)
            for key in before.keys() - now.keys():
                self.table.gone(key)
            if now:
                self._known[topic] = now
            yield
        self._report(bad)

    def _open(self, topic: str, state: tuple) -> _Reader:
        type_, reliable, any_latched, mixed = state
        error = self.definitions.get(type_)[1]
        if error:                                   # the name comes from the network: only a message that is installed is imported
            raise Refused(error)
        from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy

        package, _, name = type_.split("/")
        msg_type = getattr(importlib.import_module(package + ".msg"), name)
        keep = self._keep(state)
        readers = []
        for latched in (True, False) if mixed else (any_latched,):
            qos = QoSProfile(depth=keep, reliability=ReliabilityPolicy.RELIABLE if reliable else ReliabilityPolicy.BEST_EFFORT,
                             durability=DurabilityPolicy.TRANSIENT_LOCAL if latched else DurabilityPolicy.VOLATILE)
            readers.append((self._node.create_subscription(msg_type, topic, lambda _msg: None, qos, raw=True), None, latched))
        self._set = None
        if mixed:
            self._mixed[topic] = _Mixed()
        return _Reader(state, keep, None, readers)

    def _close(self, topic: str):
        r = self._readers.pop(topic)
        t = self.table.topics.get(topic)
        if topic in self._mixed and t is not None and t.dds_type == r.state[0]:     # what still waited for its copy; not under another type
            self._hand_on(topic, r, [(data, info, False) for _, data, info in self._mixed[topic].waiting])
        for store in (self._unused, self._taken, self._mixed):
            store.pop(topic, None)
        self._set = None
        for sub, _, _ in r.readers:
            self._node.destroy_subscription(sub)


# ==============================================================================
# The bridge
# ==============================================================================
def build_hello(domain: int, path: str, rmw: str, env) -> dict:
    return {"type": "hello", "protocol": 2, "protocols": [2], "bridge": "roco_ros2", "readOnly": True, "source": "ros2", "domain": domain,
            "distro": env.get("ROS_DISTRO"), "rmw": rmw, "path": path,
            "session": {"id": secrets.token_hex(8), "startedAt": time.time()}}


async def serve(args, domain: int, path: str, env) -> int:
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    ids: Dict[str, int] = {}            # listed topics
    said = {"commands": False, "status": ""}
    broken: List[BaseException] = []

    def fault(e: BaseException):
        broken.append(e)
        task.cancel()

    def handle(kind: str, *event):
        if kind == "data":
            topic, t, data, sender, latched = event
            if topic in ids:
                hub.push(ids[topic], t, data, sender, latched)
        elif kind == "channels":
            channels, gone = event
            hub.drop_channels([ids.pop(topic) for topic in gone if topic in ids])
            for channel, cid in zip(channels, hub.set_channels(channels)):
                if cid is not None:             # None: too many topics
                    ids[channel["topic"]] = cid
            read_wanted()
        elif kind == "closed":
            if event[0] in ids:
                hub.reader_closed(ids[event[0]])
        else:
            fault(event[0])

    def read_wanted():
        shown = hub.wanted()
        topics = frozenset(topic for topic, cid in ids.items() if cid in shown) if shown else frozenset()
        if topics != said.get("topics"):
            said["topics"] = topics
            source.want(topics)

    def on_client_message(client, payload: bytes, is_text: bool):
        if hub.on_message(client, payload, is_text):
            read_wanted()
        elif not said["commands"]:
            said["commands"] = True
            print(f"{TAG} ignoring dashboard commands: this bridge is read-only")

    def on_client_gone(client):
        hub.client_gone(client)
        read_wanted()

    server = BuiltinWebSocketServer(args.host, args.port, lambda _payload: None, AccessPolicy(args.host, args.allow_origin, args.token),
                                    on_connect=lambda: [hello], on_client_message=on_client_message, on_client_gone=on_client_gone)
    hub = Hub(server, protocols=(2,), greet_all=True)
    given = domain, topic_filter(args.topics), Definitions(env), env, Handoff(loop, handle, fault)
    source = NativeSource(*given) if path == "native" else RclpySource(*given, any_cyclone=args.path == "rclpy")
    hello = json.dumps(build_hello(domain, path, source.rmw, env))
    try:
        await server.start()
    except OSError as e:
        print(f"{TAG} cannot listen on {args.host}:{args.port}: {e.strerror or e} (is another bridge running?)")
        return 2
    print(f"{TAG} dashboard: {dashboard_url(args.host, args.port, args.token, args.page_port)}")
    ctrl_c = stop_on_ctrl_c(loop, task)
    for sig in (signal.SIGTERM, signal.SIGHUP):     # leave the network properly then, too
        loop.add_signal_handler(sig, os.kill, os.getpid(), signal.SIGINT)
    stats = asyncio.ensure_future(hub.run_stats())
    source.start()
    try:
        while True:
            await asyncio.sleep(5.0)
            status = f"{len(ids)} topics, {len(said.get('topics', ()))} of them read, clients {len(server.clients)}"
            if status != said["status"]:
                said["status"] = status
                print(f"{TAG} {status}")
    except asyncio.CancelledError:
        if broken:
            print(f"{TAG} stopped by an error: {type(broken[0]).__name__}: {broken[0]}", file=sys.stderr)
            return 1
        if not ctrl_c["pressed"]:
            raise
        print(f"\n{TAG} stopped")
        return 0
    finally:
        stats.cancel()
        source.stop()
        await server.stop()


def parse(argv=None):
    ap = argparse.ArgumentParser(prog="roco_ros2", description="ROCO read-only ROS 2 bridge")
    ap.add_argument("--domain", type=int, default=None, help="DDS domain id (default: $ROS_DOMAIN_ID, else 0)")
    ap.add_argument("--topics", nargs="+", default=[], metavar="GLOB",
                    help="list only these topics, e.g. /tf '/camera/*'; a hidden topic must be named here (default: all)")
    ap.add_argument("--path", choices=["native", "rclpy"], default=None, help="how to read (default: native where it works)")
    ap.add_argument("--host", default="127.0.0.1", help="WebSocket bind host (loopback by default)")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--page-port", type=int, default=5173, help="port the page is served on, for the address printed at start")
    ap.add_argument("--allow-origin", action="append", default=[], metavar="ORIGIN")
    ap.add_argument("--token", default=os.environ.get("ROCO_BRIDGE_TOKEN"))
    ap.add_argument("--exit-with-stdin", action="store_true", help="stop when stdin closes (scripts/roco passes it)")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args(argv)
    if not args.self_test and args.host not in LOOPBACK_HOSTS and not args.token:
        ap.error(f"--host {args.host} is not loopback: pass --token SECRET (or set ROCO_BRIDGE_TOKEN)")
    return args


def main() -> int:
    for stream in (sys.stdout, sys.stderr):         # names come from the network: one that this terminal cannot show must not end ROCO
        stream.reconfigure(errors="backslashreplace")
    refused = unsupported_platform("roco ros2")
    if refused:
        print(refused, file=sys.stderr)
        return 2
    args = parse()
    if args.self_test:
        return 0 if run_self_test() else 1
    env = os.environ
    try:
        domain = domain_id(args.domain, env)
        path, why = choose_path(env, args.path, cyclonedds_python(), ros_cyclone_version(env))
        if args.exit_with_stdin:
            threading.Thread(target=_exit_when_stdin_closes, name="stdin-watch", daemon=True).start()
        print(f"{TAG} read-only on DDS domain {domain}, ROS {env.get('ROS_DISTRO') or 'not sourced'}, {path} path ({why})")
        if not env.get("AMENT_PREFIX_PATH"):
            print(f"{TAG} ROS 2 is not sourced in this terminal: topics are listed, but their messages cannot be shown")
        return asyncio.run(serve(args, domain, path, env))
    except Refused as e:
        print(f"{TAG} {e}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print(f"\n{TAG} stopped")
        return 0


# ==============================================================================
# Self-test: needs no ROS and joins no network
# ==============================================================================
def run_self_test() -> bool:
    import io
    import tempfile
    ok = True

    def check(cond, what):
        nonlocal ok
        print(f"  [{'✓' if cond else '✗'}] {what}")
        ok = ok and bool(cond)

    def refusal(fn) -> str:
        try:
            fn()
        except Refused as e:
            return str(e)
        return ""

    print("roco_ros2 self-test: names")
    check(ros_topic("rt/tf") == "/tf" and ros_topic("rt/ns/joint_states") == "/ns/joint_states", "rt/ is a ROS topic")
    odd = ["rq/add/_requestRequest", "DCPSTopic", "rt", "rt/", "rt//a", "rt/a b", "rt/a\n", "rt/\x1b[31m", "rt/caf\u00e9", "rt/" + "n" * 300]
    check([ros_topic(t) for t in odd] == [None] * len(odd), "a service, a name with control characters and one that is too long are not")
    check(ros_type("sensor_msgs::msg::dds_::Image_") == "sensor_msgs/msg/Image" and ros_type("a::action::dds_::F_FeedbackMessage_") == "a/action/F_FeedbackMessage"
          and ros_type("Other::Type") == "Other::Type", "type names")
    every, some = topic_filter([]), topic_filter(["tf*", "/cam/*"])
    check(every("/tf") and not every("/a/_action/status") and not every("/_x"), "without --topics: all but the hidden ones")
    check(some("/tf_static") and some("/cam/left/image") and not some("/imu") and not some("/cam/_hidden"), "--topics picks, the leading / may be left out")
    check(topic_filter(["/a/_action/*"])("/a/_action/status"), "a hidden topic is listed when a pattern names it")
    odd = ["/", "//a", "/9lives", "/many/0", "/a b", "/a\n", "tf", "", "/caf\u00e9", "/" + "n" * 300]
    check(is_ros_name("/tf") and is_ros_name("/ns/_x/joint_states2") and not any(is_ros_name(t) for t in odd), "names that rclpy raises for are known before it is asked")

    print("roco_ros2 self-test: definitions")
    with tempfile.TemporaryDirectory() as tmp:
        def write(prefix, pkg, name, text):
            folder = os.path.join(tmp, prefix, "share", pkg, "msg")
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, name), "w") as f:
                f.write(text)
        write("a", "one", "Top.msg", "# two/Not\nint32 LIMIT=3\nstring<=10[<=5] names\nHeader header\nInner[3] inner  # other/Not\ntwo/Leaf[<=2] leaf\n"
                                     "two/msg/Leaf again\nstring s \"x/Y z\"\n")
        write("a", "one", "Inner.msg", "float64 x\ntwo/Leaf leaf\n")
        write("a", "one", "Loop.msg", "Loop[] children\n")
        write("a", "one", "Lost.msg", "missing_msgs/Thing thing\n")
        write("a", "one", "Empty.msg", "")
        write("a", "one", "Only.idl", "module one {};")
        write("a", "one", "Huge.msg", "# x\n" * FILE_BYTES)
        write("a", "std_msgs", "Header.msg", "string frame_id\n")
        write("a", "two", "Leaf.msg", "bool ok\n")
        write("b", "two", "Leaf.msg", "bool shadowed\n")
        with open(os.path.join(tmp, "secret.msg"), "w") as f:
            f.write("bool secret\n")
        defs = Definitions({"AMENT_PREFIX_PATH": os.pathsep.join(os.path.join(tmp, p) for p in "ab")})
        text, error = defs.get("one/msg/Top")
        parts = text.split("\n" + "=" * 80 + "\n")
        check(not error and parts[0].startswith("# two/Not") and sorted(p.split("\n")[0] for p in parts[1:]) == ["MSG: one/Inner", "MSG: std_msgs/Header", "MSG: two/Leaf"],
              f"each type a message uses is joined once, comments and constants left alone ({[p.split(chr(10))[0] for p in parts[1:]]})")
        check("bool ok" in text and "shadowed" not in text, "the first package of a name counts")
        check(defs.get("one/msg/Loop") == ("Loop[] children\n", ""), "a type that uses itself does not hang")
        check(defs.get("one/msg/Empty")[0].startswith("#"), "a message without fields has a definition")
        check(defs.get("one/msg/Lost") == ("", "The package `missing_msgs` is not in this terminal's ROS setup. Source its workspace and start ROCO again."),
              "a missing package is named, also when only a part of the message is in it")
        check("no message `Gone`" in defs.get("one/msg/Gone")[1] and ".idl" in defs.get("one/msg/Only")[1] and "too long" in defs.get("one/msg/Huge")[1],
              "a missing message, one that is only .idl, and a huge file")
        bad = ["../msg/secret", "one/msg/../../../../secret", "/msg/x", "one/msg/", "", "one", "\u00e9/msg/X", "one/msg/Top\n"]
        check(all("not a ROS 2 message type" in defs.get(t)[1] for t in bad), "a type name cannot leave the package folders")
        check("services and actions" in defs.get("one/action/X_FeedbackMessage")[1], "an action's message is refused")
        check("not sourced" in Definitions({}).get("one/msg/Top")[1], "without ROS the reason is that it is not sourced")

        print("roco_ros2 self-test: which path")

        def lib(folder, *names, link=None, cmake=None):
            path = os.path.join(tmp, folder)
            os.makedirs(os.path.join(path, "cmake", "CycloneDDS"))
            for name in names:
                with open(os.path.join(path, name), "w"):
                    pass
            if link:
                os.symlink(link, os.path.join(path, "libddsc.so.0"))
            if cmake:
                with open(os.path.join(path, "cmake", "CycloneDDS", "CycloneDDSConfigVersion.cmake"), "w") as f:
                    f.write(f'# a comment\nset(PACKAGE_VERSION "{cmake}")\n')
            return path
        humble, plain = lib("humble", "libddsc.so.0.10.5", link="libddsc.so.0.10.5"), lib("plain", "libddsc.so")
        by_cmake, new = lib("by_cmake", "libddsc.so.0", cmake="0.10.4"), lib("new", "libddsc.so.11.0.1", cmake="0.10.5")
        empty = os.path.join(tmp, "a")

        def version(*folders):
            return ros_cyclone_version({"LD_LIBRARY_PATH": os.pathsep.join(folders)})
        check(version(empty, humble, new) == ("0.10.5", humble), "the version is in the library's file name, in the first folder that has one")
        check(version(by_cmake, new) == ("0.10.4", by_cmake) and version(new, humble) == ("11.0.1", new), "else in its CMake file")
        check(not refusal(lambda: refuse_other_cyclone([])) and not refusal(lambda: refuse_other_cyclone([humble, by_cmake]))
              and all("does not start" in refusal(lambda: refuse_other_cyclone([humble, f])) for f in (new, plain, empty, "?")),
              "a cyclonedds-python that was built here must have loaded 0.10.x, too")
        check(version(plain, humble) == (None, plain) and version(empty) == (None, None) and ros_cyclone_version({}) == (None, None), "not found is not a version")

        def path(env, wanted=None, have="0.10.2", cyclone=("0.10.5", "/x")):
            return choose_path(env, wanted, have, cyclone)[0]
        cyclone_env = {"RMW_IMPLEMENTATION": CYCLONE_RMW}
        check(path({}) == path(cyclone_env) == path({"RMW_IMPLEMENTATION": FAST_RMWS[0]}) == "native", "native with Cyclone, Fast DDS and nothing set")
        for env in ({"RMW_IMPLEMENTATION": "rmw_zenoh_cpp"}, {"ROS_DISCOVERY_SERVER": "x"}, {"FASTRTPS_DEFAULT_PROFILES_FILE": "x"},
                    {"FASTDDS_DEFAULT_PROFILES_FILE": "x"}, {"ROS_SECURITY_ENABLE": "true"}):
            check(path(env) == "rclpy" and path(env, "native") == "native", f"{list(env)[0]}: rclpy, unless --path native")
        check(path({}, have=None) == path({}, have="11.0.1") == path({}, have="unknown") == path({}, "rclpy") == "rclpy", "no cyclonedds-python 0.10.x: rclpy")
        check(all("not 0.10.x" in refusal(lambda: path({}, "native", have=v)) for v in ("11.0.1", "unknown")), "--path native never runs on another version")
        for what, found in (("11.x", ("11.0.1", "/x")), ("no number", (None, "/x")), ("no library", (None, None))):
            check(all("does not start" in refusal(lambda: path(cyclone_env, w, cyclone=found)) for w in (None, "native"))
                  and path(cyclone_env, "rclpy", cyclone=found) == "rclpy" and path({}, cyclone=found) == "native",
                  f"ROS's Cyclone with {what}: stops with a Cyclone RMW, unless --path rclpy")
    check(domain_id(None, {}) == 0 and domain_id(None, {"ROS_DOMAIN_ID": "50"}) == 50 and domain_id(7, {"ROS_DOMAIN_ID": "50"}) == 7, "domain: --domain, ROS_DOMAIN_ID, 0")
    check(all(refusal(lambda: domain_id(None, {"ROS_DOMAIN_ID": v})) for v in ("x", "-1", "233", "1 ")) and refusal(lambda: domain_id(-1, {})), "a domain that is none is refused")

    print("roco_ros2 self-test: topics")

    def pub(topic, type_="A", reliable=True, latched=False):
        return Publication(topic, type_, reliable, latched)
    table = TopicTable(every)
    table.seen(1, pub("/a", latched=True))
    table.seen(2, pub("/a", latched=True))
    table.seen(3, pub("/_hidden"))
    check(table.changes() == (["/a"], []) and table.topics == {"/a": TopicState("A", 2, True, True)}, "publishers are counted, hidden topics are not listed")
    table.seen(2, pub("/a", latched=True))
    check(table.changes() == ([], []), "the same news twice is no change")
    table.seen(4, pub("/a", reliable=False))
    check(table.changes()[0] and table.topics["/a"] == TopicState("A", 3, False, True, True), "one publisher that offers less: read best effort, and both the latched ones and the other")
    check(table.is_latched(1) and not table.is_latched(4) and not table.is_latched(99), "it knows which publisher is latched")
    table.gone(4)
    table.gone(99)
    check(table.changes()[0] and table.topics["/a"] == TopicState("A", 2, True, True), "and no longer when it has gone")
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        table.seen(5, pub("/a", "B\n", reliable=False))
        first = table.changes()
        table.gone(1)
        table.changes()
    check(first == ([], []) and table.topics["/a"] == TopicState("A", 1, True, True) and said.getvalue().count("two types") == 1 and "B\n" not in said.getvalue(),
          "a second type changes nothing, and is said once")
    table.gone(2)
    check(table.changes() == (["/a"], []) and table.topics["/a"].dds_type == "B\n", "it is shown once the first type has no publisher")
    table.gone(5)
    check(table.changes() == ([], ["/a"]) and not table.topics and not table._of and not table._publishers, "a topic goes with its last publisher, and nothing is kept")
    table.seen(6, pub("/b"))
    table.gone(6)
    check(table.changes() == ([], []), "a topic that came and went at once is not mentioned")

    check(receive_times([("p", 5)], 100, 900) == [900], "one sample: now")
    check(receive_times([("p", 5), ("q", 7000), ("p", 45), ("p", 105)], 100, 900) == [800, 900, 840, 900], "several: spread as they were sent, each publisher by its own clock")
    check(receive_times([("p", 0), ("p", 5000)], 100, 900) == [100, 900], "never before the last take")
    check(receive_times([("p", 50), ("p", 10), ("p", 40)], 100, 900) == [900, 900, 900], "a clock that goes back: the order stays")

    class Names:                        # the built-in reader, with a name that is not UTF-8 between good ones
        left = ["a", None, "b", "c"]

        def take(self, N):
            got, self.left = self.left[:N], self.left[N:]
            if None in got:
                raise Exception("Callfunc endpoint constructor errored.")
            return got
    check(take_publications(Names()) == (["a", "b", "c"], 1), "a name that is not UTF-8 costs no other topic")

    class Broken:
        def take(self, N):
            raise OSError("the reader is dead")
    try:
        said_so = bool(take_publications(Broken(), OSError)) and False
    except OSError:
        said_so = True
    check(said_so, "an error of the reader itself is not taken for a bad name")

    class Reading(NativeSource):        # what is opened and closed, without DDS
        def __init__(self):
            self.table, self.log, self.works = TopicTable(every), [], True
            self.out = self
            self._readers, self._unused, self._failed, self._wanted = {}, {}, {}, frozenset()

        def put(self, _size, *event):
            self.log.append(event)

        def _open(self, topic, state):
            self.log.append("opened" if self.works else "failed")
            if not self.works:
                raise OSError("no")
            return _Reader(state, 1, None, [])

        def _close(self, topic):
            del self._readers[topic]
            self._unused.pop(topic, None)

        def step(self, wanted, *publications):
            for key, p in publications:
                self.table.seen(key, p)
            self.table.changes()
            self._wanted, self.log = frozenset(wanted), []
            self._open_and_close()
            return self.log
    r = Reading()
    check(r.step(["/a"], (1, pub("/a", latched=True))) == ["opened"] and r.step(["/a"]) == [] and r.step([]) == [] and r.step(["/a"]) == [],
          "a reader stays when the topic is hidden for a moment")
    check(r.step(["/a"], (2, pub("/a"))) == ["opened"], "a shown topic whose publishers change gets new readers, and the hub keeps its latched samples")
    r.step([])
    check(r.step([], (3, pub("/a", reliable=False))) == [("closed", "/a")] and not r._readers, "when they change just after it was hidden, the hub is told that nobody reads it")
    r.works = False
    with contextlib.redirect_stdout(io.StringIO()):
        tries = [r.step(["/a"]), r.step(["/a"]), r.step([]), r.step(["/a"])]
    check(tries == [["failed"], [], [], ["failed"]], "a topic that could not be read is tried again when a page shows it anew, and not all the time")

    r = Reading()
    old, now = (types.SimpleNamespace(valid_data=True, publication_handle=1, source_timestamp=t) for t in (5, 10**6 + 5))
    r._readers["/a"], r._taken, r._take = _Reader(("A", True, False, False), 9, None, [(types.SimpleNamespace(_ref=0), None, False)]), {}, lambda _ref, _n: [(b"x", old), (b"y", now)]
    before = r._taken["/a"] = time.time_ns() - 10**9
    r._data()
    (_, _, first, *_), (_, _, second, *_) = r.log
    check(before < first == second - 10**6 and 0 <= time.time_ns() - second < 10**9, "receive times are by our clock, also when the publisher's says 1970")

    def listing(name, type_):
        return types.SimpleNamespace(topic_name=name, type_name=type_, qos=[], sample_info=types.SimpleNamespace(valid_data=True, instance_handle=name + type_, instance_state=16))
    r = Reading()
    r._publications, r._dds_error, r._alive, r._bad_names, r.definitions = Names(), (), 16, 0, Definitions({})
    r._publications.left = [listing("rt/a", "A"), listing("rt/b", "B\x1b[2J"), listing("rt/c", "C" * 300), listing("rt/d\n", "D"), listing("rq/e", "E")]
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        r._topics()
    check([c["topic"] for c in r.log[0][1]] == ["/a"] and r._bad_names == 3 and said.getvalue().count("\n") == 1 and "\x1b" not in said.getvalue(),
          "a topic or type name that ROS does not allow is not listed, and that is said once")

    print("roco_ros2 self-test: rclpy path")
    others = {name for c in (Source, NativeSource, RclpySource) for f in vars(c).values() if isinstance(f, types.FunctionType)
              for name in f.__code__.co_names if name.startswith("_")} & set(dir(threading.Thread()))
    check(others <= {"__init__", "__del__"}, f"no name of a source is one that Python's Thread uses itself ({sorted(others)})")     # Python 3.14 has _context

    def info(t):
        return {"source_timestamp": t, "received_timestamp": 0}
    m = _Mixed()
    check(m.sort([(b"a", info(1)), (b"b", info(2))], [(b"b", info(2))], 10.0) == [(b"b", info(2), True)], "two readers of one topic: what the latched one got is not sent twice")
    check(m.sort([], [], 10.0 + HELD_S / 2) == [] and m.waiting and m.sort([], [], 10.1 + HELD_S) == [(b"a", info(1), False)] and not m.waiting, "what only the other one got waits a moment, and goes on")
    check(m.sort([(b"c", info(3))], [], 11.0) == [] and m.sort([], [(b"c", info(3))], 11.0 + HELD_S / 2) == [(b"c", info(3), True)] and not m.waiting, "a copy that comes a little later is still one")
    check(m.sort([], [(b"d", info(4))], 12.0) == [(b"d", info(4), True)] and m.sort([(b"d", info(4))], [], 12.5) == [] and not m.waiting, "nor when the latched copy came first")
    check(m.sort([(b"a", info(9))], [(b"a", info(8))], 20.0) == [(b"a", info(8), True)] and len(m.waiting) == 1 and len(m.copies) == 1, "the same bytes sent twice are two messages, and nothing old is kept")

    def end(gid, type_="std_msgs/msg/String", reliable="RELIABLE", latched="VOLATILE"):
        return types.SimpleNamespace(endpoint_gid=[gid], topic_type=type_, qos_profile=types.SimpleNamespace(reliability=types.SimpleNamespace(name=reliable), durability=types.SimpleNamespace(name=latched)))

    class Graph:                        # a node that says what ROS would
        spoiled = nameless = False
        ends = {"/a": [end(1), end(2, latched="TRANSIENT_LOCAL")], "/b": [end(3)], "/many/0": [end(4)], "/_x": [end(5)], "/c": [end(6, "std\x1b/msg/A")], "/d": [end(8)]}

        def get_topic_names_and_types(self):
            if self.spoiled:
                raise RuntimeError("Could not allocate string object!")
            return [(t, ["std_msgs/msg/String"]) for t in self.ends]

        def get_node_names_and_namespaces(self):
            if self.nameless:
                raise RuntimeError("Could not allocate string object!")
            return [("good", "/"), ("bad", "/")]

        def get_publisher_names_and_types_by_node(self, node, _namespace):
            if node == "bad":
                raise RuntimeError("Could not allocate string object!")
            return [(t, ["std_msgs/msg/String"]) for t in self.ends]

        def get_publishers_info_by_topic(self, topic):
            assert is_ros_name(topic)
            if topic == "/d":
                raise RuntimeError("Could not allocate string object!")
            return self.ends.get(topic, [])

    class Looking(RclpySource):
        def __init__(self):
            Source.__init__(self, every, Definitions({}), self)
            self._node, self._known, self._look, self._next_look, self.log = Graph(), {}, None, 0.0, []
            self._said_no_list = False

        def put(self, _size, *event):
            self.log.append(event)

        def look(self):
            self._next_look, self.log = 0.0, []
            with contextlib.redirect_stdout(said):
                while self._next_look == 0.0:
                    self._topics()
            return [([c["topic"] for c in new], gone) for _, new, gone in self.log]
    r, said = Looking(), io.StringIO()
    check(r.look() == [(["/a", "/b", "/d"], [])] and r.table.topics["/a"] == TopicState("std_msgs/msg/String", 2, True, True, True), "the graph's topics are listed, without hidden ones and names ROS does not allow")
    check(r.table.topics["/d"] == TopicState("std_msgs/msg/String", 2, False, True, True), "a topic whose publishers ROS cannot describe, because one has a name that is not text, is read in the way that suits all")
    check(r.look() == [] and said.getvalue().count("left out") == 1, "a second look at the same graph says nothing")
    r._node.spoiled = True
    r._node.ends = {"/a": [end(2, latched="TRANSIENT_LOCAL")], "/new": [end(7)]}
    check(r.look() == [(["/a", "/new"], ["/b", "/d"])] and r.table.topics["/a"].publishers == 1, "one name that is not text spoils ROS's list: each program is asked by itself, and the news still come")
    r._node.ends["/d"] = [end(8)]
    check(r.look() == [(["/d"], [])], "one that ROS cannot describe is found that way, too")
    r._node.nameless = True
    r._node.ends = {"/a": [end(2), end(9)]}
    check(r.look() == [(["/a"], ["/new"])] and r.table.topics["/a"].publishers == 2 and "/d" in r.table.topics,
          "and when a program's name is not text either, the topics that are known are still looked at, and none is dropped")
    check(r.look() == [] and said.getvalue().count("cannot list the topics") == 1, "that ROS cannot list the topics is said, once")

    class Sub:                          # a reader of rclpy's, with what it has got
        msg_type = None

        def __init__(self, *got):
            self.got, self.handle = list(got), self

        def take_message(self, _type, _raw):
            asked.append(self)
            if self.got and self.got[0] is None:
                raise RuntimeError("take failed\x1b[2J")
            return self.got.pop(0) if self.got else None

    asked: list = []

    def holding(type_after="A"):
        """What is handed on when a mixed topic and one that cannot be read are closed, and what is left."""
        r = Looking()
        asked.clear()
        r._node = types.SimpleNamespace(destroy_subscription=lambda _sub: None)
        r._readers = {"/bad": _Reader(("A", True, False, False), 9, None, [(Sub(None), None, False)]),
                      "/two": _Reader(("A", True, True, True), 9, None, [(Sub(), None, True), (Sub((b"held", info(1))), None, False)])}
        r._mixed = {"/two": _Mixed()}
        r.table.topics["/two"] = TopicState(type_after, 1, True, False, False)
        with contextlib.redirect_stdout(said):
            r._data()
        first = [e[:2] for e in r.log], set(r._readers), dict(r._failed)
        latched, volatile = (sub for sub, _, _ in r._readers["/two"].readers)
        check(asked[-1] is latched and volatile in asked and asked.index(volatile) < asked.index(latched), "the volatile reader is emptied first, so the latched one has all that it has")
        check(r._pause() == HELD_S, "while a message waits for its copy, the thread sleeps no longer than that")
        r._close("/two")
        return first, [(e[1], e[3], e[5]) for e in r.log if e[0] == "data"]
    first, held = holding()
    check(first == ([("closed", "/bad")], {"/two"}, {"/bad": ("A", True, False, False)}) and "\x1b" not in said.getvalue(), "a topic whose messages ROS cannot hand over is closed, and the others go on")
    check(held == [("/two", b"held", False)] and holding("B")[1] == [], "what still waits when the readers change is handed on, but not when the topic has another type now")
    try:
        r._open("/x", ("antigravity/msg/X", True, False, False))
        asked = "opened"
    except Refused as e:
        asked = str(e)
    check("antigravity" not in sys.modules and asked != "opened", "a type name from the network never imports a Python module that is not an installed message")

    print("roco_ros2 self-test: handoff")

    async def handoff():
        got, faults, threads = [], [], []
        loop = asyncio.get_running_loop()
        done = asyncio.Event()

        def handle(n):
            got.append(n)
            if n == 4999:
                done.set()
            if n == "bad":
                raise ValueError
        out = Handoff(loop, handle, lambda e: (faults.append(e), done.set()))
        threads.append(threading.Thread(target=lambda: [out.put(10, i) for i in range(5000)]))
        threads[0].start()
        await asyncio.wait_for(done.wait(), 10)
        check(got == list(range(5000)) and out._bytes == 0, "everything arrives, in order")
        out.put(HANDOFF_BYTES, 1)
        full = out.full
        while out.full:
            await asyncio.sleep(0)
        check(full and got[-1] == 1, "it is full at its limit, and no longer when the loop has caught up")
        done.clear()
        out.put(0, "bad")
        await asyncio.wait_for(done.wait(), 10)
        check(len(faults) == 1, "an error in the hub is reported, not swallowed")
    asyncio.run(handoff())

    print("roco_ros2 self-test: command line")
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            parse(["--host", "0.0.0.0"]) if not os.environ.get("ROCO_BRIDGE_TOKEN") else sys.exit(2)
            code = None
        except SystemExit as e:
            code = e.code
    check(code == 2, "a host other than loopback needs a token")
    hello = build_hello(60, "native", FAST_RMWS[0], {"ROS_DISTRO": "humble"})
    check(hello["protocols"] == [2] and hello["readOnly"] is True and hello["source"] == "ros2" and hello["rmw"] == FAST_RMWS[0] and "iface" not in hello,
          "the hello says ROS 2, protocol 2 and read-only")

    if cyclonedds_python() is None:
        print("  [-] the guard needs cyclonedds-python: not tested")
    else:                               # in a process of its own: the guard cannot be taken back
        import subprocess
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import roco_ros2; roco_ros2.read_only_guard()\n"
                "from cyclonedds import pub\n"
                "n = 0\n"
                "for make in (lambda: pub.DataWriter(None, None), lambda: pub.Publisher(None), lambda: pub.DataWriter.__new__(pub.DataWriter)._create_writer(1, 1, None, None),\n"
                "             lambda: pub.Publisher.__new__(pub.Publisher)._create_publisher(1, None, None)):\n"
                "    try: make()\n"
                "    except RuntimeError as e: n += 'read-only' in str(e)\n"
                "print(n)")
        r = subprocess.run([sys.executable, "-c", code, os.path.dirname(os.path.abspath(__file__))], capture_output=True, text=True, timeout=60)
        check(r.stdout.strip() == "4", f"creating each kind of writer raises ({r.stdout.strip() or r.stderr.strip()[-200:]})")
    print("ALL TESTS PASSED" if ok else "SOME TESTS FAILED")
    return ok


if __name__ == "__main__":
    sys.exit(main())
