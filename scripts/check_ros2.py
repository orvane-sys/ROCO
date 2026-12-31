#!/usr/bin/env python3
"""
Checks `roco ros2` against real ROS 2 programs. It needs a ROS 2 install in /opt/ros and cyclonedds-python, and is not in the wheel.

    python3 scripts/check_ros2.py [native] [defs] [guard] [qos] [bursts] [pages]        all of them by default, about a minute

Everything stays on the loopback interface, on DDS domains 60 to 68 (--domain moves them; below 50 is refused). The parts run side by side, each
in a process group of its own that is ended after PART_S seconds, so a fault prints FAIL and never hangs.

    native   both RMWs: the topic list against `ros2 topic list`, bytes against a raw ROS subscriber, readers only for shown topics, slow pages,
             a publisher that stops, dies and comes back
    defs     every installed message has a definition, a missing package is named, and a ROS with another Cyclone DDS is refused
    guard    no writer can be created, and the check notices one when the guard is taken away
    qos      publishers that offer different things, a publisher that sends type information, a topic that changes its type
    bursts   30 frames sent at once, 300 static publishers and one that is not latched beside them, a reading thread that fails
    pages    64 topics of one type, pages that just close, --token and --topics
"""
import argparse
import contextlib
import glob
import hashlib
import http.client
import json
import math
import os
import re
import resource
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
from collections import defaultdict
from typing import Callable, Dict, List

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import roco_ros2  # noqa: E402
from regress import Ws, batch_records, free_port  # noqa: E402
from roco_v2 import first_name  # noqa: E402

BRIDGE = os.path.join(HERE, "roco_ros2.py")
PUB = os.path.join(os.path.dirname(HERE), "tools", "ros2-test-pub", "pub.py")
PARTS = {"native": ("native cyclone", "native fast"), "defs": ("defs",), "guard": ("guard",), "qos": ("qos cyclone", "qos fast"),
         "bursts": ("bursts cyclone", "bursts fast"), "pages": ("pages",)}
RMW = {"cyclone": "rmw_cyclonedds_cpp", "fast": "rmw_fastrtps_cpp"}
PART_S = 170.0
GONE_S = 30.0               # a killed publisher is seen to be gone after its DDS lease: about 10 s with Cyclone, 20 s with Fast DDS
TF, JOINTS = "tf2_msgs/msg/TFMessage", "sensor_msgs/msg/JointState"


