#!/usr/bin/env python3
"""
Checks `roco ros2` against real ROS 2 programs. It needs a ROS 2 install in /opt/ros, and is not in the wheel. Without cyclonedds-python 0.10.x
(Jazzy and Lyrical have none) only the rclpy path is checked, and it says so. scripts/check_ros2_container.sh runs it in a container.

    python3 scripts/check_ros2.py [native] [rclpy] [defs] [choose] [guard] [qos] [bursts] [pages]      all of them by default, about two minutes

Everything stays on the loopback interface, on DDS domains 60 to 78 (--domain moves them; below 50 is refused). The parts run side by side, --jobs
at a time, each in a process group of its own that is ended after PART_S seconds, so a fault prints FAIL and never hangs.

    native   both RMWs: the topic list against `ros2 topic list`, bytes against a raw ROS subscriber, readers only for shown topics, slow pages,
             a publisher that stops, dies and comes back
    rclpy    the same on the rclpy path, also with rmw_zenoh where that is installed, and the definitions against those in scripts/fixtures/ros2 (--save DIR writes such a file)
    defs     the bridge's self-test with this Python, every installed message has a definition, and a missing package is named
    choose   the Cyclone DDS that is found against dpkg, a ROS with another one is refused, and each other reason not to start is said in a sentence
    guard    no writer can be created, and the check notices one when the guard is taken away (both paths)
    qos      publishers that offer different things, a publisher that sends type information, a topic that changes its type, broken names (both paths)
    bursts   30 frames sent at once, 300 static publishers and one that is not latched beside them, a reading thread that fails (both paths)
    pages    64 topics of one type, pages that just close, --token and --topics
    installed   `roco ros2` as pipx installed it: --roco PROGRAM names it, else this part is not run
"""
import argparse
import base64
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
import types
from collections import defaultdict
from typing import Callable, Dict, List

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import roco_ros2  # noqa: E402
from regress import Ws, batch_records, free_port  # noqa: E402
from roco_v2 import first_name  # noqa: E402

BRIDGE = os.path.join(HERE, "roco_ros2.py")
PUB = os.path.join(os.path.dirname(HERE), "tools", "ros2-test-pub", "pub.py")
FIXTURES = os.path.join(HERE, "fixtures", "ros2")
PARTS = {"native": ("native cyclone", "native fast"), "rclpy": ("rclpy cyclone", "rclpy fast", "rclpy zenoh"), "defs": ("defs",), "choose": ("choose",),
         "guard": ("guard", "guard rclpy"), "qos": ("qos cyclone", "qos fast", "qos rclpy cyclone", "qos rclpy fast"),
         "bursts": ("bursts cyclone", "bursts fast", "bursts rclpy cyclone", "bursts rclpy fast"), "pages": ("pages",), "installed": ("installed",)}
