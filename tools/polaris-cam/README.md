# Polaris Cam

Broadcast cameras for Microsoft Flight Simulator 2024: up to four camera views placed anywhere on the aircraft, rendered at
1920×1080 or 1280×720 and 5 to 60 pictures a second, each shown in a window of its own for OBS to capture. A prototype, for
the first-flight stream.

**This is a changed copy of [Taxi Cam](https://github.com/rthoms334/taxi-cam) 1.4.2** (commit `adccfd6`, 2026-11-26),
Copyright (C) 2026 Robert Thomson, licensed GPL-3.0-only. The changes, made from 2026-11-27 on, are Copyright (C) 2026
Polaris and under the same licence ([LICENSE](LICENSE)). It is not Taxi Cam, is not supported by its author, and does not
update itself from Taxi Cam's releases. Everything that makes it work, the camera views inside the simulator, their
capture and the simulator's tone curve, is Taxi Cam's.

The download is `PolarisCam.zip` on this repository's
[polaris-cam release](https://github.com/KOZ8738/home/releases/tag/polaris-cam); its `使用說明.txt`
([dist/README.txt](dist/README.txt)) has the steps for using it.

## What is changed

Taxi Cam renders its camera views small, composes them into one image and writes that into a cockpit display. Here, while
the Polaris Cam window asks for it, the views of the cameras ticked in the window are rendered at the broadcast size
instead and each sent out on its own; the others keep their own small size and are not rendered. Nothing is written to the
cockpit displays then. With the broadcast off it behaves as Taxi Cam does.

| File | Change |
| --- | --- |
| `src/shared/broadcast_link.hpp` (new) | The shared-memory block between the bridge and the window: what the window asks for (on, size, rate, cameras, mounts, memory guard, draw distance, anti-aliasing) and what the bridge reports (state, graphics memory, its version, the aircraft path and message as one guarded write, the newest picture of each camera); the memory guard. |
| `src/graphics/broadcast_output.hpp`, `.cpp` (new) | One camera's picture: the snapshot through the simulator's exposure and tone curve (the compositor's conversion, without its bloom) into one of three `B8G8R8A8` textures shared by name; with anti-aliasing on, through an intermediate picture and an FXAA pass. |
| `src/graphics/scene_runtime.hpp`, `.cpp` | While broadcasting, each view's snapshots go to its `BroadcastOutput` instead of the composition. |
| `src/bridge/bridge_main.cpp` | Reads the window's request each pass; the broadcast size as a camera shape (the existing reshape transition); cameras wanted as for the scene test, with no display written, unless the memory guard pauses them; the broadcast's own rate, cameras and mounts; status for the window; the camera service on a second thread while broadcasting. The shared block is mapped once for the life of the process; a worker that ends in an exception first stops that thread and lets the graphics runtime drop the block, and a later Connect starts the worker again. |
| `src/profiles/discovered.hpp` | `apply_choices`, `override_current`, `publish_override` take the broadcast pane. |
| `src/camera/view_clip.hpp`, `.cpp`, `src/camera/probe.hpp`, `.cpp` | `limit_camera_far` caps the far distances each camera view is given (the main view's) at the broadcast's draw distance, set through `request_scene_draw_distance`; `plausible_camera_clip` moved into the header. |
| `src/viewer/` (new) | `polaris-cam.exe`, the window: settings, a 2×2 preview, an output window per camera (each remembers where it was), camera positions with presets the user can replace per aircraft. Direct3D 11, copies only. |
| `src/viewer/remote_stream.hpp`, `.cpp`, `h264_encoder.hpp`, `.cpp` (new) | The cameras sent to the website's back office ("後台監看") over one WebSocket to its relay: as H.264 from the graphics card's own encoder (Media Foundation), fitted into 960×540, 1280×720 or 1920×1080 as the window chooses (後台畫質), or as JPEG of at most 960×540 where there is none; only while someone there watches. With no link, the automatic mode: as the pilot Polaris Navdata on the PC is paired as (its key from `%LOCALAPPDATA%\Polaris Navdata\cloud.json`, under the Windows user's DPAPI, buys a one-use ticket at `POST /api/nav/ticket` for `/live/cam/pilot/ws`); a link may be the Broadcast one or a pilot's own (`/live/cam/p/<pilot>/<token>`). |
| `src/viewer/replay_buffer.hpp`, `.cpp`, `mp4_muxer.hpp`, `.cpp`, `replay_server.hpp`, `.cpp` (new); `remote_stream.hpp`, `.cpp`, `viewer.cpp` | The instant replay (Black Box Theater, phase 1): the last 60 s of the replay cameras' H.264 (the back office's encoder, kept open for it while the broadcast is on), each picture stamped on Windows' QueryPerformanceCounter in microseconds, the clock Node's `process.hrtime` reads too; at most 128 MB, let go a whole group of pictures at a time. Polaris Navdata asks for a clip around the touchdown on `127.0.0.1:2051` (`GET /replay/status`, `POST /replay/clip`), with the token Polaris Cam writes at each start to `%LOCALAPPDATA%\Polaris Cam\replay.json`; a request with an `Origin` (a web page's) or another `Host` is refused. The clip is written as an `.mp4` (no library: `ftyp`, `moov`, `mdat`, the real picture times) to `%LOCALAPPDATA%\Polaris Cam\replays`, the last 20 kept. Settings in the ini's `[replay]`; its camera chosen in the window (落地重播, `replay_choice.hpp`: the first ticked one when it is not ticked), and `GET /replay/status` says which, for Navdata to cut. |
| `src/shared/motion_link.hpp`, `motion_path.hpp`, `src/camera/motion_camera.hpp`, `src/viewer/motion_take.hpp`, `.cpp`, `motion_analysis.hpp`, `motion_plan.hpp`, `window_capture.hpp`, `.cpp`, `blender/polaris_cam_motion_import.py` (new); `bridge_main.cpp`, `viewer.cpp` | Motion control, a feasibility test (運動控制測試, in the window's system menu): the simulator's own main view moved along a path one step per picture, recorded from its game window into an `.mp4` with the pose of every picture beside it, for Blender. See "Motion control" below. |
| `src/app/companion.cpp`, `app.rc`, `src/bridge/bridge.rc` | The title and file descriptions say it is the Polaris Cam build; the updater is off; Report a bug, What's new and the GitHub link are left out, as they lead to Taxi Cam's own public tracker and notes (a report there asks for a zip of the user's logs and profiles). |
| `src/app/launcher.hpp` | The bridge's entry point is read from the export table of the image MSFS has loaded (`loaded_export_rva`), not from the DLL now on disk at that path, which may have been replaced since. |
| `src/bridge/crash_evidence.hpp` | The arm-time copy of the simulator's code around the renderer fault reads the image's headers and sections only where VirtualQuery shows them readable, region by region (a guard or no-access page is skipped), and is written once per simulator build. |
| `src/hooks/queue_submit_observer.hpp`, `.cpp`, `src/bridge/d3d12_bridge.cpp` | A queue the discovery will not register (another type or device, a refused registration, the table full) is declined for 10 s instead of being offered to the discovery again on every one of its submits. |
| `src/shared/companion_control.hpp` | The companion's settings are copied out of the shared block before they are checked. |
| `src/camera/mount_config.cpp` | `<windows.h>` in lower case, to build on Linux. |
| `test/`, `build-linux.sh`, `dist/` (new) | The self-test, the build, and the text that goes in the download. Every program and the bridge are linked with `--dependent-load-flag=0x800`: the DLLs they import at load time come from System32 only. |

Not carried over from Taxi Cam's repository: its tests, documentation, installer and Windows build scripts (they are in its
repository at that commit).

## Build

On Linux, with the llvm-mingw release Taxi Cam pins
([20260908](https://github.com/mstorsjo/llvm-mingw/releases/tag/20260908), the `ucrt-ubuntu-22.04-x86_64` archive):

    LLVM_MINGW=/path/to/llvm-mingw-20260908-ucrt-ubuntu-22.04-x86_64 ./build-linux.sh out

It makes `taxi-cam.exe`, `taxi-camera-bridge.dll`, `polaris-cam.exe` and `polaris-cam-selftest.exe` in `out`; named as a
target, `remotetest` also makes `polaris-cam-remote-test.exe`, the back-office stream against a stand-in relay, and
`replaytest` `polaris-cam-replay-test.exe`, the instant replay.
`.github/workflows/build-polaris-cam.yml` does this on every change, tests the result on Windows and publishes it.

## Test

Without a simulator, on Windows (the workflow's `test` job, on the software Direct3D adapter):

    polaris-cam-selftest.exe --verify
    pwsh test/window-test.ps1 -Bin <folder with the .exe files> -Out window-test

The first checks what the bridge decides from the window's request (the request itself, the camera shape it publishes,
how the ticked cameras spread over the simulator's frames) and every kind of picture `BroadcastOutput` makes against the
same arithmetic, under the Direct3D debug layer. The second runs the real window against a stand-in for the bridge, saves
what the screen shows (kept on the `polaris-cam-test` release), and reads each camera's picture back from another process.

`.github/workflows/test-polaris-cam-taxi-cam.yml` puts `src/` over Taxi Cam at the commit it was changed from and runs
Taxi Cam's own validation, which covers what it does with the broadcast off; then, on Taxi Cam's fixture,
`test/broadcast_runtime_validation.cpp`: a stand-in simulator queue draws four camera outputs, submits them through the
real capture manager, and `scene_runtime::service` has to bring each snapshot to its camera's shared picture.

`polaris-cam-replay-test.exe` tests the instant replay on Windows: the shared clock against Node's, the buffer, the
`.mp4` (every box, and decoded by Media Foundation, and by FFmpeg when `ffprobe` is on the PATH), the door on 127.0.0.1
(the token, `Origin`, `Host`, a clip asked for before its end) and, with a hardware H.264 encoder, the encoder kept for
it. Its `--serve` mode stands in for the window in Polaris Navdata's `test_replay_flight.js`
(`POLARIS_CAM_REPLAY_TEST_EXE`).

Motion control without a simulator: `polaris-cam-selftest.exe --verify` covers its arithmetic and the bridge's camera
session against a stand-in for SimConnect. `--serve <seconds> <expected.txt> --hardware --motion` is a stand-in for the
simulator's main view too (a game window that draws a room from the camera it was last given, a chosen number of frames
late and averaged over a chosen number of frames, as DLSS or TAA would; `--motion-variant` for a simulator that takes the
pose the other way round); the real window's 運動控制測試 records it, and `--check-take <take.json> <truth.csv>` then
decodes the `.mp4` and checks that picture N shows the camera of line N (a number the stand-in draws into each picture)
and that the line is where the stand-in's camera really was. `test/verify_motion_import.py`, in Blender, imports such a
take and compares where Blender's camera puts three discs on the stand-in's wall with where they are in the video
(pictures from `--dump-picture`): within a pixel. 定點錄影 (`path=fixed`: reading, planning, the words, the panel's
seconds, the map) is in `--verify` as `F1` ... `F7`, a line's poses still C1-1's bit for bit. The stand-in's user has a view of their own while nobody holds the
camera (the game window's message `WM_APP + 1`, wParam 0 to 2, moves it), for 記下起點 and 記下終點; `--check-take` then
also checks that the take's ends are those views. `--motion-look-refused` is a simulator that tells its camera only to
who holds it, `--motion-steal N` one where another add-on takes the camera after N poses.

The framing map's and the figures' arithmetic (`motion_overlay.hpp`: the files read, a character's place in the picture
against Blender's camera's own formula, the angle seen from above, the map's zoom and drag, the path) is in
`--verify` too (`O1` ... `O10`). The Blender scripts' parts that need no Blender, the outline's and the cast's among
them, are tested with `python -B -m unittest discover -s blender -v`, with no model and no stage.

The windows can be tried at another scale on any screen: `POLARIS_CAM_DPI` (96 to 288; 120 is 125%) lays the main
window, the framing panel and the map out and makes their fonts as at that scale, with `POLARIS_CAM_SETTINGS` pointing
at a folder of its own and `[general] enabled=0`, so nothing is asked of MSFS.

What none of them can show is the part inside the simulator: the views at this size, their cost, and how long it runs.
That is tested by flying.

## Motion control

A feasibility test, for filming the simulator as the background of a scene rendered in Blender with a moving camera.
運動控制測試 in the window's system menu (the icon at the left of the title bar) records one take.

- The bridge has a SimConnect connection of its own for it (`motion_camera.hpp`; SimConnect's Camera API, beta in the
  SDK: `SimConnect_CameraAcquire`, `SimConnect_CameraSet` in the aircraft's referential, `SimConnect_CameraGet`), open
  only while a take runs. The window says which pose it wants next and the bridge when it gave it, in a block of their
  own (`Local\PolarisCam.Motion.3`, `motion_link.hpp`); the broadcast's block is unchanged.
- The window captures the simulator's game window with Windows Graphics Capture (`window_capture.hpp`; no pointer, no
  border), so the picture is the main view's own, with DLSS and the user's settings.
- Before recording it turns the camera 3° right, 2° up and moves it 1 m right, each given and taken back, and reads
  from the pictures and from the simulator's read-back: after how many pictures a new pose shows (the latency), after
  how many the picture stands still again (DLSS's or TAA's accumulation), which way and in which field the simulator
  takes each angle (Asobo confirmed Heading and Bank are the wrong way round in `SimConnect_CameraSet`; a take corrects
  whichever way this simulator has them), which angle its fov is, and whether frame generation is on (pictures shown
  against frames drawn; MSFS's `UserCfg.opt` is read before the take as well).
- Then, for each picture of the path: the pose is given, the take waits until the simulator's read-back has it and
  that many pictures have come, and takes the next one: the 16:9 middle of the game window, made the `.mp4`'s size as
  the mean of the area in linear light (a 3840×2160 window gives a supersampled 1920×1080). The path advances one step
  per recorded picture, so the simulator's frame rate and latency only make a take slower; what moves by itself in
  the scene moves faster in the `.mp4`.

- The path's ends are a camera's mount moved by `[motion] move`, `turn` and `zoom`, or two views of the simulator's own
  (0.3.5): the user frames each end in MSFS with a camera of MSFS's, and 記下起點 and 記下終點 in the system menu read
  where that camera is (`[motion] start`, `end`, `path=marks`). The read is a session with the bridge that only looks
  (`Request.look`: `SimConnect_CameraGet`, the camera neither asked for nor moved). The SDK says both that CameraGet
  answers "regardless of whether [the camera] has been acquired or not" and that it raises an exception "unless the
  camera has not been acquired"; when nothing is read, the camera is asked for, read and given back at once. The ends
  are kept as SimConnect's own numbers and given back as they were read (`pose_of`), so they stand where they stood
  whatever the take finds out about the convention; what it finds only changes what the log calls them. A take then
  checks itself: when the user's view still stands on an end just before it (the end, right after 記下終點), the
  take's own picture of that end is held against the picture the user had (`marks.end_picture` in the `.json`), and
  the simulator's read-back in the world against the one kept with each mark.
- Around a target (0.3.11, `path=orbit`; `docs/motion-curves-spec.md`): from the marked start (or the camera's mount,
  `orbit_from=mount`), the camera circles the aircraft's up axis through a target (`target`: right, up, forward in
  metres; `mark`, a view read with 記下目標點 in the system menu, only its place used; or `ahead:<metres>` along the
  start's line of sight) by `orbit_sweep` degrees (+ clockwise seen from above, up to ±360), rising by `orbit_rise` and
  widening by `orbit_widen` metres. `orbit_look` (switched from the system menu's 繞圈的盯住方式, the value ticked) is
  `frame` (the start's framing of the target kept; the first picture is the marked start, so it is compared as a
  line's start is), `center` or `fixed`; `orbit_roll` is `keep` or the roll it ends with; the fov goes to the start's
  divided by `zoom`, by equal factors (log-tan; a line keeps its linear radians). Every picture is checked before the
  take: within the limits, at least 0.25 m from the target horizontally when it looks at it, and no more than 45°
  turned from the one before. The start and a marked target are named again whenever the take finds the convention
  out, and so is an `ahead:` target.
- Through marked views (0.3.12, `path=curve`; `docs/motion-curves-spec.md`): 3 to 16 views read one by one with
  加一個曲線關鍵點 in the system menu (`key1` ... `key16`; 清除曲線關鍵點 deletes them) and a smooth curve through them:
  `curve=catmull` (centripetal Catmull-Rom, α 0.5: through every key, no loops between close keys) or `curve=bezier`
  (4, 7, 10, 13 or 16 points: anchor, handle, handle, anchor ...; a handle only pulls the curve, its view is not
  used). The camera keeps one speed along the curve (an arc-length table; a key that turns where it stands is given
  time as if the turn were travel) and is eased as `ease` says. `curve_look` (switched from 曲線的鏡頭方向, the value
  ticked) is `keys` (the views blended monotonically between keys, yaw and roll the short way, fov by equal factors:
  the first and last pictures are the first and last keys and are compared as a line's ends are), `target` (looking
  at `target`, at least 0.25 m from it horizontally) or `tangent` (looking the way it goes). Keys less than 1 cm
  apart are refused, and so is a picture beyond the limits, a key's fov beyond 2.9°–88.8° or a turn of more than 45°
  between pictures; the keys and a marked target are named again whenever the take finds the convention out.
  `path` values other than `mount`, `marks`, `orbit`, `curve` and `fixed` are refused.
- Standing still (0.3.15, `path=fixed`, 定點錄影): the marked start held for the whole take, `seconds` at `fps` (at
  least 2 pictures, at most 1800: 60 s at 30 fps), with no lead or tail. Only `start` (and `start_world`) is read and
  checked as any mark is; an end, a target, `orbit_*`, `curve*` or keys left in the ini are neither read nor checked,
  and a take with no start is refused in words that say to mark one. The first picture is taken as every path's is
  (the pose given, its read-back waited for, the settle); the pose is not given again after it. Each later picture is
  the first the game window composes at or after its time (one every 1/fps from the first, a quarter early is on
  time), so the `.mp4` plays the scene at the speed it went; with `confirm` on, every read-back since the picture
  before has to be the pose given and at least one has to come within `confirm_wait`. When one is not (the camera was
  moved) or none comes, the pose is given again and that picture is taken as the first was, the pace counting from it
  (`recorded.held_again`, said in the result). A cancel, the lock screen and a minimized window stop or pause it as any
  take; the `.csv` and `failed-*.json` are as before, and the `.json` has `path.kind` `fixed` with `path.fixed`
  (`from`, `seconds`, `pictures`, `pace`) and `recorded.held_pictures`, `held_again` and `window_seconds`, written only
  for a fixed take (a line's, an orbit's and a curve's `.json` are as they were). The system menu's 運動控制：路徑
  switches `path` among the five (radio items; a path a take would refuse now is written and said), and
  運動控制：記下定點（MSFS 現在的畫面，定點錄影） marks the start from MSFS's view and switches to `fixed`. The framing
  panel's 路徑 card has the same list, 錄影秒數 (`[motion] seconds`, the one every path and the menu read; written by
  套用秒數, Enter or leaving the field, 秒 and `s` taken off, refused over 1800 pictures at the ini's `fps`; a batch's
  job sets its own and never writes the ini), 記為定點（目前 Cam 鏡頭） (the selected camera's place written as
  `start`, as 寫入為起點 writes it) and 記為定點（MSFS 現在的畫面）. The checklist, the title bar, the result and a
  failure say 定點 and the seconds (`定點(10 秒)`), never an old target or a curve's missing keys. The map draws the
  fixed point in purple with its angle across and its seconds, no line to the end and no orbit's circle; the marks a
  fixed take does not use are faint, 「（未用）」.
- The framing panel (0.3.13, `motion_framing.hpp`): 取景… beside the selected camera's place, or 運動控制：打開取景微調面板
  in the system menu, opens a window of its own beside the main one for the selected camera, kept in step with it both
  ways (a drag, WASD or a typed number in either). It moves the camera by steps (±0.1 and ±1 m along each axis, ±1° and
  ±5° of pitch, held at ±89°, and of yaw, round through ±180°, ±2° of fov), jumps to the six presets, turns it to
  `[motion] target` (對準目標點: the arithmetic of a curve that looks at its target, refused in words for a target in the
  same place, within 0.25 m horizontally or beyond ±89°), and loads a marked point into it (`start`, `end`, the target,
  `key1` ...; a mark's roll is said, as a Cam camera has none; a target of numbers is a place only; `ahead:` has none).
  It writes the camera's place as `start`, `end`, a curve's key (one more after the last, or one there written over, so
  `key1` ... `keyN` never have a gap) or `target_mark`: as the simulator's camera standing there would be read
  (`SimConnect_CameraGet`'s layout and the convention `pose_of` reads it with), in 記下…'s text, with its `_world` taken
  out and `path` (and `target=mark`) switched as 記下… switches it, so a take from it is, picture for picture, the take
  from the same view marked in MSFS. 取景重現 has no view of MSFS's to hold such marks against and says so. 目標點設定
  writes a place (機身中段 0,0,0, 駕駛艙 0,1.5,16, 機頭 0,0.2,20, 尾翼 0,6,-18, or typed) as `target=mark` with
  `target_mark` at angles 0,0,0, which a take and `analysis/smoke_batch.py` read alike; at take time a `target_mark` of
  all 0 is the reference point, while a target read from MSFS as all 0 is still refused as a simulator that told
  nothing. Only the target is kept there: a start, an end or a curve's key (a Bézier curve's anchor or handle too) at
  the reference point looking straight ahead is refused by the panel in its own words, as a take would refuse it.
  While the main window asks or says something in a message box (the checklist, a batch's or Watch's question), the
  panel waits, disabled, so nothing is written that a take read before the question would not see. 記下… in the system
  menu is unchanged.
- The top-down framing map and the previews' figures (0.3.15, `motion_overlay.hpp`): 取景俯視圖… in the framing panel,
  or 運動控制：打開取景俯視圖 in the system menu, opens a window of its own (not modal; its close box closes only it):
  the aircraft seen from above, its reference point at (0, 0), +right to the right and +forward up, in metres, with a
  grid and a ruler in steps of 1, 2 and 5 and the place under the pointer. The wheel zooms about the pointer, a drag
  moves the map, 重置視角／自動框選 (or a double click) fits the aircraft, the cast, the cameras and the marks in. On it:
  the aircraft's outline (`aircraft_outline.json`, below; without one a plain schematic of a fuselage, two wings and a
  tailplane, said to be one), the cast (`cast.json`) where each stands with its name and the way it faces, every Cam
  camera's place, the selected one with its heading, its angle across as seen from above (the picture's left and right
  sides; the fov read as `[framing] fov_axis` says, vertical as every take has measured MSFS's, and widened by the
  pitch, none when it looks straight down) and the ground it takes in, and `[motion]`'s marks (起點, 終點, the target's
  place, `key1` ...) with the path a take would move along (a line from the mount or the marks, an orbit's circle, a
  curve through its keys: `plan_take` and `sample_pose`'s own arithmetic; a path a take would refuse is said in its
  words). A character the selected camera has in its picture is green, one at its edge orange, and both are listed
  under the map. The previews draw them too: over each preview cell's copy of its camera's picture (Direct2D on the
  cell's back buffer), a figure standing at each one's feet (its `height`, 1.6 m when not given; 0.28 of it across the
  shoulders, turned square to the camera) with its name and distance, projected with the camera's mount and fov as
  Blender's camera from `polaris_cam_motion_import.py` projects (the self-test holds the two against each other, within
  1e-15); one behind the camera or out of the picture is not drawn, one across the near plane (0.05 m) is cut there.
  Nothing is drawn into a camera's texture: the output windows, the back office, the instant replay and a take go on
  with the picture as it was. 預覽畫面人形框 in the map turns them off and on.
  `[framing]` in `polaris-cam.ini`: `cast` and `outline` (empty: `cast.json` and `aircraft_outline.json` in
  `%LOCALAPPDATA%\Polaris Cam`; a relative path is from the ini's folder; quotes and `%VARIABLES%` are taken),
  `figures` (`1` unless `0`) and `fov_axis` (`vertical`, `horizontal` or `diagonal`). They are only read (never written
  with their defaults); 選擇角色檔… and 選擇輪廓檔… (a file that cannot be read is said and the one in use kept) and
  the tick box write their key, and not while a batch runs, when the choice holds until the window closes. 重新載入
  reads both files again. A missing file, one that is not JSON or not one of these, a wrong field (said with the
  character's name) or a file over 4 MB is said under the map and in the log, never a crash.
  `cast.json`: `{"format": "polaris-cam-cast", "format_version": 1, "characters": [{"name", "right", "up", "forward",
  "facing", "height"}]}`: metres from the aircraft's reference point to the feet, `facing` in degrees seen from above,
  0 the way the nose points (+forward) and 90 to the right (+right), `height` from the feet to the top of the head;
  other fields are left as they are. `blender/polaris_cam_cast_export.py` writes it from a stage scene (read only,
  never saved): `blender --background <stage.blend> --python polaris_cam_cast_export.py --`; the apron stage's
  performers (`apron_role`) are found by themselves and put under the aircraft by the outline's nose and ground.
  `aircraft_outline.json` (`"format": "polaris-cam-aircraft-outline"`, polygons of `[right, forward]`, and the nose's
  and the ground's place): `blender/polaris_cam_topdown_outline.py` (`blender --background --factory-startup --python
  polaris_cam_topdown_outline.py --`) reads the A350-1000 from the Community package as `polaris_cam_a350_holdout.py`
  does, read only, and writes its parked outline seen from above. It is drawn from the model and stays on this
  computer: both scripts refuse to write into a git work tree, and neither the outline nor a stage's places belong in
  this repository.
- Other add-ons that take the camera: a take looks for ChasePlane's programs (`ChasePlane for
  MSFS2024.exe`, `CP MSFS Bridge.exe`), the Community package `p42-util-chaseplane` / `ChasePlaneModule.wasm`, and an
  enabled ChasePlane launch in `exe.xml`. An enabled launch whose `<Path>` names a program no longer on disk (the
  package deleted or moved away; only a drive letter's path without `%` or a character reference is checked, and not
  on a mapped network drive, which could hold the rescan up) starts nothing: it is a leftover,
  seen and never blocking, and not a disabled launch either, so a package still in Community beside it blocks.
  It rescans before the take, after the camera is acquired, before recording,
  and on every failure. Closing only `CP MSFS Bridge.exe` is not enough: the in-sim module starts it again. A take
  that loses the camera (`SIMCONNECT_RECV_CAMERA_STATUS`: another add-on's, the simulator's own for a menu or a pause,
  or disabled by the user) stops there, writes nothing and says which it was. A failed take also writes
  `failed-<date>-<time>.json` (`"format": "polaris-cam-motion-failed"`, `"ok": false`); that file is not a take.
  There `chaseplane` is whether a scan in the take found ChasePlane (what blocks: a program, an enabled `exe.xml`
  launch, or the package with no disabled `exe.xml`), `chaseplane_seen` whether any trace was seen, a disabled
  `exe.xml` leftover or one whose program is gone too, and `camera_addons` what was seen. A leftover is not said in
  the failure's words, and a batch stops for ChasePlane only on the take's flag, never because the words name it.

`%LOCALAPPDATA%\Polaris Cam\motion\take-<date>-<time>` gets three files:

- `.mp4`: H.264 at about 40 Mbit/s for 1920×1080, every picture exactly 1/fps long.
- `.csv`: line N is picture N. `frame`, `phase` (lead, move, tail); the camera in the level frame Blender gets (origin
  the aircraft's reference point at the first picture, Z up, Y the aircraft's heading along the ground, X its right):
  `x_m`, `y_m`, `z_m`, `heading_deg` (right of Y +), `pitch_deg` (up +), `bank_deg` (clockwise seen from behind +),
  `fov_rad` (as MSFS has it); the same pose against the aircraft (`right_m` ... `mount_roll_deg`); `step`,
  `waited_pictures`, `sim_frames`, `still` (how much the picture still differed from the one before it when it was
  taken), `confirmed`, `retries`, `set_us`, `picture_us`; and the simulator's own read-back of the camera in the world,
  in the same frame (`rb_*`).
- `.json` (`"format": "polaris-cam-motion"`, `"format_version": 2`): the picture's size, `view` (the game window and
  the part of it recorded), the path, what was measured (`response`, `fov`, `convention`, `readback`,
  `frame_generation`), MSFS's settings, the level frame and the ground's distance below it. 0.3.11 adds `path.kind`
  (`line` or `orbit`), `path.orbit` (target, radius, height, azimuth, sweep, look, fov), and in `marks` the marked
  `target`, `start_comparable` and `end_comparable`; `path.from` and `path.to` stay the move's first and last poses.
  0.3.12 adds `path.kind` `curve` with `path.curve` (kind, alpha, look, every key's pose, `key_frames`: the picture
  nearest each key, length, the segments' lengths, the timing weights, `speed_spread`, target) and `marks.keys`; the
  `.csv` is unchanged and `format_version` stays 2.

`blender/polaris_cam_motion_import.py` (Blender 4.2 or later; tested on 5.2) makes the camera from them: a key on
every frame, the lens from MSFS's fov and the part recorded, the `.mp4` behind it and in the compositor, the ground
plane and a test cube.

`[motion]` in `polaris-cam.ini` (written with its defaults at the first take): `camera` (the start is that camera's
mount; 0 the selected one), `seconds`, `move` (right, up, forward in metres), `turn` (pitch, yaw, roll in degrees),
`zoom`, `ease`, `lead`, `tail`, `fps`, `height`, `slate`, `slate_pitch` (the turns measured with; 0 none), `settle`
(pictures waited after each pose; 0 as measured), `ground`, `confirm` (the checklist before a take), `usercfg`, `path`
(`mount`, `marks`, `orbit`, `curve` or `fixed`), `start`, `end` (a marked view: SimConnect's position, Pbh and fov on the aircraft),
`start_world`, `end_world` (latitude, longitude, altitude the simulator gave with it), `confirm_pos` (metres, default
0.01), `confirm_deg` (degrees, default 0.05), `confirm_fov` (radians, default 0.0005), `confirm_wait` (milliseconds
to wait for a read-back, default 3000) and `confirm_tries` (sends before the take stops, default 8); for an orbit
`target` (default `0,0,0`), `target_mark`, `target_mark_world`, `orbit_from` (`start`), `orbit_sweep` (`90`),
`orbit_rise` (`0`), `orbit_widen` (`0`), `orbit_look` (`frame`) and `orbit_roll` (`keep`); for a curve `curve`
(`catmull`), `curve_look` (`keys`), `key1` ... `key16` and `key1_world` ... `key16_world`; and `output_dir` (empty:
`%LOCALAPPDATA%\Polaris Cam\motion`; else a local absolute folder such as `E:\PolarisCamMotion` for the takes and
`batch\`. UNC, relative paths, `..`, a drive's root, a network drive or a drive that is not there are not used: the
default is, and the log says why. `POLARIS_CAM_SETTINGS` still comes first. A batch job cannot set it. Keep at least
20 GB free on the disk it is on; the Python tools in `analysis/` follow it, reading `polaris-cam.ini` only).

The system menu's 運動控制：執行批次佇列（batch） runs every `batch\queue\<job_id>.ini` under the motion folder
(`%LOCALAPPDATA%\Polaris Cam\motion`, or `motion` beside `POLARIS_CAM_SETTINGS`), in filename order, with about a
second between takes and no dialog in between. A job's `[motion]` replaces only the keys it names; the viewer's copy
of `polaris-cam.ini` is not rewritten. A job can name every key above, `path=orbit`, `path=curve` and `path=fixed` with theirs, and
its take is read as 運動控制測試 reads the ini (`src/viewer/motion_settings.hpp`): an unknown `path` is refused, and an
orbit's or a curve's words, marks and keys are checked the same way. A mark and its `_world` (`start`, `end`,
`target_mark`) go together: a job that names one does not keep the ini's other. A job that names any of `key1` ...
`key16` (or their `_world`) replaces the ini's whole curve, so four keys in a job are a curve of four; a job that names
none uses the keys marked in the window. The keys run from `key1` without a gap: a key that is not seven numbers, a
key after a missing one, or a `keyN_world` without its `keyN` is refused (a single take's too), never read as a shorter
curve. Each job moves `queue` → `running` → `done`, and `done\<job_id>.result.json`
(`schema` 1) records the take path or the failure. `batch\stop.flag` or choosing the menu item again ends the batch
and leaves whatever is still in `queue`; a ChasePlane / Frame Generation refusal halts it (below). If any job does not set
`skip_confirm_dialog=1`, the window asks once before the batch; when every job skips it but MSFS's `UserCfg.opt`
cannot be read, it still warns once that Frame Generation is unchecked. The queue is read again before every job, so a
job Python adds while the batch runs is recorded in the same batch. A job id follows the scheduler's `SAFE_ID`
(`[A-Za-z0-9][A-Za-z0-9._-]*`, no `..`, 120 characters at most). A queue file that is not UTF-8, has no `[job]`
section or has a line that is not `key=value` ends in `done` with `ok: false` and is never recorded with the
defaults. Each job's ini moves to `done` before its `result.json` is written; a result that cannot be stored stops
the batch. Closing the window cancels the take that is recording and ends its job `cancelled`; a job a crash left in
`running` is ended `cancelled` the next time a batch starts. One take from 運動控制測試 is unchanged.

Every failure says why as a stable word too, `failure_kind` in `result.json` and in `failed-*.json` (`null` for a take
that was written; `analysis/MIRAI_CONTRACT.md` lists them: `sim_quit`, `bridge_gone`, `acquire_timeout`,
`game_controlled`, `window_minimized`, `no_frames`, `addon_blocked`, `frame_generation`, `disk_low`, `session_locked`,
`cancelled`, `bad_job`, `encoder`, `unknown`). Before each job is taken from `queue` the window looks, once a second
while one of them is not right, at a locked Windows session (`paused_locked`), MSFS and its motion control
(`waiting_msfs`: Polaris Cam's bridge and the motion block's heartbeat, as 記下起點 asks) and the game window minimised,
cloaked or 0 in size (`paused_minimized`; the window is only read with `IsIconic`, `DWMWA_CLOAKED`, `GetClientRect` and
`GetWindowPlacement`, never restored or touched, and no camera is asked for; the game window is the largest by the size
it has or will have again, so a minimised game window is seen even with a smaller panel open beside it). While it waits
the job stays in `queue`; it goes on once MSFS has been back for 5 s or the window restored for 2 s, and stops after 2 h
without MSFS. Windows unlocked for 2 s is not yet a take (0.3.14): MSFS opens its pause (ESC) menu as the desktop locks
and keeps its camera, so the batch waits in `paused_menu` and asks MSFS for its camera about every 12 s as 記下起點 does (no
pose, nothing written, no message box); given and kept for 10 s it is given back and the job is taken; not given within
6 s, or taken back, it is asked again; after 20 s the alert says to press 繼續 in MSFS (not while a camera given is kept
for its 10 s, 0.3.14f1: taken back by MSFS meanwhile, it is said at the next look), and after 2 h the batch stops. A
Windows session that is locked already when the window starts is seen too (`WTSQuerySessionInformationW`,
`WTSSessionInfoEx`, Windows 8 and later). A take that ends because of one of them (`sim_quit`, `bridge_gone`,
`window_minimized`; a take that loses its window while recording stops at once and gives the camera back) has its result
written to `done` (`ok: false`) first, and the batch then waits: a take is never picked up half way. A take of a batch
that Windows' lock stops (`WTS_SESSION_LOCK` pauses it at once; a take that loses its window, its pictures or MSFS's
camera while Windows is locked is `session_locked`) is not a failure (0.3.14): its `running\<id>.ini` goes back to
`queue\<id>.ini` as it was, no result and no `failed-*.json` is written, nothing is counted and the job is taken again
from its beginning; so is the first take after any wait that loses MSFS's camera (`game_controlled`, `acquire_timeout`:
MSFS at its pause or main menu), which waits in `paused_menu` too, up to 6 times until a take is written. A single take
from the menu still fails and says so at once. After `sim_quit` the MSFS that quit is not MSFS back while its process
(the bridge's `pid`) is still there closing; the 5 s start only once its bridge is gone or another MSFS's is there.
"MSFS back" means Polaris Cam's bridge loaded and answering, which it is at MSFS's main menu too (whether MSFS is in
flight is Level 3's): the first job after a wait for MSFS that fails with `bridge_gone` or `sim_quit` has its result
written, is not counted, and the batch waits for MSFS again, 15 s this time, up to 6 times until a take is written;
after that such failures count like any other. The batch halts (writes `batch\stop.flag`, takes no other job, says
`halted`) at once for less than 15 GiB free on the output disk (`disk_low`), ChasePlane or another camera add-on
(`addon_blocked`), Frame Generation on (`frame_generation`) or a result that cannot be stored, and after 3 failed jobs
in a row (a written take starts the count again; a cancel is not counted). While a batch or a take runs the display and
the system are kept awake (`SetThreadExecutionState`), and let go when it ends or the window closes.
`batch\viewer.heartbeat.json` (`schema` 1: `pid`, `state` idle, starting, recording, cooldown, stopping, standby,
waiting_msfs, paused_minimized, paused_locked, paused_menu, halted or dialog, `active_job_id`, `batch_id`,
`failure_kind`, `updated_at`) is written when the batch changes state, about every 2 s while it runs, and idle (or
halted) when it ends or when a window that ran a batch closes. dialog (0.3.14f1) is idle with a message box of the
window's own open (over the main window or the framing panel; boxes opened inside one another are counted): written as
the first one opens and idle again as the last one closes, so that nothing writes `batch\start.flag` for a window that
would not take it until the box is answered. A batch that runs (cooldown too) goes on under a box and keeps its state.
Reading `output_dir` never writes `polaris-cam.ini`; only a single take adds its missing `[motion]` keys, as before.

A batch can also run with no one at the window. `polaris-cam.exe --batch` records the queue as it is and as it grows
until it is empty; `--watch` does too and then stands by (`standby`), taking each job a scheduler adds later, until
`batch\stop.flag` or the menu stops it. A second start with either while the window runs hands it to that window
(`WM_COPYDATA`, `dwData` `0x50434231` batch, `0x50434232` Watch) and exits; the running window is not restored or
brought to the front (a start without them still restores it, as before). While the window is idle and no message box of
its own is open it looks once a second at `batch\start.flag` (write it through a `.tmp` and a rename, after the jobs'
`.ini`: `batch` with an empty queue is used up with a line in the log and nothing else): `watch` starts Watch, `batch`
or nothing a single batch; it is deleted before anything starts, and left alone while `batch\stop.flag` is there. An
unattended start that `stop.flag` refuses writes its `batch_stopped` alert once for each `stop.flag` (by its last write
time, kept in `batch\stop.flag.alerted`). A launch asked for while a batch from the menu is being confirmed is used up
when it starts (`--watch` makes it Watch). The system menu's 運動控制：常駐等待批次佇列（Watch）, checked while it runs, asks once and
then runs the same way; chosen while a batch runs it makes that batch Watch without a question, as `--watch` does;
choosing it again stops Watch and cancels the take that records. Both menu items say first, before any question, that
`batch\stop.flag` is there and has to be deleted. A batch started from the menu says its end in a notice of its own
(0.3.14f1), not a message box: the window and `start.flag` go on while it is open, and 確定, Enter, Esc or its close box
close only it; a run that begins (`start.flag`, `--batch`/`--watch`, the menu's batch or Watch) closes it. Started any
of these ways nothing is asked and no message box is shown, not even the summary: the log has it, a missing
`UserCfg.opt` is said as an alert and the batch goes on, and Frame Generation or ChasePlane still refuse the job and
halt. What needs someone is written to `batch\alerts\<yyyyMMdd-HHmmss>-<seq>-<kind>.alert.json` (`schema` 1, `alert_id`,
`kind` waiting_msfs, paused_minimized, paused_locked, paused_menu (after 20 s of it), resumed, halted, batch_stopped or
usercfg_missing, `failure_kind`, `batch_id`, `job_id`, `message`, `created_at`): a wait once until it is over (then
`resumed`), becomes another, or has lasted 30 minutes (none for the 15 s waits after a first job at MSFS's menu, which
only the log says); a halt; the end of an unattended batch that had a failure or stopped for something other than its
queue, `stop.flag` or a cancel. A wait after a take is said only when a job is queued for it. The window never deletes
an alert (`batch_run.py watch` turns each into a MIRAI notification and moves it to `alerts\processed\`), and file names
sort in time order (`analysis/MIRAI_CONTRACT.md`).

Unattended, keep `taxi-cam.exe` resident: start it yourself (double-click), turn Auto-connect on and leave it in the
tray. Do not start it with `--background`: that is how MSFS starts it from `exe.xml`, and so started it leaves with the
simulator (Issue 137), so nothing loads the bridge into the MSFS that comes back and the batch waits for MSFS until it
stops. The takes' folder is `%LOCALAPPDATA%\Polaris Cam\motion` unless `[motion] output_dir=` (for example
`output_dir=E:\PolarisCamMotion`) names a local folder; keep at least 20 GB free there (less than 15 GiB halts a
batch). `analysis/batch_run.py`, `smoke_batch.py`, `mirai_bridge.py` and `analyze_take.py --watch` use the same folder
when no `--motion-dir` is given: `motion` beside `POLARIS_CAM_SETTINGS`, else `output_dir` when the window would use
it (read only, UTF-16 with a BOM, UTF-8 or CP950), else the default. MIRAI's `camMotionDir` has to name it too.

`analysis/batch_run.py watch` (and `process-once`) is the other half of an unattended batch. Every pass it wraps up a
job a closed, crashed or silent window left in `batch\running\` (no heartbeat or its `pid` gone; `idle`, `halted`,
`standby` or `dialog`; a heartbeat not updated for 60 s; recording another job, each for a whole 10 s; or 600 s in
`running\`, 3600 s while a fresh heartbeat of a live window says it records that very job): the `.ini` goes to `done\`
first and, unless a result came meanwhile, a result with `failure_kind` `viewer_gone` is written. It records a first
attempt again once by itself when it failed for something other than the job (`sim_quit`, `bridge_gone`,
`acquire_timeout`, `game_controlled`, `no_frames`, `window_minimized`, `session_locked`, `viewer_gone`; never while
`stop.flag` is there, after a halt, or with `--no-auto-retry`), and then writes `batch\start.flag` (`batch`) so the
window records it, only when its last take just ended: no `stop.flag` or `start.flag`, a live window whose heartbeat
says `cooldown` (fresh) or `idle`, and the retry the only job in `queue\` (never while it records, waits, pauses, stands
by in Watch or is gone, or when other jobs are queued, as after a cancel); the flag is taken back once the retry has its
result or left the queue, on `stop`, or when the window is gone (a `watch` or anyone else's flag is left alone). A 重錄
from MIRAI (`mirai_bridge.py decide`, 0.3.14) writes `batch\start.flag` (`batch`) as well once the job is queued,
whatever else is queued, when there is no `stop.flag` or `start.flag` and the window is live and `idle` or in `cooldown`
(not `dialog`, 0.3.14f1: `viewer_busy`, and its message says to close the box, after which the same 重錄 starts it); its
output and `<job_id>.decision.json` say `auto_started`, `auto_start_reason` and `auto_start_message`, and that flag is
never taken back. A job the window moved back to `queue\` for the lock or MSFS's menu is not reaped: its `running` track
is only forgotten. An attempt 2 that fails again is `poisoned` and left to a person. 3 failures in a row, or `disk_low`,
`addon_blocked` or `frame_generation`, halt the batch on the Python side too (`stop.flag` with `python_circuit_breaker`
when there is none); `sim_quit`, `bridge_gone`, `acquire_timeout` and `game_controlled` are the window's own back-off
once MSFS is back and neither count nor poison there. Once `stop.flag` is gone (or `batch_run.py stop --clear`) the
count starts again from 0. The window's alerts become MIRAI notifications in `batch\mirai\outbox\`, each a system alert
(`batch_complete`, `job_id` null, the job named in its text and in `alert_job_id`); every notification stays there
(`notified: false`) while MIRAI is offline and is sent when it is back, and the summary table (each label's own
notifications over every attempt; system alerts counted apart above it) and `mirai_bridge.py batch-status` say 通知未送達
until then (`analysis/README.md`). A take whose aircraft is more than 2 m from where its views were marked
(`marks.start_world_off_m` / `end_world_off_m`) is WARN, more than 20 m FAIL. An occluded start is told by the CSV
readback first and the picture's flow beside it: a picture that hardly moves while the readback follows the path is a
night sky or the sea, unless the picture breaks out of it mid-move. So a start inside a textured wall that the camera
never leaves before the move slows to a stop (or pauses) gives no such break-out and raises no occlusion warning; it is
rare, and the thresholds are as they were.

`analysis/smoke_batch.py submit` puts five jobs in the queue from the views marked in the window (read from
`polaris-cam.ini`, which it opens read-only: UTF-16 with a BOM, UTF-8 or CP950): a line between the marks, an orbit
around the marked target with each `orbit_look`, and a Catmull-Rom curve through the keys looking as they do.
`smoke_batch.py summary` (or a running `batch_run.py watch`, once the batch has every result) writes
`batch\reports\<batch_id>.summary.md` and `.json`: per job its path and look, whether it was recorded, the analysis'
verdict, whether the marked view was reproduced, why, and its files (`analysis/README.md`,
`analysis/ONE_CLICK_BATCH_GUIDE.txt`).

Before, during and after a take the window says what it is: the checklist and the result (a failure's too) begin with
the path (`mount` or `marks` line, `orbit`, `curve(catmull)`, `curve(bezier)` or `fixed`), which way the camera looks (the
orbit's `frame` / `center` / `fixed`, the curve's `keys` / `target` / `tangent`, both kept from the ini until they are
changed) and, when the take goes to `target=mark`, that it is the target marked earlier and not one made afresh. The
title bar says it short while recording (`運動控制 繞圈(frame·舊目標點)：錄影中 120 / 210`; a batch's
`運動控制批次 2/5 曲線(catmull·keys)：…`). Curve keys the ini has under a path that is not `curve` (fewer than three do
not switch the path) are pointed out. A failure because the simulator closed the bridge's SimConnect connection says
what that means and what to do. Words only (`src/viewer/motion_words.hpp`): no pose of any path changes.

Common mistakes (常見誤用):

- The marked target, `orbit_look` and `curve_look` stay in `polaris-cam.ini` until changed. A curve with
  `curve_look=target` left from before looks at the old target all the way; the checklist says
  「使用已記下的目標點（target=mark）」 and 鏡頭方向 target. Switch 曲線的鏡頭方向 to keys or tangent, or mark the target again.
- A curve needs three keys: with one or two, 加一個曲線關鍵點 does not switch `path` to `curve`, and a target marked
  earlier leaves `path=orbit`, so 運動控制測試 records an orbit. The checklist says how many keys there are and that
  this take is not a curve.
- `the simulator closed the connection` while recording: MSFS ended the SimConnect connection (it quit, went to the
  main menu or reloaded the flight). Nothing is written but `failed-*.json`; back in the flight, once the window says
  it is connected, record again (the next take opens a new connection). If it keeps happening, press Connect in
  `taxi-cam.exe` again or restart MSFS.

## How a picture travels

1. The bridge's worker reads the window's request from the shared block and, once the window has asked for the same
   cameras and size for 0.7 s, publishes the aircraft's profile with the ticked cameras' panes at the broadcast size, two
   rows short (1920×1078 or 1280×718: a view that is never the size of one of the simulator's own full-screen textures,
   which the bridge would otherwise have to watch too). The other views keep the aircraft's own small panes, and the
   graphics memory a large view takes. Another shape takes Taxi Cam's reshape transition, which stops every camera for a
   moment.
2. Taxi Cam's camera manager renders the ticked views that have the broadcast shape, at the broadcast rate, and its
   capture manager snapshots each one.
3. `scene_runtime::service` hands each snapshot to that view's `BroadcastOutput`, which converts it on a private queue
   (the two missing rows repeat the first and last) into the one of its three shared textures that is neither the newest
   nor being read, and announces it once the GPU has finished.
4. The window opens the textures by name with Direct3D 11 on the same adapter, says which one it is copying, and copies it
   into its preview and its output window. It takes the next picture once its last copy has finished on the GPU, as an
   event query says; the query is read with flags 0 (0.3.14, `preview_pace.hpp`), since one read with DONOTFLUSH left
   its end in NVIDIA's command buffer for about a second and the preview showed a picture a second.

While the simulator's process has less than 0.8 GB of the graphics memory budget Windows gives it left, the memory guard
stops wanting the cameras: the views park as with the broadcast off, but keep their size, their textures and their last
pictures, and render again once 1.6 GB has been free for 15 s. The readings are the bridge's existing once-a-second
`QueryVideoMemoryInfo` ones; the window can turn the guard off.

MSFS draws a render-to-texture view such as these without its anti-aliasing or post passes (Taxi Cam's architecture notes,
camera AA), so the window can ask for FXAA instead: `BroadcastOutput` then converts each snapshot into an intermediate
picture and runs an FXAA pass (after the quality version of Timothy Lottes' algorithm, written here) from it into the
shared texture. If that shader does not compile, the pictures go out without it.

The window can also ask for a draw distance. Taxi Cam gives each camera view's camera the main view's far distances (the
culling frustum's far and the default far that the depth range and the shared object-LOD viewer list read, about 357 km in
MSFS 2024) before every view update; while broadcasting, both are capped at the distance asked for, from the next update
on, and the main view's come back when the broadcast stops. While broadcasting before the main view's far has been read, the views take MSFS 2024's
356.7 km instead of their own 1,000 m (`fallback_main_clip`).

The shared block has a name of its own for each version of its layout (`Local\PolarisCam.Link.4` in 0.2.0), since the
bridge stays in the simulator until it exits: a window of a newer version finds a bridge of an older one under the older
name (`Link.1`: 0.1.0 and 0.1.1; `Link.2`: 0.1.2; `Link.3`: 0.1.3 to 0.1.5), and says that the simulator has to be
restarted. Version 4 adds to 0.1.5's layout the guard on the aircraft path and the message (`text_serial`, in the last
four bytes of the old message): the window never reads half of one and half of the next.

## Versions

- 0.1.1: only the ticked cameras are made broadcast size.
- 0.1.2: the cameras pause while graphics memory runs out (the memory guard).
- 0.1.3: the window chooses how far the cameras draw.
- 0.1.4: a camera's position can replace one of the presets, per aircraft.
- 0.1.5: FXAA over the broadcast pictures.
- 0.2.0: all of these together with a failed camera shown as failed and tried again, the size the bridge sends in the
  status line, plainer labels and the key help collapsed, the OBS windows' places remembered, an fps from the ini shown as
  it is sent, the guarded aircraft path and message, and the cameras sent to the back office (JPEG, then H.264 from the
  graphics card).
- 0.3.0: the back office without a link: the link left empty, Polaris Cam connects as the pilot Polaris Navdata on the
  PC is paired as (not paired yet, it connects once the pilot pairs; the pairing refused, once it is paired again), and
  takes a pilot's own link (`/live/cam/p/<pilot>/<token>`) beside the Broadcast one. The shared block is still version 4.
- 0.3.1: a window of its own dark look (cards, switches, a segmented size control, a status dot), drawn so that it stays
  one surface where a theme tool turns GDI's fills translucent; and while broadcasting, a camera view whose main-view far
  is not known yet (the body calibration that reads it has not matched the main view in this session) draws to MSFS
  2024's main-view far, 356.7 km, capped by the draw distance, instead of its own 1,000 m, which drew no ground beyond
  1 km. Also, from a review of 0.3.0: the shared block outlives a worker that ends in an exception (which also no longer
  keeps a later Connect from starting it again); the bridge's entry point from the loaded image; the fault-site copy only
  from readable memory, once per simulator build; declined queues not discovered again on every submit; the companion's
  settings checked after they are copied; Report a bug, What's new and the GitHub link left out of the companion; the
  back-office link encrypted for the Windows user (DPAPI) in `%LOCALAPPDATA%\Polaris Cam\remote-link.bin` instead of
  in plain text in the ini (moved there from an older ini); the Navdata key never sent over plain http (only the stand-in
  relay's test allows it); the window names another texture as being read only once its copies of the last one have
  finished on the GPU; and load-time DLLs from System32 only. The shared block is still version 4.
- 0.3.2: the back office's H.264 at 540p, 720p or 1080p, as the window chooses beside 傳送到後台監看 (`[remote]
  quality` in the ini, 540 at first): the picture fitted into 960×540, 1280×720 or 1920×1080, never made larger, at about
  2.0, 3.2 or 6.1 Mbit/s a camera (`h264_bitrate`, by area to the power 0.8 past 960×540; it was by area, 8 Mbit/s at
  1920×1080). A camera's queue holds 512 KB or 1.25 s of its bit rate, whichever is more. A change is sent as a new
  hello, the pictures waiting at the old size go, the encoders are made again at the new size (not when it is the same),
  and each starts on a key picture; nothing made at the old size is sent after the new hello. The JPEG stays at most
  960×540, and a 720p camera at 540p is now sent at 960×540 (it was halved to 640×360). The instant replay keeps what
  the same encoders make, so it is at the same size.
- 0.3.3: the instant replay's camera chosen in the window (落地重播, under the cameras; `[replay] cameras` in the ini, one
  camera, camera 1 at first; a choice of several from the ini still kept). When it is not ticked, the first ticked camera
  is kept instead (`replay_cameras`), said beside the choice in orange and in the log, so a landing has pictures while any
  camera is on (0.3.2 kept none: a pilot who unticked camera 1 landed with no video). `GET /replay/status` gives the
  cameras kept, and Polaris Navdata 1.9.0 cuts those (its `instant-replay.json` `cam` and `black-box.json` `cams` no
  longer needed; when given, used while Polaris Cam keeps them). The camera card is a row taller; the window's least
  height is kept within the monitor's work area.
- 0.3.4: motion control's feasibility test (運動控制測試, "Motion control" above): the simulator's main view moved one
  step per picture through SimConnect's Camera API, recorded from its game window with Windows Graphics Capture, with
  the pose of every picture in a `.csv` and a Blender import. Nothing of the broadcast or the instant replay is
  changed; the bridge's part runs only while a take does. The shared block is still version 4; motion control has a
  block of its own.
- 0.3.15: the top-down framing map (取景俯視圖, "Motion control" above): the aircraft from above (its outline from a
  local `aircraft_outline.json` that `blender/polaris_cam_topdown_outline.py` writes, else a schematic), the cast from
  `cast.json` (`blender/polaris_cam_cast_export.py`), the cameras with the selected one's angle across, `[motion]`'s
  marks and the path; and the previews' figures, each character drawn where the camera sees it over the preview only,
  never into what is sent or recorded. `[framing] cast`, `outline`, `figures` and `fov_axis` in the ini. 定點錄影
  (`path=fixed`): the marked start held for `seconds`, its first picture settled and the rest taken at the scene's
  own pace with the camera's read-back checked; 運動控制：路徑 in the system menu, and in the framing panel the path's
  list, 錄影秒數 and 記為定點. The bridge, the link (version 4) and motion control's block are unchanged; a line's,
  an orbit's and a curve's takes are as they were.
- 0.3.14f1: two fixes from the runs of 12/19. A batch started from the menu says its end in a notice of its own, not a
  message box: at 12:32:04 a 重錄 from MIRAI found the heartbeat idle and wrote `batch\start.flag`, but the window took
  it only once OK was pressed at 12:32:14. The notice holds nothing and a run that begins closes it; while a message
  box of the window's own is open the heartbeat says `dialog` instead of idle and `start.flag` waits, and MIRAI's 重錄
  then answers `viewer_busy` with what to do (Python: `VIEWER_DIALOG_STATE`). `paused_menu` is no longer said while
  the probe keeps the camera MSFS gave for its 10 s (at 12:20:38 it was said 8 s into that, and resumed 2 s later), and
  the probe's "MSFS gave its camera" is logged once. The bridge, the link, motion control's block and
  `motion_take.cpp` are unchanged.
- 0.3.14: fixes from the runs of 12/19. The preview of a camera at 10 to 15 fps (720p, cockpit) no longer shows about
  one picture a second with its fps reading 17, 17, 17, 0: the window waited for its last copy with an event query read
  with `D3D11_ASYNC_GETDATA_DONOTFLUSH`, which on NVIDIA left the query's end unsent even after `Flush()` until the
  driver flushed by itself about every 1.1 s, and the next picture waited on that same query; it is read with flags 0
  now (`preview_pace.hpp`), and the fps is counted over the time that really passed. A batch's take that Windows' lock
  stops is paused, not failed: its job goes back to `queue\` with no result and nothing counted, and after the unlock
  the batch waits in `paused_menu` (MSFS at its pause/ESC menu) asking MSFS for its camera now and then, says so after
  20 s and records the job again from its beginning once MSFS is back at its flight view; the first take after any
  wait that loses MSFS's camera does the same. A 重錄 from MIRAI starts an idle window by itself (`batch\start.flag`).
  The bridge, the link (version 4), motion control's block and `motion_take.cpp`'s pictures are unchanged.
- 0.3.13: the framing panel (取景微調面板, "Motion control" above): 取景… in the window or 運動控制：打開取景微調面板 in the
  system menu; the selected camera moved by steps, turned to the target, a marked point loaded into it, and its place
  written as a start, an end, a curve's key or the target in 記下…'s own way; 目標點設定 writes the target's place
  (機身中段, 駕駛艙, 機頭, 尾翼 or typed) for a take and for `smoke_batch.py`. After its review: only the target is
  written at the reference point (a Bézier curve's key there was written and then refused by the take as MSFS's all
  0); the panel waits while the main window's message boxes are up; its point and target lines have room for their
  longest words; a ChasePlane `<Path>` on a mapped network drive or with a character reference is not looked at. The
  bridge, the link (still version 4) and motion control's block are unchanged; 記下… is as it was.
- 0.3.12: motion control can follow a smooth curve through 3 to 16 marked views (`path=curve`, "Motion control"
  above): centripetal Catmull-Rom or Bézier, one speed along it, `curve_look` keys, target or tangent from a ticked
  submenu of the system menu. Lines and orbits are 0.3.11's bit for bit. The system menu's 運動控制：執行批次佇列
  （batch） records the jobs a scheduler puts in `batch\queue` one after another without a dialog between them, orbits
  and curves included, each read as a single take is; a job a closed window or a crash leaves unfinished is ended
  `cancelled`. The checklist, the title bar and the result say the take's path, the camera's look and whether it uses
  the target marked earlier; a connection the simulator closed is explained. `analysis/smoke_batch.py` queues five
  test takes from the marked views and writes the batch's summary table. A batch no longer stops, and a failure no
  longer says ChasePlane, for a disabled `exe.xml` leftover: `failed-*.json`'s `chaseplane` is now found, with
  `chaseplane_seen` beside it. Level 2, round one: `failure_kind` in `result.json` and `failed-*.json`; a batch job
  is not started (and the batch stops) when Windows is locked, the MSFS window is minimised or hidden (read only),
  or the output disk has less than 15 GiB; the display is kept awake while recording; `[motion] output_dir`; and
  `batch\viewer.heartbeat.json`. Level 2, round two: `--batch`, `--watch` (a second start hands it over by
  `WM_COPYDATA`), `batch\start.flag` and the system menu's Watch start a batch that asks nothing and shows no message
  box; between jobs it waits for MSFS, a restored window or an unlocked session without taking a job from the queue;
  it halts with `stop.flag` after 3 failures in a row or at once for the disk, an add-on, Frame Generation or a result
  not stored; `batch\alerts\*.alert.json` say what needs someone. Level 2, round three (Python only):
  `batch_run.py watch` wraps up a job the window left in `running\` (`viewer_gone`), records a failed first attempt
  once more when it was not the job's fault (and writes `start.flag` so an idle window records it), marks an attempt 2
  that fails again `poisoned`, halts after 3 failures in a row (not counting the window's own back-off once MSFS is
  back), turns alerts into MIRAI system alerts, and the summary table says whether each label's notifications were
  sent; the analysis checks the aircraft against where the views were marked (2 m WARN, 20 m FAIL); the Python tools
  follow `[motion] output_dir`. After the first unattended runs: an enabled ChasePlane `exe.xml` launch whose program
  is no longer on disk no longer blocks; the analysis's occluded start takes the CSV readback first and the picture's
  flow beside it, so a night sky or sea the readback shows the camera moved through is no longer an occluded start
  (a flat opening, or a picture that breaks out of a wall mid-move, still is); and the start.flag Python wrote for a
  retry is taken back only when its mtime was kept and matches, never a `batch` start.flag MIRAI wrote.
- 0.3.11: motion control can orbit a target (`path=orbit`, "Motion control" above): a target read with 記下目標點,
  given in metres or along the start's line of sight; `orbit_look` frame, center or fixed from a ticked submenu of the
  system menu. A line's poses are 0.3.10's bit for bit; an unknown `path` is refused instead of becoming `mount`.
- 0.3.10: motion control rescans ChasePlane before recording, after the camera is acquired, and on each failure,
  including the Community package and `exe.xml`; confirm retries and still-frame grab retries are separate; confirm
  tolerances and wait live in `[motion]`; a yaw-field probe flips write and read fields together with confirm paused;
  a failed take writes diagnostics and `failed-*.json`.
- 0.3.9: motion control refuses to start a take when ChasePlane is detected, and says so first; a camera-lost or
  pose-not-reached failure also leads with ChasePlane when it was found running.
- 0.3.8: motion control separates CameraSet vs CameraGet PBH field order (`yaw_field` write, `read_yaw_field` read). MSFS
  2024 is asymmetric ([P,B,H] on Set, [P,H,B] on Get); 0.3.7 treated them as one field and flipped marked cabin views
  upside down after slate calibration, with `camera.confirm: false` on every frame.
- 0.3.7: motion control refuses to start a take when UserCfg.opt has Frame Generation on (hard stop, with where to turn it
  off in MSFS).
- 0.3.6: motion-control take fixes from review: each recorded picture waits until the capture is still (or aborts);
  H.264 is drained and frame counts must match the log; SPS changes fail the take; camera status accepts both BOOL
  packings; ABOVE_GROUND/INTERACTION flags are disabled; roll sign is verified; WGC client crop accounts for the yellow
  border and cloak; remote/replay encoding is held during a take; the capture pool is deeper and releases before encode;
  right-step sign uses camera yaw.
- 0.3.5: motion control: a path between two views of the simulator's own camera (記下起點, 記下終點 in the system menu;
  "Motion control" above), ChasePlane looked for before a take, and a take that loses the camera stops and says who
  took it. The motion block is `Local\PolarisCam.Motion.3` (`Request.look`). A roll goes the short way round, as the yaw.

Known limit: this build keeps Taxi Cam's own names for its folder (`%LOCALAPPDATA%\Taxi Cam`), its panel-marks package
in the Community folder (`taxi-cam-panel-marks`) and its `exe.xml` entry ("Taxi Cam"). With an official Taxi Cam
installed on the same computer, each rewrites the other's at its start; the two are not to be installed together.
