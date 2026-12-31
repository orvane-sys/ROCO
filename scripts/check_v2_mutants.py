#!/usr/bin/env python3
"""
Negative tests for roco_v2.py: breaks one rule of the hub (or of the server under it) at a time, in a temporary copy, and expects its self-test to notice. A mutant
that survives means a rule has no check behind it.

    python3 scripts/check_v2_mutants.py            (words of a name run only the mutants with them: ... mutants.py latched)
"""

import os
import resource
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
END = "# Self-test\n"                             # only the hub is broken, never its checks

MUTANTS = [
    # rates and senders
    ("no rate gate", "elif latched or self._gate(sub, sender, c, t).passes(t):", "elif True:"),
    ("the old rate rule: a full period since the last one", "if t < self.due - self.n * self.period:", "if t < self.due:"),
    ("the average is not kept", "self.due = max(self.due, t) + self.period", "self.due = t + self.period"),
    ("a gate that a clock set back closes for long", "if self.due - t > (self.n + 1.001) * self.period:", "if False:"),
    ("one gate for a topic", "        gate = sub.gates.get(sender)\n        if gate is None:", "        sender, n = 0, 1\n        gate = sub.gates.get(sender)\n        if gate is None:"),
    ("one gate for a publisher (the two frames)", "        gate = sub.gates.get(sender)\n        if gate is None:",
     "        sender = sender[0] if isinstance(sender, tuple) else sender\n        gate = sub.gates.get(sender)\n        if gate is None:"),
    ("100 gates that stay", "            if len(sub.gates) >= SENDERS and abs(t - sub.cleaned) > 0.1:\n                self._clean_gates(sub, t)\n            if len(sub.gates) >= SENDERS:",
     "            if len(sub.gates) >= 100:"),
    ("gates are never removed", "            del sub.gates[key]", "            pass"),
    ("no bound on the gates", "            if len(sub.gates) >= SENDERS:", "            if False:"),
    ("publishers that cannot be told apart share one rate", "n = max(1, c.publishers) if sender is None else 1", "n = 1"),
    ("a new type waits for the old one's rate", "                    sub.gates.clear() ", "                    pass "),
    ("first_name: the length is believed", "if not 1 <= n <= _NAME_BYTES + 1 or end > len(payload) or payload[end - 1] != 0:", "if end > len(payload):"),
    ("first_name: always little endian", 'struct.Struct("<I" if payload[1] else ">I")', 'struct.Struct("<I")'),
    # bytes
    ("one budget for all", "ByteBudget.share([s.budget for s in st.subs.values()], BYTES_PER_S, self.clock(), measured)",
     "[setattr(s, 'budget', next(iter(st.subs.values())).budget) for s in st.subs.values()]; [setattr(s.budget, 'rate', BYTES_PER_S) for s in st.subs.values()]"),
    ("fixed equal parts", "    rates, left = [0.0] * len(needs), cap\n", "    return [cap / len(needs)] * len(needs)\n    rates, left = [0.0] * len(needs), cap\n"),
    ("debt is not a need", "return max(steady, -self.tokens)", "return steady"),
    ("no byte budget", "return self.tokens > -1.0\n\n", "return True\n\n"),
    ("without parts", "end = min(at + PART_BYTES, len(rec.payload))", "end = len(rec.payload)"),
    ("a message over 16 MB is sent", "if len(payload) > RECORD_BYTES:", "if False:"),
    ("a wrong record length", "_RECORD_HEAD.pack(len(r.payload), r.sub.id, r.ns)", "_RECORD_HEAD.pack(len(r.payload) + 1, r.sub.id, r.ns)"),
    ("a wrong receive time in a part", '_PART_HEAD.pack(b"RCP2", rec.sub.id, rec.ns,', '_PART_HEAD.pack(b"RCP2", rec.sub.id, rec.ns // 1000,'),
    ("no bound on the large messages that wait", "(LATCHED_TOTAL if rec.latched else HELD_BYTES)", "(LATCHED_TOTAL if rec.latched else 1 << 60)"),
    ("a message in parts goes on after unsubscribe", "        if self._in_parts(st, sub):\n            st.sending = None", "        pass"),
    # what goes first
    ("all text first", "        elif st.gone_ids or st.to_list:", "        elif st.latest:\n            frame = self._latest(st, now, took)\n        elif st.gone_ids or st.to_list:"),
    ("only the newest aux is kept", "        if keep:\n            st.latest.pop(kind, None)             # older than this one\n            self._must(st, text)\n        else:", "        if True:"),
    ("an older aux after a newer one", "            st.latest.pop(kind, None)             # older than this one\n", ""),
    ("every aux is kept", "        if keep:\n            st.latest.pop(", "        if True:\n            st.latest.pop("),
    ("replacing during the 5 ms", "        if took >= SLOW_FRAME_S and now - st.batch[0].at > LAG_S:", "        if True:"),
    ("nothing old is left out on a slow link", "        if took >= SLOW_FRAME_S and now - st.batch[0].at > LAG_S:", "        if False:"),
    ("a large message overtakes the small ones before it", "[s for s in st.held if not s.batched and s.budget.open(now)]", "[s for s in st.held if s.budget.open(now)]"),
    ("a small message overtakes the large one before it", "and is_open and not len(sub.waiting) and not self._in_parts(st, sub) and", "and is_open and"),
    ("a replaced message loses its turn", "sub.waiting.put(rec, c.publishers)", "sub.waiting.put(rec, c.publishers, True)"),
    ("no bound on the batch", "if len(st.batch) > PENDING_RECORDS or st.batch_bytes > PENDING_BYTES:", "if False:"),
    ("no bound on the text", "if st.must_bytes > TEXT_BYTES:", "if False:"),
    ("the disconnect rule looks at the buffer size alone", "moved = (self.server.unsent(st.client), st.pulls)", "moved = (self.server.unsent(st.client), 0)"),
    ("a stuck client stays", "elif now - st.moved_at >= STUCK_S:", "elif False:"),
    # latched
    ("no latched store", "        if latched and len(payload) <= RECORD_BYTES:", "        if False:"),
    ("latched samples pass the rate gate", "elif latched or self._gate(", "elif self._gate("),
    ("every message on a latched topic counts as latched", "latched = c.transient and latched", "latched = c.transient"),
    ("latched samples are left out on a slow link", "if r.latched or n <= (", "if n <= ("),
    ("a latched topic keeps every size", "while c.latched.bytes > LATCHED_BYTES:", "while False:"),
    ("latched samples stay after the reader closed", "            c.latched.clear()\n            c.marks.clear()", "            c.marks.clear()"),
    # topics
    ("subscriptions are forgotten when a topic goes", "            self.reader_closed(cid)\n", "            self.reader_closed(cid)\n            [self._unsubscribe(s, [b.id]) for s, b in list(self._subs.get(c.topic, ()))]\n"),
    ("a topic that comes back gets a new id", "if c is None or c.type != type_:", "if c is None or c.type != type_ or not c.live:"),
    ("a new type keeps the id", "if c is None or c.type != type_:", "if c is None:"),
    ("old messages after a new type", "                    self._purge(st, sub)          # what still waits has the old type's bytes\n", ""),
    ("a late subscribe to the old id fails", "            self._topic_of[c.id] = topic ", "            self._topic_of = OrderedDict((i, t) for i, t in self._topic_of.items() if t != topic)\n            self._topic_of[c.id] = topic "),
    ("the topic list in one message", "if texts and size + len(text) > PART_BYTES:", "if False:"),
    ("a definition that is too long is listed", 'if len(info.get("schema") or "") > SCHEMA_CHARS:', "if False:"),
    ("no bound on the topics", "if self._live >= CHANNELS:", "if False:"),
    ("topics that are gone fill the memory", "                del self.topics[topic]\n", "                pass\n"),
    ("latched samples fill the batch without a bound", " and not (rec.latched and self._full(st)):\n            sub.budget", ":\n            sub.budget"),
    ("a full batch leaves out latched ones", "if not r.latched and (len(st.batch) - i", "if (len(st.batch) - i"),
    ("latched samples share the bound of the others", "(LATCHED_TOTAL if rec.latched else HELD_BYTES)", "HELD_BYTES"),
    ("no bound on the latched samples that wait", "(LATCHED_TOTAL if rec.latched else HELD_BYTES)", "(1 << 60 if rec.latched else HELD_BYTES)"),
    # clients
    ("a dropped client leaves a subscription behind", "            if self.clients.get(st.client) is not st:\n                return  ", "            if False:\n                return  "),
    ("the same topic twice", "elif any(s.topic == topic for s in st.subs.values()):", "elif False:"),
    ("a wake-up is lost while the next message is looked for", "                    c.wake.clear()   # before pull(), which may itself ask to be called again\n                    data = c.pull() if c.pull is not None else None\n                    if data is None:\n",
     "                    data = c.pull() if c.pull is not None else None\n                    if data is None:\n                        c.wake.clear()\n", "roco_common.py"),
    ("NaN is accepted", ", parse_constant=lambda _: _bad())", ")"),
    ("a topic that comes back has no id", "            self._topic_of[c.id] = topic          # also", "                self._topic_of[c.id] = topic          # also"),
    ("a topic that is not latched any more keeps its samples", "            if not c.transient:\n                c.latched.clear() ", "            if False:\n                c.latched.clear() "),
    ("a dropped client is still read", "                        if writer not in self.clients:\n                            break ", "                        if False:\n                            break ", "roco_common.py"),
    ("deep nesting ends the connection", "except (ValueError, RecursionError):", "except ValueError:"),
    ("a boolean is an id", "return isinstance(v, int) and not isinstance(v, bool)", "return isinstance(v, int)"),
    ("subscription id 0 is accepted", 'and e["id"] > 0 and', "and"),
    ("the same subscription twice", "elif sid in st.subs:", "elif False:"),
    ("no bound on the subscriptions", "elif len(st.subs) >= SUBSCRIPTIONS:", "elif False:"),
    ("no bound on the sum of maxHz", "elif sum(s.max_hz for s in st.subs.values()) + hz > MESSAGES_PER_S:", "elif False:"),
    ("a type that is not known is ignored", 'self.error(client, "unknown_type",', 'str.format("",'),
    ("a client that goes leaves its subscriptions", "        for sub in st.subs.values():\n            self._forget(sub)\n", ""),
    ("no G1 frame after the welcome", "if self._g1 is not None:                  # a paused", "if False:                  # a paused"),
    ("stats only for clients that speak v2, on a bridge with topics only", "        if self.greet_all:", "        if False:"),
]


