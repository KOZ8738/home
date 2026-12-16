// Polaris Cam: motion control, a take's settings and what MSFS's own settings say (motion_take.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#pragma once
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cwchar>
#include <limits>
#include <string>
#include "../shared/motion_link.hpp"

namespace polaris_cam::motion {
// A take's pictures at most, lead and tail with them (30 s at 60 a second).
inline constexpr std::uint32_t MaximumTakePictures = 1800;
// The pictures waited after a pose before one is taken, at most.
inline constexpr unsigned MaximumSettle = 120;
inline constexpr double MaximumSlate = 20;

// What MSFS's UserCfg.opt says about the picture (its {Video block). The file
// is the simulator's own, written when it saves its settings: it says how the
// simulator was set, not what it draws this minute.
struct SimulatorSettings {
  bool found = false;
  std::string frame_generation;  // FrameGeneration: NONE, DLSSG, FSRFG
  std::string anti_aliasing;     // AntiAliasing: DLSS, TAA, FSR2, ...
  std::string dlss_mode;         // DLSSMode: AUTO, DLAA, QUALITY, ...
  std::string hdr;               // HDR10: 0, 1
  std::string windowed;          // Windowed: 0, 1
  std::string resolution;        // Resolution: "2560 1417"
};
// The simulator would make pictures of its own between the drawn ones.
inline bool frame_generation_on(const SimulatorSettings& s) noexcept {
  return s.found && !s.frame_generation.empty() && s.frame_generation != "NONE" && s.frame_generation != "OFF" && s.frame_generation != "0";
}
// text: UserCfg.opt. Only the first block's ({Video) lines are read.
inline SimulatorSettings parse_simulator_settings(const std::string& text) {
  SimulatorSettings out;
  const std::size_t video = text.find("{Video");
  if (video == std::string::npos)
    return out;
  out.found = true;
  std::size_t at = text.find('\n', video);
  while (at != std::string::npos && at + 1 < text.size()) {
    const std::size_t end = text.find('\n', at + 1);
    std::string line = text.substr(at + 1, (end == std::string::npos ? text.size() : end) - at - 1);
    at = end;
    const auto first = line.find_first_not_of(" \t\r");
    if (first == std::string::npos)
      continue;
    const auto last = line.find_last_not_of(" \t\r");
    line = line.substr(first, last - first + 1);
    if (line[0] == '{' || line[0] == '}')
      break;  // the next block, or this one's end
    const auto space = line.find_first_of(" \t");
    if (space == std::string::npos)
      continue;
    const std::string key = line.substr(0, space);
    const std::string value = line.substr(line.find_first_not_of(" \t", space));
    if (key == "FrameGeneration")
      out.frame_generation = value;
    else if (key == "AntiAliasing")
      out.anti_aliasing = value;
    else if (key == "DLSSMode")
      out.dlss_mode = value;
    else if (key == "HDR10")
      out.hdr = value;
    else if (key == "Windowed")
      out.windowed = value;
    else if (key == "Resolution")
      out.resolution = value;
  }
  return out;
}

struct TakeSettings {
  unsigned fps = 30;
  unsigned height = 1080;  // the .mp4's; its width is 16:9 of it. Less when the game window is smaller
  double seconds = 5;      // the move, in pictures at fps
  double lead_seconds = 1, tail_seconds = 1;
  double from[PoseValues]{}, to[PoseValues]{};
  std::uint32_t ease = ease_in_out;
  double slate_yaw = 3, slate_pitch = 2, slate_roll = 3;  // degrees; 0: skip that slate (roll verifies sign_roll)
  unsigned settle = 0;                                    // pictures waited after each pose; 0: as measured
  double ground = std::numeric_limits<double>::quiet_NaN();  // metres below the reference point; not given: as SimConnect says
  DWORD process = 0;                                         // the simulator's
  bool has_adapter = false;
  LUID adapter{};
  std::wstring folder;  // where the files go
  std::string version;  // Polaris Cam's
  SimulatorSettings simulator;
  std::wstring simulator_settings_path;
  // The path's ends read from the simulator's own camera, where the user had
  // put the view (the window's 記下起點 and 記下終點), as SimConnect told them
  // on the aircraft. from and to are then not used: the ends are these
  // cameras, given back as they were read.
  bool marks = false;
  CameraData from_data{}, to_data{};
  // Where the simulator said those cameras were in the world (latitude and
  // longitude in degrees, altitude in metres), when it said.
  bool from_world_ok = false, to_world_ok = false;
  double from_world[3]{}, to_world[3]{};
  // Other add-ons that take the simulator's camera (ChasePlane), as last scanned.
  std::wstring camera_addons;
  // How close a read-back has to be, how long to wait, and how many sends.
  // Defaults a little looser than 0.3.8's 2 mm / 0.01° / 1.5 s / 4 sends.
  ConfirmMatch confirm_match{0.01, 0.05, 5e-4};
  unsigned confirm_wait_ms = 3000;
  unsigned confirm_tries = 8;
};
// A camera read from the simulator can be a path's end: on the aircraft, and
// a pose a take can give.
inline bool mark_usable(const CameraData& data, std::wstring& why) {
  wchar_t text[256];
  if (data.position_referential != ReferentialAircraft || data.rotation_referential != ReferentialAircraft) {
    std::swprintf(text, 256, L"MSFS 回報的鏡頭不是相對飛機的（位置的基準 %u、角度的基準 %u），這一版還不會用。", data.position_referential,
                  data.rotation_referential);
    why = text;
    return false;
  }
  // A camera at the reference point itself, looking straight ahead: the
  // simulator answered and told nothing.
  if (data.position[0] == 0 && data.position[1] == 0 && data.position[2] == 0 && data.pbh[0] == 0 && data.pbh[1] == 0 && data.pbh[2] == 0) {
    why = L"MSFS 回報的鏡頭位置和角度全是 0：這個版本的 MSFS 沒有把鏡頭的位置告訴外掛，沒辦法用取景當起點／終點。";
    return false;
  }
  double pose[PoseValues];
  pose_of(data, Convention{}, pose);
  if (!valid_pose(pose)) {
    std::swprintf(text, 256,
                  L"MSFS 回報的鏡頭超出範圍（位置 %.2f, %.2f, %.2f m，角度 %.2f, %.2f, %.2f°，FOV %.2f°）。\n"
                  L"可以用的範圍：離飛機 ±200 m、俯仰 ±89°、FOV 2.9°–88.8°。",
                  data.position[0], data.position[1], data.position[2], double{data.pbh[0]}, double{data.pbh[1]}, double{data.pbh[2]},
                  data.fov * 180 / 3.14159265358979323846);
    why = text;
    return false;
  }
  return true;
}
inline bool plan_take(const TakeSettings& s, Path& path, std::wstring& why) {
  path = {};
  if (s.fps < 10 || s.fps > 60) {
    why = L"[motion] fps 要在 10 到 60 之間。";
    return false;
  }
  if (s.height < 360 || s.height > 2160) {
    why = L"[motion] height 要在 360 到 2160 之間。";
    return false;
  }
  if (!(s.seconds > 0) || !std::isfinite(s.lead_seconds) || !std::isfinite(s.tail_seconds) || s.lead_seconds < 0 || s.tail_seconds < 0) {
    why = L"[motion] 的秒數不對。";
    return false;
  }
  double from[PoseValues], to[PoseValues];
  std::copy(std::begin(s.from), std::end(s.from), from);
  std::copy(std::begin(s.to), std::end(s.to), to);
  if (s.marks) {
    if (!mark_usable(s.from_data, why)) {
      why = L"起點：" + why;
      return false;
    }
    if (!mark_usable(s.to_data, why)) {
      why = L"終點：" + why;
      return false;
    }
    // As the convention is taken to be before a take has measured it; the
    // take names them again with what it finds (motion_take.cpp).
    pose_of(s.from_data, Convention{}, from);
    pose_of(s.to_data, Convention{}, to);
  }
  if (!valid_pose(from) || !valid_pose(to)) {
    why = L"起點或終點超出範圍（位置 ±200 m、俯仰 ±89°、航向 ±180°、側傾 ±180°、FOV 2.9°–88.8°）。";
    return false;
  }
  if (!std::isfinite(s.slate_yaw) || std::abs(s.slate_yaw) > MaximumSlate || !std::isfinite(s.slate_pitch) ||
      std::abs(s.slate_pitch) > MaximumSlate || !std::isfinite(s.slate_roll) || std::abs(s.slate_roll) > MaximumSlate) {
    why = L"[motion] slate、slate_pitch、slate_roll 要在 -20 到 20 度之間。";
    return false;
  }
  if (s.settle > MaximumSettle) {
    why = L"[motion] settle 最多 120。";
    return false;
  }
  if (!(s.confirm_match.position_m > 0) || s.confirm_match.position_m > 1 || !(s.confirm_match.angle_deg > 0) ||
      s.confirm_match.angle_deg > 5 || !(s.confirm_match.fov > 0) || s.confirm_match.fov > 0.05) {
    why = L"[motion] confirm_pos、confirm_deg 或 confirm_fov 超出可用範圍。";
    return false;
  }
  if (s.confirm_wait_ms < 500 || s.confirm_wait_ms > 15000) {
    why = L"[motion] confirm_wait 要在 500 到 15000 毫秒之間。";
    return false;
  }
  if (s.confirm_tries < 2 || s.confirm_tries > 20) {
    why = L"[motion] confirm_tries 要在 2 到 20 之間。";
    return false;
  }
  const auto pictures = [&](double seconds) { return static_cast<std::uint32_t>(std::llround(seconds * s.fps)); };
  path.steps = std::max<std::uint32_t>(2, pictures(s.seconds));
  path.lead = pictures(s.lead_seconds);
  path.tail = pictures(s.tail_seconds);
  path.ease = s.ease;
  std::copy(std::begin(from), std::end(from), path.from);
  std::copy(std::begin(to), std::end(to), path.to);
  if (path_pictures(path) > MaximumTakePictures) {
    wchar_t text[96];
    std::swprintf(text, 96, L"太長：一次最多 %u 張（現在 %u 張）。", MaximumTakePictures, path_pictures(path));
    why = text;
    return false;
  }
  return true;
}
}  // namespace polaris_cam::motion
