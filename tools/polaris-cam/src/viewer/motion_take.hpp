// Polaris Cam: motion control, one take of the feasibility test (運動控制測試).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// A take, on a thread of its own from start to files:
//
// 1. It captures the simulator's game window (window_capture.hpp) and asks
//    the bridge for the simulator's main camera (motion_link.hpp).
// 2. Before it records, it finds out how this simulator answers, with the
//    camera standing at the path's start:
//    - a turn to the right, a turn up and a step to the right, each given and
//      taken back: after how many pictures the window shows a new pose (the
//      latency) and after how many more the picture stands still again (what
//      DLSS or TAA gathers over frames);
//    - which way each of them moved the picture, and by how many pixels: the
//      field and the signs SimConnect's camera takes a pose in
//      (motion_link.hpp, Convention), set right for the take when they are
//      the other way round, and which angle MSFS's fov is;
//    - how many pictures the window shows for each frame the simulator
//      draws: more than one means frame generation is on.
// 3. For each picture of the path: the pose is given; the take waits until
//    the simulator's camera, read back, has it, and until `settle` pictures
//    have come since (the measured ones, or [motion] settle); the next
//    picture is the one. It is made the .mp4's size (the area mean, in
//    linear light) and given to an H.264 encoder of the take's own.
//    The path's ends are a camera's mount and what [motion] adds to it, or
//    two views of the simulator's own camera, read when the user marked them
//    (TakeSettings::marks) and given back as they were read. A take that
//    loses the camera (another add-on's, a menu's) stops and says so.
// 4. The camera goes back to the simulator; the files are written beside each
//    other in %LOCALAPPDATA%\Polaris Cam\motion: take-<date>-<time>.mp4,
//    .csv (one line per picture of the .mp4) and .json (the take, what was
//    measured, the level frame), which polaris_cam_motion_import.py reads
//    into Blender.
//
// The simulator's time runs on while a pose settles: what moves by itself in
// the scene (clouds, traffic, people) moves faster in the .mp4 than it did.
// Not in a fixed take's (path=fixed, 定點錄影, 0.3.15): its camera never moves,
// so only its first picture is given and settled; the rest are taken with
// the camera held there, one at each 1 / fps of the game window's own time,
// each checked against a read-back of the camera (Work::hold), and the .mp4
// plays the scene at the speed it went.
#pragma once
#include <windows.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include "../shared/motion_link.hpp"
#include "motion_failure.hpp"
#include "motion_plan.hpp"

namespace polaris_cam::motion {
enum class TakeState { idle, running, done, failed };

// One take's files. Empty strings: nothing was written (a refusal before
// recording, or a failure that could not write failed-*.json).
struct TakeOutput {
  std::wstring summary;
  bool ok = false;
  bool cancelled = false;
  std::wstring folder;
  std::wstring take_stem;
  std::wstring take_json;
  std::wstring failed_json;
  // The take failed and a scan in it found ChasePlane (CameraAddonHit::found(),
  // never a disabled exe.xml leftover). A batch stops on this, not on words.
  bool chaseplane_blocked = false;
  // Why it failed, as a stable word (motion_failure.hpp); none when ok.
  FailureKind failure_kind = FailureKind::none;
  // Stopped by pause(): cancelled too, and no failed-*.json was written.
  bool paused = false;
};

class MotionTake {
 public:
  MotionTake();
  ~MotionTake();
  MotionTake(const MotionTake&) = delete;
  MotionTake& operator=(const MotionTake&) = delete;

  // A take on `block` (the window's mapping). False, and why, when it cannot
  // start; `refused`, when given, says it as a FailureKind too (bridge_gone,
  // bad_job, or unknown for a take still recording).
  bool start(Block* block, const TakeSettings& settings, std::wstring& why, FailureKind* refused = nullptr);
  // Stops it: nothing is written, the camera goes back.
  void cancel() noexcept;
  // Stops it as cancel() does, for a batch that pauses (Windows locked) and
  // takes its job again later from the beginning: not a failure, so no
  // failed-*.json either; take_result says paused.
  void pause() noexcept;
  bool active() const noexcept;
  // The Windows session is locked (WM_WTSSESSION_CHANGE): a take that loses
  // its window or its pictures meanwhile fails as session_locked.
  void set_session_locked(bool locked) noexcept;
  // While active: e.g. "運動控制 繞圈(frame)：錄影中 120 / 210", the take's
  // path and look (take_tag, motion_words.hpp) after 運動控制.
  std::wstring progress() const;
  // While active: the take's path and look for a title, e.g. 繞圈(frame).
  std::wstring tag() const;
  // A take has ended and take_result has not been asked yet.
  bool result_waiting() const;
  // Once after a take has ended: what it found (ok false: it failed), and the folder.
  // The three-argument form is what a single take has always asked. TakeOutput
  // is the same answer plus the files that were written, for a batch job.
  bool take_result(std::wstring& summary, bool& ok, std::wstring& folder);
  bool take_result(TakeOutput& out);

 private:
  struct Work;
  void run();
  void say(const std::wstring& text);

  Block* block_ = nullptr;
  TakeSettings settings_;
  Path path_;
  std::atomic<TakeState> state_{TakeState::idle};
  std::atomic<bool> cancel_{false};
  std::atomic<bool> paused_{false};
  std::atomic<bool> session_locked_{false};
  std::thread thread_;
  mutable std::mutex mutex_;
  std::wstring progress_, summary_, tag_;
  std::wstring take_stem_, take_json_, failed_json_;
  bool cancelled_ = false;
  bool paused_out_ = false;
  bool chaseplane_blocked_ = false;
  FailureKind failure_kind_ = FailureKind::none;
  bool reported_ = true;
};
}  // namespace polaris_cam::motion
