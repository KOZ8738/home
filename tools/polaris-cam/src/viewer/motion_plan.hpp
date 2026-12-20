// Polaris Cam: motion control, a take's settings and what MSFS's own settings say (motion_take.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#pragma once
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <cwctype>
#include <limits>
#include <string>
#include <vector>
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

// --- [motion]'s words ------------------------------------------------------------------
// The ini's text values, read without regard to case or the spaces around
// them. A value none of these knows is refused, never taken for a default.
inline std::wstring ini_word(const std::wstring& text) {
  const auto first = text.find_first_not_of(L" \t");
  if (first == std::wstring::npos)
    return {};
  std::wstring word = text.substr(first, text.find_last_not_of(L" \t") - first + 1);
  for (auto& c : word)
    c = static_cast<wchar_t>(std::towlower(c));
  return word;
}
// `count` numbers separated by commas, nothing else.
inline bool parse_numbers(const std::wstring& text, double* out, unsigned count) {
  const wchar_t* at = text.c_str();
  for (unsigned i = 0; i < count; ++i) {
    while (*at == L' ' || *at == L'\t')
      ++at;
    wchar_t* end = nullptr;
    out[i] = std::wcstod(at, &end);
    if (end == at || !std::isfinite(out[i]))
      return false;
    at = end;
    while (*at == L' ' || *at == L'\t')
      ++at;
    if (i + 1 < count) {
      if (*at != L',')
        return false;
      ++at;
    }
  }
  return *at == 0;
}
// [motion] path: mount (a line from a camera's mount, by move, turn and zoom),
// marks (a line between the marked start and end), orbit (around a target),
// curve (through the marked keys), fixed (定點錄影, 0.3.15: the marked start
// held for `seconds`).
enum PathChoice : std::uint32_t { path_choice_mount, path_choice_marks, path_choice_orbit, path_choice_curve, path_choice_fixed };
inline bool parse_path_choice(const std::wstring& text, std::uint32_t& choice) {
  const auto word = ini_word(text);
  if (word == L"mount")
    choice = path_choice_mount;
  else if (word == L"marks")
    choice = path_choice_marks;
  else if (word == L"orbit")
    choice = path_choice_orbit;
  else if (word == L"curve")
    choice = path_choice_curve;
  else if (word == L"fixed")
    choice = path_choice_fixed;
  else
    return false;
  return true;
}
// path= as the ini writes it.
inline const wchar_t* path_choice_word(std::uint32_t choice) noexcept {
  return choice == path_choice_marks   ? L"marks"
         : choice == path_choice_orbit ? L"orbit"
         : choice == path_choice_curve ? L"curve"
         : choice == path_choice_fixed ? L"fixed"
                                       : L"mount";
}
// [motion] curve: catmull (through every key) or bezier (anchors and handles).
inline bool parse_curve_kind(const std::wstring& text, std::uint32_t& kind) {
  const auto word = ini_word(text);
  if (word == L"catmull")
    kind = curve_catmull_rom;
  else if (word == L"bezier")
    kind = curve_bezier;
  else
    return false;
  return true;
}
// [motion] curve_look: keys, target or tangent.
inline bool parse_curve_look(const std::wstring& text, std::uint32_t& look) {
  const auto word = ini_word(text);
  if (word == L"keys")
    look = curve_keys;
  else if (word == L"target")
    look = curve_target;
  else if (word == L"tangent")
    look = curve_tangent;
  else
    return false;
  return true;
}
// [motion] orbit_look: frame, center or fixed.
inline bool parse_orbit_look(const std::wstring& text, std::uint32_t& look) {
  const auto word = ini_word(text);
  if (word == L"frame")
    look = orbit_frame;
  else if (word == L"center")
    look = orbit_center;
  else if (word == L"fixed")
    look = orbit_fixed;
  else
    return false;
  return true;
}
// [motion] orbit_roll: keep (the start's roll all the way), or the roll in
// degrees the orbit ends with.
inline bool parse_orbit_roll(const std::wstring& text, bool& keep, double& roll) {
  if (ini_word(text) == L"keep") {
    keep = true;
    roll = 0;
    return true;
  }
  keep = false;
  return parse_numbers(text, &roll, 1);
}
// [motion] orbit_from: start (the marked start) or mount (the camera's mount).
inline bool parse_orbit_from(const std::wstring& text, bool& from_mark) {
  const auto word = ini_word(text);
  if (word != L"start" && word != L"mount")
    return false;
  from_mark = word == L"start";
  return true;
}
// [motion] target: r,u,f (metres from the aircraft's reference point), mark
// (the target marked from the menu) or ahead:<metres> (along the start's line
// of sight). The metres after ahead: are only read here; build_path says when
// they are not more than 0.
enum TargetFrom : std::uint32_t { target_numbers, target_mark, target_ahead };
inline const char* target_from_name(std::uint32_t from) noexcept {
  return from == target_mark ? "mark" : from == target_ahead ? "ahead" : "numbers";
}
inline bool parse_target(const std::wstring& text, std::uint32_t& from, double* target, double& ahead) {
  const auto word = ini_word(text);
  if (word == L"mark") {
    from = target_mark;
    return true;
  }
  if (word.rfind(L"ahead:", 0) == 0) {
    from = target_ahead;
    return parse_numbers(word.substr(6), &ahead, 1);
  }
  from = target_numbers;
  return parse_numbers(text, target, 3);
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
  // cameras, given back as they were read. A fixed path (kind path_fixed)
  // has only the start (from_data, from_world), and `marks` stays false.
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
  // The path's shape (docs/motion-curves-spec.md). A line is as above; for
  // an orbit `marks` stays false (it has no end to compare), and `to` (the
  // line's end, made from move, turn and zoom) is not used.
  std::uint32_t kind = path_line;
  // The orbit's target: numbers (target, the aircraft's right, up, forward in
  // metres), the camera marked as the target (target_data, its place only,
  // as SimConnect told it), or `target_ahead` metres along the start's line
  // of sight.
  std::uint32_t target_from = target_numbers;
  double target[3]{};
  double target_ahead = 0;
  CameraData target_data{};
  bool target_world_ok = false;
  double target_world[3]{};
  // The orbit's start: the marked start (from_data, from_world), or `from`.
  bool orbit_from_mark = true;
  double orbit_sweep = 90, orbit_rise = 0, orbit_widen = 0;  // degrees (+ clockwise seen from above); metres up; metres out
  double zoom = 1;                                           // the orbit's last fov is its first divided by it
  std::uint32_t orbit_look = orbit_frame;
  bool orbit_roll_keep = true;
  double orbit_roll = 0;  // the roll it ends with, when not kept
  // A curve: the keys as SimConnect told them (key1 .. keyN, in order), where
  // it said each was in the world, and how the curve goes through them. Its
  // target (curve_look=target) is the orbit's: target_from, target, ...; an
  // ahead: target is along key 1's line of sight.
  std::uint32_t curve_kind = curve_catmull_rom, curve_look = curve_keys;
  std::vector<CameraData> keys_data;
  std::vector<std::array<double, 3>> keys_world;
  std::vector<unsigned char> keys_world_ok;
};
// The views a take's pictures can be held against: the marked camera its
// first picture is (a line between marks; an orbit from the marked start
// that keeps the start's framing; a fixed path's start), and the one its
// last is (a line between marks). Null: none.
inline const CameraData* start_mark(const TakeSettings& s) noexcept {
  if (s.kind == path_line)
    return s.marks ? &s.from_data : nullptr;
  if (s.kind == path_fixed)
    return &s.from_data;
  if (s.kind == path_curve)
    return s.curve_look == curve_keys && !s.keys_data.empty() ? &s.keys_data.front() : nullptr;
  return s.kind == path_orbit && s.orbit_from_mark && s.orbit_look != orbit_center ? &s.from_data : nullptr;
}
inline const CameraData* end_mark(const TakeSettings& s) noexcept {
  if (s.kind == path_curve)
    return s.curve_look == curve_keys && !s.keys_data.empty() ? &s.keys_data.back() : nullptr;
  return s.kind == path_line && s.marks ? &s.to_data : nullptr;
}
// An orbit that comes back to the very view it started from.
inline bool orbit_comes_back(const TakeSettings& s) noexcept {
  return s.kind == path_orbit && std::abs(s.orbit_sweep) == MaximumSweep && s.orbit_look != orbit_center && s.orbit_rise == 0 &&
         s.orbit_widen == 0 && s.zoom == 1 && s.orbit_roll_keep;
}
// A camera at the reference point itself, looking straight ahead: the
// simulator answered and told nothing.
inline bool told_nothing(const CameraData& data) noexcept {
  return data.position[0] == 0 && data.position[1] == 0 && data.position[2] == 0 && data.pbh[0] == 0 && data.pbh[1] == 0 &&
         data.pbh[2] == 0;
}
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
  if (told_nothing(data)) {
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
// A camera read from the simulator can be an orbit's target: on the aircraft,
// and somewhere. Only its place is used. A target as [motion] keeps it
// (told false: a take's, and one the window's framing panel writes) may be
// the reference point itself with no angles, as 目標點設定's 機身中段 is: only
// a camera just read from the simulator (told) that says all 0 told nothing.
inline bool target_usable(const CameraData& data, std::wstring& why, bool told = true) {
  wchar_t text[256];
  if (data.position_referential != ReferentialAircraft || data.rotation_referential != ReferentialAircraft) {
    std::swprintf(text, 256, L"MSFS 回報的鏡頭不是相對飛機的（位置的基準 %u、角度的基準 %u），這一版還不會用。", data.position_referential,
                  data.rotation_referential);
    why = text;
    return false;
  }
  if (told && told_nothing(data)) {
    why = L"MSFS 回報的鏡頭位置和角度全是 0：這個版本的 MSFS 沒有把鏡頭的位置告訴外掛，沒辦法用取景當目標點。";
    return false;
  }
  for (unsigned i = 0; i < 3; ++i)
    if (!std::isfinite(data.position[i]) || std::abs(data.position[i]) > MaximumOffset) {
      std::swprintf(text, 256, L"MSFS 回報的鏡頭位置（%.2f, %.2f, %.2f m）離飛機超過 200 m。", data.position[0], data.position[1],
                    data.position[2]);
      why = text;
      return false;
    }
  return true;
}
// What of a pose is beyond what a take can give.
inline std::wstring pose_problem(const double* p) {
  wchar_t text[160];
  for (unsigned i = 0; i < PoseValues; ++i)
    if (!std::isfinite(p[i]))
      return L"算出來的數字不是數字";
  if (std::abs(p[pose_right]) > MaximumOffset || std::abs(p[pose_up]) > MaximumOffset || std::abs(p[pose_forward]) > MaximumOffset) {
    std::swprintf(text, 160, L"位置（右 %.1f、上 %.1f、前 %.1f m）離飛機超過 ±200 m", p[pose_right], p[pose_up], p[pose_forward]);
    return text;
  }
  if (std::abs(p[pose_pitch]) > MaximumPitch) {
    std::swprintf(text, 160, L"俯仰 %.1f°（上限 ±89°）", p[pose_pitch]);
    return text;
  }
  if (std::abs(p[pose_yaw]) > 180 || std::abs(p[pose_roll]) > MaximumRoll) {
    std::swprintf(text, 160, L"航向 %.1f°、側傾 %.1f°（上限 ±180°）", p[pose_yaw], p[pose_roll]);
    return text;
  }
  std::swprintf(text, 160, L"FOV %.1f°（2.9°–88.8°）", p[pose_fov] * 180 / 3.14159265358979323846);
  return text;
}

// The target of an orbit or of a curve that looks at it: numbers, the
// marked camera's place named with the convention as known now, or
// target_ahead metres along `start`'s line of sight.
inline bool resolve_target(const TakeSettings& s, const Convention& c, const double* start, double* target, std::wstring& why) {
  wchar_t text[200];
  if (s.target_from == target_mark) {
    if (!target_usable(s.target_data, why, false)) {
      why = L"目標點：" + why;
      return false;
    }
    double named[PoseValues];
    pose_of(s.target_data, c, named);
    std::copy(named, named + 3, target);
  } else if (s.target_from == target_ahead) {
    if (!std::isfinite(s.target_ahead) || !(s.target_ahead > 0)) {
      why = L"[motion] target=ahead: 後面要接大於 0 的公尺數（起點鏡頭正前方幾公尺是目標點），例如 ahead:25。";
      return false;
    }
    double forward[3];
    forward_of(start[pose_pitch], start[pose_yaw], forward);
    for (unsigned i = 0; i < 3; ++i)
      target[i] = start[i] + forward[i] * s.target_ahead;
  } else {
    std::copy(std::begin(s.target), std::end(s.target), target);
  }
  for (unsigned i = 0; i < 3; ++i)
    if (!std::isfinite(target[i]) || std::abs(target[i]) > MaximumOffset) {
      std::swprintf(text, 200, L"目標點（右 %.1f、上 %.1f、前 %.1f m）離飛機超過 ±200 m。", target[0], target[1], target[2]);
      why = text;
      return false;
    }
  return true;
}
// The path's shape from the settings, with the convention as it is known now
// (plan_take: before a take has measured it; the take again each time it
// finds out more, so that a camera read from the simulator, the start's or
// the target's, is named as the simulator meant it). path.lead, steps, tail
// and ease are plan_take's and stay. Every picture of the move is checked.
inline bool build_orbit(const TakeSettings& s, const Convention& c, Path& path, std::wstring& why) {
  wchar_t text[400];
  double start[PoseValues];
  if (s.orbit_from_mark) {
    if (!mark_usable(s.from_data, why)) {
      why = L"起點：" + why;
      return false;
    }
    pose_of(s.from_data, c, start);
    if (!valid_pose(start)) {
      why = L"起點照這個 MSFS 的方向慣例算出來超出範圍（" + pose_problem(start) + L"）。換一個取景再記一次。";
      return false;
    }
  } else {
    std::copy(std::begin(s.from), std::end(s.from), start);
    if (!valid_pose(start)) {
      why = L"繞圈的起點（Cam 鏡頭的位置）超出範圍：" + pose_problem(start) + L"。";
      return false;
    }
  }
  double target[3];
  if (!resolve_target(s, c, start, target, why))
    return false;
  if (!std::isfinite(s.orbit_sweep) || s.orbit_sweep == 0 || std::abs(s.orbit_sweep) > MaximumSweep) {
    why = L"[motion] orbit_sweep 要在 -360 到 360 度之間，而且不是 0（正的從上方看順時針）。";
    return false;
  }
  if (!std::isfinite(s.orbit_rise) || !std::isfinite(s.orbit_widen) || std::abs(s.orbit_rise) > 2 * MaximumOffset ||
      std::abs(s.orbit_widen) > 3 * MaximumOffset) {
    // (A radius within ±200 m on each axis can be up to 400·√2 m across: a
    // widen up to 600 m is let through here, every picture's ±200 m decides.)
    why = L"[motion] orbit_rise 或 orbit_widen 不對（公尺，orbit_rise 在 ±400、orbit_widen 在 ±600 以內）。";
    return false;
  }
  if (!std::isfinite(s.zoom) || !(s.zoom > 0)) {
    why = L"[motion] zoom 要大於 0。";
    return false;
  }
  if (!s.orbit_roll_keep && (!std::isfinite(s.orbit_roll) || std::abs(s.orbit_roll) > MaximumRoll)) {
    why = L"[motion] orbit_roll 要是 keep，或 -180 到 180 度之間的數字。";
    return false;
  }
  if (s.orbit_look > orbit_fixed) {
    why = L"[motion] orbit_look 要是 frame、center 或 fixed。";
    return false;
  }
  OrbitPath o;
  std::copy(target, target + 3, o.target);
  const double d[3]{start[pose_right] - target[0], start[pose_up] - target[1], start[pose_forward] - target[2]};
  o.radius0 = std::hypot(d[0], d[2]);
  o.height0 = d[1];
  o.widen = s.orbit_widen;
  o.rise = s.orbit_rise;
  o.look = s.orbit_look;
  if (o.look != orbit_fixed && o.radius0 < MinimumHorizontal) {
    std::swprintf(text, 400,
                  L"起點離目標的水平距離只有 %.2f m（至少 0.25 m）：鏡頭在目標正上方、正下方，或幾乎和目標重合。"
                  L"把起點往外移，或改用 orbit_look=fixed。",
                  o.radius0);
    why = text;
    return false;
  }
  if (o.radius0 < MinimumAzimuthRadius) {
    why = L"起點和目標的水平位置重合，算不出從哪個方向開始繞。把起點或目標點移開一點。";
    return false;
  }
  o.azimuth0 = std::atan2(d[0], d[2]) / PathRadians;
  o.sweep = s.orbit_sweep;
  if (o.look == orbit_frame) {
    o.aim_yaw = wrap180(start[pose_yaw] - (o.azimuth0 + 180));
    o.aim_pitch = start[pose_pitch] - std::atan2(-o.height0, o.radius0) / PathRadians;
  } else if (o.look == orbit_fixed) {
    o.aim_yaw = start[pose_yaw];
    o.aim_pitch = start[pose_pitch];
  }
  o.roll0 = start[pose_roll];
  o.roll_span = s.orbit_roll_keep ? 0 : wrap180(s.orbit_roll - start[pose_roll]);
  o.fov0 = start[pose_fov];
  o.fov1 = start[pose_fov] / s.zoom;
  // Checked before it is blended: tan(fov / 2) repeats every π, so an end fov
  // far out of range could come back as one within it, or as no number.
  if (!std::isfinite(o.fov1) || o.fov1 < MinimumFov || o.fov1 > MaximumFov) {
    std::swprintf(text, 400, L"繞圈的終點 FOV（%.1f°，起點 %.1f° ÷ zoom %.3f）超出範圍（2.9°–88.8°）。把 [motion] zoom 調回合理範圍。",
                  o.fov1 * 180 / 3.14159265358979323846, start[pose_fov] * 180 / 3.14159265358979323846, s.zoom);
    why = text;
    return false;
  }
  std::copy(start, start + PoseValues, o.start);

  Path built = path;
  built.kind = path_orbit;
  built.orbit = o;
  sample_pose(built, 0, built.from);
  sample_pose(built, 1, built.to);
  // Every picture of the move: near enough the target's side, within the
  // limits, and turned no more than MaximumTurnPerPicture from the one before.
  double before[PoseValues]{};
  double before_e = 0;
  for (std::uint32_t k = 0; k < built.steps; ++k) {
    const double progress = built.steps > 1 ? static_cast<double>(k) / (built.steps - 1) : 1.0;
    const double e = ease(progress, built.ease);
    const double radius = o.radius0 + o.widen * e;
    if (radius <= 0 || (o.look != orbit_fixed && radius < MinimumHorizontal) || radius < MinimumAzimuthRadius) {
      if (radius <= 0)
        std::swprintf(text, 400, L"繞圈的半徑在第 %u 張縮到 0 以下（orbit_widen %.2f m，起點半徑只有 %.2f m）。", k + 1, o.widen,
                      o.radius0);
      else if (o.look != orbit_fixed)
        std::swprintf(text, 400,
                      L"繞圈的第 %u 張離目標的水平距離只有 %.2f m（至少 0.25 m）：鏡頭會經過目標正上方、正下方，或擦過目標。"
                      L"把 orbit_widen 調小、起點往外移，或改用 orbit_look=fixed。",
                      k + 1, radius);
      else
        std::swprintf(text, 400, L"繞圈的第 %u 張和目標的水平位置重合（半徑 %.4f m）。把 orbit_widen 調小。", k + 1, radius);
      why = text;
      return false;
    }
    double pose[PoseValues];
    std::uint32_t phase = 0;
    pose_at(built, built.lead + k, pose, phase);
    if (!valid_pose(pose)) {
      std::swprintf(text, 400, L"繞圈的第 %u 張（move 的 %.0f%%）超出範圍：%ls。", k + 1, progress * 100, pose_problem(pose).c_str());
      why = text;
      if (std::abs(pose[pose_pitch]) > MaximumPitch && o.look != orbit_fixed)
        why += L"目標太接近鏡頭正下方或正上方：把起點往外移、減少 orbit_rise，或改用 orbit_look=fixed。";
      return false;
    }
    if (k > 0) {
      // The turn as it really is, not wrapped: with few pictures a sweep near
      // 360° would otherwise look like hardly any turn at all.
      const double de = e - before_e;
      const double yaw_step = std::max(o.look == orbit_fixed ? 0.0 : std::abs(o.sweep * de), std::abs(wrap180(pose[pose_yaw] - before[pose_yaw])));
      const double roll_step = std::max(std::abs(o.roll_span * de), std::abs(wrap180(pose[pose_roll] - before[pose_roll])));
      const double turn = std::max({yaw_step, std::abs(pose[pose_pitch] - before[pose_pitch]), roll_step});
      if (!(turn <= MaximumTurnPerPicture)) {
        std::swprintf(text, 400, L"繞圈轉得太快：第 %u 張和前一張差 %.1f°（每張最多 45°）。把 [motion] seconds 加長，或把 orbit_sweep 調小。",
                      k + 1, turn);
        why = text;
        return false;
      }
    }
    std::copy(pose, pose + PoseValues, before);
    before_e = e;
  }
  path = built;
  return true;
}
// How far the view turns (yaw, pitch, roll) between eased progress e0 and
// e1, followed in small steps and every step counted whichever way it goes:
// what a picture apart really turns, which a wrapped difference of two
// poses can hide, and a turn there and back too.
inline double curve_turn(const CurvePath& c, double e0, double e1) noexcept {
  constexpr unsigned Steps = 16;
  double was[PoseValues], now[PoseValues];
  curve_pose(c, e0, was);
  double yaw = 0, pitch = 0, roll = 0;
  for (unsigned k = 1; k <= Steps; ++k) {
    curve_pose(c, e0 + (e1 - e0) * k / Steps, now);
    yaw += std::abs(wrap180(now[pose_yaw] - was[pose_yaw]));
    pitch += std::abs(now[pose_pitch] - was[pose_pitch]);
    roll += std::abs(wrap180(now[pose_roll] - was[pose_roll]));
    std::copy(now, now + PoseValues, was);
  }
  return std::max({std::abs(yaw), std::abs(pitch), std::abs(roll)});
}
inline bool build_curve(const TakeSettings& s, const Convention& c, Path& path, std::wstring& why) {
  wchar_t text[400];
  const unsigned count = static_cast<unsigned>(s.keys_data.size());
  if (s.curve_kind > curve_bezier || s.curve_look > curve_tangent) {
    why = L"[motion] curve 要是 catmull 或 bezier，curve_look 要是 keys、target 或 tangent。";
    return false;
  }
  if (count < MinimumKeys || count > MaximumKeys) {
    std::swprintf(text, 400, L"曲線要 %u 到 %u 個關鍵點（現在 %u 個）。", MinimumKeys, MaximumKeys, count);
    why = text;
    return false;
  }
  const bool bezier = s.curve_kind == curve_bezier;
  if (bezier && count % 3 != 1) {
    std::swprintf(text, 400,
                  L"curve=bezier 的點數要是 4、7、10、13 或 16（錨點、控制桿、控制桿、錨點……），現在 %u 個。", count);
    why = text;
    return false;
  }
  // The keys named with the convention as known now. An anchor (every key
  // of a Catmull-Rom curve) is a view the camera takes; a Bézier curve's
  // handle only pulls the curve, so only its place is checked.
  std::vector<double> keys(static_cast<std::size_t>(count) * PoseValues);
  for (unsigned i = 0; i < count; ++i) {
    double* key = keys.data() + static_cast<std::size_t>(i) * PoseValues;
    const bool anchor = !bezier || i % 3 == 0;
    std::wstring problem;
    if (anchor ? !mark_usable(s.keys_data[i], problem) : !target_usable(s.keys_data[i], problem)) {
      std::swprintf(text, 400, L"第 %u 個關鍵點：", i + 1);
      why = text + problem;
      return false;
    }
    pose_of(s.keys_data[i], c, key);
    if (anchor && !valid_pose(key)) {
      std::swprintf(text, 400, L"第 %u 個關鍵點照這個 MSFS 的方向慣例算出來超出範圍（%ls）。換一個取景再記一次。", i + 1,
                    pose_problem(key).c_str());
      why = text;
      return false;
    }
    // Every anchor's fov before it is taken into ln(tan(fov / 2)).
    if (anchor && (!std::isfinite(key[pose_fov]) || key[pose_fov] < MinimumFov || key[pose_fov] > MaximumFov)) {
      std::swprintf(text, 400, L"第 %u 個關鍵點的 FOV 超出範圍（2.9°–88.8°）。", i + 1);
      why = text;
      return false;
    }
  }
  // Neighbouring keys (anchors, for a Bézier curve: a handle may sit on its anchor) apart.
  const unsigned stride = bezier ? 3 : 1;
  for (unsigned i = 0; i + stride < count; i += stride) {
    const double gap = distance3(keys.data() + static_cast<std::size_t>(i) * PoseValues, keys.data() + static_cast<std::size_t>(i + stride) * PoseValues);
    if (!(gap >= MinimumKeyGap)) {
      std::swprintf(text, 400, L"第 %u 和第 %u 個關鍵點只差 %.3f m（至少 0.01 m）：同一個點記了兩次？刪掉一個（清除後重記）。", i + 1,
                    i + stride + 1, gap);
      why = text;
      return false;
    }
  }
  CurvePath curve;
  shape_curve(keys.data(), count, s.curve_kind, curve);
  curve.look = s.curve_look;
  if (curve.look == curve_target && !resolve_target(s, c, keys.data(), curve.target, why))
    return false;

  Path built = path;
  built.kind = path_curve;
  built.curve = std::move(curve);
  CurvePath& made = built.curve;
  sample_pose(built, 0, built.from);
  sample_pose(built, 1, built.to);
  double before[PoseValues]{};
  double before_e = 0;
  for (std::uint32_t k = 0; k < built.steps; ++k) {
    const double progress = built.steps > 1 ? static_cast<double>(k) / (built.steps - 1) : 1.0;
    const double e = ease(progress, built.ease);
    double pose[PoseValues];
    std::uint32_t phase = 0;
    pose_at(built, built.lead + k, pose, phase);
    if (made.look == curve_target) {
      const double across = std::hypot(made.target[0] - pose[pose_right], made.target[2] - pose[pose_forward]);
      if (!(across >= MinimumHorizontal)) {
        std::swprintf(text, 400,
                      L"曲線的第 %u 張離目標的水平距離只有 %.2f m（至少 0.25 m）：鏡頭會經過目標正上方、正下方，或擦過目標。"
                      L"把關鍵點移開目標，或改用 curve_look=keys。",
                      k + 1, across);
        why = text;
        return false;
      }
    } else if (made.look == curve_tangent) {
      std::size_t segment = 0;
      double u = 0, w = 0, q = 0, velocity[3];
      curve_locate(made, e, segment, u, w, q);
      bezier_velocity(made.segments[segment], u, velocity);
      if (!(std::sqrt(velocity[0] * velocity[0] + velocity[1] * velocity[1] + velocity[2] * velocity[2]) >= MinimumTangent)) {
        std::swprintf(text, 400,
                      L"曲線的第 %u 張算不出行進方向（曲線在這裡停住了：Bézier 的控制桿和錨點重合？）。把控制桿移開錨點，或改用 curve_look=keys。",
                      k + 1);
        why = text;
        return false;
      }
    }
    if (!valid_pose(pose)) {
      std::swprintf(text, 400, L"曲線的第 %u 張（move 的 %.0f%%）超出範圍：%ls。", k + 1, progress * 100, pose_problem(pose).c_str());
      why = text;
      if (made.look == curve_tangent && std::abs(pose[pose_pitch]) > MaximumPitch)
        why += L"曲線在這裡幾乎垂直，沿行進方向看會朝正上／正下：改用 curve_look=keys。";
      return false;
    }
    if (k > 0) {
      const double turn = std::max({curve_turn(made, before_e, e), std::abs(wrap180(pose[pose_yaw] - before[pose_yaw])),
                                    std::abs(pose[pose_pitch] - before[pose_pitch]), std::abs(wrap180(pose[pose_roll] - before[pose_roll]))});
      if (!(turn <= MaximumTurnPerPicture)) {
        std::swprintf(text, 400, L"曲線轉得太快：第 %u 張和前一張差 %.1f°（每張最多 45°）。把 [motion] seconds 加長，或在急轉處多記關鍵點。",
                      k + 1, turn);
        why = text;
        return false;
      }
    }
    std::copy(pose, pose + PoseValues, before);
    before_e = e;
  }
  // The picture nearest each anchor, and how even a linear take's steps are.
  made.key_frames.clear();
  for (double reached : made.weight) {
    const double e_key = made.weight.back() > 0 ? reached / made.weight.back() : 0;
    std::uint32_t best = 0;
    double best_off = 2;
    for (std::uint32_t k = 0; k < built.steps; ++k) {
      const double off = std::abs(ease(built.steps > 1 ? static_cast<double>(k) / (built.steps - 1) : 1.0, built.ease) - e_key);
      if (off < best_off) {
        best_off = off;
        best = k;
      }
    }
    made.key_frames.push_back(built.lead + best);
  }
  made.speed_spread = 0;
  if (built.steps >= 3) {
    std::vector<double> step(built.steps - 1);
    double was[PoseValues], now[PoseValues], mean = 0;
    curve_pose(made, 0, was);
    for (std::uint32_t k = 1; k < built.steps; ++k) {
      curve_pose(made, static_cast<double>(k) / (built.steps - 1), now);
      step[k - 1] = distance3(was, now);
      mean += step[k - 1];
      std::copy(now, now + PoseValues, was);
    }
    mean /= static_cast<double>(step.size());
    for (double d : step)
      made.speed_spread = std::max(made.speed_spread, mean > 0 ? std::abs(d - mean) / mean : 0.0);
  }
  path = std::move(built);
  return true;
}
// A fixed path (定點錄影): the marked start, named with the convention as
// known now, in every picture. Only the start is read: an end, a target or
// curve keys the ini may still have are not this path's.
inline bool build_fixed(const TakeSettings& s, const Convention& c, Path& path, std::wstring& why) {
  if (!mark_usable(s.from_data, why)) {
    why = L"定點：" + why;
    return false;
  }
  double pose[PoseValues];
  pose_of(s.from_data, c, pose);
  if (!valid_pose(pose)) {
    why = L"定點照這個 MSFS 的方向慣例算出來超出範圍（" + pose_problem(pose) + L"）。換一個取景再記一次。";
    return false;
  }
  path.kind = path_fixed;
  std::copy(pose, pose + PoseValues, path.from);
  std::copy(pose, pose + PoseValues, path.to);
  return true;
}
inline bool build_path(const TakeSettings& s, const Convention& c, Path& path, std::wstring& why) {
  if (s.kind == path_orbit)
    return build_orbit(s, c, path, why);
  if (s.kind == path_curve)
    return build_curve(s, c, path, why);
  if (s.kind == path_fixed)
    return build_fixed(s, c, path, why);
  if (s.kind != path_line) {
    why = L"[motion] path 要是 mount、marks、orbit、curve 或 fixed。";
    return false;
  }
  // A line: its ends named again when they were read from the simulator.
  if (!s.marks)
    return true;
  pose_of(s.from_data, c, path.from);
  pose_of(s.to_data, c, path.to);
  if (!valid_pose(path.from) || !valid_pose(path.to)) {
    why = L"起點或終點照這個 MSFS 的方向慣例算出來超出範圍（俯仰超過 ±89°？）。換一個取景再記一次。";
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
  if (s.kind != path_line && s.kind != path_orbit && s.kind != path_curve && s.kind != path_fixed) {
    why = L"[motion] path 要是 mount、marks、orbit、curve 或 fixed。";
    return false;
  }
  const bool line = s.kind == path_line;
  double from[PoseValues], to[PoseValues];
  std::copy(std::begin(s.from), std::end(s.from), from);
  std::copy(std::begin(s.to), std::end(s.to), to);
  if (line && s.marks) {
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
  // An orbit, a curve or a fixed path does not use the line's end made from move,
  // turn and zoom: build_path checks its start and every picture instead.
  if (line && (!valid_pose(from) || !valid_pose(to))) {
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
  // A fixed take is `seconds` long and no more: every picture is the start, so
  // there is no lead or tail to hold beside it.
  const bool fixed = s.kind == path_fixed;
  path.steps = std::max<std::uint32_t>(2, pictures(s.seconds));
  path.lead = fixed ? 0 : pictures(s.lead_seconds);
  path.tail = fixed ? 0 : pictures(s.tail_seconds);
  path.ease = s.ease;
  std::copy(std::begin(from), std::end(from), path.from);
  std::copy(std::begin(to), std::end(to), path.to);
  if (path_pictures(path) > MaximumTakePictures) {
    wchar_t text[160];
    if (fixed)
      std::swprintf(text, 160, L"定點錄影太長：一次最多 %u 張（%u fps 時 %.0f 秒），現在 %g 秒是 %u 張。", MaximumTakePictures, s.fps,
                    static_cast<double>(MaximumTakePictures) / s.fps, s.seconds, path_pictures(path));
    else
      std::swprintf(text, 160, L"太長：一次最多 %u 張（現在 %u 張）。", MaximumTakePictures, path_pictures(path));
    why = text;
    return false;
  }
  if (!line)
    return build_path(s, Convention{}, path, why);
  return true;
}
// --- the .json's path ---------------------------------------------------------------------
// A piece of the .json, at most 1536 bytes as motion_take.cpp's format():
// anything that can be longer (a curve's keys) is added piece by piece.
inline std::string json_text(const char* pattern, ...) {
  char text[1536];
  va_list arguments;
  va_start(arguments, pattern);
  std::vsnprintf(text, sizeof(text), pattern, arguments);
  va_end(arguments);
  return text;
}
inline std::string json_pose(const double* pose) {
  return json_text("[%.6f, %.6f, %.6f, %.6f, %.6f, %.6f, %.9f]", pose[0], pose[1], pose[2], pose[3], pose[4], pose[5], pose[6]);
}
inline std::string json_number(double value, int digits) {
  return std::isfinite(value) ? json_text("%.*f", digits, value) : std::string("null");
}
inline const char* path_kind_name(std::uint32_t kind) noexcept {
  return kind == path_orbit ? "orbit" : kind == path_curve ? "curve" : kind == path_fixed ? "fixed" : "line";
}
// "path": the move's first and last poses, its kind, and an orbit's or a
// curve's shape (a fixed path: where it holds, how long, and that its
// pictures after the first are taken as the game window draws them); the
// line "  \"path\": {...},\n" of a take's .json.
inline std::string path_json(const Path& path, const TakeSettings& s) {
  std::string json = json_text("  \"path\": {\"lead\": %u, \"steps\": %u, \"tail\": %u, \"ease\": \"%s\", \"from\": %s, \"to\": %s", path.lead,
                 path.steps, path.tail, path.ease == ease_in_out ? "in-out" : "linear", json_pose(path.from).c_str(),
                 json_pose(path.to).c_str());
  json += json_text(", \"kind\": \"%s\"", path_kind_name(path.kind));
  if (path.kind == path_fixed)
    json += json_text(",\n    \"fixed\": {\"from\": \"start\", \"seconds\": %.6f, \"pictures\": %u, \"pace\": \"real-time\"}",
                      s.fps ? static_cast<double>(path.steps) / s.fps : 0.0, path.steps);
  if (path.kind == path_orbit) {
    const OrbitPath& o = path.orbit;
    json += json_text(
        ",\n    \"orbit\": {\"target\": [%.6f, %.6f, %.6f], \"target_from\": \"%s\", \"ahead_m\": %s, \"from\": \"%s\", "
        "\"radius_m\": [%.6f, %.6f], \"height_m\": [%.6f, %.6f], \"azimuth_deg\": [%.6f, %.6f], \"sweep_deg\": %.6f,\n"
        "      \"look\": \"%s\", \"aim_offset_deg\": [%.6f, %.6f], \"roll\": %s, \"fov_rad\": [%.9f, %.9f], \"fov_blend\": "
        "\"log-tan\"}",
        o.target[0], o.target[1], o.target[2], target_from_name(s.target_from),
        s.target_from == target_ahead ? json_number(s.target_ahead, 4).c_str() : "null",
        s.orbit_from_mark ? "start" : "mount", o.radius0, o.radius0 + o.widen, o.height0, o.height0 + o.rise, o.azimuth0,
        o.azimuth0 + o.sweep, o.sweep, orbit_look_name(o.look), o.look == orbit_fixed ? 0.0 : o.aim_yaw,
        o.look == orbit_fixed ? 0.0 : o.aim_pitch, s.orbit_roll_keep ? "\"keep\"" : json_number(s.orbit_roll, 4).c_str(), o.fov0,
        o.fov1);
  }
  if (path.kind == path_curve) {
    // Piece by piece (json_text() holds 1536 bytes): sixteen keys alone are more.
    const CurvePath& cv = path.curve;
    json += json_text(",\n    \"curve\": {\"kind\": \"%s\", \"alpha\": %s, \"look\": \"%s\",\n      \"keys\": [", curve_kind_name(cv.kind),
                   cv.kind == curve_catmull_rom ? "0.5" : "null", curve_look_name(cv.look));
    for (unsigned i = 0; i < cv.count; ++i)
      json += (i ? ",\n        " : "") + json_pose(cv.keys.data() + static_cast<std::size_t>(i) * PoseValues);
    json += "],\n      \"key_frames\": [";
    for (std::size_t i = 0; i < cv.key_frames.size(); ++i)
      json += json_text(i ? ", %u" : "%u", cv.key_frames[i]);
    double total = 0;
    for (double l : cv.length)
      total += l;
    json += json_text("], \"length_m\": %.6f, \"segments_m\": [", total);
    for (std::size_t i = 0; i < cv.length.size(); ++i)
      json += json_text(i ? ", %.6f" : "%.6f", cv.length[i]);
    json += "], \"weights\": [";
    for (std::size_t i = 0; i < cv.weight.size(); ++i)
      json += json_text(i ? ", %.6f" : "%.6f", cv.weight[i]);
    json += json_text("],\n      \"speed_spread\": %.6f, \"target\": ", cv.speed_spread);
    json += cv.look == curve_target ? json_text("[%.6f, %.6f, %.6f]", cv.target[0], cv.target[1], cv.target[2]) : std::string("null");
    json += json_text(", \"target_from\": %s, \"fov_blend\": \"log-tan\"}",
                   cv.look == curve_target ? json_text("\"%s\"", target_from_name(s.target_from)).c_str() : "null");
  }
  json += "},\n";
  return json;
}
}  // namespace polaris_cam::motion