HAVE_CYCLONE = roco_ros2.is_010(roco_ros2.cyclonedds_python())     # for the native path, and for test programs that ROS itself cannot be
RMW = {"cyclone": "rmw_cyclonedds_cpp", "fast": "rmw_fastrtps_cpp", "zenoh": "rmw_zenoh_cpp"}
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
    # Lyrical no longer reads ROS_LOCALHOST_ONLY, and Humble does not know the other one yet
    env.update(ROS_DOMAIN_ID=str(domain), ROS_LOCALHOST_ONLY="1", ROS_AUTOMATIC_DISCOVERY_RANGE="LOCALHOST", RMW_IMPLEMENTATION=rmw, ROS_LOG_DIR=folder, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1")
    return env


class Part:
    """What one part shares: its domain, temporary folder, environment, programs and results."""

    def __init__(self, domain: int, rmw: str, folder: str, path: str = "native", save: str = None, roco: str = None):
        self.domain, self.folder, self.path, self.save, self.roco = domain, folder, path, save, roco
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

    def observer(self):
        return Observer(self.domain) if self.path == "native" else Graph(self.domain)

    def tool(self, *args: str) -> List[str]:
        """This file as a test program on this part's domain."""
        return [sys.executable, os.path.abspath(__file__), "--domain", str(self.domain), *args]

    def bridge(self, *args: str, env=None, program=(BRIDGE,), name="bridge"):
        port = free_port()
        if self.path == "rclpy":
            args = ("--path", "rclpy", *args)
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

    def services(self, who) -> list:
        return []                                               # a service has writers, and those are counted

    def participants(self) -> int:
        return len(self._now(2))

    def joined(self) -> int:
        """All that ever joined."""
        self._now(2)
        return len(self._ever[2])


class Graph:
    """The same through ROS's own graph, with whatever RMW there is. A program is known by the name of its node."""

    def __init__(self, domain: int):
        import rclpy
        import rclpy.node
        self._ros = rclpy.context.Context()
        rclpy.init(context=self._ros, domain_id=domain, signal_handler_options=rclpy.signals.SignalHandlerOptions.NO)
        self._node = rclpy.node.Node("observer", context=self._ros, enable_rosout=False, start_parameter_services=False)
        self._ever: set = set()

    def _ends(self, ask, topics) -> list:
        return [types.SimpleNamespace(topic_name="rt" + t, participant_key=(i.node_namespace, i.node_name)) for t in topics for i in ask(t) if i.node_name != "observer"]

    def _topics(self) -> list:
        return [t for t, _ in self._node.get_topic_names_and_types() if roco_ros2.is_ros_name(t)]

    def writers(self) -> list:
        return self._ends(self._node.get_publishers_info_by_topic, self._topics())

    def readers(self, topic: str = None) -> list:
        # ROS hears of a reader a moment before it hears whose it is
        return [r for r in self._ends(self._node.get_subscriptions_info_by_topic, [topic] if topic else self._topics()) if r.participant_key[0].startswith("/")]

    def services(self, who) -> list:
        """Its services, and those it calls."""
        namespace, name = who
        return [s for ask in (self._node.get_service_names_and_types_by_node, self._node.get_client_names_and_types_by_node) for s, _ in ask(name, namespace)]

    def joined(self) -> int:
        """All nodes but this one that were ever seen here."""
        self._ever.update(n for n in self._node.get_node_names_and_namespaces() if n[0] != "observer")
        return len(self._ever)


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
# native, rclpy
# ==============================================================================
def ros2_topics(part: Part) -> Dict[str, tuple]:
    """topic: (type, publishers), as ROS itself lists them. No daemon, because that would go on running."""
    r = subprocess.run(["ros2", "topic", "list", "-t", "-v", "--no-daemon", "--spin-time", "3"], env=part.env, capture_output=True, text=True, timeout=40)
    published = r.stdout.split("Subscribed topics:")[0]
    return {m[0]: (m[1], int(m[2])) for m in re.findall(r"^ \* (\S+) \[(\S+)\] (\d+) publishers?$", published, re.M)}


def whole(part: Part):
    """native and rclpy: everything a page gets from a robot with eight topics."""
    if part.env["RMW_IMPLEMENTATION"] == RMW["zenoh"]:      # its programs find each other through a router
        part.start("router", *glob.glob("/opt/ros/*/lib/rmw_zenoh_cpp/rmw_zenohd")[:1])
        until(lambda: "Started Zenoh router" in part.text("router"), 20)
    see = part.observer()
    # 1000 kept: what a busy computer lets a publisher forget is not what is checked here
    robot = ("--depth", "1000", "--frames", "odom:base_link,base_link:lidar", "--static-publishers", "12", "--image", "320x240", "--image-rate", "5",
             "--topics", "joint_states,tf,tf_static,robot_description,imu,image_raw,points")
    static = {f"static_{i}".encode() for i in range(12)}
    a = part.publisher("robot", *robot)
    part.publisher("other", "--topics", "tf", "--frames", "map:odom", "--depth", "1000")
    if part.path == "native":
        chatter, talker = "/chatter", part.start("talker", *glob.glob("/opt/ros/*/lib/demo_nodes_cpp/talker")[:1])
    else:                           # the containers have no demo nodes
        chatter, talker = "/talk/robot_description", part.publisher("talker", "--namespace", "talk", "--topics", "robot_description")
    # --domain decides, whatever the variable says. This is no domain, so a bridge that asks the variable does not start
    logs = os.path.join(part.folder, "ros-logs")
    os.mkdir(logs)
    bridge, port = part.bridge("--domain", str(part.domain), env=dict(part.env, ROS_DOMAIN_ID="none", ROS_LOG_DIR=logs))
    page = Page(port)
    part.check(page.hello["protocols"] == [2] and page.hello["source"] == "ros2" and page.hello["path"] == part.path and page.hello["domain"] == part.domain
               and page.hello["readOnly"] is True and page.hello["rmw"] == part.env["RMW_IMPLEMENTATION"] and page.hello["distro"] == part.env["ROS_DISTRO"],
               f"the hello says ROS 2 {page.hello['distro']}, {page.hello['rmw']}, {page.hello['path']} path, read-only")
    mine = ("/joint_states", "/tf", "/tf_static", "/robot_description", "/imu", "/image_raw", "/points")
    everything = (*mine, chatter)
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
    part.check(until(lambda: len(see.writers()) >= 20, 10) and not [w.topic_name for w in see.writers() if w.participant_key == roco] and not see.services(roco),
               f"ROCO has 0 publishers and 0 services ({len(see.writers())} writers of others)")
    if part.path == "rclpy" and HAVE_CYCLONE:       # below ROS
        dds = Observer(part.domain)
        until(lambda: len(dds.readers("/joint_states")) == 1, 10)
        node = {r.participant_key for r in dds.readers("/joint_states")}
        part.check(len(node) == 1 and until(lambda: {w.topic_name for w in dds.writers() if w.participant_key in node} == {"ros_discovery_info"}, 5),
                   "and on the network nothing but the RMW's own ros_discovery_info, which says that the node is there")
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

    if part.path == "rclpy":
        fixtures(part, page, {"/joint_states": 2, "/tf": 3, "/robot_description": 5, "/imu": 8})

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
    talked = page.channels[chatter]["id"]
    t0 = time.monotonic()
    part.stop(talker)
    part.check(until(lambda: talked in page.gone, GONE_S), f"a publisher that stops: its topic goes after {time.monotonic() - t0:.1f} s")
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
    part.check(not os.listdir(logs), f"it leaves no log file of ROS behind {os.listdir(logs) or ''}")


def installed(part: Part):
    """The wheel, in an environment of its own: its launcher starts its bridge with ROS's rclpy."""
    part.publisher("robot", "--topics", "joint_states,tf,tf_static,robot_description,imu,image_raw")
    port, web = free_port(), free_port()
    p = part.start("roco", part.roco, "ros2", "--port", str(port), "--web-port", str(web))
    until(lambda: "[roco] open" in part.text("roco") or p.poll() is not None, 30)
    if not part.check(p.poll() is None, "`roco ros2` starts"):
        return
    page = Page(port)
    topics = ("/joint_states", "/tf", "/tf_static", "/robot_description", "/imu", "/image_raw")
    part.check(until(lambda: set(topics) <= set(page.channels), 20) and all(page.channels[t]["schema"] for t in topics), f"it lists the topics with their definitions ({page.hello['path']} path)")
    for sid, topic in enumerate(topics, 1):
        page.show(sid, topic)
    part.check(until(lambda: all(page.got[sid] for sid in range(1, len(topics) + 1)), 15) and not page.errors, "and the data of each comes")
    c = http.client.HTTPConnection("127.0.0.1", web, timeout=10)
    c.request("GET", "/", headers={"Host": "localhost"})
    part.check(c.getresponse().status == 200, "it serves the page, too")
    c.close()
    page.close()
    part.check(part.stop(p) == 0 and "Traceback" not in part.text("roco"), "Ctrl-C ends it cleanly")


def fixtures(part: Part, page: Page, topics: Dict[str, int]):
    """Four known messages as the page got them, with their definitions, and with their values as ROS itself reads them. The files in FIXTURES
    were written this way; check-topics.mjs decodes them as the page does and compares the values."""
    import importlib
    from rclpy.serialization import deserialize_message
    from rosidl_runtime_py.convert import message_to_ordereddict

    distro, out = part.env["ROS_DISTRO"], []
    for topic, sid in topics.items():
        c, raw = page.channels[topic], page.got[sid][-1][1]
        pkg, _, name = c["type"].split("/")
        out.append({"topic": topic, "type": c["type"], "schema": c["schema"], "cdr": base64.b64encode(raw).decode(),
                    "values": message_to_ordereddict(deserialize_message(raw, getattr(importlib.import_module(pkg + ".msg"), name)))})
    if part.save:
        with open(os.path.join(part.save, distro + ".json"), "w") as f:
            json.dump({"distro": distro, "messages": out}, f, indent=1)
            f.write("\n")
    kept = os.path.join(FIXTURES, distro + ".json")
    if not part.check(os.path.isfile(kept), f"there is a file of {distro}'s messages for check-topics.mjs"):
        return
    with open(kept) as f:
        was = {m["topic"]: m for m in json.load(f)["messages"]}

    def bare(schema: str) -> List[str]:             # a new patch version may change a comment
        return [line for line in (" ".join(line.split("#")[0].split()) for line in schema.splitlines()) if line]
    part.check(all(m["topic"] in was and m["type"] == was[m["topic"]]["type"] and bare(m["schema"]) == bare(was[m["topic"]]["schema"]) for m in out),
               "and its definitions are still the ones installed here")


# ==============================================================================
# defs
# ==============================================================================
def defs(part: Part):
    r = subprocess.run([sys.executable, BRIDGE, "--self-test"], env=part.env, capture_output=True, text=True, timeout=60)
    part.check(r.returncode == 0, f"the bridge's own self-test passes with Python {sys.version.split()[0]}")
    if r.returncode:
        print(r.stdout[-3000:], r.stderr[-2000:])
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


# ==============================================================================
# choose
# ==============================================================================
def choose(part: Part):
    see = Observer(part.domain) if HAVE_CYCLONE else part.observer()
    distro, cyclone = part.env["ROS_DISTRO"], dict(part.env, RMW_IMPLEMENTATION=RMW["cyclone"])
    version = roco_ros2.ros_cyclone_version(part.env)[0]
    r = subprocess.run(["dpkg-query", "-W", "-f", "${Version}", f"ros-{distro}-cyclonedds"], capture_output=True, text=True)
    part.check(version is not None and r.returncode == 0 and re.split("[-+]", r.stdout)[0] == version,
               f"the Cyclone DDS that ROCO finds is the installed one ({version}; dpkg: {r.stdout or r.stderr.strip()})")

    def lib(name: str) -> str:
        path = os.path.join(part.folder, name)
        os.makedirs(path)
        with open(os.path.join(path, name), "w"):
            pass
        return path

    def refused(what: str, env: dict, args: tuple, expect: str, program=(BRIDGE,)):
        try:
            r = subprocess.run([sys.executable, *program, "--port", str(free_port()), *args], env=env, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            part.check(False, f"{what}: it started, and should not have")
            return
        part.check(r.returncode == 2 and expect in r.stderr and "dashboard" not in r.stdout and "Traceback" not in r.stderr
                   and not until(lambda: see.joined() > before, 0.5),                                                               # nothing comes
                   f"{what}: stops before it joins the network" + ("" if expect in r.stderr else f" ({r.returncode}: {(r.stderr or r.stdout)[-300:]})"))
    plain, new, before = lib("libddsc.so"), lib("libddsc.so.11.0.1"), see.joined()
    for what, path, args, expect in (("without a number", plain, (), "does not say its version"), ("of version 11", new, (), "11.0.1"), ("that is not there", "", (), "no Cyclone DDS library"),
                                     ("without a number, --path native", plain, ("--path", "native"), "does not say its version"), ("of version 11, --path native", new, ("--path", "native"), "11.0.1")):
        refused("a Cyclone DDS " + what, dict(cyclone, LD_LIBRARY_PATH=path), args, expect)
    first_new = dict(cyclone, LD_LIBRARY_PATH=os.pathsep.join([new, part.env["LD_LIBRARY_PATH"]]))
    # ROS may load Cyclone though nobody asked for it, when it is the only RMW there is
    unasked = "import sys; sys.path.insert(0, sys.argv.pop(1)); import roco_ros2 as r; r.choose_path = lambda *a: ('rclpy', 'planned'); sys.exit(r.main())"
    refused("a Cyclone DDS of version 11 that ROS loads unasked", first_new, (), "not 0.10", ("-c", unasked, HERE))
    refused("an RMW that is not installed", dict(part.env, RMW_IMPLEMENTATION="rmw_nowhere_cpp"), ("--path", "rclpy"), "rmw_nowhere_cpp")
    bare = {k: v for k, v in part.env.items() if k in ("HOME", "PATH", "ROS_DOMAIN_ID", "ROS_LOCALHOST_ONLY", "ROS_AUTOMATIC_DISCOVERY_RANGE", "PYTHONDONTWRITEBYTECODE")}
    refused("a terminal without ROS 2", bare, ("--path", "rclpy"), "Source it")
    old = os.path.join(part.folder, "lib", "python3.1", "site-packages")
    os.makedirs(os.path.join(old, "rclpy"))
    with open(os.path.join(old, "rclpy", "__init__.py"), "w") as f:
        f.write("raise ImportError('planned')\n")
    refused("a ROS 2 of another Python", dict(part.env, PYTHONPATH=old), ("--path", "rclpy"), "needs Python 3.1,")
    if distro == "humble":                                  # the newer RMWs take it
        refused("the loopback interface chosen twice", dict(cyclone, CYCLONEDDS_URI="<CycloneDDS><Domain><General><Interfaces><NetworkInterface name='lo'/></Interfaces></General></Domain></CycloneDDS>"),
                ("--path", "rclpy"), "unset one of them")

    part.publisher("robot", "--topics", "joint_states")
    bridge, port = part.bridge("--path", "rclpy", env=first_new)
    page = Page(port)
    part.check(until(lambda: "/joint_states" in page.channels, 20) and page.hello["path"] == "rclpy", "a Cyclone DDS of version 11 and --path rclpy: it starts, and lists the topics")
    page.close()
    part.stop(bridge)
    part.finish()
    if not HAVE_CYCLONE:
        return
    until(lambda: see.participants() == 1, 15)              # only the observer itself is left
    before = see.joined()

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
    refused("another Cyclone DDS that cyclonedds-python itself loads", env, (), "cyclonedds-python loads the Cyclone DDS in")
    part.bridge(name="native")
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


def guard_child(domain: int, guard: str, path: str) -> None:
    """ROCO's own source, which then tries to publish. Afterwards it opens a reader, so the observer knows that the attempt is over."""
    out = type("Out", (), {"put": lambda self, size, *event: None, "full": False})()
    if path == "rclpy":
        return guard_child_rclpy(domain, guard, out)
    if guard == "off":
        roco_ros2.read_only_guard = lambda: None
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


def guard_child_rclpy(domain: int, guard: str, out) -> None:
    from rclpy.action import ActionClient
    from rclpy.impl.implementation_singleton import rclpy_implementation
    from rclpy.node import Node
    from rclpy.qos import QoSProfile
    from std_msgs.msg import Empty
    from std_srvs.srv import Trigger
    from tf2_msgs.action import LookupTransform
    if guard == "off":              # an ordinary node, as any other program makes it
        roco_ros2.rclpy_read_only_guard = lambda: None
        roco_ros2.read_only_node = lambda rclpy, name, context: Node(name, context=context)
    source = roco_ros2.RclpySource(domain, lambda t: True, roco_ros2.Definitions(os.environ), os.environ, out)
    node, keep, raised = source._node, [], 0
    clock = [node.get_clock().handle] if "Clock" in (rclpy_implementation.LifecycleStateMachine.__init__.__doc__ or "") else []     # Lyrical wants one
    makes = (lambda: node.create_publisher(Empty, "/forbidden", 1), lambda: node.create_service(Trigger, "/forbidden_service", print), lambda: node.create_client(Trigger, "/forbidden_client"),
             lambda: Node.create_publisher(node, Empty, "/forbidden", 1), lambda: Node.create_service(node, Trigger, "/forbidden_service", print), lambda: ActionClient(node, LookupTransform, "/forbidden_action"),
             lambda: rclpy_implementation.Publisher(node.handle, Empty, "/forbidden", QoSProfile(depth=1).get_c_qos_profile()), lambda: Node("roco_second", context=source._ros),
             lambda: rclpy_implementation.LifecycleStateMachine(node.handle, *clock, True))
    for make in makes:
        try:
            keep.append(make())
        except RuntimeError as e:
            raised += "read-only" in str(e)
    print(f"raised {raised} of {len(makes)}", flush=True)
    source.table.seen(1, roco_ros2.Publication("/sentinel", "std_msgs/msg/Empty", True, False))
    source.table.changes()
    source.want(["/sentinel"])
    source.start()
    time.sleep(PART_S)


def guard(part: Part):
    see = part.observer()
    kinds = 3 if part.path == "native" else 9
    for state in ("on", "off"):
        child = part.start("guard-" + state, *part.tool("--guard-child", state, "--path", part.path))
        if not part.check(until(lambda: see.readers("/sentinel"), 20), f"guard {state}: the program has joined"):
            print(part.text("guard-" + state))
            continue
        who = see.readers("/sentinel")[0].participant_key
        count = lambda: len([w for w in see.writers() if w.participant_key == who] + see.services(who))  # noqa: E731
        if state == "on":
            part.check(f"raised {kinds} of {kinds}" in part.text("guard-on"), f"creating a writer raises, in each of {kinds} ways")
            part.check(not until(count, 2.0), "and the network sees 0 publishers and 0 services")       # nothing more comes
        else:
            part.check(until(count, 10) and f"raised 0 of {kinds}" in part.text("guard-off"), f"without the guard the same check sees {count()} of them, so it would fail")
            if part.path == "rclpy":
                part.check("rt/parameter_events" in [w.topic_name for w in see.writers() if w.participant_key == who], "one of them on /parameter_events, as every other node has it")
        part.stop(child, signal.SIGKILL)
        until(lambda: not see.readers("/sentinel"), GONE_S)
    if part.path == "rclpy":
        return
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
def ros_publisher(domain: int, type_: str, topic: str):
    """(context, publisher), from a node that has nothing else. It keeps 5000 messages."""
    import importlib
    import rclpy
    from rclpy.qos import QoSProfile
    rclpy.init(domain_id=domain)
    node = rclpy.create_node("tool_" + os.urandom(4).hex(), enable_rosout=False, start_parameter_services=False)
    pkg, _, name = type_.split("/")
    return node, node.create_publisher(getattr(importlib.import_module(pkg + ".msg"), name), topic, QoSProfile(depth=5000))


def typed_main(domain: int, kind: str) -> None:
    """A publisher of /typed made with cyclonedds-python, which sends type information as Unitree's programs do (ROS's own do not).
    Without cyclonedds-python: made with rclpy."""
    if not HAVE_CYCLONE:
        _node, pub = ros_publisher(domain, f"std_msgs/msg/{kind}", "/typed")
        with contextlib.suppress(KeyboardInterrupt):
            while True:
                pub.publish(b"\0\1\0\0" + struct.pack("<f" if kind == "Float32" else "<i", 7))
                time.sleep(0.02)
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


def broken_main(domain: int) -> None:
    """Publishers whose topic or type name ROS does not allow. One is not even UTF-8: Python would not send that, so its bytes are changed
    where Python keeps them for C. (This Cyclone itself refuses such a topic name.)"""
    import ctypes
    from cyclonedds.domain import Domain, DomainParticipant
    from cyclonedds.pub import DataWriter
    from cyclonedds.topic import Topic
    as_utf8 = ctypes.pythonapi.PyUnicode_AsUTF8
    as_utf8.restype, as_utf8.argtypes = ctypes.c_void_p, [ctypes.py_object]

    def bad(text: str) -> str:
        at = as_utf8(text)
        ctypes.memset(at + ctypes.string_at(at).index(b"\xc3"), 0xff, 2)
        return text
    _domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
    dp, int32 = DomainParticipant(domain), "std_msgs::msg::dds_::Int32_"
    writers = [DataWriter(dp, Topic(dp, topic, roco_ros2.placeholder(type_))) for topic, type_ in
               (("rt/many/0", int32), ("rt//a", int32), ("rt/", int32), ("rt/9lives", int32), ("rt/" + "n" * 300, int32), ("rt/esc", "A\x1b[2J"), ("rt/type", bad("std\u00e9")), ("rt/late/joint_states", bad("sha\u00e9")))]
    print("publishes", flush=True)
    with contextlib.suppress(KeyboardInterrupt):
        time.sleep(PART_S if writers and _domain else 0)


FRAMES = 30


def burst_main(domain: int, topic: str, path: str) -> None:
    """A /tf publisher that sends FRAMES frames as as many messages, all at once, 20 times a second. Its bytes are made before, so a burst
    takes about a millisecond. The x of each transform is the number of the burst."""
    if path == "rclpy":
        _domain, pub = ros_publisher(domain, TF, topic)
        write = pub.publish
    else:
        from cyclonedds._clayer import ddspy_write
        from cyclonedds.domain import Domain, DomainParticipant
        from cyclonedds.pub import DataWriter
        from cyclonedds.qos import Policy, Qos
        from cyclonedds.topic import Topic
        _domain = Domain(domain, roco_ros2.LOOPBACK_CONFIG)
        dp = DomainParticipant(domain)
        writer = DataWriter(dp, Topic(dp, "rt" + topic, roco_ros2.placeholder("tf2_msgs::msg::dds_::TFMessage_")),
                            qos=Qos(Policy.Reliability.Reliable(10**9), Policy.Durability.Volatile, Policy.History.KeepLast(5000)))
        write = lambda data: ddspy_write(writer._ref, data)  # noqa: E731

    def message(i: int, n: int) -> bytes:
        child = f"burst_{i:02}".encode()
        # one transform: stamp, frame_id "map", child_frame_id, 7 doubles
        return b"\0\1\0\0" + struct.pack("<IiII4sI", 1, 0, 0, 4, b"map\0", len(child) + 1) + child + bytes(4 + -(24 + len(child) + 4) % 8) + struct.pack("<7d", n, 0, 0, 0, 0, 0, 1)
    with contextlib.suppress(KeyboardInterrupt):
        for n in range(10**9):
            burst = [message(i, n) for i in range(FRAMES)]
            for data in burst:
                write(data)
            time.sleep(0.05 if _domain else 0)


def bursts(part: Part):
    """Many senders on one topic, /tf_static with a publisher that is not latched, names this terminal cannot show, and a reading thread that fails."""
    see = part.observer()
    burst = part.tool("--path", part.path, "--burst")
    static, moving = {f"static_{i}".encode() for i in range(300)}, {f"burst_{i:02}".encode() for i in range(FRAMES)}
    part.publisher("static", "--topics", "tf_static", "--static-publishers", "300")
    part.start("tf", *burst, "/tf")
    bridge, port = part.bridge()
    page = Page(port)
    part.check(until(lambda: "/tf" in page.channels and page.channels.get("/tf_static", {}).get("publishers") == 300, 40), "300 static publishers are listed")
    page.show(1, "/tf_static")
    part.check(until(lambda: page.frames(1) == static, 10), f"300 static publishers that were there before the page: all arrive ({len(page.frames(1))})")

    page.show(2, "/tf", 1000)
    until(lambda: len(page.got[2]) >= 100 * FRAMES, 20)

    def uncounted() -> float:
        """Messages missing between the first and the last of each frame, less those that the bridge says it left out for the page's rate. That
        happens rightly: after a moment in which the bridge stood still, two bursts come at once. What it left out last shows with the next burst."""
        s = page.stats.get(2, {})
        n, got = s.get("forwarded", 0), defaultdict(list)
        if not 90 * FRAMES <= n <= len(page.got[2]):
            return math.nan
        for _, p in page.got[2][:n]:
            got[first_name(TF, p)].append(struct.unpack_from("<d", p, len(p) - 56)[0])
        once = set(got) == moving and all(v == sorted(set(v)) for v in got.values())
        return sum(v[-1] - v[0] + 1 - len(v) for v in got.values()) - s["droppedByRate"] if once else math.nan
    part.check(until(lambda: uncounted() == 0, 10), f"{FRAMES} frames sent at once, 20 times a second: none of {len(page.got[2])} is missing that the bridge does not count "
               f"({uncounted():.0f}; left out for the rate: {page.stats.get(2, {}).get('droppedByRate')})")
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
    typed = part.tool("--typed")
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

    page.show(2, "/typed")
    if HAVE_CYCLONE:
        see = Observer(part.domain)
        until(lambda: [w for w in see.writers() if w.topic_name == "rt/typed"], 10)
        info = [w for w in see.writers() if w.topic_name == "rt/typed"]
        part.check(len(info) == 1 and info[0].type_id is not None, "/typed has a publisher that sends type information")
    part.check(until(lambda: page.got[2], 10) and page.got[2][0][1][4:8] == struct.pack("<i", 7), "and is read")
    odd = part.start("odd", *typed, "Int32\u6f22" if HAVE_CYCLONE else "Float32")
    part.check(until(lambda: "two types" in part.text("bridge"), 15) and ("\\u6f22" in part.text("bridge") or not HAVE_CYCLONE) and bridge.poll() is None,
               "a second type" + (", with a name that an ASCII terminal cannot show," if HAVE_CYCLONE else "") + " is said, and does not stop the bridge")
    n = len(page.got[2])
    part.check(page.channels["/typed"]["publishers"] == 1 and until(lambda: len(page.got[2]) >= n + 20, 10), "and the first type goes on")
    part.stop(odd)
    old = page.channels["/typed"]["id"]
    part.stop(int32)
    until(lambda: "/typed" not in page.channels, GONE_S)
    part.start("typed", *typed, "Float32")
    part.check(until(lambda: page.channels.get("/typed", {}).get("type") == "std_msgs/msg/Float32", 15) and page.channels["/typed"]["id"] != old
               and until(lambda: page.got[2][-1][1][4:8] == struct.pack("<f", 7), 10), "the topic comes back with another type: a new id, and its data on the same subscription")
    if HAVE_CYCLONE:
        part.start("broken", *part.tool("--broken"))
        part.check(until(lambda: "is left out" in part.text("bridge"), 20), "publishers with names that ROS does not allow, one of them not even text: said once")
        part.publisher("late", "--namespace", "late", "--topics", "joint_states")
        part.check(until(lambda: "/late/joint_states" in page.channels, 20) and fresh({b"one"}) and bridge.poll() is None and part.text("bridge").count("is left out") == 1,
                   "and the other topics go on: a new one is listed, and the shown one has data")
        page.show(3, "/late/joint_states")
        part.check(until(lambda: len(page.got[3]) > 20, 15) and page.channels["/late/joint_states"]["type"] == "sensor_msgs/msg/JointState",
                   "the new one is read, though one of the broken publishers is on it, too")
        part.check(not [t for t in page.channels if not t.isascii() or "//" in t or t in ("/type", "/esc")], "none of them is in the list")
    part.check(not page.errors, f"no error on the page's side {page.errors or ''}")
    part.check(part.stop(bridge, signal.SIGTERM) == 0 and "Traceback" not in part.text("bridge"), "SIGTERM ends the bridge cleanly")
    page.close()


# ==============================================================================
# Main
# ==============================================================================
def of_part(name: str) -> tuple:
    """(kind, path, RMW)"""
    kind, *rest = name.split()
    path = "rclpy" if "rclpy" in (kind, *rest) or name in ("choose", "defs", "installed") and not HAVE_CYCLONE else "native"
    return kind, path, RMW[rest[-1] if rest and rest[-1] in RMW else "cyclone" if path == "native" or kind == "choose" else "fast"]


def run_part(name: str, domain: int, save: str, roco: str) -> int:
    # for all its programs: with some faults Cyclone takes all the memory there is, and the computer would go down with it
    resource.setrlimit(resource.RLIMIT_AS, (3 << 30, resource.getrlimit(resource.RLIMIT_AS)[1]))
    kind, path, rmw = of_part(name)
    with tempfile.TemporaryDirectory(prefix="roco-ros2-") as folder:
        part = Part(domain, rmw, folder, path, save, roco)
        try:
            {"native": whole, "rclpy": whole, "defs": defs, "choose": choose, "guard": guard, "qos": qos, "bursts": bursts, "pages": pages,
             "installed": installed}[kind](part)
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
    ap.add_argument("--domain", type=int, default=60, help="the first of 19 DDS domains (default 60)")
    ap.add_argument("--jobs", type=int, default=9, help="parts that run at the same time (default 9)")
    ap.add_argument("--save", metavar="DIR", help="the rclpy part with Fast DDS writes four messages there, as in scripts/fixtures/ros2")
    ap.add_argument("--roco", metavar="PROGRAM", help="an installed `roco`, for the part `installed`")
    ap.add_argument("--part", help=argparse.SUPPRESS)
    ap.add_argument("--path", choices=["native", "rclpy"], default="native", help=argparse.SUPPRESS)
    ap.add_argument("--reference", nargs="+", help=argparse.SUPPRESS)
    ap.add_argument("--guard-child", choices=["on", "off"], help=argparse.SUPPRESS)
    ap.add_argument("--typed", help=argparse.SUPPRESS)
    ap.add_argument("--many", type=int, help=argparse.SUPPRESS)
    ap.add_argument("--burst", help=argparse.SUPPRESS)
    ap.add_argument("--broken", action="store_true", help=argparse.SUPPRESS)
    args = ap.parse_args()
    if not 50 <= args.domain <= 200:
        ap.error("--domain must be from 50 to 200: a real robot may be on a lower one")
    if args.reference:
        return reference_main(args.reference[0], args.reference[1:]) or 0
    if args.guard_child:
        return guard_child(args.domain, args.guard_child, args.path) or 0
    if args.typed:
        return typed_main(args.domain, args.typed) or 0
    if args.many:
        return many_main(args.domain, args.many) or 0
    if args.burst:
        return burst_main(args.domain, args.burst, args.path) or 0
    if args.broken:
        return broken_main(args.domain) or 0
    if args.part:
        return run_part(args.part, args.domain, args.save, args.roco)
    if set(args.parts) - set(PARTS):
        ap.error(f"parts are {', '.join(PARTS)}")

    all_parts = [name for names in PARTS.values() for name in names]        # each keeps its own domain, also when it runs alone
    chosen = [name for kind in PARTS for name in PARTS[kind] if not args.parts or kind in args.parts]
    for why, missing in (("cyclonedds-python 0.10.x is not installed here", [n for n in chosen if not HAVE_CYCLONE and of_part(n)[1] == "native"]),
                         ("rmw_zenoh_cpp is not installed here", [n for n in chosen if "zenoh" in n and not glob.glob("/opt/ros/*/lib/rmw_zenoh_cpp/rmw_zenohd")]),
                         ("--roco was not given", [n for n in chosen if n == "installed" and not args.roco])):
        if missing:
            print(f"check_ros2: NOT RUN, because {why}: {', '.join(missing)}", flush=True)
            chosen = [n for n in chosen if n not in missing]
        if missing and any(set(PARTS[kind]) <= set(missing) for kind in args.parts):
            return 1                # it was asked for by name
    t0, failed = time.monotonic(), []
    save = ["--save", os.path.abspath(args.save)] if args.save else []
    with tempfile.TemporaryDirectory(prefix="roco-ros2-") as folder:
        waiting, running = list(chosen), {}
        try:
            while waiting or running:
                while waiting and len(running) < args.jobs:
                    name = waiting.pop(0)
                    domain = args.domain + all_parts.index(name)
                    with open(os.path.join(folder, name), "w") as out:
                        # with the environment of a sourced terminal, because a part may ask ROS itself
                        running[name] = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--part", name, "--domain", str(domain), *(save if name == "rclpy fast" else []),
                                                          *(["--roco", args.roco] if args.roco else [])],
                                                         stdout=out, stderr=out, stdin=subprocess.DEVNULL, start_new_session=True, env=ros_env(domain, of_part(name)[2], folder)), time.monotonic()
                for name, (p, since) in list(running.items()):
                    late = p.poll() is None and time.monotonic() > since + PART_S
                    if p.poll() is None and not late:
                        continue
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(p.pid, signal.SIGKILL)    # its programs, if any are left
                    p.wait()
                    del running[name]
                    with open(os.path.join(folder, name)) as f:
                        print(f"== {name} ({time.monotonic() - since:.0f} s)\n{f.read()}", end="", flush=True)
                    if late or p.returncode != 0:
                        failed.append(name)
                        print(f"FAIL  {name} ({f'not finished after {PART_S:.0f} s' if late else p.returncode})")
                time.sleep(0.1)
        finally:
            for p, _ in running.values():
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(p.pid, signal.SIGKILL)
                p.wait()
    print(f"check_ros2: {'FAILED: ' + ', '.join(failed) if failed else 'all passed'} ({time.monotonic() - t0:.0f} s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
