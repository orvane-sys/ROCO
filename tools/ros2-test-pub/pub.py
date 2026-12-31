#!/usr/bin/env python3
"""
A pretend ROS 2 robot for ROCO's own tests: it publishes topics with known values. It is a test tool only: ROCO never publishes, and this file
is not in the wheel (scripts/check_wheel.py looks). It needs a sourced ROS 2 install and refuses DDS domain 0, where a real robot may be.

    ROS_DOMAIN_ID=60 ROS_LOCALHOST_ONLY=1 python3 tools/ros2-test-pub/pub.py --rate 50 --seconds 30

Topics (--topics picks some of them; the first four are the default):
    joint_states       sensor_msgs/JointState, reliable: position[i] = message number + i / 100
    tf                 tf2_msgs/TFMessage: one message for each of --frames, so one publisher sends several frames
    tf_static          tf2_msgs/TFMessage, latched: --static-publishers publishers, each with one frame, sent once
    robot_description  std_msgs/String, latched: --urdf, or a small robot of its own
    imu                sensor_msgs/Imu, best effort, --imu-rate
    image_raw          sensor_msgs/Image rgb8, --image WxH at --image-rate
    points             sensor_msgs/PointCloud2, --cloud POINTS at --image-rate
"""
import argparse
import hashlib
import json
import os
import random
import signal
import struct
import sys
import time
import xml.etree.ElementTree as ET

URDF = ('<robot name="roco_test"><link name="base_link"/><link name="arm"/><link name="hand"/>'
        '<joint name="shoulder" type="revolute"><parent link="base_link"/><child link="arm"/><axis xyz="0 0 1"/>'
        '<limit lower="-1" upper="1" effort="1" velocity="1"/></joint>'
        '<joint name="wrist" type="continuous"><parent link="arm"/><child link="hand"/><axis xyz="1 0 0"/></joint></robot>')
BASIC = "joint_states,tf,tf_static,robot_description"


def parse(argv=None):
    ap = argparse.ArgumentParser(description="A pretend ROS 2 robot for ROCO's tests. Never on domain 0.")
    ap.add_argument("--topics", default=BASIC, help=f"comma-separated (default {BASIC})")
    ap.add_argument("--name", default="roco_test_pub", help="node name")
    ap.add_argument("--namespace", default="")
    ap.add_argument("--rate", type=float, default=50.0, metavar="HZ", help="joint_states and tf")
    ap.add_argument("--imu-rate", type=float, default=200.0, metavar="HZ")
    ap.add_argument("--image-rate", type=float, default=10.0, metavar="HZ", help="image_raw and points")
    ap.add_argument("--image", default="64x48", metavar="WxH")
    ap.add_argument("--cloud", type=int, default=1000, metavar="POINTS")
    ap.add_argument("--urdf", metavar="FILE")
    ap.add_argument("--frames", default="odom:base_link", help="PARENT:CHILD, comma-separated; each goes in a message of its own")
    ap.add_argument("--static-publishers", type=int, default=1, metavar="N")
    ap.add_argument("--drop-parent", metavar="FRAME", help="leave out every transform whose child is this frame")
    ap.add_argument("--jitter", type=float, default=0.0, metavar="MS", help="each message up to this much late")
    ap.add_argument("--stamp-offset", type=float, default=0.0, metavar="S", help="added to every header.stamp")
    ap.add_argument("--zero-stamp", action="store_true", help="never fill in header.stamp")
    ap.add_argument("--best-effort", action="store_true", help="every topic best effort")
    ap.add_argument("--volatile", action="store_true", help="no latched topic")
    ap.add_argument("--latched", action="store_true", help="every topic latched")
    ap.add_argument("--depth", type=int, default=10, metavar="N", help="messages kept for a reader that is behind (default 10)")
    ap.add_argument("--seconds", type=float, default=60.0, help="stop by itself (default 60)")
    ap.add_argument("--log", metavar="FILE", help="a line of JSON for each message: topic, SHA-256 and length of its bytes, time, how long publish() took")
    return ap.parse_args(argv)


