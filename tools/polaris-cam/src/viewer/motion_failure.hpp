// Polaris Cam: why a motion take or a batch job failed, as a word a program can read.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// A take says why it stopped in words for the user (TakeOutput::summary) and
// as one of these (TakeOutput::failure_kind), which failed-*.json and a batch
// job's result.json carry as "failure_kind". The names are stable: a scheduler
// (the Python side) decides on them, never on the words. Nothing here reads a
// window or a file; motion_selftest.cpp tests all of it.
#pragma once
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

namespace polaris_cam::motion {

enum class FailureKind : unsigned {
  none,              // the take was written; "failure_kind": null
  sim_quit,          // the simulator closed the SimConnect connection (SIMCONNECT_RECV_ID_QUIT)
  bridge_gone,       // the bridge in MSFS is silent, not there, or failed otherwise
  acquire_timeout,   // MSFS did not hand its camera over in time
  game_controlled,   // MSFS took its camera back: a menu, a pause, walking, the add-on camera switched off
  window_minimized,  // the game window is minimised, cloaked, 0 wide or high, or gone while captured
  no_frames,         // no new picture for 5 s, capture failed, or the window changed size while recording
  addon_blocked,     // ChasePlane found(), or another add-on has the camera (camera_acquired_by_other)
  frame_generation,  // Frame Generation is on
  disk_low,          // the output disk has less than MinimumFreeDiskBytes free
  session_locked,    // the Windows session is locked (WTS_SESSION_LOCK)
  cancelled,         // the user cancelled, or the window closed (WM_CLOSE, WM_ENDSESSION)
  bad_job,           // a queue ini that cannot be read, a bad id, a take that cannot be planned
  encoder,           // the H.264 encoder or the .mp4 failed
  unknown,           // anything else
};

inline constexpr FailureKind AllFailureKinds[]{
    FailureKind::none,          FailureKind::sim_quit,         FailureKind::bridge_gone, FailureKind::acquire_timeout,
    FailureKind::game_controlled, FailureKind::window_minimized, FailureKind::no_frames, FailureKind::addon_blocked,
    FailureKind::frame_generation, FailureKind::disk_low,       FailureKind::session_locked, FailureKind::cancelled,
    FailureKind::bad_job,       FailureKind::encoder,          FailureKind::unknown};

// The stable name; none is "" (written as null).
inline const char* failure_kind_name(FailureKind kind) noexcept {
  switch (kind) {
    case FailureKind::none:
      return "";
    case FailureKind::sim_quit:
      return "sim_quit";
    case FailureKind::bridge_gone:
      return "bridge_gone";
    case FailureKind::acquire_timeout:
      return "acquire_timeout";
    case FailureKind::game_controlled:
      return "game_controlled";
    case FailureKind::window_minimized:
      return "window_minimized";
    case FailureKind::no_frames:
      return "no_frames";
    case FailureKind::addon_blocked:
      return "addon_blocked";
    case FailureKind::frame_generation:
      return "frame_generation";
    case FailureKind::disk_low:
      return "disk_low";
    case FailureKind::session_locked:
      return "session_locked";
    case FailureKind::cancelled:
      return "cancelled";
    case FailureKind::bad_job:
      return "bad_job";
    case FailureKind::encoder:
      return "encoder";
    case FailureKind::unknown:
      return "unknown";
  }
  return "unknown";
}

// A failure's name for JSON: null for a take that was written, else the name
// (a failure that has none is "unknown", never null).
inline std::string failure_kind_json(bool ok, FailureKind kind) {
  if (ok)
    return "null";
  if (kind == FailureKind::none)
    kind = FailureKind::unknown;
  return std::string("\"") + failure_kind_name(kind) + "\"";
}

// The bridge's own words when its session failed (motion_link.hpp,
// Status::error; motion_camera.hpp's fail()). Only the SimConnect quit is told
// apart: that text is the bridge's fixed English, not words for the user, and
// the shared block has no code for it (its version stays as it is).
inline constexpr char SimulatorQuitText[] = "closed the connection";
inline FailureKind bridge_failure_kind(const std::string& error) {
  return error.find(SimulatorQuitText) != std::string::npos ? FailureKind::sim_quit : FailureKind::bridge_gone;
}

// What a read of the game window found (window_capture.hpp, game_window_state).
// Read only: the window is never shown, restored, focused or sent anything.
struct GameWindowState {
  bool found = false;      // the process has a visible top-level window
  bool minimized = false;  // IsIconic
  bool cloaked = false;    // DWMWA_CLOAKED: hidden by the system (another desktop, a suspended app)
  bool zero_size = false;  // its client area is 0 wide or 0 high
  // A window to record from. Not found is not this: the take says that itself.
  bool hidden() const noexcept { return found && (minimized || cloaked || zero_size); }
};
inline std::wstring game_window_words(const GameWindowState& state) {
  if (!state.found)
    return L"找不到 MSFS 的視窗。";
  if (state.minimized)
    return L"MSFS 的視窗被最小化了。";
  if (state.cloaked)
    return L"MSFS 的視窗被系統隱藏了（cloak：在別的虛擬桌面，或被暫停）。";
  if (state.zero_size)
    return L"MSFS 的視窗畫面大小是 0。";
  return {};
}

// One visible top-level window of the simulator's process, as read (read
// only) by window_capture.cpp. Which of them is the game window is decided
// here, so that it can be tested without a window.
struct WindowCandidate {
  long long normal_area = 0;  // its size when shown: a minimised one's restored size (GetWindowPlacement)
  long long client_area = 0;  // its client area now (GetClientRect): 0 when minimised
  bool iconic = false;        // IsIconic
  bool cloaked = false;       // DWMWA_CLOAKED
  // What it is compared by: the size it has, or will have again when restored.
  long long size() const noexcept { return iconic ? normal_area : client_area; }
};
// The game window: the largest by size(), so a minimised 2560x1440 game window
// is still the game window beside a small panel that is open. On a tie, or
// when none has any size, a minimised one, which is what the user did to the
// game. -1 when there is none.
inline int pick_game_window(const std::vector<WindowCandidate>& windows) noexcept {
  int best = -1;
  for (std::size_t i = 0; i < windows.size(); ++i) {
    const WindowCandidate& c = windows[i];
    if (best < 0) {
      best = static_cast<int>(i);
      continue;
    }
    const WindowCandidate& b = windows[static_cast<std::size_t>(best)];
    if (c.size() > b.size() || (c.size() == b.size() && c.iconic && !b.iconic))
      best = static_cast<int>(i);
  }
  return best;
}
// The game window's state (GameWindowState): not found when there is none.
inline GameWindowState game_window_of(const std::vector<WindowCandidate>& windows) noexcept {
  const int best = pick_game_window(windows);
  GameWindowState state;
  if (best < 0)
    return state;
  const WindowCandidate& c = windows[static_cast<std::size_t>(best)];
  state.found = true;
  state.minimized = c.iconic;
  state.cloaked = c.cloaked;
  state.zero_size = c.client_area <= 0;
  return state;
}
// The window to record: the game window when it is shown and has an area;
// -1 when it is minimised or 0 in size (never a smaller window beside it).
inline int capture_window_index(const std::vector<WindowCandidate>& windows) noexcept {
  const int best = pick_game_window(windows);
  if (best < 0)
    return -1;
  const WindowCandidate& c = windows[static_cast<std::size_t>(best)];
  return c.iconic || c.client_area <= 0 ? -1 : best;
}

// A take that failed for the window, for its pictures or for MSFS's camera
// while the Windows session was locked failed because of the lock: MSFS opens
// its pause (ESC) menu when the desktop locks and takes its camera back
// (game_controlled, or acquire_timeout when it is asked for then), as on 12/19.
inline FailureKind with_session_lock(FailureKind kind, bool locked) noexcept {
  if (locked && (kind == FailureKind::no_frames || kind == FailureKind::window_minimized || kind == FailureKind::game_controlled ||
                 kind == FailureKind::acquire_timeout))
    return FailureKind::session_locked;
  return kind;
}

}  // namespace polaris_cam::motion
