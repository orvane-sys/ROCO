# Changelog

All notable changes to ROCO. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

A topic workbench in the page: open a recording from any robot, read its messages, plot its fields and move the 3D model from
them. [docs/workbench.md](docs/workbench.md) describes it. The G1 bridge offers it one topic, the G1 frame, over
[protocol v2](docs/protocol-v2.md). ROS 2 support is planned; ROCO v0.2.0 monitors Unitree G1 over DDS.

### Added
- A start screen that asks what you want to look at: a model file, a ROS 2 robot (planned), a Unitree robot or a recording.
- The topic workbench, from the start screen, the **Topics** button or the command palette. The G1 monitor stays the default.
- `.mcap` recordings up to 2 GB, read in the browser tab with nothing uploaded: play at 0.25 to 8×, jump, and look back. Files
  with no index, a cut-off end or damage show what could be read, with a warning.
- **Try a sample recording** in the workbench: 20 s of computed G1 joint angles, not from a robot. All 29 joints are linked to
  the 3D model, and 9 of them move.
- A topic list with filters, and an inspector that shows the newest message as a tree, with **Copy** and
  **Copy ros2 topic echo**.
- Plots of up to 64 numeric fields over 5 to 60 s, raw, as a rate of change or as a moving average, with a field search and
  **Export CSV**.
- **Move the 3D model with a topic:** a joint mapping from JointState or Unitree LowState messages, suggested by name or motor
  number, with direction, unit and offset for each joint.
- Layouts and joint mappings, kept in the browser for each robot, with export and import as files.
- While a recording is open in the workbench, a line above it says whose state and alerts the header shows.
- With a bridge that serves topics only (ROS 2, in development), the page is the workbench alone: no drive panel, no G1 state and no false
  alarm about it. It says when that bridge is silent or gone, how late the data comes on a slow link, how many messages were left out,
  and which package is missing for a type.

### Fixed
- A part of the page that cannot be loaded, as after an update of ROCO while the page was open, no longer leaves the page blank
  with the robot's state and alerts gone. The page says why, and **Reload the page** first checks that ROCO's server answers.

## [0.2.0] - 2026-12-17

Robot import takes SDFormat and zips, reads xacro and MuJoCo files the way their own tools do, and reports what it changed. A
model check, joint sliders, import from a GitHub link, and ROCO on PyPI as `roco-telemetry`.
[docs/import-formats.md](docs/import-formats.md) lists the formats, features and limits.

### Added
- A model check after each import: masses, inertias, joint axes and limits, mesh scales and heavy collision meshes, each
  finding with what to change. A revolute or prismatic joint with no `<limit>` is a warning (`no-limit`): MuJoCo and ROCO
  take it as unlimited, ROS tools refuse it. Masses and inertias are judged as MuJoCo 3.17.0 (URDF, xacro, MJCF) or Gazebo (SDFormat) does,
  and the corpus check holds it to MuJoCo's verdict on 12 robots and 36 broken copies.
- **Pose joints** in the 3D view: a slider for each movable joint, only when no live robot data is coming in (no bridge, the
  sample or a replay). Only the view changes, with a "Posed by hand — not live data" badge, and live data stops it. Each
  slider has a box to type a value in; the arrow keys move 1° (or 1 mm) and Page Up and Page Down 10. Joints with no range
  are named under "Not posable (no limits in file)".
- `roco sim` and `roco robot` take `--domain N`, for a DDS domain other than 0.
- Import from a link to a public GitHub repository (a file or folder, at a branch, tag or commit), with a confirm card before
  any mesh is downloaded, and **Copy link** for a page link fixed to that commit, which only fills the field when opened.
- ROCO on PyPI as `roco-telemetry` (`pipx install roco-telemetry`), uploaded by the release workflow through trusted
  publishing.
- SDFormat (`.sdf`, 1.4–1.11) import: nested models, includes from the import, poses `relative_to` frames, and universal joints
  as two revolute joints.
- Zip import. Zips are unpacked in a worker, one file at a time, and a zip bomb, a path out of the folder, a symbolic link,
  an encrypted zip or a bad checksum is refused with its reason.
- An import report in the dialog: problems, limits, unsupported parts, approximations and guessed files, with
  **Download report**.
- A form for a xacro's arguments, to fill in or change them and import again.
- When a robot looks to be in millimetres or modelled Y-up, the 3D view offers a fix. It changes nothing until you press
  **Fix**.
