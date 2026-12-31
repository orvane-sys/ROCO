# ROCO wire protocol v2 (draft)

**Status: design approved 2026-11-14, changed on 2026-12-28 and 2026-12-29 (section 10). No released ROCO bridge speaks v2 yet.** The
page's side is the [topic workbench](workbench.md). The bridge's side is [roco_v2.py](../scripts/roco_v2.py). Neither has `fetchAsset` yet.
The G1 bridge ([roco_dds_bridge.py](../scripts/roco_dds_bridge.py)) speaks v1 and v2; in v2 it has the G1 frame and lists no topic. Commands, flags, messages and limits marked *proposed* are the agreed design, and they can still change as they
are built and measured. Section 9 records the decisions. Line references point at ROCO v0.1.3 (commit f90d45e).

Protocol v2 adds a generic topic channel, so the page can show any robot's topics, not only the Unitree G1's. Its shape
follows Foxglove's open ws-protocol v1: the bridge advertises channels, the page subscribes, and binary frames carry a
subscription id and a timestamp. `fetchAsset` serves model files. Everything v1 sends today stays byte for byte the
same, on the same port.

## 1. What v1 does today (unchanged by v2)

| v1 fact | Where |
|---|---|
| The bridge is read-only: no DDS writer can be created in the process, and frames from the page are ignored except replay controls | [roco_dds_bridge.py](../scripts/roco_dds_bridge.py); the guard is `install_no_publisher_guard` |
| The page's messages: only `{"type":"replay_control"}` is used (in replay); anything else is counted and ignored, with "ignoring dashboard commands: this bridge is read-only" printed once | `on_message`, [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| Binary frame: a 2092-byte `LowState_` in ROCO's C layout, pelvis xyz in `reserve[0..2]`, sent whenever a new `rt/lowstate` sample arrived | [roco_dds_bridge.py](../scripts/roco_dds_bridge.py); `_CDR_LS_LEN = 2092`; `pack_roco_frame` |
| Frame layout: a 72-byte head `struct.Struct("<2I2B2xI4f3f3f3fh2x")` at offset 0, then 56-byte motor records; the tick is a u32 at offset 12 | [roco_dds_bridge.py](../scripts/roco_dds_bridge.py); `OFFSET_TICK = 12`, [roco_common.py](../scripts/roco_common.py) |
| Text messages: `hello` on connect, `aux` every frame, `fsm` on change, `replay` (replay only) | [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| `timeline` (the controller states of a replay) | `Replayer.timeline`, [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| `hello` already carries `"protocol": 1` and `"readOnly": True`, plus a session id and start time | `build_hello`, [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| Port 8765 by default | [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| Access: the `AccessPolicy` Origin allow-list and optional token; `--allow-origin` and `--token` / `ROCO_BRIDGE_TOKEN`; a non-loopback `--host` needs a token | [roco_common.py](../scripts/roco_common.py); [roco_dds_bridge.py](../scripts/roco_dds_bridge.py) |
| Page → bridge messages are at most 4096 bytes; a larger one closes the socket with 1009 | `MAX_MESSAGE_BYTES`, [roco_common.py](../scripts/roco_common.py) |
| At most 8 clients. A page with the workbench open takes two places, because the monitor and the workbench each have a connection | `MAX_CLIENTS`, [roco_common.py](../scripts/roco_common.py) |
| A client whose oldest unsent frame is over 1 s old while its socket is full is disconnected, not given gaps | `MAX_CLIENT_LAG_S`, [roco_common.py](../scripts/roco_common.py) |

v2 keeps all of this. A v1 page (one that never sends the v2 `hello` below) gets exactly today's stream.

## 2. Version negotiation (proposed)

1. On connect the bridge sends today's `hello` unchanged, with one added field: `"protocols": [1, 2]`. `"protocol": 1`
   stays, because the session report prints it ([sessionReport.ts:138](../src/utils/sessionReport.ts#L138)).
2. A v2 page sends `{"type": "hello", "protocol": 2}` only if the bridge's `hello` lists 2. Against a v0.1.x bridge (no
   `protocols` field) the page stays on v1 and shows the G1 only.
3. The bridge answers `{"type": "welcome", "protocol": 2, "limits": {...}}` (the limits of section 6), then sends
   `advertise` with every channel it knows.
4. A page asking for a version the bridge does not have gets `error` `unsupported_protocol` and stays on v1.

| Page | Bridge | Result |
|---|---|---|
| v1 (today) | v2 | today's stream, unchanged |
| v2 | v0.1.x | v1: G1 frames and the v1 text messages |
| v2 | v2 | v2 after the handshake |

A bridge with ROS 2 topics only has no v1 stream. Its `hello` says `"protocol": 2, "protocols": [2], "source": "ros2"`, with `domain`,
`distro`, `rmw` and `path`, so the page shows no G1 state for it. It sends `stats` once a second to every client, also to one
that never said the v2 `hello`, because the page's first socket has no other sign of life.

After the handshake, every binary frame to that client is one of the three framed kinds in section 4. The G1 frame is
then delivered inside a batch on the reserved subscription id 0, still 2092 bytes and in the same layout. This way a
v2 page never has to guess a frame's kind from its length. Right after `welcome` the bridge sends the newest G1 frame, if it has
one; otherwise a paused replay would show nothing. In a replay the receive time is the time at which the bridge played the frame, not
the time in the recording, so it does not go back after a jump. The v1 text messages (`aux`, `fsm`, `replay`, `timeline`)
keep coming, but on a slow link only the newest `aux` and `replay` wait (section 6). A second `hello` is answered with `bad_request`.

## 3. Channels and subscriptions (proposed)

**`advertise`** (bridge → page), on welcome and whenever a topic appears or changes:

```json
{"type": "advertise", "channels": [
  {"id": 7, "topic": "/joint_states", "type": "sensor_msgs/msg/JointState", "encoding": "cdr",
   "schemaEncoding": "ros2msg", "schema": "<the message definition text>",
   "publishers": 1, "qos": {"reliability": "reliable", "durability": "volatile"}}
]}
```

- `id` is the bridge's channel id, a u32 from 1 up. The same topic with the same type keeps its id for as long as the bridge runs,
  also when it goes and comes back. With another type it gets a new id: the bridge sends `unadvertise` for the old one, then
  `advertise`, and nothing of the old type after that. An id is never used for another topic.
- `qos` says what the topic's publishers offer together: `reliable` when every one of them is, `transient_local` when at least one is.
- `schema` is the full definition text, so the page can decode CDR without a type database. When the bridge has none, `schema` is
  empty and `schemaError` is a sentence that names the missing package. A definition over 256 KB, which the page refuses, is treated the same way.
- `publishers` is the number of publishers. The channel is advertised again when it changes.
- The rate is not here, because ROCO reads a topic only while a page shows it. It is in `stats`.
- A long list comes in several messages of about 64 KB. A single definition that is larger goes alone. At most 10 000 topics are listed.

**`unadvertise`** (bridge → page): `{"type": "unadvertise", "ids": [7]}` when the topic's last publisher has gone.
Silence alone never removes a topic, because a topic sent once, such as a robot description, would otherwise vanish.
Subscriptions to it are kept and resume when it comes back.
- **Native path:** the bridge follows the DDS discovery data. A reader's matched status would not do, because a topic nobody reads
  has no reader.
- **rclpy path:** the bridge asks the ROS graph once a second for the topics and the publishers of each
  (`Node.get_publishers_info_by_topic`), so a new topic can take a second longer to appear.
  When ROS cannot describe the publishers of a new topic, because one of them has a name that is not text, `publishers` is a guess (2) and
  the topic is read as best effort, latched and not. When a program has such a name, too, ROS gives no list at all: the topics listed so far go on, and
  new ones appear only after that program has stopped. The bridge says so in the terminal.

**`subscribe`** (page → bridge):

```json
{"type": "subscribe", "subscriptions": [{"id": 1, "channel": 7, "maxHz": 50}]}
```

- The page picks the subscription `id`: a u32 from 1 up. 0 is reserved for the G1 frame.
- `maxHz` is from 0.1 to 1000 and defaults to 50, the v1 frame rate. It holds for **each sender** by itself (below). A sample may
  come up to one period early, as long as the average stays at `maxHz`. So a 50 Hz topic whose timing jitters passes whole at the
  default, and at most 51 samples come in any second. (A strict "one period since the last sample" lets only 63 % through as soon as
  the timing jitters by 0.2 ms.) The others are dropped and counted in `stats`.
- Every subscribe must fit in 4096 bytes (section 1); the page splits a longer one.
- A page has at most one subscription to a topic. For another rate it unsubscribes and subscribes again.
- An id the topic had before a change of type is accepted too, because the page's message may cross the change on its way.

**A sender** is one publisher of the topic, and for `tf2_msgs/msg/TFMessage` and `sensor_msgs/msg/JointState` also the first frame
or joint name in the message. Several programs nearly always share `/tf`, and one program often sends several frames as separate messages.
With one limit for the topic, a frame can stay hidden for minutes (118 s of 120 in a simulation). For these two types the bridge reads
that one name; it decodes nothing else. rclpy does not say which publisher sent a message, so there a topic of another type gets
`maxHz` × publishers in all, and one of its publishers may be shown less often. At most 1000 senders of a subscription are told
apart at once; more than that share one limit.

**Latched samples** (`transient_local`, such as `/tf_static` or `/robot_description`) are sent once by their publisher. So the
bridge keeps the newest of each sender and sends them to every page that subscribes later, for as long as it reads the topic.
They are exempt from `maxHz`, and neither a slow link nor a full batch leaves them out. They do count towards the byte cap: while the topic
still owes bytes, only the newest sample of each sender waits, and that one always arrives. At most 1000 samples and 16 MB of one topic, and 128 MB in all,
are kept; the bridge says on its terminal when a topic has more.

**`unsubscribe`** (page → bridge): `{"type": "unsubscribe", "ids": [1]}`.

**`stats`** (bridge → page), once a second:

```json
{"type": "stats",
 "channels": [{"id": 7, "rateHz": 50.0}],
 "subscriptions": [{"id": 1, "forwarded": 1200, "droppedByRate": 0, "droppedByBytes": 0, "droppedByLag": 0, "oversize": 0}]}
```

- `channels` has only the topics this page subscribes to. `rateHz` is what the publishers send, over the last three seconds.
- The counts run since the subscription began. `droppedByRate`: over `maxHz`. `droppedByBytes`: replaced by a newer one while the
  topic waited for its share of the byte cap. `droppedByLag`: replaced by a newer one while the link was busy. `oversize`: over
  16 MB. The page shows these, so a dropped sample is never silent.
- On a bridge with a G1 frame, subscription 0 is in the list too.
- `stats` comes from a task of its own, so a long replay jump does not look like a lost connection.

## 4. Binary frames (proposed)

All numbers are little-endian. Each frame starts with a 4-byte ASCII tag.

**Batch** (`RCB2`), the data path:

```
"RCB2"  u32 record count
then per record:
  u32 payload length   u32 subscription id   u64 receive time, ns since the Unix epoch (bridge clock)   payload
```

- A record header is 16 bytes. Records are not padded; CDR alignment is relative to the payload start, so the page
  decodes each payload as its own view.
- A batch leaves 5 ms after its first record, or at 64 KB, once the frame before it has left. There is no "at the latest": on a
  slow link that would build a queue of old data.
- The payload is the sample exactly as received (CDR for DDS and ROS 2, the 2092-byte frame for id 0). The bridge decodes nothing on
  the hot path, except the one name that tells senders apart (section 3).

**Part of a large message** (`RCP2`). A sample over 64 KB does not go in a batch but in parts, so nothing waits behind an image:

```
"RCP2"  u32 subscription id   u64 receive time, ns   u32 whole length   u32 offset   bytes
```

- The header is 24 bytes. Every part but the last carries exactly 64 KB (65 536 bytes), and the last one the rest. The whole length is
  at most 16 MB.
- Each client gets one such message at a time, its parts in order from offset 0. A part with offset 0 ends an unfinished message,
  which is then never completed; this happens when the page unsubscribes or the topic changes its type.
- Between two parts the bridge may send text messages and batches.
- Samples of one sender are complete in the order in which they were received, small and large ones alike. Those of different senders
  of a topic can change places while they wait, because a newer sample takes over the turn of the one it replaces (otherwise a fast sender
  could be kept out). There is no fixed limit to how much older a sample can then be. Simulated: 0.2 s with 11 senders on a fast link, 2.5 s
  with 5 senders of 1 MB at 10 Mbit/s, 10 s when they share 1 Mbit/s. The page leaves a point out of a plot when it is up to 5 s older
  than the newest one. After a larger step back (a clock that was set back, or such a very late sample) it starts the plot again.
- The page gives up a message when a part is missing, has the wrong length or says another whole length. It drops
  parts of a subscription it does not have, and forgets a half message when it unsubscribes or the connection ends.

**Why batching is required.** Spike S1 (2026-11-14) sent one WebSocket frame per message at 2000 messages/s and about
1.5 MB/s. With two clients, the bridge fell behind and disconnected the slower one, which was 7.8 s behind. Batching
fixed it: batches averaged 1.6–1.7 messages, and nothing was dropped. S1's record was
`[u32 CDR length][u16 topic id][u64 recv ns][CDR]`. v2 widens the id to a u32 subscription id, the Foxglove shape.

**Asset chunk** (`RCA2`), the reply data of `fetchAsset`:

```
"RCA2"  u32 request id  u64 offset  bytes (at most 64 KB)
```

## 5. `fetchAsset` (proposed)

This message lets the page load meshes and textures of a model the bridge can see on disk: a ROS package, or a folder
given with `--model-dir`.

```json
{"type": "fetchAsset", "requestId": 12, "uri": "package://ur_description/meshes/ur5e/visual/base.dae"}
```

The bridge answers `{"type": "asset", "requestId": 12, "ok": true, "size": 123456, "sha256": "..."}`, then sends
`RCA2` chunks in order. On failure it sends `error` with the `requestId`.

**Path rules.** These are the importer's rules (stage 1.1). The page's zip and folder import uses the same ones.
- `package://name/rest` resolves only to a package the bridge found (the ament index, or a `package.xml` under a
  `--model-dir`). A plain relative path resolves against a `--model-dir`.
- Refused:
  - `file://` and absolute paths;
  - any `..` segment;
  - symlinks that resolve outside their root;
  - anything that is not a regular file.
- An extension allow-list: urdf, xacro, xml, sdf, mjcf, stl, dae, obj, mtl, gltf, glb, bin, png, jpg, jpeg, ktx2.
  USD is not served. A USD robot goes through `roco usd2gltf` (D8), because the page has no reader for its UsdPhysics
  joints. three.js 0.187's `USDLoader` reads meshes and skeletons, but not UsdPhysics.
- At most 64 MB per file and 512 MB per model, matching spike S6's proposed import limit.
- At most 4 requests in flight per client.

Serving files makes local data reachable from the page, so `fetchAsset` obeys the same `AccessPolicy` as the socket
(section 1). Only the roots above are served.

## 6. Limits and errors (proposed)

| Limit | Value | Basis |
|---|---|---|
| Page → bridge message | 4096 bytes (unchanged) | `MAX_MESSAGE_BYTES`, roco_common.py |
| Clients | 8 (unchanged); a page with the workbench open is two | `MAX_CLIENTS`, roco_common.py |
| Subscriptions per client | 64 | proposed |
| Messages per client | the sum of `maxHz` over its subscriptions is at most 4000. Fixed, with no flag | twice S1's load (2000 messages/s) |
| Bytes per client | 4 MB/s, shared by need (below). Fixed, with no flag; provisional | S1 sent 1.5 MB/s |
| One record's payload | 16 MB; larger samples are counted as `oversize` and not sent | proposed (camera images and point clouds) |
| Slow client, v1 | disconnected at 1 s behind (unchanged) | `MAX_CLIENT_LAG_S`, roco_common.py |
| Slow client, v2 | gets the newest data (below); disconnected when it takes no bytes at all for 10 s, or when over 4 MB of text that must not be lost waits for it | the 1 s rule ends a 10 Mbit/s connection with images again and again |
| Waiting for one v2 client | 1000 records and 4 MB of small messages, 64 MB of large ones; latched ones apart, up to 128 MB | memory |
| Replay commands that wait | 256 for all clients; more are dropped (only a jump makes them wait) | each one is answered to every client |
| Asset | 64 MB per file, 512 MB per model, 4 in flight | S6 proposed limits |

A subscribe that would take the sum of `maxHz` over 4000 is refused with `rate_limit`; nothing already flowing is cut. The
page can lower `maxHz` and try again. The sum counts what the page asks for. A topic with several senders can bring more (section 3).

**The byte cap is applied while data flows**, because the bridge does not know a topic's size at `subscribe`. Four times a second it
looks at what each shown topic brought in the last second. A topic that needs less than an equal part gets all it needs; the others
share the rest evenly. A sample may go when its topic owes nothing, and the topic then pays it back, so one larger than the whole
budget still goes. What a topic still owes counts as need, so a large map every few seconds is not forgotten. A sample
that has to wait is replaced by a newer one of the same sender. So cameras get fewer images, never none, and small topics lose
nothing, except for a moment when a topic starts.

In made-up time, with 24 topics shown beside a camera: an 11 kB `/tf` keeps 49.9 of 50 Hz. Two cameras get 2 images/s each. A 10 MB
map every 5 s beside a camera comes at least every 10 s.

**A slow link gets the newest data.** The bridge puts a frame together only when the client's socket can take one, so nothing old
waits behind an image. When a batch could not leave because the frame before it was still unsent, and its oldest record has waited over 20 ms,
only the newest record of each sender stays in it. Nothing is replaced during the normal 5 ms of collecting, so a fast link
loses nothing. Of the `stats`, `replay` and `aux` texts only the newest waits, but an `aux` with `alertEvents` is never replaced,
because each alert event is sent once.

**The page's rule for a lost connection:** nothing at all for 3 s, `stats` included. The workbench then connects again, and so does the header's connection to a ROS 2 bridge. A page that was itself
held up (busy, or the computer slept) starts the 3 s anew, because messages may wait unread.
**Every frame is a sign of life, a part of a large message too.** A page that decides whether the connection is lost has to count
all of them.

Values come late on a slow link, because the sockets' own buffers fill: about 0.2 s at 10 Mbit/s and 1.3 s at 2 Mbit/s. Each time a large message
follows a quiet moment, several of its parts fit into the empty buffers before there is anything to send between them. At 1 Mbit/s that
holds back the small topics for up to about 3 s. Below 1 Mbit/s the page may say that the connection was lost, because one whole message can take longer than the 3 s it waits.

**Provisional byte cap.** S1 measured small messages only. One raw 640×480 `rgb8` image is 921 600 bytes, so 4 MB/s
allows about 4 such images a second. The cap is frozen only after the page, the bridge and the network have been measured with
images and point clouds. The page is done (next paragraph).

**What the page takes in (measured 2026-12-22).** Chrome on a 14-core laptop, one shown topic, a local WebSocket: raw 640×480 `rgb8`
images and 1 MB point clouds arrived at 100 MB/s with none lost, and 99 of 100 frames were drawn within 17 ms. Asked for 200 MB/s,
the page got 171 MB/s and took 573 of 585 images. So up to 100 MB/s the page is not the limit. The bridge and the network are not measured
yet, and the cap stays provisional until they are.

**Measured cost at the caps.**
- S1, native cyclonedds 0.10.2 bridge, 2000 messages/s: 15% of one core with no clients, 28% with two. Latency from
  stamp to client was p50 0.2 ms and p99 about 0.4 ms.
- The rclpy path costs 18–20% of a core for the same load with one client, on Humble with Cyclone DDS and with Fast DDS (measured
  2026-12-31). S1 had measured 107–114%; most of that was rclpy's executor, so the bridge waits for and takes the messages itself. Looking at a graph
  of 3000 topics once a second adds about 13%.
- Page worker decode: about 17–18 µs per JointState and 4 µs per Imu. 4000 JointState messages/s is therefore about 7%
  of the worker.
- The scratch page's memory grew about 70 MB in 30 s, so the real page must bound its buffers.

**Errors** (bridge → page): `{"type": "error", "code": "...", "message": "...", "requestId": 12}`. `requestId` is present
only for `fetchAsset`.

| Code | When |
|---|---|
| `bad_request` | not JSON, or a field is missing or of the wrong type |
| `unknown_type` | a `type` the bridge does not handle (this includes any attempt to publish; see section 7) |
| `unsupported_protocol` | the `hello` asks for a version the bridge lacks |
| `unknown_channel` | subscribe to a channel id never advertised, or forgotten after very many changes |
| `duplicate_subscription` | a subscription id already in use on this client, or a second subscription to the same topic |
| `too_many_subscriptions` | over 64 |
| `rate_limit` | `maxHz` out of range, or the per-client caps |
| `not_found` | `fetchAsset`: no such package or file, or this bridge serves no files |
| `forbidden_path` | `fetchAsset`: breaks a path rule |
| `too_large` | `fetchAsset`: over the size limits |
| `busy` | `fetchAsset`: 4 requests already in flight |

The close codes stay as they are today; for example, 1009 is still sent for an inbound message over 4096 bytes.

## 7. Read-only guarantee

**Protocol v2 has no operation that writes to the robot.**
- The page may send only five messages:
  - `hello`;
  - `subscribe`;
  - `unsubscribe`;
  - `fetchAsset`;
  - `replay_control` (v1, replay only).
- There is no publish, no service call, no parameter set and no action goal.
- Any other `type` is answered with `unknown_type` on v2. On v1 it is ignored, as today.

The bridge cannot write even if asked:
- **v1 and the native DDS path:** they keep `install_no_publisher_guard` ([roco_dds_bridge.py](../scripts/roco_dds_bridge.py)),
  which makes every way of creating a DDS writer raise.
- **The rclpy path** (`rclpy_read_only_guard` and `read_only_node` in [roco_ros2.py](../scripts/roco_ros2.py)):
  - Its node is created with `enable_rosout=False` and `start_parameter_services=False`. Both are keyword arguments of
    rclpy's `Node`. So the node has no `/rosout` writer and serves no parameter services. The type description service of
    Jazzy and later is switched off by its parameter.
  - `Node` still creates a `/parameter_events` publisher, whatever the options say. ROCO's node class hands out a stub in its
    place, which sends nothing.
  - Before any node exists, a guard makes the parts of rclpy that every publisher, service, client and action is built on raise.
  - `scripts/check_ros2.py` tries nine ways of creating one, and counts 0 publishers and 0 services of the node in the ROS graph, on Humble,
    Jazzy and Lyrical. Without the guard and the stub the same check counts them.
  - The RMW itself writes one thing that ROCO cannot switch off: `ros_discovery_info`, which tells other ROS programs that the node exists and what it
    reads. Every ROS node has it.

DDS discovery's built-in endpoints still exist, as they do in v1. They carry discovery data only, never samples.

## 8. Commands and flags (all proposed)

| Proposal | What it does | Stage |
|---|---|---|
| `roco ros2 [--domain N] [--topics GLOB ...] [--path native\|rclpy] [--model-dir DIR ...] [--port P] [--web-port P] [--open]` | Read-only ROS 2 monitor over protocol v2. **Default `native`** (decided 2026-11-14): cyclonedds 0.10.x reads ROS 2 topics as `rt/<name>`, which cost 15–28% in S1. It uses `rclpy` (18–20%) where cyclonedds 0.10.x is not installed (Jazzy and Lyrical have none for their Python), and where DDS alone does not show the topics: rmw_zenoh, a Fast DDS profile file, a discovery server, or ROS security. | 1.4 |
| `roco doctor [--json]` | Prints checks and changes nothing. See the list below. | 1.4 |
| `--model-dir DIR` on `sim`, `robot`, `replay` and `ros2` | A root for `fetchAsset` (section 5). | 1.4 |
| `roco record --format mcap\|csv` | New recordings in MCAP (D14), with CSV still available. v1 CSV recordings still play. | 1.5 |
| `roco usd2gltf IN OUT` | Converts a USD robot to glTF plus a joints file, for the page. Needs the optional `roco[usd]` (D8). | 1.6 |

`roco doctor` checks:
- the Python version and whether the `dds` extra is importable;
- which `libddsc` is loaded. S1 found two identical copies, one of them in user site-packages, and plain `python3`
  loads that one first;
- `ROS_DOMAIN_ID`, `RMW_IMPLEMENTATION` and `ROS_LOCALHOST_ONLY`, and whether `CYCLONEDDS_URI` selects `lo` while
  `ROS_LOCALHOST_ONLY=1`. On Humble, that pair stops the Cyclone RMW with "lo: the same interface may not be selected
  twice" (S1);
- which cyclonedds version would meet which on `lo`. 11.x sends discovery only to multicast there and 0.10.x uses
  unicast, so by default they never see each other. When 11.1.0 was made to find a 0.10.x simulator, it crashed the
  simulator (S2). The native path therefore stays on 0.10.x (D9);
- whether ports 8765 and the page port are free, and what holds them. A clash with foxglove_bridge is named (D6);
- the network interfaces.

The existing commands (`sim`, `robot`, `replay`, `demo`, `record`) keep their flags and behaviour.

## 9. Decisions (2026-11-14)

Section 10 changes some of them.

1. **The G1 frame on v2 pages:** it uses the reserved subscription id 0 and is not an ordinary channel. The frame is
   built by the bridge from lowstate plus odometry (`pack_roco_frame`), not forwarded from one topic, and v1's path stays
   untouched.
2. **When a topic goes:** when its last publisher has gone, not after a silence (section 3).
3. **Per-client caps:** fixed, with no flag. The byte cap stays provisional: the page's side was measured on
   2026-12-22, and the bridge's side is still to do (section 6).
4. **USD:** not served by `fetchAsset`; it goes through `roco usd2gltf` (section 5).
5. **`roco ros2` path:** native cyclonedds by default, with rclpy as the fallback where DDS is not on the network
   (section 8).

## 10. Changes since the design

**2026-12-28** (sixteen, before any bridge spoke v2): a topic goes by discovery data, not by a reader's status (§3); the shape of `stats` (§3);
the byte cap shared by need while data flows (§6); rates only for subscribed topics (§3); `publishers` and `schemaError` (§3); the
`hello` of a bridge with ROS 2 only (§2); latched samples kept by the bridge (§3); a batch leaves after 5 ms or at 64 KB (§4); the newest G1 frame
after `welcome` (§2); `maxHz` with one period of allowance (§3); the newest data on a slow link, and the 10 s rule (§6); channel ids
that come back (§3); `stats` from a task of its own (§3); limits per sender (§3); large messages in parts (§4); the stub for the publisher
that rclpy always creates, and the test for 0 publishers (§7).

**2026-12-29** (while it was built): latched samples count towards the byte cap, because otherwise a camera that is `transient_local`
gets round it (§3); every part but the last holds exactly 64 KB, so the page can check each one by itself (§4); the bounds on what is
kept and on what waits (§3, §6); one subscription per topic, so a short message cannot make the bridge hand out the same samples 64 times (§3);
the order holds for each sender, not across the senders of a topic (§4); the receive time in a replay is when the bridge played the frame
(§2); at most 256 replay commands wait during a jump (§6).