# ==============================================================================
# Tools
# ==============================================================================
def ros_env(domain: int, rmw: str, folder: str) -> dict:
    """The environment of a new terminal in which ROS was sourced: nothing of the caller's own ROS or DDS settings."""
    distros = sorted(glob.glob("/opt/ros/*/setup.bash"))
    if not distros:
        raise SystemExit("check_ros2: there is no ROS 2 in /opt/ros")
    clean = {k: v for k, v in os.environ.items() if k in ("HOME", "USER", "LANG", "TMPDIR")}
    clean["PATH"] = "/usr/local/bin:/usr/bin:/bin"
    out = subprocess.run(["bash", "-c", 'source "$0" && env -0', distros[0]], env=clean, capture_output=True, check=True, timeout=60).stdout
    env = dict(item.split("=", 1) for item in out.decode().split("\0") if "=" in item)
    env.update(ROS_DOMAIN_ID=str(domain), ROS_LOCALHOST_ONLY="1", RMW_IMPLEMENTATION=rmw, ROS_LOG_DIR=folder, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1")
    return env


class Part:
    """What one part shares: its domain, temporary folder, environment, programs and results."""

    def __init__(self, domain: int, rmw: str, folder: str):
        self.domain, self.folder = domain, folder
        self.env = ros_env(domain, rmw, folder)
        self.failed = 0
        self.programs: List[subprocess.Popen] = []

    def check(self, cond, what: str) -> bool:
        print(f"{'PASS' if cond else 'FAIL'}  {what}", flush=True)
        self.failed += not cond
        return bool(cond)

    def start(self, name: str, *argv: str, env=None) -> subprocess.Popen:
        """In this part's process group, so nothing outlives it. Output goes to <name>.log."""
        with open(self.log(name), "ab") as log:
            p = subprocess.Popen(argv, env=env or self.env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        self.programs.append(p)
        return p

    def publisher(self, name: str, *args: str) -> subprocess.Popen:
        return self.start(name, sys.executable, PUB, "--name", name, "--seconds", str(PART_S), *args)

    def bridge(self, *args: str, env=None, program=(BRIDGE,), name="bridge"):
        port = free_port()
        p = self.start(name, sys.executable, *program, "--port", str(port), *args, env=env)
        if not until(lambda: "dashboard:" in self.text(name) or p.poll() is not None, 20) or p.poll() is not None:
            raise RuntimeError("the bridge did not start:\n" + self.text(name))
        return p, port

    def log(self, name: str) -> str:
        return os.path.join(self.folder, name + ".log")

    def text(self, name: str) -> str:
        with open(self.log(name), errors="replace") as f:
            return f.read()

    def stop(self, p: subprocess.Popen, sig=signal.SIGINT) -> int:
        if p.poll() is None:
            p.send_signal(sig)
        try:
            return p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(10)
            return -999

    def finish(self):
        for p in reversed(self.programs):
            self.stop(p)


def until(cond: Callable[[], object], seconds: float) -> bool:
    end = time.monotonic() + seconds
    while not cond():
        if time.monotonic() > end:
            return False
        time.sleep(0.02)
    return True


class Observer:
    """Who publishes and who reads on a domain, seen by a participant that is not ROCO's. It has no writer and no reader of its own."""

    def __init__(self, domain: int):
        from cyclonedds.builtin import BuiltinDataReader, BuiltinTopicDcpsParticipant, BuiltinTopicDcpsPublication, BuiltinTopicDcpsSubscription
        from cyclonedds.domain import Domain, DomainParticipant
        self._domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
        self._participant = DomainParticipant(domain)
        self._readers = [BuiltinDataReader(self._participant, t) for t in (BuiltinTopicDcpsPublication, BuiltinTopicDcpsSubscription, BuiltinTopicDcpsParticipant)]
        self._seen: List[dict] = [{}, {}, {}]
        self._ever: List[set] = [set(), set(), set()]           # also those that have gone again

    def _now(self, which: int) -> list:
        for s in roco_ros2.take_publications(self._readers[which])[0]:
            self._ever[which].add(s.key)
            if s.sample_info.valid_data and s.sample_info.instance_state == 16:        # alive
                self._seen[which][s.key] = s
            else:
                self._seen[which].pop(s.key, None)
        return list(self._seen[which].values())

    def writers(self) -> list:
        return self._now(0)

    def readers(self, topic: str = None) -> list:
        return [s for s in self._now(1) if topic is None or s.topic_name == "rt" + topic]

    def participants(self) -> int:
        return len(self._now(2))

    def joined(self) -> int:
        """All that ever joined."""
        self._now(2)
        return len(self._ever[2])


class SlowSocket:
    """A connection that takes only `rate` bytes a second."""

    def __init__(self, s, rate: float):
        self.s, self.rate = s, rate
        self.settimeout, self.sendall, self.shutdown, self.close = s.settimeout, s.sendall, s.shutdown, s.close

    def recv(self, n: int) -> bytes:
        data = self.s.recv(min(n, 8192))
        time.sleep(len(data) / self.rate)
        return data


class Page(threading.Thread):
    """A page: it reads on a thread of its own, and keeps everything it got."""

    def __init__(self, port: int, rcvbuf: int = None, rate: float = None, token: str = ""):
        super().__init__(daemon=True)
        self.ws = Ws(port, rcvbuf=rcvbuf, life=math.inf, token=token)
        if rate:
            self.ws.s = SlowSocket(self.ws.s, rate)
        self.hello = json.loads(self.ws.frame()[1])
        self.channels: Dict[str, dict] = {}
        self.gone: List[int] = []
        self.got: Dict[int, list] = defaultdict(list)       # subscription: (receive time, bytes)
        self.stats: Dict[int, dict] = {}                    # subscription: the bridge's own count, once a second
        self.errors: List[str] = []
        self.said = 0                                       # messages this page sent
        self._parts: Dict[int, bytearray] = {}
        self.say({"type": "hello", "protocol": 2})
        self.start()

    def say(self, msg: dict):
        self.said += 1
        self.ws.send(msg)

    def run(self):
        try:
            while True:
                op, p = self.ws.frame(60.0)
                self._text(json.loads(p)) if op == 1 else self._binary(p)
        except (ConnectionError, OSError):
            pass                                            # closed
        except Exception as e:
            self.errors.append(f"{type(e).__name__}: {e}")

    def _text(self, m: dict):
        if m["type"] == "advertise":
            self.channels.update({c["topic"]: c for c in m["channels"]})
        elif m["type"] == "unadvertise":
            self.gone += m["ids"]
            self.channels = {t: c for t, c in self.channels.items() if c["id"] not in m["ids"]}
        elif m["type"] == "stats":
            self.stats = {s["id"]: s for s in m["subscriptions"]}
        elif m["type"] == "error":
            self.errors.append(m["message"])

    def _binary(self, p: bytes):
        if p[:4] == b"RCB2":
            for sid, ns, payload in batch_records(p):
                self.got[sid].append((ns, payload))
            return
        sid, ns, size, at = struct.unpack_from("<IQII", p, 4)
        whole = self._parts.setdefault(sid, bytearray())
        if at == 0:
            whole.clear()
        if len(whole) != at:
            self.errors.append(f"a part at {at}, expected {len(whole)}")
        whole += p[24:]
        if len(whole) == size:
            self.got[sid].append((ns, bytes(whole)))

    def show(self, sid: int, topic: str, hz: float = 50.0):
        self.say({"type": "subscribe", "subscriptions": [{"id": sid, "channel": self.channels[topic]["id"], "maxHz": hz}]})

    def hide(self, sid: int):
        self.say({"type": "unsubscribe", "ids": [sid]})

    def frames(self, sid: int, since: int = 0) -> set:
        """The first child frame of each /tf message from number `since` on."""
        return {first_name(TF, p) for _, p in self.got[sid][since:]}

    def close(self):
        with contextlib.suppress(OSError):
            self.ws.s.shutdown(2)
        self.join(5)
        self.ws.close()


def reference_main(out: str, topics: List[str]) -> None:
    """A raw ROS subscriber (TOPIC=TYPE=latched|volatile), the reference for the bytes: rclpy leaves chance values in the padding, so the
    same message serialised twice can differ."""
    import importlib
    import rclpy
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    rclpy.init()
    node = rclpy.create_node("reference", enable_rosout=False, start_parameter_services=False)
    with open(out, "w") as f:
        for item in topics:
            topic, type_, durability = item.split("=")
            pkg, _, name = type_.split("/")
            qos = QoSProfile(depth=1000, reliability=ReliabilityPolicy.RELIABLE,
                             durability=DurabilityPolicy.TRANSIENT_LOCAL if durability == "latched" else DurabilityPolicy.VOLATILE)

            def note(raw, topic=topic, type_=type_):
                print(topic, hashlib.sha256(raw).hexdigest(), (first_name(type_, raw) or b"-").decode(), file=f, flush=True)
            node.create_subscription(getattr(importlib.import_module(pkg + ".msg"), name), topic, note, qos, raw=True)
        with contextlib.suppress(KeyboardInterrupt):
            rclpy.spin(node)


def joint_number(p: bytes) -> float:
    """position[0] of a JointState from pub.py: the number of the message."""
    at = 12                                                 # after the stamp: frame_id, the number of names, the names
    for _ in range(2):
        at += 4 + struct.unpack_from("<I", p, at)[0]
        at += -at & 3
        if _ == 0:
            count = struct.unpack_from("<I", p, at)[0]
            at += 4
    for _ in range(count - 1):
        at += 4 + struct.unpack_from("<I", p, at)[0]
        at += -at & 3
    at += 4                                                 # the number of positions
    return struct.unpack_from("<d", p, at + (4 - at) % 8)[0]


# ==============================================================================
# native
# ==============================================================================
def ros2_topics(part: Part) -> Dict[str, tuple]:
    """topic: (type, publishers), as ROS itself lists them. No daemon, because that would go on running."""
    r = subprocess.run(["ros2", "topic", "list", "-t", "-v", "--no-daemon", "--spin-time", "3"], env=part.env, capture_output=True, text=True, timeout=40)
    published = r.stdout.split("Subscribed topics:")[0]
    return {m[0]: (m[1], int(m[2])) for m in re.findall(r"^ \* (\S+) \[(\S+)\] (\d+) publishers?$", published, re.M)}


def native(part: Part):
    see = Observer(part.domain)
    # 1000 kept: what a busy computer lets a publisher forget is not what is checked here
    robot = ("--depth", "1000", "--frames", "odom:base_link,base_link:lidar", "--static-publishers", "12", "--image", "320x240", "--image-rate", "5",
             "--topics", "joint_states,tf,tf_static,robot_description,imu,image_raw,points")
    static = {f"static_{i}".encode() for i in range(12)}
    a = part.publisher("robot", *robot)
    part.publisher("other", "--topics", "tf", "--frames", "map:odom", "--depth", "1000")
    talker = part.start("talker", *glob.glob("/opt/ros/*/lib/demo_nodes_cpp/talker")[:1])
    bridge, port = part.bridge()
    page = Page(port)
    part.check(page.hello["protocols"] == [2] and page.hello["source"] == "ros2" and page.hello["path"] == "native" and page.hello["domain"] == part.domain
               and page.hello["readOnly"] is True, "the hello says ROS 2, native path, read-only")
    mine = ("/joint_states", "/tf", "/tf_static", "/robot_description", "/imu", "/image_raw", "/points")
    everything = (*mine, "/chatter")
    until(lambda: all(t in page.channels for t in everything) and page.channels["/tf"]["publishers"] == 2 and page.channels["/tf_static"]["publishers"] == 12, 30)

    wrong: object = "ros2 topic list gave nothing"
    for _ in range(3):              # `ros2 topic list` itself may miss one that it has not discovered yet
        ros = ros2_topics(part)
        # the listing node publishes on these two itself, so their number of publishers is its own business
        own = ("/parameter_events", "/rosout")
        listed = {t: (c["type"], c["publishers"]) for t, c in page.channels.items()}
        wrong = {t: (v, listed.get(t)) for t, v in ros.items() if (listed.get(t) != v if t not in own else t in listed and listed[t][0] != v[0])}
        if ros and not wrong and set(everything) <= set(ros):
            break
    part.check(not wrong and set(everything) <= set(ros), f"every topic of `ros2 topic list` is listed with its type and publishers ({len(ros)} topics; {wrong or 'all equal'})")
    part.check(all(c["schema"] and not c.get("schemaError") for c in page.channels.values()), "each has its definition")

    part.check(not [r.topic_name for t in everything for r in see.readers(t)], "nobody reads them while no page shows them")
    page.show(1, "/joint_states", 1000)
    part.check(until(lambda: see.readers("/joint_states") and page.got[1], 10), "a topic that a page shows has a reader, and its data comes")
    roco = see.readers("/joint_states")[0].participant_key
    part.check([r.topic_name for r in see.readers() if r.participant_key == roco] == ["rt/joint_states"], "ROCO reads that topic and no other")
    part.check(until(lambda: len(see.writers()) >= 20, 10) and not [w.topic_name for w in see.writers() if w.participant_key == roco],
               f"ROCO has 0 publishers and 0 services ({len(see.writers())} writers of others)")
    page.hide(1)
    part.check(until(lambda: not see.readers("/joint_states"), 10), "the reader is closed when no page shows the topic any more")

    # the same bytes as ROS's own reader got. /imu is best effort, so the reference itself may miss one: its counter is read instead
    compared = {"/joint_states": 2, "/tf": 3, "/tf_static": 4, "/robot_description": 5, "/image_raw": 6, "/points": 7}
    ref = os.path.join(part.folder, "ref.txt")
    part.start("reference", sys.executable, os.path.abspath(__file__), "--reference", ref,
               *(f"{t}={page.channels[t]['type']}={'latched' if t in ('/tf_static', '/robot_description') else 'volatile'}" for t in compared))

    def reference() -> Dict[str, List[tuple]]:
        """topic: (SHA-256, first name) of each message"""
        out = defaultdict(list)
        if os.path.exists(ref):
            with open(ref) as f:
                for line in f.read().split("\n")[:-1]:      # the last one may be half written
                    out[line.split()[0]].append(tuple(line.split()[1:]))
        return out
    part.check(until(lambda: set(reference()) == set(compared) and {n for _, n in reference()["/tf"]} == {"odom", "base_link", "lidar"}
                     and len(reference()["/tf_static"]) == 12, 20), "the reference reader gets every topic from every publisher")
    start = time.time_ns()
    for topic, sid in compared.items():
        page.show(sid, topic, 500)
    page.show(8, "/imu", 500)
    part.check(until(lambda: len(page.got[2]) >= 150 and len(page.got[3]) >= 450 and len(page.got[4]) >= 12 and page.got[5] and len(page.got[6]) >= 8
                     and len(page.got[7]) >= 8 and len(page.got[8]) >= 500, 25), f"data of all seven topics ({[len(page.got[i]) for i in range(2, 9)]})")
    part.check(until(lambda: {"rt" + t for t in mine} <= {r.topic_name for r in see.readers() if r.participant_key == roco}, 5)
               and not [w for w in see.writers() if w.participant_key == roco], "ROCO still has 0 publishers while it reads all seven")
    part.check(page.frames(3) == {b"base_link", b"lidar", b"odom"}, f"/tf: both publishers, and both frames of the one ({page.frames(3)})")
    part.check(page.frames(4) == static, f"/tf_static: all 12 publishers ({len(page.frames(4))})")
    for topic, sid in compared.items():
        got = [hashlib.sha256(p).hexdigest() for _, p in list(page.got[sid])]
        part.check(until(lambda: set(got) <= {h for h, _ in reference()[topic]}, 5) and got,        # the reference may be a moment behind
                   f"{topic}: {len(got)} messages, byte for byte what ROS's reader got")
    numbers = [joint_number(p) for _, p in list(page.got[2])]
    part.check(all(a < b for a, b in zip(numbers, numbers[1:])), "/joint_states: in order, each once")

    def uncounted() -> float:
        """Messages that neither came nor were left out for the page's rate. That happens rightly: a publisher that was held up sends what is due at once."""
        s, all_ = page.stats.get(2, {}), list(page.got[2])
        n = s.get("forwarded", 0)
        return joint_number(all_[n - 1][1]) - joint_number(all_[0][1]) + 1 - n - s["droppedByRate"] if 100 <= n <= len(all_) else math.nan
    part.check(until(lambda: uncounted() == 0, 10), f"/joint_states: none is missing that the bridge does not count ({uncounted():.0f}; left out for the rate: {page.stats.get(2, {}).get('droppedByRate')})")
    imu = [struct.unpack_from("<d", p, 124)[0] for _, p in list(page.got[8])]
    part.check(imu == sorted(set(imu)) and imu[-1] - imu[0] >= 400, "/imu (best effort): each message once, in order")
    times = [[ns for ns, _ in list(page.got[sid])] for sid in (2, 8)]
    part.check(all(t == sorted(t) and start - 2 * 10**9 < t[0] and t[-1] <= time.time_ns() for t in times), "receive times are this computer's, and never go back")

    # a page that reads slowly, beside images that need more than its link: 2 Mbit/s, with three sizes of the socket buffer
    slow = [Page(port, rcvbuf=size, rate=250_000) for size in (128 * 1024, 512 * 1024, 1024 * 1024)]
    for p in slow:
        until(lambda: all(t in p.channels for t in mine), 20)
        for sid, topic in enumerate(("/image_raw", "/points", "/tf", "/tf_static", "/robot_description"), 1):
            p.show(sid, topic)
    for p, size in zip(slow, ("128 kB", "512 kB", "1 MB")):
        part.check(until(lambda: p.frames(3) == {b"base_link", b"lidar", b"odom"} and p.frames(4) == static and p.got[5] and p.got[1], 30) and not p.errors,
                   f"a slow page ({size}) gets every frame of /tf and /tf_static, the robot description and images {p.errors or ''}")
        p.close()

    # publishers that go
    chatter = page.channels["/chatter"]["id"]
    t0 = time.monotonic()
    part.stop(talker)
    part.check(until(lambda: chatter in page.gone, GONE_S), f"a publisher that stops: its topic goes after {time.monotonic() - t0:.1f} s")
    ids = {t: page.channels[t]["id"] for t in mine}
    page.gone.clear()
    a.kill()
    t0 = time.monotonic()
    part.check(until(lambda: set(page.gone) == {ids[t] for t in mine if t != "/tf"}, GONE_S), f"one that is killed: its topics go after {time.monotonic() - t0:.1f} s")
    part.check(until(lambda: page.channels["/tf"]["publishers"] == 1, 5) and ids["/tf"] not in page.gone, "/tf stays, with the other publisher")
    said, before = page.said, {sid: len(page.got[sid]) for sid in range(2, 9)}
    part.publisher("robot2", *robot)
    part.check(until(lambda: all(len(page.got[sid]) > before[sid] for sid in before) and page.frames(4, before[4]) == static, 25) and page.said == said
               and {t: page.channels[t]["id"] for t in mine} == ids, "it starts again: the same ids, and the data goes on without a word from the page")
    part.check(not page.errors, f"no error on the page's side {page.errors or ''}")
    t0 = time.monotonic()
    part.check(part.stop(bridge) == 0 and "Traceback" not in part.text("bridge"), f"Ctrl-C ends the bridge cleanly, beside a page that shows seven topics ({time.monotonic() - t0:.1f} s)")
    page.close()
    part.check(until(lambda: not [r for r in see.readers() if r.participant_key == roco], 3), "and it leaves the network at once, not after its lease")


# ==============================================================================
# defs
# ==============================================================================
def defs(part: Part):
    see = Observer(part.domain)
    definitions = roco_ros2.Definitions(part.env)
    types = sorted({f"{path.split('/')[-3]}/msg/{path.split('/')[-1][:-4]}" for prefix in definitions.prefixes for path in glob.glob(f"{prefix}/share/*/msg/*.msg")})
    failed = [(t, definitions.get(t)[1]) for t in types if not definitions.get(t)[0]]
    part.check(len(types) > 100 and not failed, f"all {len(types)} installed messages have a definition {failed[:3] or ''}")

    # the installed ROS, without one package
    share = os.path.join(part.folder, "less", "share")
    os.makedirs(share)
    for path in (p for prefix in definitions.prefixes for p in glob.glob(f"{prefix}/share/*")):
        if os.path.basename(path) != "sensor_msgs" and not os.path.lexists(os.path.join(share, os.path.basename(path))):
            os.symlink(path, os.path.join(share, os.path.basename(path)))
    part.publisher("robot", "--topics", "joint_states,tf")
    bridge, port = part.bridge(env=dict(part.env, AMENT_PREFIX_PATH=os.path.dirname(share)))
    page = Page(port)
    until(lambda: {"/joint_states", "/tf"} <= set(page.channels), 20)
    lost, tf = page.channels.get("/joint_states", {}), page.channels.get("/tf", {})
    part.check(lost.get("schema") == "" and "`sensor_msgs`" in lost.get("schemaError", "") and tf.get("schema") and "schemaError" not in tf,
               f"a package taken out of the path is named, and other topics are not hurt ({lost.get('schemaError')})")
    page.close()
    part.stop(bridge)

    version, folder = roco_ros2.ros_cyclone_version(part.env)
    part.check(roco_ros2.is_010(version), f"the installed Cyclone DDS is accepted ({version})")
    part.finish()
    until(lambda: see.participants() == 1, 15)              # only the observer itself is left

    def lib(name: str) -> str:
        path = os.path.join(part.folder, name)
        os.makedirs(path)
        with open(os.path.join(path, name), "w"):
            pass
        return path

    def refused(what: str, env: dict, args: tuple, expect: str):
        r = subprocess.run([sys.executable, BRIDGE, "--port", str(free_port()), *args], env=env, capture_output=True, text=True, timeout=30)
        part.check(r.returncode == 2 and expect in r.stderr and "dashboard" not in r.stdout and not until(lambda: see.joined() > before, 0.5),   # nothing comes
                   f"a Cyclone DDS {what}: stops before it joins the network")
    plain, new, before = lib("libddsc.so"), lib("libddsc.so.11.0.1"), see.joined()
    for what, path, args, expect in (("without a number", plain, (), "does not say its version"), ("of version 11", new, (), "11.0.1"), ("that is not there", "", (), "no Cyclone DDS library"),
                                     ("without a number, --path native", plain, ("--path", "native"), "does not say its version"),
                                     ("without a number, --path rclpy", plain, ("--path", "rclpy"), "does not have yet")):
        refused(what, dict(part.env, LD_LIBRARY_PATH=path), args, expect)

    # a cyclonedds-python that says 0.10.2, and that was built here with another Cyclone DDS
    import cyclonedds
    package, home = os.path.dirname(cyclonedds.__file__), os.path.join(part.folder, "home")
    own = os.path.join(part.folder, "built")
    for folder in (package, *glob.glob(os.path.join(os.path.dirname(package), "cyclonedds*.libs")), *glob.glob(os.path.join(os.path.dirname(package), "cyclonedds-*.dist-info"))):
        shutil.copytree(folder, os.path.join(own, os.path.basename(folder)))
    with open(os.path.join(own, "cyclonedds", "__library__.py"), "a") as f:
        f.write("\nin_wheel = False\n")
    os.makedirs(os.path.join(home, "lib"))
    shutil.copy(glob.glob(os.path.join(own, "cyclonedds*.libs", "libddsc*"))[0], os.path.join(home, "lib", "libddsc.so.11.0.1"))
    os.symlink("libddsc.so.11.0.1", os.path.join(home, "lib", "libddsc.so"))
    env = dict(part.env, CYCLONEDDS_HOME=home, PYTHONPATH=os.pathsep.join([own, part.env.get("PYTHONPATH", "")]), RMW_IMPLEMENTATION=RMW["fast"])
    refused("that cyclonedds-python itself loads", env, (), "cyclonedds-python loads the Cyclone DDS in")
    part.bridge()
    part.check(until(lambda: see.joined() == before + 1, 10), "a bridge that does join is noticed by the same count")


# ==============================================================================
# guard
# ==============================================================================
def many_main(domain: int, count: int) -> None:
    """`count` topics of one type, /many/0 and so on. Each message is the number of its topic."""
    from cyclonedds._clayer import ddspy_write
    from cyclonedds.domain import Domain, DomainParticipant
    from cyclonedds.pub import DataWriter
    from cyclonedds.topic import Topic
    _domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
    dp, one_class = DomainParticipant(domain), roco_ros2.placeholder("std_msgs::msg::dds_::Int32_")
    writers = [DataWriter(dp, Topic(dp, f"rt/many/{i}", one_class)) for i in range(count)]
    with contextlib.suppress(KeyboardInterrupt):
        while _domain:
            for i, w in enumerate(writers):
                ddspy_write(w._ref, struct.pack("<4Bi", 0, 1, 0, 0, i))
            time.sleep(0.05)


def answer(port: int, path: str, **headers: str) -> int:
    """The HTTP status that a page's connection gets: 101 is a yes."""
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    c.request("GET", path, headers={"Host": "localhost", "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
                                    "Sec-WebSocket-Key": "AAAAAAAAAAAAAAAAAAAAAA==", **headers})
    status = c.getresponse().status
    c.close()
    return status


def pages(part: Part):
    """What the bridge does for its pages: many topics of one type, pages that just close, --token and --topics."""
    see = Observer(part.domain)
    typed = [sys.executable, os.path.abspath(__file__), "--domain", str(part.domain), "--typed", "Int32"]
    part.start("many", sys.executable, os.path.abspath(__file__), "--domain", str(part.domain), "--many", "64")
    names = [f"/many/{i}" for i in range(64)]
    bridge, port = part.bridge()
    one, two = Page(port), Page(port)
    part.check(until(lambda: set(names) <= set(one.channels) and set(names) <= set(two.channels), 20), "64 topics of one type are listed")
    for i, name in enumerate(names):
        one.show(i + 1, name, 10)
    numbers = lambda page: {i: {struct.unpack_from("<i", p, 4)[0] for _, p in list(page.got[i + 1])} for i in range(64)}  # noqa: E731
    part.check(until(lambda: all(one.got[i + 1] for i in range(64)) or bridge.poll() is not None, 20) and numbers(one) == {i: {i} for i in range(64)},
               "a page that shows all 64 gets the data of each")
    with open(f"/proc/{bridge.pid}/statm") as f:
        used = int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE") >> 20
    part.check(used < 200, f"and the bridge needs {used} MB")

    two.show(1, names[0], 10)
    read = lambda: {r.topic_name[2:] for r in see.readers() if r.topic_name.startswith("rt/many/")}  # noqa: E731
    part.check(until(lambda: two.got[1] and read() == set(names), 10), "a second page shows one of them")
    one.close()                     # without a word, as a browser tab does
    part.check(until(lambda: read() == {names[0]}, 10), "the first page just closes: only what the second one shows is still read")
    n = len(two.got[1])
    part.check(until(lambda: len(two.got[1]) >= n + 10, 10), "and that goes on")
    two.close()
    part.check(until(lambda: not read(), 10), "it closes, too: nobody reads anything")
    part.stop(bridge)

    _, port = part.bridge("--token", "right", "--topics", "/many/1*", "/typed", name="token")
    given = [answer(port, path, **headers) for path, headers in (("/", {}), ("/?token=wrong", {}), ("/?token=right", {"Origin": "http://example.com"}), ("/?token=right", {}))]
    part.check(given == [403, 403, 403, 101], f"--token: no token, a wrong one, another website, the right one {given}")
    page = Page(port, token="right")
    listed = {n for n in names if n.startswith("/many/1")}
    part.check(until(lambda: set(page.channels) == listed, 20), "--topics: what it names is listed")
    part.start("typed", *typed)     # it starts last, so when it is listed, the others would have been, too
    part.check(until(lambda: "/typed" in page.channels, 20) and set(page.channels) == listed | {"/typed"}, f"and nothing else ({len(page.channels)} of 65)")
    page.close()


def guard_child(domain: int, guard: str) -> None:
    """ROCO's own source, which then tries to publish. Afterwards it opens a reader, so the observer knows that the attempt is over."""
    if guard == "off":
        roco_ros2.read_only_guard = lambda: None
    out = type("Out", (), {"put": lambda self, size, *event: None, "full": False})()
    source = roco_ros2.NativeSource(domain, lambda t: True, roco_ros2.Definitions({}), dict(os.environ), out)
    from cyclonedds.pub import DataWriter, Publisher
    from cyclonedds.topic import Topic
    dp, keep, raised = source._participant, [], 0
    topic = Topic(dp, "rt/forbidden", roco_ros2.placeholder("std_msgs::msg::dds_::Empty_"))
    for make in (lambda: DataWriter(dp, topic), lambda: Publisher(dp), lambda: DataWriter(Publisher(dp), topic)):
        try:
            keep.append(make())
        except RuntimeError:
            raised += 1
    print(f"raised {raised} of 3", flush=True)
    source.table.seen(1, roco_ros2.Publication("/sentinel", "std_msgs::msg::dds_::Empty_", True, False))
    source.table.changes()
    source.want(["/sentinel"])
    source.start()
    time.sleep(PART_S)


def guard(part: Part):
    see = Observer(part.domain)
    for state in ("on", "off"):
        child = part.start("guard-" + state, sys.executable, os.path.abspath(__file__), "--guard-child", state, "--domain", str(part.domain))
        if not part.check(until(lambda: see.readers("/sentinel"), 20), f"guard {state}: the program has joined"):
            print(part.text("guard-" + state))
            continue
        who = see.readers("/sentinel")[0].participant_key
        count = lambda: len([w for w in see.writers() if w.participant_key == who])  # noqa: E731
        if state == "on":
            part.check("raised 3 of 3" in part.text("guard-on"), "creating each kind of writer raises")
            part.check(not until(count, 2.0), "and the network sees 0 publishers")       # nothing more comes
        else:
            part.check(until(count, 10) and "raised 0 of 3" in part.text("guard-off"), "without the guard the same check sees a publisher, so it would fail")
        part.stop(child, signal.SIGKILL)
        until(lambda: not see.readers("/sentinel"), GONE_S)
    crowd = ("import sys, time; from cyclonedds.domain import Domain, DomainParticipant; "
             "d = Domain(int(sys.argv[1]), sys.argv[2]); p = DomainParticipant(int(sys.argv[1])); time.sleep(120)")
    config = "<CycloneDDS><Domain><General><Interfaces><NetworkInterface address='127.0.0.1'/></Interfaces></General><Discovery>" \
             "<MaxAutoParticipantIndex>40</MaxAutoParticipantIndex></Discovery></Domain></CycloneDDS>"
    for i in range(12):
        part.start("crowd", sys.executable, "-c", crowd, str(part.domain), config)
    part.check(until(lambda: see.participants() == 13, 20), "12 other programs are on the loopback interface")
    bridge, _ = part.bridge()
    part.check(until(lambda: see.participants() == 14, 10), "ROCO joins beside them")
    part.check(part.stop(bridge) == 0, "and stops cleanly")


# ==============================================================================
# qos
# ==============================================================================
def typed_main(domain: int, kind: str) -> None:
    """A publisher of /typed made with cyclonedds-python, which sends type information as Unitree's programs do (ROS's own do not)."""
    from cyclonedds.domain import Domain, DomainParticipant
    from cyclonedds.idl import make_idl_struct, types
    from cyclonedds.pub import DataWriter
    from cyclonedds.topic import Topic
    _domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
    dp = DomainParticipant(domain)
    cls = make_idl_struct(kind, f"std_msgs::msg::dds_::{kind}_", {"data": types.float32 if kind == "Float32" else types.int32})
    writer = DataWriter(dp, Topic(dp, "rt/typed", cls))
    with contextlib.suppress(KeyboardInterrupt):
        while _domain:
            writer.write(cls(data=7))
            time.sleep(0.02)


FRAMES = 30


def burst_main(domain: int, topic: str) -> None:
    """A /tf publisher that sends FRAMES frames as as many messages, all at once, 20 times a second. Its bytes are made before, so a burst
    takes less than a millisecond. The x of each transform is the number of the burst."""
    from cyclonedds._clayer import ddspy_write
    from cyclonedds.domain import Domain, DomainParticipant
    from cyclonedds.pub import DataWriter
    from cyclonedds.qos import Policy, Qos
    from cyclonedds.topic import Topic
    _domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
    dp = DomainParticipant(domain)
    writer = DataWriter(dp, Topic(dp, "rt" + topic, roco_ros2.placeholder("tf2_msgs::msg::dds_::TFMessage_")),
                        qos=Qos(Policy.Reliability.Reliable(10**9), Policy.Durability.Volatile, Policy.History.KeepLast(5000)))

    def message(i: int, n: int) -> bytes:
        child = f"burst_{i:02}".encode()
        # one transform: stamp, frame_id "map", child_frame_id, 7 doubles
        return b"\0\1\0\0" + struct.pack("<IiII4sI", 1, 0, 0, 4, b"map\0", len(child) + 1) + child + bytes(4 + -(24 + len(child) + 4) % 8) + struct.pack("<7d", n, 0, 0, 0, 0, 0, 1)
    with contextlib.suppress(KeyboardInterrupt):
        for n in range(10**9):
            burst = [message(i, n) for i in range(FRAMES)]
            for data in burst:
                ddspy_write(writer._ref, data)
            time.sleep(0.05 if _domain else 0)


def bursts(part: Part):
    """Many senders on one topic, /tf_static with a publisher that is not latched, names this terminal cannot show, and a reading thread that fails."""
    see = Observer(part.domain)
    burst = [sys.executable, os.path.abspath(__file__), "--domain", str(part.domain), "--burst"]
    static, moving = {f"static_{i}".encode() for i in range(300)}, {f"burst_{i:02}".encode() for i in range(FRAMES)}
    part.publisher("static", "--topics", "tf_static", "--static-publishers", "300")
    part.start("tf", *burst, "/tf")
    bridge, port = part.bridge()
    page = Page(port)
    part.check(until(lambda: "/tf" in page.channels and page.channels.get("/tf_static", {}).get("publishers") == 300, 40), "300 static publishers are listed")
    page.show(1, "/tf_static")
    part.check(until(lambda: page.frames(1) == static, 10), f"300 static publishers that were there before the page: all arrive ({len(page.frames(1))})")

    def numbers(sid: int) -> Dict[bytes, list]:
        out = defaultdict(list)
        for _, p in list(page.got[sid]):
            out[first_name(TF, p)].append(struct.unpack_from("<d", p, len(p) - 56)[0])
        return out
    page.show(2, "/tf", 1000)
    until(lambda: len(page.got[2]) >= 100 * FRAMES, 20)
    got = numbers(2)
    last = min((v[-1] for v in got.values()), default=0)             # the newest burst may still be on its way
    first = max((v[0] for v in got.values()), default=0)
    part.check(set(got) == moving and last - first >= 90 and all([n for n in v if first <= n <= last] == list(range(int(first), int(last) + 1)) for v in got.values()),
               f"{FRAMES} frames sent at once, 20 times a second: none of {len(page.got[2])} is lost")
    few = Page(port)
    until(lambda: "/tf" in few.channels, 10)
    few.show(1, "/tf", 1)
    # one limit for the publisher would let about one frame a second through: 12 of them in this time
    part.check(until(lambda: few.frames(1) == moving, 10), f"/tf at 1 Hz: each frame gets its turn ({len(few.frames(1))} of {FRAMES})")

    volatile = part.start("volatile", *burst, "/tf_static")
    part.check(until(lambda: page.channels["/tf_static"]["publishers"] == 301, 15) and page.channels["/tf_static"]["qos"]["durability"] == "transient_local"
               and until(lambda: page.frames(1) == static | moving, 10), "a publisher on /tf_static that is not latched: its frames arrive")
    late = Page(port)
    until(lambda: "/tf_static" in late.channels, 10)
    late.show(1, "/tf_static", 5)
    part.check(until(lambda: late.frames(1) == static | moving, 10), f"and a page that opens later still gets the 300 latched ones ({len(late.frames(1) & static)})")
    times = lambda: [ns / 1e9 for ns, p in list(late.got[1]) if first_name(TF, p) == b"burst_00"]  # noqa: E731
    until(lambda: len(times()) >= 12, 15)
    at = times()                    # by the bridge's receive times, so a slow computer changes nothing
    part.check(12 <= len(at) <= 5 * (at[-1] - at[0]) + 2, f"the other one keeps to this page's 5 Hz ({len(at)} in {at[-1] - at[0]:.1f} s)")
    page.hide(1)
    late.hide(1)
    part.check(until(lambda: not see.readers("/tf_static"), 10), "no page shows it: nobody reads it")
    page.show(3, "/tf_static")
    part.check(until(lambda: page.frames(3) == static | moving, 10), f"shown again: ROCO's new readers get both kinds ({len(page.frames(3) & static)} and {len(page.frames(3) & moving)})")
    part.stop(volatile)
    part.check(until(lambda: page.channels["/tf_static"]["publishers"] == 300, GONE_S), "it stops: only the latched ones are left")
    for p in (page, few, late):
        part.check(not p.errors, f"no error on the page's side {p.errors or ''}")
        p.close()
    part.stop(bridge)

    broken = ("import sys; sys.path.insert(0, sys.argv.pop(1)); import roco_ros2 as r; real, n = r.receive_times, []\n"
              "def planned(*a):\n    n.append(1)\n    if len(n) > 20: raise RuntimeError('planned')\n    return real(*a)\n"
              "r.receive_times = planned; sys.exit(r.main())")
    bridge, port = part.bridge(program=("-c", broken, HERE), name="broken")
    page = Page(port)
    until(lambda: "/tf" in page.channels, 20)
    page.show(1, "/tf", 1000)
    part.check(until(lambda: bridge.poll() is not None, 20) and bridge.returncode == 1, "a fault while a page shows a topic ends the bridge with exit code 1")
    said = part.text("broken")
    part.check(said.count("stopped by an error: RuntimeError: planned") == 1 and "Traceback" not in said, "and one line says why, without a traceback")
    page.close()


def qos(part: Part):
    see = Observer(part.domain)
    typed = [sys.executable, os.path.abspath(__file__), "--domain", str(part.domain), "--typed"]
    int32 = part.start("typed", *typed, "Int32")
    bridge, port = part.bridge(env=dict(part.env, PYTHONIOENCODING="ascii"))
    page = Page(port)
    part.publisher("one", "--topics", "tf", "--frames", "a:one")
    until(lambda: "publishes" in part.text("one"), 20)
    t0 = time.monotonic()
    part.check(until(lambda: "/tf" in page.channels, 4), f"a program that starts after ROCO is listed soon ({time.monotonic() - t0:.1f} s)")
    until(lambda: "/typed" in page.channels, 20)

    def is_(reliability: str, durability: str, publishers: int) -> bool:
        c = page.channels.get("/tf", {})
        return c.get("qos") == {"reliability": reliability, "durability": durability} and c["publishers"] == publishers

    def fresh(names: set, seconds: float = 15.0) -> bool:
        """These frames, and only these, in what comes from now on."""
        n = len(page.got[1])
        return until(lambda: page.frames(1, n) >= names, seconds) and page.frames(1, len(page.got[1]) - 1) <= names

    page.show(1, "/tf")
    part.check(until(lambda: is_("reliable", "volatile", 1), 10) and fresh({b"one"}), "one reliable publisher: read reliably")
    two = part.publisher("two", "--topics", "tf", "--frames", "a:two", "--best-effort")
    part.check(until(lambda: is_("best_effort", "volatile", 2), 15) and fresh({b"one", b"two"}), "a best-effort one beside it: both arrive")
    part.stop(two)
    part.check(until(lambda: is_("reliable", "volatile", 1), GONE_S) and fresh({b"one"}), "it stops: read reliably again")
    three = part.publisher("three", "--topics", "tf", "--frames", "a:three", "--latched")
    part.check(until(lambda: is_("reliable", "transient_local", 2), 15) and fresh({b"one", b"three"}), "a latched one beside a volatile one: both arrive")
    n = len(page.got[1])
    sent = lambda: [p for _, p in page.got[1][n:] if first_name(TF, p) == b"three"]  # noqa: E731
    part.check(until(lambda: len(sent()) >= 40, 10) and len(set(sent())) == len(sent()), "and what the latched one sends comes once, though two readers hear it")
    part.stop(three)

    info = [w for w in see.writers() if w.topic_name == "rt/typed"]
    page.show(2, "/typed")
    part.check(len(info) == 1 and info[0].type_id is not None and until(lambda: page.got[2], 10) and page.got[2][0][1][4:8] == struct.pack("<i", 7),
               "a publisher that sends type information is read")
    odd = part.start("odd", *typed, "Int32\u6f22")
    part.check(until(lambda: "two types" in part.text("bridge"), 15) and "\\u6f22" in part.text("bridge") and bridge.poll() is None,
               "a second type, with a name that an ASCII terminal cannot show, does not stop the bridge")
    part.stop(odd)
    old = page.channels["/typed"]["id"]
    part.stop(int32)
    until(lambda: "/typed" not in page.channels, GONE_S)
    part.start("typed", *typed, "Float32")
    part.check(until(lambda: page.channels.get("/typed", {}).get("type") == "std_msgs/msg/Float32", 15) and page.channels["/typed"]["id"] != old
               and until(lambda: page.got[2][-1][1][4:8] == struct.pack("<f", 7), 10), "the topic comes back with another type: a new id, and its data on the same subscription")
    part.check(not page.errors, f"no error on the page's side {page.errors or ''}")
    part.check(part.stop(bridge, signal.SIGTERM) == 0 and "Traceback" not in part.text("bridge"), "SIGTERM ends the bridge cleanly")
    page.close()


# ==============================================================================
# Main
# ==============================================================================
def run_part(name: str, domain: int) -> int:
    # for all its programs: with some faults Cyclone takes all the memory there is, and the computer would go down with it
    resource.setrlimit(resource.RLIMIT_AS, (3 << 30, resource.getrlimit(resource.RLIMIT_AS)[1]))
    kind, _, rmw = name.partition(" ")
    with tempfile.TemporaryDirectory(prefix="roco-ros2-") as folder:
        part = Part(domain, RMW[rmw or "cyclone"], folder)
        try:
            {"native": native, "defs": defs, "guard": guard, "qos": qos, "bursts": bursts, "pages": pages}[kind](part)
        except Exception as e:
            import traceback
            traceback.print_exc()
            part.check(False, f"stopped by {type(e).__name__}")
        finally:
            part.finish()
        if part.failed:
            for log in sorted(glob.glob(os.path.join(folder, "*.log"))):
                print(f"--- {os.path.basename(log)}\n" + part.text(os.path.basename(log)[:-4])[-1500:])
    return 1 if part.failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("parts", nargs="*", metavar="PART", help=f"{', '.join(PARTS)} (default: all)")
    ap.add_argument("--domain", type=int, default=60, help="the first of 9 DDS domains (default 60)")
    ap.add_argument("--part", help=argparse.SUPPRESS)
    ap.add_argument("--reference", nargs="+", help=argparse.SUPPRESS)
    ap.add_argument("--guard-child", choices=["on", "off"], help=argparse.SUPPRESS)
    ap.add_argument("--typed", help=argparse.SUPPRESS)
    ap.add_argument("--many", type=int, help=argparse.SUPPRESS)
    ap.add_argument("--burst", help=argparse.SUPPRESS)
    args = ap.parse_args()
    if not 50 <= args.domain <= 200:
        ap.error("--domain must be from 50 to 200: a real robot may be on a lower one")
    if args.reference:
        return reference_main(args.reference[0], args.reference[1:]) or 0
    if args.guard_child:
        return guard_child(args.domain, args.guard_child) or 0
    if args.typed:
        return typed_main(args.domain, args.typed) or 0
    if args.many:
        return many_main(args.domain, args.many) or 0
    if args.burst:
        return burst_main(args.domain, args.burst) or 0
    if args.part:
        return run_part(args.part, args.domain)
    if set(args.parts) - set(PARTS):
        ap.error(f"parts are {', '.join(PARTS)}")

    all_parts = [name for names in PARTS.values() for name in names]        # each keeps its own domain, also when it runs alone
    chosen = [name for kind in PARTS for name in PARTS[kind] if not args.parts or kind in args.parts]
    t0, failed = time.monotonic(), []
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1")
    env.pop("CYCLONEDDS_URI", None)
    with tempfile.TemporaryDirectory(prefix="roco-ros2-") as folder:
        running = {}
        try:
            for name in chosen:
                with open(os.path.join(folder, name), "w") as out:
                    running[name] = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--part", name, "--domain", str(args.domain + all_parts.index(name))],
                                                     stdout=out, stderr=out, stdin=subprocess.DEVNULL, start_new_session=True, env=env)
            for name, p in running.items():
                try:
                    code = p.wait(max(0.0, t0 + PART_S - time.monotonic()))
                except subprocess.TimeoutExpired:
                    code = f"not finished after {PART_S:.0f} s"
                with open(os.path.join(folder, name)) as f:
                    print(f"== {name}\n{f.read()}", end="")
                if code != 0:
                    failed.append(name)
                    print(f"FAIL  {name} ({code})")
        finally:
            for p in running.values():
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(p.pid, signal.SIGKILL)        # its programs, if any are left
                p.wait()
    print(f"check_ros2: {'FAILED: ' + ', '.join(failed) if failed else 'all passed'} ({time.monotonic() - t0:.0f} s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