- Limits for untrusted files (sizes, XML entities, xacro expansion, nesting, a 30 s time limit and a triangle warning), each
  ending the import with a named reason instead of a hung tab.
- `npm run check:import`: fixtures, hostile files, and 12 public robots compared with `mujoco` 3.17.0 and `xacro` 2.1.1.
  CI runs it on five of them.

### Changed
- MuJoCo MJCF import is rewritten to follow MuJoCo's compiler: includes, default classes, `childclass`, frames, every
  orientation form, `fromto`, capsules, ellipsoids, mesh scale and bodies with several joints. Free and ball joints and other
  approximations are reported.
- xacro import follows Python xacro 2.1.1: Python expressions, `load_yaml`, namespaced includes, `xacro:call`,
  `xacro:element`, `xacro:attribute` and `$(eval)`. One bad line is reported instead of failing the whole import.
- Meshes and includes are found by `package://`, `model://`, `file://`, `$(find)`, relative or absolute path, among the
  imported files only, and each guess is reported.
- Robots with more than 35 movable joints import: the joints past the 35 motor slots show no data unless the bridge names
  them. Robots with no movable joints, such as drones, import as one rigid body.
- Dropping files on the 3D view opens the import dialog, so the report and the model check show.
- The wheel and the pipx environment are named `roco-telemetry` (the wheel file `roco_telemetry-…whl`); the commands `roco`
  and `roco-dds-bridge` are unchanged. From 0.1.x, run `pipx uninstall roco` first.
- The importer is loaded only when it is used, so the first visit downloads less.
- An imported robot whose links chain more than 500 deep is refused, because the 3D view could not draw it.
- On native Windows, `roco`, `roco record` and `roco-dds-bridge` stop at once with a message that points to WSL2 and the live
  demo.

### Fixed
- An imported biped's or quadruped's standing height is measured from its meshes, so it stands on the floor.
- A robot whose joints form a loop no longer hangs the tab; the import report names the loop and any link with two parent
  joints.
- The 3D view shows each joint where the data puts it, even outside the model's limits. It used to stop at the limits, and at
  0 for a joint with no `<limit>`.
- A value the source does not send is shown as "—" or "No data", not invented: a joint's temperature (it was 38 °C), the
  battery and the ping.
- MJCF and SDFormat joints with no limits are written as unlimited: a slide gets ±1000 m instead of ±π m, `limited="true"`
  with no range counts as unlimited, and effort and velocity are 0 (unknown) instead of 100 and 10.
- A joint card with no range to draw says "Range: no limits" instead of a broken position bar.

### Security
- The page's Content Security Policy lets it connect to `api.github.com` and `raw.githubusercontent.com`, for GitHub links
  only, and to no other new host.

## [0.1.3] - 2026-11-13

Upkeep: newer three.js and Vite, newer GitHub Actions, and lint that fails on any warning.

### Changed
- three.js 0.187, Vite 8.3.6 and other minor updates.
- `npm run lint` fails on any oxlint warning.
- The workflows use actions/checkout 7, setup-node 7, setup-python 7, upload-pages-artifact 5 and deploy-pages 5.

## [0.1.2] - 2026-11-13

`roco demo` and `roco record`, a Quick start for each way in, a bridge that keeps 50 frames a second, and releases with
checksums and signed provenance.

### Added
- `roco demo` plays the sample recording from your own PC, with no robot and no internet.
- `roco record IFACE OUT` records `rt/lowstate` and `rt/lowcmd` to CSV files that `roco replay` plays. It only subscribes,
  writes only into OUT (never into the deploy folder, never over a recording) and writes in batches every 0.2 s.
- `--ctrl-log FILE` on `roco sim` and `roco robot`, for a `g1_ctrl` log that is not in the deploy folder.
- The README has a Quick start for each way in (no robot, the simulator, the robot, a recording), a supported-platform line,
  a Controller state section, a Deploy folder section and a Troubleshooting table. The checks, regression tests and
  performance tools moved to CONTRIBUTING.md.
- `docs/recording-format.md` describes the recording files ROCO replays, so other tools can write them.
- SECURITY.md and the README say that a bridge token travels in the address over plain `ws://`, and suggest an SSH tunnel for
  watching from another PC. The page sends no referrer.