UNBROKEN = "nothing is broken"


def read(name="roco_v2.py"):
    """The code of a file, and its self-test, which stays as it is."""
    with open(os.path.join(HERE, name), encoding="utf-8") as f:
        source = f.read()
    at = source.index(END) if name == "roco_v2.py" else len(source)
    return source[:at], source[at:]


def try_mutant(mutant) -> bool:
    what, old, new, *file = mutant
    broken = file[0] if file else "roco_v2.py"
    code, tests = read(broken)
    compile(code.replace(old, new) + tests, what, "exec")   # a mutant that is no Python proves nothing
    with tempfile.TemporaryDirectory(prefix="roco-v2-mutant-") as tmp:
        path = os.path.join(tmp, "roco_v2.py")
        for name in ("roco_v2.py", "roco_common.py"):
            shutil.copy(os.path.join(HERE, name), tmp)
        with open(os.path.join(tmp, broken), "w", encoding="utf-8") as f:
            f.write(code.replace(old, new) + tests)
        try:
            # made-up time only: it answers the same on every machine
            done = subprocess.run([sys.executable, "-B", path, "--self-test", "--no-sockets", "--stop"], capture_output=True, text=True, timeout=240,
                                  env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        except subprocess.TimeoutExpired:
            print(f"caught (no end): {what}")
            return True
    if what is UNBROKEN:
        return done.returncode == 0
    if done.returncode == 0:
        print(f"SURVIVED: {what}")
        return False
    by = [line.split("[✗]")[1].strip() for line in done.stdout.splitlines() if "[✗]" in line]
    print(f"caught: {what}\n    by: {by[0] if by else 'a crash, ' + (done.stderr.strip().splitlines() or ['?'])[-1]}")
    return True


if __name__ == "__main__":
    asked = sys.argv[1:]
    chosen = [m for m in MUTANTS if not asked or any(a in m[0] for a in asked)]
    outdated = [m[0] for m in MUTANTS if read(*m[3:])[0].count(m[1]) != 1]   # all of them, also in a run of a few
    if outdated:
        sys.exit("These mutants do not apply any more: " + "; ".join(outdated))
    resource.setrlimit(resource.RLIMIT_AS, (3 << 30, resource.getrlimit(resource.RLIMIT_AS)[1]))   # for the runs, too: some mutants remove a bound on memory
    if not try_mutant((UNBROKEN, "class Hub:", "class Hub:")):
        sys.exit("The self-test fails without a mutant, so a run with one says nothing.")
    cores = os.cpu_count() or 1
    with ThreadPoolExecutor(cores if cores <= 4 else cores // 2) as pool:   # GitHub's machine has 4; leave room on a desktop
        caught = sum(pool.map(try_mutant, chosen))
    print(f"roco_v2 mutants: {caught} of {len(chosen)} caught")
    sys.exit(0 if chosen and caught == len(chosen) else 1)
