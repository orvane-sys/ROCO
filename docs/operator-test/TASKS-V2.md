# Workbench tasks for the usability test (draft)

For the facilitator. These add to [PROTOCOL.md](PROTOCOL.md), which keeps the method (say-this script, no hints, observer,
`results.csv` columns, the three closing questions, "if you are testing alone"). PROTOCOL.md's tasks are about reading a G1
run; these are about the [topic workbench](../workbench.md) of version 2. They have to show two things: every task can be done
**by keyboard alone**, with the time recorded, and the workbench can be used with a real screen reader.

**Status: draft.** The workbench is not in a release yet, so test a build of the current source. The tasks cover opening files,
the topic list, the messages and the plots. There are no tasks yet for playback, saved layouts or moving the 3D model with a
topic. Answer keys below are left blank on purpose: fill them from your own rehearsal on the build you test, as PROTOCOL.md
does, and do not reuse numbers from another build.

## Setup

1. Build: `npm run build`, then `npm run preview`; use a clean browser profile for each participant (no saved settings,
   text size 100 %) and a window at least 1024 px wide, because the **Topics** button is not shown below that.
2. Data: an `.mcap` recording with at least five topics and one numeric field that changes over time. Any public rosbag2 MCAP
   with ROS 2 message definitions (`ros2msg`) works. Do not put it in the repository. If you have none, give the participant
   `public/demo/workbench-sample.mcap` (20 s, computed, not from a robot). It has only two topics, `/joint_states` and
   `/imu/data`, so task V3 is too easy with it: write "sample" in the notes of that row.
3. A robot model file for task V1: any URDF or MJCF robot, for example a zip of its folder
   ([what can be imported](../import-formats.md)).
4. Rehearse every task yourself and write down the answer key at the bottom of this file, outside the repository copy if it
   names private recordings.
5. Say to the participant, and nothing more: "We are testing the screen, not you. I will not help. Tell me when you are
   stuck, and we move on."

## Conditions

Each participant uses their own way of working, and the row says which: `mouse`, `keyboard` or `screenreader`. A participant
who uses a keyboard only or a screen reader does every task that way. Others do tasks V1 to V6 with the mouse first, then
repeat V1, V3 and V5 with the keyboard only (do not tell them the shortcuts).

For a screen reader, record the name of the reader and the browser in the notes. Time is recorded but is not a target for
screen-reader runs; what matters is whether the task can be done and what the reader said.

## Tasks

Limits are a guide for when to stop a task, not a score. `pass` = completed without help inside the limit.

| # | Say this | What a pass looks like | Limit |
|---|---|---|---|
| V1 | "Open this robot file and tell me how many joints it has." (give the file) | The robot is shown and the count is right (from the joint panel or the import report) | 2 min |
| V2 | "Now open this recording." | The topic list is shown | 1 min |
| V3 | "Find the topic called ___ and tell me its type and how often it publishes." | Right type and about the right rate | 1 min |
| V4 | "Show that topic's contents and tell me the value of ___." | The right value, read from the inspector | 1 min |
| V5 | "Draw a plot of ___ and tell me whether it goes up, down or stays flat." | A plot of that field exists and the trend is right | 1 min |
| V6 | "Take that plot away." | The plot is removed and the participant knows it is gone | 30 s |

Notes to write for every task, in the participant's words: where they looked first, the wrong paths, anything the screen
said that they did not understand, anything they looked for that was not there.

## What to watch for, by condition

- **Keyboard only:** a control that cannot be reached; a place where focus disappears or jumps to the top of the page; a
  control with no visible focus mark; a dialog that does not return focus; a shortcut they expected that does not exist.
  Write down the exact key presses that failed.
- **Screen reader:** a control read with no name or the wrong name; a plot read as only "image" with no useful summary; a
  change on screen (a new plot, a removed one, an error) that was not spoken; a list that is read in an order that does not
  match the screen. Write down what the reader said, word for word.
- **Everyone:** a point where the person says "where is…", a confused pause over about five seconds, or a task finished with
  the wrong answer and full confidence. The last is the most serious.

## Recording the rows

Add the rows to `results.csv` by hand. `observer.html` has only the tasks of PROTOCOL.md; you can use its timer, but it cannot
record these rows. One row per task: `participant, condition, task, scene, pass, seconds, help, notes`, with `task` =
`workbench` and `scene` = `V1` to `V6`. Codes only, no names.

`node scripts/summarize-operator-test.mjs docs/operator-test/results.csv` prints the counts. It has two workbench targets:
V1 to V6 done without help inside the limits above (a screen-reader row has no time target), and V1 to V6 by keyboard alone
with the time written. A row with an unknown scene such as `V9`, or a keyboard row with no seconds, counts as a miss, so check
the scene and write the time. Keyboard and screen-reader rows also count in the existing "Keyboard only / screen reader"
target.

After the tasks ask the three closing questions from PROTOCOL.md and write the answers verbatim.

## What counts as done

- at least three participants who are not the builder, one of them keyboard only, are in `results.csv`;
- every task V1 to V6 was attempted by keyboard alone, with the time recorded;
- a screen-reader pass is written up in [screen-reader-test.md](../screen-reader-test.md), **or** ROCO's documentation says
  plainly that none was done;
- the problems found are listed, ranked by how many people hit them, and the top ones are fixed and re-run with a new
  person.

Counts only ("2 of 3"), never percentages from this sample, and a pass here never means the screen is safe.

## Answer keys (fill in at rehearsal)

| Task | Participant is asked about | Right answer on this build |
|---|---|---|
| V1 | the joint count of the model file | |
| V3 | topic name, its type and rate | |
| V4 | topic field and its value | |
| V5 | plotted field and its trend | |