- Dependabot proposes weekly updates for the npm packages, the GitHub Actions and the Python packages: one grouped pull
  request for minor and patch updates, one per major update, each release at least 7 days old. cyclonedds stays at 0.10.2,
  which unitree_sdk2py needs. It leaves the setuptools build requirement alone, and keeps `@types/node` on its major
  (CI runs Node 22).
- CodeQL scans the page, the Python scripts and the workflows on every push and pull request to `main`, and weekly.
- Each release lists `SHA256SUMS` and a signed build provenance attestation for the wheel and the page zip. The README shows
  how to check a download with `sha256sum` and `gh attestation verify`. The release workflow can be run by hand as a dry run
  that builds, checksums and attests, and publishes nothing.
- The page has a Content Security Policy: it runs only its own scripts, connects only to itself and the bridge, and loads no
  plugin. The browser checks fail on anything the policy blocks.

### Changed
- The GitHub workflows run each action at a fixed commit (named by its release in a comment), so a moved tag cannot change what CI
  or a release runs. `npm run lint` fails on an action that is not pinned.
- CI runs once for a Dependabot pull request, not a second time for the push to its branch.
- The bridge finds the deploy folder on its own: `--deploy-dir` or `ROCO_DEPLOY_DIR`, else `~/unitree_rl_mjlab/deploy_lock`,
  else `~/unitree_rl_mjlab/deploy` (the folder Unitree's repository ships). It prints the folder it uses. Robot data uses
  `config.yaml` when there is no `config_hw.yaml`.
- The abort is given as LT+B on the remote first (Unitree's default), and `p` only for `g1_ctrl` builds that have the keyboard
  abort: in the tour, the alerts, the abort checks and Help.
- Without a controller log, the page and the bridge say how to get one from Unitree's `g1_ctrl` (run it through `tee`).
- The tour's first step says that a recorded simulator run can be played with no robot, and where to start with your own G1.
- Operator test: the glance-drill pictures are retaken from the current page, and the answer keys for tasks 1 and 2 are
  re-read (the simulated fall's first alert now shows as Tilt, at the same moment as the ankle pitch ranges).

### Fixed
- The bridge sends 50 frames a second, as set (it sent 47 to 48), with no frame dropped. It reads DDS every 10 ms instead of
  20 ms, so live data reaches the page sooner: about 5 ms, and 12 ms at worst for 99 % of frames (was 12 ms and 22 ms).
  Reading DDS twice as often costs a little CPU: about 3 to 4 points of one core on a slow, busy PC (25 % became 28.5 %).
- The page's warnings about a robot model or controller config that could not be read showed the file's full path on this PC.
  They now show it as the rest of the page does (`deploy/...`, or only the file name).
- The launcher printed a `ConnectionResetError` traceback when a browser stopped a download part way.
- The 3D view's badge while a replay is paused ("Paused at 82.5 s / 236.2 s") stays inside its box: the robot's name gives way
  first. It ran past the edge on recordings of a few minutes at 1366 and 1440 px.
- Importing a robot file whose header repeats comments could freeze the tab for seconds (CodeQL). The file type is now read in
  one pass, and a URDF that starts with a comment and has one before its `<mujoco>` block is no longer taken for MJCF.
- A `\` before a `|` in a mark note or a name no longer breaks a table of the saved session report.

## [0.1.1] - 2026-11-12

A clearer page, a 3D robot that stands on the floor, and a hosted demo that crosses no limit.

### Added
- Every action has a control in sight, labelled in words: Help, Display and Settings in the header, Take the tour on the sample
  banner, and stage names on the guided checks' Previous and Next buttons. Help lists every action with where its control is and
  its key.
- A Follow heading button on the 3D view. The camera stays still unless it is on, and the choice is remembered.
- `scripts/make_sim_demo.py` records the simulator run the hosted demo is cut from, and `scripts/capture_demo.py --procedure`
  picks the checklist a sample opens on.

### Changed
- The hosted demo is now 60 s of the simulated G1 (MuJoCo) driven by the real g1_ctrl controller: it stands and squats twice,
  with no stop limit crossed. It opens on the simulator checklist, and `npm run lint` fails a sample that crosses one.
  `capture_demo.py` leaves out g1_ctrl's startup lines that name the run's motion and policy files.
- Plainer words: Controller state instead of g1_ctrl state, Target and Torque next to q_cmd and τ, Alert sound and Spoken
  alerts, and a state change before a recording starts reads "before the recording".
- The 3D floor is lighter than the background in every theme, and a soft contact shadow under the feet replaces the glowing ring,
  so the robot no longer looks like it floats. The grid lines are all one colour and the light no longer turns with the robot.
- The CI clone-size guard is now 40 MB (was 25 MB). Git keeps every past version of the demo and screenshots, so each refresh
  adds about 4 MB to a full clone.
- The package description says Unitree G1, and `docs/brand/README.md` says the name and logo are outside Apache-2.0.

### Fixed
- After a jump in a paused replay, the joint targets showed the moment before the jump.
- Opening another workspace briefly showed the robot's old pose in the 3D view.

## [0.1.0] - 2026-11-10

First public release. ROCO is a read-only browser monitor for the Unitree G1. ROS 2 support is planned; this version monitors
Unitree G1 over DDS. It is not a safety system and comes with no warranty.

### Added
- A hosted demo that replays 60 s of a real G1 squat test in the browser, with no robot, install or account. Play, pause, speed,
  seek, the alert timeline, Analyze and Review all work on it. It is labelled SAMPLE everywhere.
- Live 3D view of the robot, joint plots, limit and temperature alerts, the g1_ctrl state timeline and a session report
  (Review, Save report).
- Replay of g1_record folders and zips through the bridge, with jump-to-time and numbers that equal the played-through run.
- A page that works from the keyboard and is built to WCAG 2.2 AA: alerts use shapes as well as colour, live alerts are announced
  once and rate limited, and the layout holds at 320 px wide and at 400 % zoom. `npm run check:a11y` (axe in three themes
  plus a keyboard walk) runs in CI.
- `npm run check:layout`: no layout jumps while data streams, and no page scroll from 1280 px wide.
- A launcher (`scripts/roco`) that starts the bridge and the page, and prints the link only once the bridge listens.
- A Python wheel on each GitHub release with the built page inside, giving the commands `roco` and `roco-dds-bridge`. The extra
  `roco[dds]` adds CycloneDDS; `unitree_sdk2py` is still installed from a clone. CI builds the wheel and tries it in a clean
  environment on every push.
- The ROCO logo: an upright figure inside a ring that stays open. It is in the page header, the browser tab and the README.
- Community files: CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, issue and pull request templates.
- `THIRD-PARTY-LICENSES.md` and `LICENSE` ship with the built page, in the demo, the zip and the wheel. The build fails if a
  bundled package has no notice.
- CI on every push: type check, lint and page checks, build, layout and accessibility in Chrome, Python lint, the bridge,
  launcher and simulator self-tests, regression tests against real bridge processes, and a clone-size guard (25 MB).
- Performance tools: `npm run perf:load` (cold-load report) and `npm run soak` (a long run that watches the heap and frame rate).

### Changed
- The robot's meshes ship as compressed GLB files: 18.7 MB of models become 3.9 MB, and a cold load of the demo goes from
  22.3 MB to 7.5 MB. The STL files stay as the source (`node scripts/pack-meshes.mjs` rebuilds the GLBs).
- The plot panel loads on demand, and the launcher sends cache headers (long for hashed assets, none for `index.html`).
- The plot CSV export is labelled with the rate of the page's samples (about 50 Hz) in its file name.
- The old MuJoCo simulator bridge moved to `tools/sim-drive/`. It is not part of the monitor.

### Fixed
- The launcher printed the page link before the bridge was ready.
- The built-in WebSocket server accepted unmasked client frames; it now closes the connection with code 1002.
- A recording that has no lowcmd.csv now gives a clear message instead of "holds 0 recordings".
- A bridge started by the launcher now exits when the launcher is killed.
- The `/` key opened the command palette in drive mode.
- The header no longer jumps between one and two rows while data streams, and timeline labels no longer pile up on long spans.
- Real g1_ctrl states such as `squat` were drawn hatched, as if unknown.

### Known limits
- Only Unitree G1 over DDS. Other robots are not supported yet.
- Importing a URDF, xacro or MuJoCo file shows the model only. Live data needs Unitree LowState, the robot's height above the
  floor is a default guess, and a model that is not Z-up comes in turned.
- The page shows about 50 samples a second; the recording's own CSV has every sample.
- The screen reader pass (`docs/screen-reader-test.md`) is done by a person and is not part of CI.