def main() -> int:
    args = parse()
    domain = os.environ.get("ROS_DOMAIN_ID", "0")
    if not domain.isdigit() or int(domain) == 0:
        print("pub.py: refused: set ROS_DOMAIN_ID to a test domain (never 0, where a real robot may be)", file=sys.stderr)
        return 2

    import rclpy
    from builtin_interfaces.msg import Time
    from geometry_msgs.msg import TransformStamped
    from rclpy.node import Node
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from rclpy.serialization import serialize_message
    from sensor_msgs.msg import Image, Imu, JointState, PointCloud2, PointField
    from std_msgs.msg import String
    from tf2_msgs.msg import TFMessage

    stop = []
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.append(1))
    rclpy.init(signal_handler_options=rclpy.signals.SignalHandlerOptions.NO)
    node = Node(args.name, namespace=args.namespace or None, enable_rosout=False, start_parameter_services=False)
    log = open(args.log, "w") if args.log else None

    def qos(latched=False, best_effort=False):
        return QoSProfile(depth=args.depth,
                          reliability=ReliabilityPolicy.BEST_EFFORT if best_effort or args.best_effort else ReliabilityPolicy.RELIABLE,
                          durability=DurabilityPolicy.TRANSIENT_LOCAL if (latched or args.latched) and not args.volatile else DurabilityPolicy.VOLATILE)

    def stamp() -> Time:
        ns = 0 if args.zero_stamp else time.time_ns() + int(args.stamp_offset * 1e9)
        return Time(sec=ns // 10**9, nanosec=ns % 10**9)

    def send(pub, msg):
        t0 = time.monotonic()
        pub.publish(msg)
        took = time.monotonic() - t0
        if log is not None:
            raw = serialize_message(msg)
            log.write(json.dumps({"topic": pub.topic_name, "sha": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "t": time.time(),
                                  "took": round(took, 5)}) + "\n")
            log.flush()

    def transform(pair: str):
        parent, child = pair.split(":")
        t = TransformStamped(child_frame_id=child)
        t.header.frame_id, t.header.stamp = parent, stamp()
        t.transform.rotation.w = 1.0
        return t

    urdf = open(args.urdf).read() if args.urdf else URDF
    joints = [j.get("name") for j in ET.fromstring(urdf).iter("joint") if j.get("type") in ("revolute", "continuous", "prismatic")]
    width, height = (int(v) for v in args.image.split("x"))
    pixels, cloud = random.Random(1).randbytes(width * height * 3), random.Random(2).randbytes(args.cloud * 12)
    pairs = [p for p in args.frames.split(",") if p.split(":")[1] != args.drop_parent]
    timed = []                                    # [next time, period, function]

    def joint_states(pub, n):
        msg = JointState(name=joints, position=[n + i / 100 for i in range(len(joints))])
        msg.header.stamp = stamp()
        send(pub, msg)

    def tf(pub, _n):
        for pair in pairs:
            send(pub, TFMessage(transforms=[transform(pair)]))

    def imu(pub, n):
        msg = Imu()
        msg.header.stamp, msg.header.frame_id = stamp(), "imu"
        msg.orientation.w, msg.angular_velocity.x = 1.0, float(n)
        send(pub, msg)

    def image(pub, n):
        msg = Image(height=height, width=width, encoding="rgb8", step=width * 3, data=struct.pack("<I", n) + pixels[4:])
        msg.header.stamp, msg.header.frame_id = stamp(), "camera"
        send(pub, msg)

    def points(pub, n):
        msg = PointCloud2(height=1, width=args.cloud, point_step=12, row_step=12 * args.cloud, is_dense=True, data=struct.pack("<I", n) + cloud[4:],
                          fields=[PointField(name=c, offset=4 * i, datatype=PointField.FLOAT32, count=1) for i, c in enumerate("xyz")])
        msg.header.stamp, msg.header.frame_id = stamp(), "lidar"
        send(pub, msg)

    def every(hz, fn, pub):
        count = iter(range(1 << 62))
        timed.append([time.monotonic(), 1.0 / hz, lambda: fn(pub, next(count))])

    for topic in args.topics.split(","):
        if topic == "joint_states":
            every(args.rate, joint_states, node.create_publisher(JointState, topic, qos()))
        elif topic == "tf":
            every(args.rate, tf, node.create_publisher(TFMessage, "/tf", qos()))
        elif topic == "tf_static":
            for i in range(args.static_publishers):
                if f"static_{i}" != args.drop_parent:
                    send(node.create_publisher(TFMessage, "/tf_static", qos(latched=True)), TFMessage(transforms=[transform(f"base_link:static_{i}")]))
        elif topic == "robot_description":
            send(node.create_publisher(String, topic, qos(latched=True)), String(data=urdf))
        elif topic == "imu":
            every(args.imu_rate, imu, node.create_publisher(Imu, topic, qos(best_effort=True)))
        elif topic == "image_raw":
            every(args.image_rate, image, node.create_publisher(Image, topic, qos()))
        elif topic == "points":
            every(args.image_rate, points, node.create_publisher(PointCloud2, topic, qos()))
        else:
            print(f"pub.py: there is no topic {topic!r}", file=sys.stderr)
            return 2

    print(f"pub.py: {args.name} publishes {args.topics} on domain {domain}", flush=True)
    end = time.monotonic() + args.seconds
    while not stop and time.monotonic() < end:
        for item in timed:
            if time.monotonic() >= item[0]:
                if args.jitter:
                    time.sleep(random.random() * args.jitter / 1000)
                item[2]()
                item[0] = max(item[0] + item[1], time.monotonic() - 1.0)     # after a long stall, not a burst of old turns
        time.sleep(max(0.0, min([t for t, _, _ in timed] + [end, time.monotonic() + 0.1]) - time.monotonic()))
    node.destroy_node()
    rclpy.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
