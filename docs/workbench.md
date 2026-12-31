# The topic workbench (draft)

The workbench lists the topics of a recording or a robot, shows their messages, plots their fields and can move the 3D model
from them. **It is not in a release yet: v0.2.0 does not have it.**

What works today:

| Source | State |
|---|---|
| A recording (`.mcap`), from any robot | works, in the browser tab |
| A ROCO bridge | one topic, the G1 frame (`roco sim`, `robot` and `replay`), over [protocol v2](protocol-v2.md). Every released bridge, v0.2.0 included, speaks protocol 1 only and has none. A bridge takes 8 connections and a page with the workbench open uses two, so four such pages fill it |
| A ROS 2 robot | planned |

ROS 2 support is planned; ROCO v0.2.0 monitors Unitree G1 over DDS.

- **It only reads.** The page can list, subscribe and unsubscribe. There is no publish, service call, parameter or action
  goal (see [Read-only guarantee](protocol-v2.md#7-read-only-guarantee)).
- **A recording stays on your PC.** The tab reads the file; nothing is uploaded.
- The G1 monitor is still what opens first, and the workbench is loaded only when you open it.

## Opening it

- **On the start screen,** under "What do you want to look at?", press **Open a recording** or **Topic workbench** on the
  *A recording* card.
- **In the top bar,** press the **Topics** button. It is there on windows at least 1024 px wide, and shows only its icon below
  1536 px. The same button, then named **G1 monitor**, goes back.
- **From the command palette** (`Ctrl+K`), choose *Topic workbench*.

## Recordings

Press **Open a recording**, or drop an `.mcap` file on the workbench or its 3D view. It opens paused, with a fresh view. A
bridge connection goes on in the background and comes back when you close the recording.

While a recording is open, the header and the alerts still describe the robot, simulator, replay or sample ROCO is connected
to; a line above the workbench says so.

No recording at hand? In the workbench, press **Try a sample recording**: 20 s of G1 joint angles that are computed, not from a
robot. Choose `/joint_states` under [Moving the 3D model](#moving-the-3d-model): all 29 joints are linked, and 9 of them move
(2 are held at a fixed angle and 18 stay at 0).

**Playing:**
- Speeds are 0.25, 0.5, 1, 2, 4 and 8×. When the PC cannot keep up, playback slows down and says so; it does not skip messages
  to catch up.
- With the position slider in focus, the arrow keys move 0.1 s and Page Up and Page Down 1 s. A drag moves the recording when
  you let go.
- After a jump, the plots are filled from the time before the new position. Reading back stops at 64 MB or 1.5 s, and a note
  says where the plot starts.

**Which files:**
- MCAP with zstd, lz4 or no compression.
- Topics recorded as `cdr` with `ros2msg` schemas are decoded. Others are listed, with what they use, but not shown.
- When a topic is in the file with several types, the one with the most messages is shown, and a note says so.
- A file without an index (a recorder that was stopped hard) is read through once. It can play meanwhile; jumping works when
  that is done.
- From a file that is cut off or damaged, what could be read is shown, with a warning. A damaged place stops playback, up to
  about 2 s before the damage. Jumping past it works.

**Limits,** each ending in a message that names it:

| What | Limit |
|---|---|
| File | 2 GB. The message gives the `mcap filter` command that cuts out a part |
| One chunk, unpacked | 64 MB |
| Chunks that cover the same time, together | 256 MB |
| One message | 16 MB |
| Topics | 10,000 |
| Chunks | 1,000,000 |

**Measured** on a 14-core laptop with 30 GB of memory, uncompressed files, software drawing (2026-12-23):

| File | First plot | Jump, 95 of 100 within | Memory at most (page and its workers) |
|---|---|---|---|
| 515 MB | 1.1 s | 285 ms | 97 MB |
| 2036 MB | 1.1 s | 285 ms | 97 MB |
| 514 MB, no index | 1.1 s (jumping after 1.7 s) | 338 ms | 120 MB |

Files whose large chunks all cover the same time are much heavier. With four 60 MB chunks at once, memory reached 598 MB.
When those chunks were zstd-packed, playback ran at about a fifth of real time and a jump took 5.7 s, or up to 41 s with no
index.

Frame rate on that laptop, in a visible Chrome window drawn by its Intel graphics, with 20 plotted fields and the 3D model:
59.7 frames a second, and 99 of 100 frames within 16.8 ms (2026-12-23).

## Topics

The table shows each topic's name, type and rate. Filter it by words in the name or type, by type, or to topics that have data.
**Show** starts reading a topic, and up to 64 can be shown at once. The table draws the first 400 matches; filter to see others.

- *Publishers* is blank for a recording and for the G1 frame: neither says how many there are.
- Each shown topic is read at up to 50 messages a second. A faster topic is thinned, in a recording too.

With a bridge there are also a bandwidth and an age column, and **Show a topic by name**. A name nobody publishes yet stays as
"Waiting for a publisher", with the usual reasons, and is shown when it appears.

- A bridge measures the rate only of the topics you show. The others say "not measured until shown", and *Has data* keeps them.
- When the bridge has no definition of a type, the row says which package is missing.
- When a topic brings more than the bridge or the link lets through, the row counts the messages that were left out. The newest ones come.
- On a link that is too slow, messages arrive late instead of not at all. From 1 s on the page says how late, the age includes it, and the
  3D view says "Late values from topic …". The delay is measured against the quickest message since the connection began, because the
  robot's clock and yours differ. A link that was slow from the beginning therefore looks quicker than it is.
- A bridge that sends nothing at all for 3 s is reported as lost, and the page connects again by itself.

## Messages

The inspector shows the newest message as a tree, updated at most 30 times a second. In a recording that is the newest message
before the current position.

- Lists with more than 32 items are folded to a count, a range and the first 8.
- Numbers show 6 significant digits. **Copy** gives the exact value.
- **Plot** adds a number or a true/false value to the plots.
- **Copy ros2 topic echo** copies the command for that topic. ROCO does not run it.

## Plots

**Find a field** searches the numeric fields of all topics; Enter plots the selected one. An item of a list with no fixed length
needs its index first. Each field gets a small plot with its own scale.

- The window is 5, 10, 30 or 60 s, with up to 64 fields.
- Each field is drawn raw, as its rate of change, or as a moving average of 5.
- **Radians shown as degrees** is on by default for angle fields such as yaw and joint positions.
- A line breaks where messages are missing: a gap over 3 times the usual spacing, and at least 0.25 s.
- A field keeps 4,096 points, at most 200 a second. When that is less than the window, the plot says where it starts.
- The time axis is the recording's log time, or the time the bridge received the message.
- **Pause** (with a bridge) holds the view while new data is still kept, and **Look back** moves through it.
- **Export CSV** saves the window as it is drawn.

## Moving the 3D model

**Move the 3D model with a topic** works with the G1 and with an [imported robot](import-formats.md). Choose a topic:

| Topic type | How joints are matched |
|---|---|
| `sensor_msgs/msg/JointState` | by name: exact, then ignoring case, punctuation and a `_joint` ending, then without a `prefix/` |
| Unitree `LowState` (`unitree_hg`, `unitree_go`) | by motor number. For an imported robot this follows the order in its file, so check it |
| TF | not moved: the table only shows which link each frame means |

ROCO suggests a mapping. For each joint you can change the topic joint, **Reversed**, the unit (rad or degrees, m or mm) and the
offset. The table also names joints that will not move, and why. Nothing moves until you press **Use this mapping**. A
mapping you used before for the same model and topic is taken up again at once.

- The model stands at the last received pose; nothing is smoothed or guessed. After 2 s without a message, the page says so.
- The model's base stays where it is.
- Mappings are kept in this browser, for up to 50 models. **Export mapping** and **Import mapping** move one to another PC. A
  file for another model is refused.

## Layouts

A layout holds the shown topics, the plots and how they are drawn, the window, the inspected topic and the topic that moves the
model. **Save as…** keeps it in this browser, up to 20 per robot. **Export** and **Import** use a `.json` file. A layout for
another robot is refused, and a recording that lacks some of its topics is named in a note.

## Not there yet

- Pictures from camera topics, point clouds, a TF tree, `/diagnostics` and alerts.
- Any way to change a topic's 50 messages a second on the page.
- Topics from a live robot other than the G1 frame.
