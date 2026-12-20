// Polaris Cam: the framing panel (取景微調面板) without its window.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// A Cam camera's mount and a mark as [motion] keeps it, one way and back with
// the convention a take reads marks with (pose_of); the panel's steps;
// 對準目標點 by look_along, as a curve's camera turns to its target; the
// target's own places (目標點設定); the marked points listed and loaded into
// a Cam camera; and what writing a mark does to [motion] (the key, its _world,
// target= and path=) and the words said after it. 記下…（MSFS 現在的畫面）and
// the panel write through the same functions: a place written from the panel
// is the same text, read by the same read_take, as the simulator's camera
// marked standing there. Nothing here reads or writes a file: value(key)
// gives a key's text, and the window writes the changes it is given.
#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cwchar>
#include <string>
#include <vector>
#include "motion_settings.hpp"

namespace polaris_cam::motion {
// A number as the panel shows and keeps it: 0, never -0 (pose_of turns the
// centre line's x round to -0).
inline double plus_zero(double value) noexcept {
  return value + 0.0;
}

// --- a Cam camera and a mark ----------------------------------------------------------
// The camera a pose is, as SimConnect_CameraGet tells it on the aircraft: what
// 記下起點 reads from the simulator's camera standing there (the Get layout,
// read_yaw_field: MSFS 2024 [P, H, B], x to the left and pitch down + with the
// default convention). pose_of with the same convention gives the pose back,
// its angles as SimConnect's floats are. A zero is written as 0, never -0
// (a camera on the aircraft's centre line, a target with no angles).
inline CameraData mark_of_pose(const double* pose, const Convention& c = {}) noexcept {
  CameraData d{};
  d.position[0] = pose[pose_right] * c.sign_x + 0.0;
  d.position[1] = pose[pose_up] + 0.0;
  d.position[2] = pose[pose_forward] + 0.0;
  d.position_referential = d.rotation_referential = ReferentialAircraft;
  const unsigned yaw = pbh_yaw_index(c.read_yaw_field);
  d.pbh[0] = static_cast<float>(pose[pose_pitch] * c.sign_pitch) + 0.0f;
  d.pbh[yaw] = static_cast<float>(pose[pose_yaw] * c.sign_yaw) + 0.0f;
  d.pbh[3 - yaw] = static_cast<float>(pose[pose_roll] * c.sign_roll) + 0.0f;
  d.fov = pose[pose_fov];
  return d;
}
// A Cam camera's mount as a mark: the simulator's camera put where the Cam
// camera is, as 記下起點 would read it (roll 0).
inline CameraData mark_of_mount(const Mount& m, const Convention& c = {}) noexcept {
  double pose[PoseValues];
  pose_of_mount(m, pose);
  return mark_of_pose(pose, c);
}
// And back: a mark as a Cam camera's mount (its place, pitch, yaw and fov, as
// a take names them), with the roll a Cam camera leaves out. False when that
// is beyond what a Cam camera can be (valid_mount).
inline bool mount_of_mark(const CameraData& d, Mount& m, double& roll, const Convention& c = {}) noexcept {
  double pose[PoseValues];
  pose_of(d, c, pose);
  m = {plus_zero(pose[pose_right]), plus_zero(pose[pose_up]), plus_zero(pose[pose_forward]), plus_zero(pose[pose_pitch]),
       plus_zero(pose[pose_yaw]), pose[pose_fov]};
  roll = pose[pose_roll];
  return valid_mount(m.data());
}
// A mark as [motion] keeps it, as 記下起點 has written it since 0.3.4: the
// place to the micrometre, the angles as SimConnect's floats are (9 digits
// give a float back exactly), the fov. And where the simulator said it was in
// the world: latitude, longitude, altitude.
inline std::wstring mark_ini_text(const CameraData& d) {
  wchar_t text[512];
  std::swprintf(text, 512, L"%.6f,%.6f,%.6f,%.9g,%.9g,%.9g,%.9f", d.position[0], d.position[1], d.position[2], double{d.pbh[0]},
                double{d.pbh[1]}, double{d.pbh[2]}, d.fov);
  return text;
}
inline std::wstring world_ini_text(const CameraData& world) {
  wchar_t text[512];
  std::swprintf(text, 512, L"%.9f,%.9f,%.4f", world.position[0], world.position[1], world.position[2]);
  return text;
}

// --- the panel's steps -------------------------------------------------------------------
// The Cam camera's six numbers, in the window's order (FieldNames).
enum MountField : unsigned { mount_right, mount_up, mount_forward, mount_pitch, mount_yaw, mount_fov, MountFields };
// The buttons' steps: metres, degrees of pitch and yaw, degrees of fov.
inline constexpr std::array<double, 4> MetreSteps{-1, -0.1, 0.1, 1}, DegreeSteps{-5, -1, 1, 5};
inline constexpr std::array<double, 2> FovSteps{-2, 2};
// One number moved by a step: metres along the aircraft's right, up and
// forward (within ±200 m); degrees of pitch (held at ±89°) and of yaw (round
// through ±180°); degrees of fov, kept in radians within MinimumFov and
// MaximumFov. Always a mount a Cam camera can be, given one.
inline Mount nudged(Mount m, unsigned field, double step) noexcept {
  switch (field) {
    case mount_right:
    case mount_up:
    case mount_forward:
      m[field] = std::clamp(m[field] + step, -MaximumOffset, MaximumOffset);
      break;
    case mount_pitch:
      m[mount_pitch] = std::clamp(m[mount_pitch] + step, -MaximumPitch, MaximumPitch);
      break;
    case mount_yaw:
      m[mount_yaw] = wrap180(m[mount_yaw] + step);
      break;
    case mount_fov:
      m[mount_fov] = std::clamp(m[mount_fov] + step * PathRadians, MinimumFov, MaximumFov);
      break;
    default:
      break;
  }
  return m;
}

// --- 對準目標點 ------------------------------------------------------------------------------
// Nearer than this a camera and its target are one place: no way to look.
inline constexpr double MinimumLookDistance = 0.01;
// The yaw and pitch that turn a camera at `place` (right, up, forward) to
// look at `target`: look_along, as a curve that looks at its target does
// (curve_pose; an orbit that centres it comes to the same). Refused, `why`
// saying so, where a take refuses such a look: the two in one place, the
// target (nearly) straight above or below (nearer than MinimumHorizontal
// across, as an orbit's camera that looks at its target is kept), or a pitch
// beyond ±89°.
inline bool look_at_target(const double* place, const double* target, double& yaw, double& pitch, std::wstring& why) {
  const double toward[3]{target[0] - place[0], target[1] - place[1], target[2] - place[2]};
  const double across = std::hypot(toward[0], toward[2]), apart = std::hypot(across, toward[1]);
  wchar_t text[320];
  if (!std::isfinite(apart)) {
    why = L"鏡頭或目標點的位置不是數字。";
    return false;
  }
  if (apart < MinimumLookDistance) {
    std::swprintf(text, 320, L"鏡頭和目標點在同一個位置（相距 %.3f m），看不出要朝哪裡。先把鏡頭移開一點再對準。", apart);
    why = text;
    return false;
  }
  if (across < MinimumHorizontal) {
    std::swprintf(text, 320,
                  L"目標點在鏡頭的正%ls方（水平只差 %.2f m，至少要 %.2f m）：要對準就得%ls將近 90°，Cam 鏡頭的俯仰只到 ±%.0f°。"
                  L"先把鏡頭往旁邊移一點再對準。",
                  toward[1] > 0 ? L"上" : L"下", across, MinimumHorizontal, toward[1] > 0 ? L"抬頭" : L"低頭", MaximumPitch);
    why = text;
    return false;
  }
  double y = 0, p = 0;
  look_along(toward, y, p);
  if (std::abs(p) > MaximumPitch) {
    std::swprintf(text, 320, L"要%ls %.1f° 才對得準目標點，超過 Cam 鏡頭的俯仰上限 ±%.0f°。把鏡頭往外移、或調整高度再對準。",
                  p > 0 ? L"抬頭" : L"低頭", std::abs(p), MaximumPitch);
    why = text;
    return false;
  }
  yaw = y;
  pitch = p;
  return true;
}
// A Cam camera turned to look at `target` from where it stands: its place and
// fov stay, its pitch and yaw are look_at_target's.
inline bool look_at_mount(const Mount& m, const double* target, Mount& out, std::wstring& why) {
  double yaw = 0, pitch = 0;
  if (!look_at_target(m.data(), target, yaw, pitch, why))
    return false;
  out = m;
  out[mount_pitch] = pitch;
  out[mount_yaw] = yaw;
  return valid_mount(out.data());
}

// --- the target -----------------------------------------------------------------------------
// 目標點設定's places: the centre the camera looks at, not where it stands
// (right, up, forward in metres, as [motion] target's numbers). 機身中段 is
// the reference point, [motion] target's default.
struct TargetPreset {
  const wchar_t* name;
  double place[3];
};
inline constexpr std::array<TargetPreset, 4> TargetPresets{{
    {L"機身中段", {0, 0, 0}},
    {L"駕駛艙", {0, 1.5, 16}},
    {L"機頭", {0, 0.2, 20}},
    {L"尾翼（垂尾）", {0, 6.0, -18}},
}};
// The fov a target written from the panel is given: only its place is used,
// but a mark is seven numbers and this keeps them a camera's.
inline constexpr double TargetMarkFov = 1.0;
// A place as target_mark: the simulator's camera standing there, looking
// straight ahead (angles 0, 0, 0).
inline CameraData target_mark_of(const double* place, const Convention& c = {}) noexcept {
  const double pose[PoseValues]{place[0], place[1], place[2], 0, 0, 0, TargetMarkFov};
  return mark_of_pose(pose, c);
}
// Where [motion] target is: numbers (right, up, forward), or target=mark's
// target_mark (its place, named with the convention as resolve_target names
// it). ahead: is along the start's line of sight and has no place of its
// own; target=mark with nothing marked has none either. `said` says why.
enum TargetPlace : unsigned { target_place_numbers, target_place_mark, target_place_ahead, target_place_unmarked, target_place_unread };
template <typename Value>
unsigned target_place(const Value& value, double* place, std::wstring& said, const Convention& c = {}) {
  const std::wstring text = value(L"target");
  std::uint32_t from = target_numbers;
  double numbers[3]{}, ahead = 0;
  wchar_t words[320];
  if (!parse_target(text, from, numbers, ahead)) {
    said = L"[motion] target 讀不懂（" + text + L"）：要是 r,u,f 三個數字、mark，或 ahead:公尺。";
    return target_place_unread;
  }
  if (from == target_ahead) {
    std::swprintf(words, 320,
                  L"目標點是 target=ahead:%g（起點鏡頭正前方 %g m）：它跟著起點走，沒有自己的位置，要有起點才算得出來。"
                  L"可以先載入「起點」，或在「目標點設定」套用一個位置。",
                  ahead, ahead);
    said = words;
    return target_place_ahead;
  }
  if (from == target_mark) {
    CameraData d{};
    double world[3]{};
    bool world_ok = false;
    if (!read_mark(value, L"target_mark", d, world, world_ok)) {
      said = L"[motion] target=mark，但目標點（target_mark）還沒記下（或讀不懂）。先在「目標點設定」套用一個，或在 MSFS 記下目標點。";
      return target_place_unmarked;
    }
    if (!target_usable(d, said, false)) {
      said = L"目標點（target_mark）：" + said;
      return target_place_unread;
    }
    double named[PoseValues];
    pose_of(d, c, named);
    for (unsigned i = 0; i < 3; ++i)
      place[i] = plus_zero(named[i]);
  } else {
    for (unsigned i = 0; i < 3; ++i)
      place[i] = plus_zero(numbers[i]);
  }
  for (unsigned i = 0; i < 3; ++i)
    if (!std::isfinite(place[i]) || std::abs(place[i]) > MaximumOffset) {
      std::swprintf(words, 320, L"目標點（右 %.1f、上 %.1f、前 %.1f m）離飛機超過 ±200 m。", place[0], place[1], place[2]);
      said = words;
      return target_place_unread;
    }
  return from == target_mark ? target_place_mark : target_place_numbers;
}
// 對準目標點 with [motion]'s target: the Cam camera turned towards it.
template <typename Value>
bool look_at_motion_target(const Value& value, const Mount& m, Mount& out, std::wstring& why) {
  double place[3]{};
  std::wstring said;
  const unsigned kind = target_place(value, place, said);
  if (kind != target_place_numbers && kind != target_place_mark) {
    why = L"沒有對準：" + said;
    return false;
  }
  if (!look_at_mount(m, place, out, why)) {
    why = L"沒有對準：" + why;
    return false;
  }
  return true;
}

// --- the marked points ------------------------------------------------------------------------
// Beyond this a mark's roll is said when it is loaded: a Cam camera has none.
inline constexpr double RollSaid = 0.05;
// The points 載入已記的點 lists: the start, the end, the target, and the
// curve's keys as a take reads them (key1 on, up to the first one missing).
struct MarkedPoint {
  std::wstring key;    // start, end, target, key1 .. key16
  std::wstring label;  // 起點 (start) ...
  bool marked = false;
};
inline std::wstring point_name(const std::wstring& key) {
  unsigned number = 0;
  if (key == L"start")
    return L"起點";
  if (key == L"end")
    return L"終點";
  if (key == L"target" || key == L"target_mark")
    return L"目標點";
  if (curve_key_name(key, &number))
    return L"第 " + std::to_wstring(number) + L" 個關鍵點";
  return key;
}
template <typename Value>
unsigned marked_key_count(const Value& value) {
  unsigned count = 0;
  for (; count < MaximumKeys; ++count) {
    CameraData data{};
    double world[3]{};
    bool world_ok = false;
    if (!read_mark(value, curve_key(count + 1), data, world, world_ok))
      break;
  }
  return count;
}
template <typename Value>
std::vector<MarkedPoint> marked_points(const Value& value) {
  std::vector<MarkedPoint> points;
  CameraData data{};
  double world[3]{};
  bool world_ok = false;
  for (const wchar_t* key : {L"start", L"end"})
    points.push_back({key, point_name(key) + L" (" + key + L")", read_mark(value, key, data, world, world_ok)});
  double place[3]{};
  std::wstring said;
  const unsigned kind = target_place(value, place, said);
  points.push_back({L"target", L"目標點 (target)", kind == target_place_numbers || kind == target_place_mark});
  const unsigned keys = marked_key_count(value);
  for (unsigned n = 1; n <= keys; ++n)
    points.push_back({curve_key(n), point_name(curve_key(n)) + L" (" + curve_key(n) + L")", true});
  return points;
}
// One point in words: a mark as a Cam camera's numbers, or the target's place.
template <typename Value>
std::wstring point_words(const Value& value, const std::wstring& key, const Convention& c = {}) {
  wchar_t text[320];
  if (key == L"target") {
    double place[3]{};
    std::wstring said;
    const unsigned kind = target_place(value, place, said, c);
    if (kind != target_place_numbers && kind != target_place_mark)
      return said;
    std::swprintf(text, 320, L"%ls：右 %.2f、上 %.2f、前 %.2f m", kind == target_place_mark ? L"target=mark（target_mark）" : L"target=r,u,f",
                  place[0], place[1], place[2]);
    return text;
  }
  CameraData d{};
  double world[3]{};
  bool world_ok = false;
  if (!read_mark(value, key, d, world, world_ok))
    return point_name(key) + L"還沒記下。";
  double pose[PoseValues];
  pose_of(d, c, pose);
  std::swprintf(text, 320, L"右 %.2f、上 %.2f、前 %.2f m　俯仰 %.1f°、轉向 %.1f°、視角 %.1f°%ls", plus_zero(pose[pose_right]),
                plus_zero(pose[pose_up]), plus_zero(pose[pose_forward]), plus_zero(pose[pose_pitch]), plus_zero(pose[pose_yaw]),
                pose[pose_fov] / PathRadians,
                std::abs(pose[pose_roll]) > RollSaid ? L"（有側傾）" : L"");
  return text;
}
// --- 定點錄影 (path=fixed, 0.3.15) ---------------------------------------------------------------
// A take's length in words: 10 秒, 2.5 秒.
inline std::wstring seconds_text(double seconds) {
  wchar_t text[48];
  std::swprintf(text, 48, L"%.6g", seconds);
  return text;
}
// [motion] seconds as the panel shows it, or why it cannot.
template <typename Value>
std::wstring fixed_seconds_words(const Value& value) {
  double seconds = 0;
  if (!ini_numbers(value(L"seconds"), &seconds, 1) || !(seconds > 0))
    return L"（[motion] seconds 讀不懂）";
  return seconds_text(seconds) + L" 秒";
}
// The panel's 秒數 typed in, for [motion] seconds: a number more than 0 (a
// 秒 after it is let be), and no more pictures than a take can have at `fps`
// (the ini's; plan_take refuses more). `ini` is what is written.
inline bool parse_seconds_field(const std::wstring& typed, unsigned fps, double& seconds, std::wstring& ini, std::wstring& why) {
  std::wstring text = typed;
  for (const wchar_t* unit : {L"秒", L"s", L"S"})
    if (const auto at = text.rfind(unit); at != std::wstring::npos && text.find_first_not_of(L" \t", at + 1) == std::wstring::npos)
      text = text.substr(0, at);
  wchar_t words[200];
  if (!ini_numbers(text, &seconds, 1) || !(seconds > 0)) {
    why = L"秒數要是大於 0 的數字（例如 10 或 2.5）。";
    return false;
  }
  fps = std::clamp(fps, 10u, 60u);
  if (std::llround(seconds * fps) > static_cast<long long>(MaximumTakePictures)) {
    std::swprintf(words, 200, L"秒數太長：每秒 %u 張時一次最多 %.0f 秒（%u 張）。", fps, static_cast<double>(MaximumTakePictures) / fps,
                  MaximumTakePictures);
    why = words;
    return false;
  }
  ini = seconds_text(seconds);
  return true;
}
// What [motion] has marked, in four lines, for the panel.
template <typename Value>
std::wstring marks_summary(const Value& value) {
  CameraData d{};
  double world[3]{};
  bool world_ok = false;
  const bool start = read_mark(value, L"start", d, world, world_ok), end = read_mark(value, L"end", d, world, world_ok);
  std::wstring text = std::wstring(L"起點：") + (start ? L"已記" : L"未記") + L"　終點：" + (end ? L"已記" : L"未記") + L"\n目標點：";
  double place[3]{};
  std::wstring said;
  const unsigned kind = target_place(value, place, said);
  wchar_t numbers[160];
  if (kind == target_place_numbers || kind == target_place_mark) {
    std::swprintf(numbers, 160, L"%ls（右 %.2f、上 %.2f、前 %.2f）", kind == target_place_mark ? L"target=mark" : L"target=r,u,f", place[0],
                  place[1], place[2]);
    text += numbers;
  } else if (kind == target_place_ahead) {
    text += L"target=" + ini_word(value(L"target")) + L"（跟著起點）";
  } else if (kind == target_place_unmarked) {
    text += L"target=mark（還沒記）";
  } else {
    text += L"讀不懂";
  }
  const unsigned keys = marked_key_count(value);
  text += L"\n曲線關鍵點：" + (keys ? std::to_wstring(keys) + L" 個（key1–key" + std::to_wstring(keys) + L"）" : std::wstring(L"沒有"));
  const std::wstring path = value(L"path");
  std::uint32_t choice = path_choice_mount;
  const bool known = parse_path_choice(path, choice);
  text += L"\n路徑：";
  text += !known                             ? L"path=" + path + L"（讀不懂）"
          : choice == path_choice_marks ? std::wstring(L"起點到終點的直線（path=marks）")
          : choice == path_choice_orbit ? std::wstring(L"繞目標點（path=orbit）")
          : choice == path_choice_curve ? std::wstring(L"曲線（path=curve）")
          : choice == path_choice_fixed ? L"定點錄影：停在起點 " + fixed_seconds_words(value) + L"（path=fixed）"
                                        : std::wstring(L"從 Cam 鏡頭出發（path=mount）");
  return text;
}
// A point loaded into a Cam camera: the mount it becomes, and what was done
// (or why nothing was).
struct PointLoad {
  bool ok = false;
  Mount mount{};
  std::wstring said;
  bool noted = false;  // loaded, but not all of it: said says what was left out
};
// A mark into a Cam camera: all of it when a Cam camera can be it (its roll
// said when it has one: a Cam camera has none); its place alone when its
// angles or fov are beyond one; nothing when its place is.
inline PointLoad load_mark_into(const CameraData& d, const Mount& current, const std::wstring& name, const Convention& c = {}) {
  PointLoad load;
  double roll = 0;
  wchar_t text[320];
  Mount m{};
  if (mount_of_mark(d, m, roll, c)) {
    load.ok = true;
    load.mount = m;
    load.said = L"已把" + name + L"載入目前的鏡頭。";
    if (std::abs(roll) > RollSaid) {
      std::swprintf(text, 320, L"\n這個記號有 %.1f° 的側傾（roll）；Cam 的直播鏡頭沒有側傾（roll=0），只套用位置、俯仰、轉向和視角。", roll);
      load.said += text;
      load.noted = true;
    }
    return load;
  }
  Mount moved = current;
  std::copy(m.begin(), m.begin() + 3, moved.begin());
  if (valid_mount(moved.data())) {
    load.ok = true;
    load.noted = true;
    load.mount = moved;
    std::swprintf(text, 320,
                  L"%ls的角度或視角超出 Cam 鏡頭的範圍（俯仰 %.1f°、視角 %.1f°；Cam 是俯仰 ±89°、視角 2.9°–88.8°），"
                  L"只把鏡頭移到它的位置，角度和視角保留原本的。",
                  name.c_str(), m[mount_pitch], m[mount_fov] / PathRadians);
    load.said = text;
    return load;
  }
  load.mount = current;
  load.said = name + L"離飛機超過 ±200 m，沒辦法載入。";
  return load;
}
// 載入到目前鏡頭: start, end and the keys as the marks they are; the target as
// target=mark's mark, or for numbers (a place alone) the camera moved there
// with its angles and fov kept; ahead: has no place to load.
template <typename Value>
PointLoad load_point(const Value& value, const std::wstring& key, const Mount& current, const Convention& c = {}) {
  PointLoad load;
  load.mount = current;
  CameraData d{};
  double world[3]{};
  bool world_ok = false;
  if (key == L"target") {
    double place[3]{};
    std::wstring said;
    const unsigned kind = target_place(value, place, said, c);
    if (kind == target_place_mark && read_mark(value, L"target_mark", d, world, world_ok))
      return load_mark_into(d, current, L"目標點（target_mark）", c);
    if (kind != target_place_numbers) {
      load.said = L"沒有載入：" + said;
      return load;
    }
    Mount moved = current;
    std::copy(place, place + 3, moved.begin());
    if (!valid_mount(moved.data())) {
      load.said = L"沒有載入：目標點離飛機超過 ±200 m。";
      return load;
    }
    wchar_t text[320];
    std::swprintf(text, 320,
                  L"已把鏡頭移到目標點（右 %.2f、上 %.2f、前 %.2f m）。\n"
                  L"目標點是 target=r,u,f 三個數字，只有位置：俯仰、轉向和視角保留原本的。",
                  place[0], place[1], place[2]);
    load.ok = true;
    load.noted = true;
    load.mount = moved;
    load.said = text;
    return load;
  }
  const std::wstring name = point_name(key) + L"（" + key + L"）";
  if (!read_mark(value, key, d, world, world_ok)) {
    load.said = L"沒有載入：" + name + L"還沒記下（或讀不懂）。";
    return load;
  }
  return load_mark_into(d, current, name, c);
}

// --- writing a mark ------------------------------------------------------------------------------
// What is marked: as MotionMark's which (viewer.cpp).
enum MarkWhich : unsigned { mark_start = 1, mark_end = 2, mark_target = 3, mark_key = 4 };
inline std::wstring mark_key_name(unsigned which, unsigned key_number) {
  return which == mark_start ? std::wstring(L"start")
         : which == mark_end ? std::wstring(L"end")
         : which == mark_target ? std::wstring(L"target_mark")
                                : curve_key(key_number);
}
inline std::wstring mark_name(unsigned which, unsigned key_number) {
  return which == mark_start ? std::wstring(L"起點")
         : which == mark_end ? std::wstring(L"終點")
         : which == mark_target ? std::wstring(L"目標點")
                                : L"第 " + std::to_wstring(key_number) + L" 個關鍵點";
}
// The key a curve's key is written to, so that key1 .. keyN stay one after
// another: `chosen` 0 adds one after the `count` there are; 1 .. count writes
// over that one. 0 and `why` when neither can be.
inline unsigned key_to_write(unsigned count, unsigned chosen, std::wstring& why) {
  if (chosen == 0) {
    if (count >= MaximumKeys) {
      why = L"已經有 16 個關鍵點（最多 16 個）。可以選一個 key 覆寫，或先按「清除曲線關鍵點」重來。";
      return 0;
    }
    return count + 1;
  }
  if (chosen > count) {
    why = count ? L"還沒有 key" + std::to_wstring(chosen) + L"：關鍵點要從 key1 連續寫，只能覆寫 key1–key" + std::to_wstring(count) +
                      L"，或追加第 " + std::to_wstring(count + 1) + L" 點。"
                : std::wstring(L"還沒有任何關鍵點：先追加第 1 點。");
    return 0;
  }
  return chosen;
}
// Whether a Cam camera's place can be written as a mark: as a mark read
// from the simulator would be checked (mark_usable; target_usable for a
// target or a Bézier curve's key, of which only the place may be used),
// except that the reference point itself looking straight ahead, which a
// take takes for a simulator that told nothing, is said in the Cam's words.
// Only the target (`target`: target_mark) is kept there, as a take keeps it
// (resolve_target); a start, an end or any curve's key there, a Bézier
// curve's handle included, a take refuses, so it is not written.
inline bool cam_mark_usable(const CameraData& d, bool place_only, bool target, std::wstring& why) {
  if (told_nothing(d) && !target) {
    why = L"Cam 鏡頭正好在飛機的原點、角度全是 0：這樣的記號會被當成「MSFS 沒有回報位置」而不能錄。把鏡頭稍微移一點（例如前後 +0.1 m）再寫入。";
    return false;
  }
  return place_only ? target_usable(d, why, false) : mark_usable(d, why);
}
// What a mark does to path= (and target=), as 記下… has done since 0.3.10:
// a target makes an orbit around it, or stays a curve's that looks at it; an
// end, with a start, the line between them; a start, with an end, the line
// too, unless the path is an orbit (whose start it then is) or a curve; a
// curve's key, the curve once there are MinimumKeys. A start while the path
// is fixed (0.3.15) is the fixed point: the path stays fixed (an end, with a
// start, makes the line as before). `keys_now`: the keys there are once it
// is written; `other_end`: the start's or the end's other end is marked.
struct MarkSwitch {
  std::wstring path;         // path= written; empty: left as it is
  bool target_mark = false;  // target=mark written
  bool both = false;         // a start or an end, and the other end there
  bool now_orbit = false;    // the take is an orbit around the target
  bool still_curve = false;  // the path stays a curve
  bool now_fixed = false;    // the take is 定點錄影 from the start (path=fixed)
  bool was_fixed = false;    // path=fixed before this mark
  std::wstring switched;     // for the log
};
inline MarkSwitch mark_switch(unsigned which, unsigned keys_now, const std::wstring& path, const std::wstring& curve_look, bool other_end) {
  MarkSwitch s;
  std::uint32_t choice = path_choice_mount;
  const bool known = parse_path_choice(path, choice);
  const bool orbit = known && choice == path_choice_orbit, curve = known && choice == path_choice_curve;
  s.was_fixed = known && choice == path_choice_fixed;
  if (s.was_fixed && which == mark_start) {
    s.both = other_end;
    s.now_fixed = true;
    return s;
  }
  std::uint32_t look = curve_keys;
  const bool looks_at_target = parse_curve_look(curve_look, look) && look == curve_target;
  if (which == mark_key) {
    if (keys_now >= MinimumKeys && !curve) {
      s.path = L"curve";
      s.switched = L"; path=curve";
    }
  } else if (which == mark_target) {
    s.target_mark = true;
    if (!curve || !looks_at_target) {
      s.path = L"orbit";
      s.switched = L"; target=mark, path=orbit";
    } else {
      s.switched = L"; target=mark";
    }
  } else {
    s.both = other_end;
    if (s.both && (which == mark_end || (!orbit && !curve))) {
      s.path = L"marks";
      s.switched = L"; path=marks";
    }
  }
  s.now_orbit = (which == mark_target && !(curve && looks_at_target)) || (which == mark_start && orbit);
  s.still_curve = curve && ((which == mark_target && looks_at_target) || which == mark_start || (which == mark_end && !s.both));
  s.now_fixed = s.was_fixed && s.path.empty();
  return s;
}
// 記為定點 / 記下定點（定點錄影）: the mark is the start, and the path fixed,
// whatever it was.
inline MarkSwitch fixed_switch(const std::wstring& path, bool other_end) {
  MarkSwitch s;
  std::uint32_t choice = path_choice_mount;
  s.was_fixed = parse_path_choice(path, choice) && choice == path_choice_fixed;
  s.both = other_end;
  s.now_fixed = true;
  if (!s.was_fixed) {
    s.path = L"fixed";
    s.switched = L"; path=fixed";
  }
  return s;
}
// One key of [motion] to write, or to take out (erase).
struct IniChange {
  std::wstring key, text;
  bool erase = false;
};
// The mark and its _world: where the simulator said it was in the world, or
// empty when it did not say. A mark written from a Cam camera has no place in
// the world: its _world is taken out, so that none left from an earlier
// mark goes with it.
inline std::vector<IniChange> mark_changes(const std::wstring& key, const CameraData& d, const CameraData* world, bool from_cam) {
  std::vector<IniChange> out{{key, mark_ini_text(d), false}};
  if (from_cam)
    out.push_back({key + L"_world", L"", true});
  else
    out.push_back({key + L"_world", world ? world_ini_text(*world) : std::wstring(), false});
  return out;
}
// Then target= and path=, as mark_switch says.
inline std::vector<IniChange> switch_changes(const MarkSwitch& s) {
  std::vector<IniChange> out;
  if (s.target_mark)
    out.push_back({L"target", L"mark", false});
  if (!s.path.empty())
    out.push_back({L"path", s.path, false});
  return out;
}
// What is said once a mark is written: what it was, the numbers written, and
// what the path is now and what to do next. Read from the simulator (記下…)
// in the words it has had since 0.3.10; written from a Cam camera in the
// panel's.
struct MarkReport {
  unsigned which = 0, key_number = 0, keys_now = 0;
  bool bezier = false;    // [motion] curve=bezier
  bool from_cam = false;  // written from the panel, not read from MSFS
  unsigned cam = 0;       // from_cam: the Cam camera (1-4), or 0 for 目標點設定's place
  bool taken = false;     // MSFS's camera was asked for, to be read
  CameraData data{};
  MarkSwitch to;
  // An orbit's (to.now_orbit and not to.still_curve): its sweep, whether it
  // goes from the marked start, and whether there is a start.
  double sweep = 90;
  bool from_mark = true, has_start = false;
  // A fixed take's (to.now_fixed): [motion] seconds as the take will read it.
  std::wstring seconds;
};
inline std::wstring mark_words(const MarkReport& r) {
  const unsigned which = r.which;
  const bool cam = r.from_cam;
  const auto& d = r.data;
  // A start that is a fixed take's is its fixed point (定點).
  const bool fixed_point = r.to.now_fixed && which == mark_start;
  const std::wstring name = fixed_point ? std::wstring(L"定點") : mark_name(which, r.key_number);
  wchar_t text[512];
  std::wstring say;
  if (!cam) {
    say = L"已記下" + name + (which == mark_target ? L"（MSFS 現在鏡頭的位置）。\n\n" : L"（MSFS 現在的畫面）。\n\n");
  } else if (r.cam) {
    std::swprintf(text, 512, which == mark_target ? L"（Cam 鏡頭 %u 現在的位置）。\n\n" : L"（Cam 鏡頭 %u 現在的畫面）。\n\n", r.cam);
    say = L"已寫入" + name + text;
  } else {
    say = L"已寫入" + name + L"（目標點設定的位置）。\n\n";
  }
  // Cam's marks are not where MSFS's own view is: the take has none to hold them against.
  constexpr const wchar_t* CamViews =
      L"\n\n用 Cam 寫入的取景，MSFS 的畫面不在那裡：錄完結果裡「取景重現」會寫「沒有驗」，這是正常的。";
  if (which == mark_key) {
    // Three keys make a curve; a Bézier curve needs 3k + 1 of them (4 at least).
    const unsigned n = r.keys_now;
    const bool bezier = r.bezier;
    const unsigned needed = bezier ? (n < 4 ? 4 : n + (3 - (n - 1) % 3) % 3) : MinimumKeys;
    if (bezier ? (n < 4 || n % 3 != 1) : n < MinimumKeys)
      say += (cam ? L"再寫 " : L"再記 ") + std::to_wstring(needed - n) + L" 個就能錄" + (bezier ? L" curve=bezier 的" : L"") +
             (cam ? L"曲線（把 Cam 鏡頭調到下一個取景，再按「寫入／新增曲線關鍵點」；也可以在 MSFS 取景後選「運動控制：加一個曲線關鍵點」）。"
                  : L"曲線（把 MSFS 的鏡頭移到下一個取景，再選「運動控制：加一個曲線關鍵點」）。");
    else
      say += L"選「運動控制測試（錄一段運鏡）」就會沿曲線通過這 " + std::to_wstring(n) + L" 點（path=curve）。";
    if (bezier)
      say += L"\ncurve=bezier 要 4、7、10、13 或 16 點（錨點、控制桿、控制桿、錨點……）。";
    say += cam ? CamViews : L"\n記完最後一個關鍵點後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。";
    return say;
  }
  if (!cam) {
    // MSFS's own numbers, named as such: its x is to the aircraft's left, not
    // the right of [motion] target's r,u,f.
    if (which == mark_target)
      std::swprintf(text, 512, L"MSFS 回報的位置（相對飛機，MSFS 的原始數字）：%.2f, %.2f, %.2f m\n\n", d.position[0], d.position[1],
                    d.position[2]);
    else
      std::swprintf(text, 512,
                    L"MSFS 回報的鏡頭（相對飛機，MSFS 的原始數字）：\n位置 %.2f, %.2f, %.2f m\n角度 %.2f, %.2f, %.2f°　FOV %.1f°\n\n",
                    d.position[0], d.position[1], d.position[2], double{d.pbh[0]}, double{d.pbh[1]}, double{d.pbh[2]},
                    d.fov * 180 / 3.14159265358979323846);
  } else {
    // The Cam's own numbers (right, up, forward): [motion] has them as MSFS's.
    double pose[PoseValues];
    pose_of(d, Convention{}, pose);
    for (unsigned i = 0; i < PoseValues; ++i)
      pose[i] = plus_zero(pose[i]);
    if (which == mark_target)
      std::swprintf(text, 512, L"目標點（相對飛機）：右 %.2f、上 %.2f、前 %.2f m\n\n", pose[pose_right], pose[pose_up], pose[pose_forward]);
    else
      std::swprintf(text, 512, L"寫入的鏡頭（相對飛機）：\n右 %.2f、上 %.2f、前 %.2f m\n俯仰 %.1f°、轉向 %.1f°　視角 %.1f°\n\n", pose[pose_right],
                    pose[pose_up], pose[pose_forward], pose[pose_pitch], pose[pose_yaw], pose[pose_fov] * 180 / 3.14159265358979323846);
  }
  say += text;
  if (r.taken)
    say +=
        L"注意：這個 MSFS 要先接管鏡頭才讀得到位置，剛才接管了一下又還回去。如果畫面跳了一下，讀到的可能不是你取的景；"
        L"錄完看結果裡「取景重現」那一行。\n\n";
  if (fixed_point) {
    say += L"路徑是定點錄影（path=fixed）：選「運動控制測試（錄一段運鏡）」就會停在這個取景，錄 " +
           (r.seconds.empty() ? std::wstring(L"[motion] seconds 的秒數") : r.seconds) +
           L"。\n秒數在取景微調面板的「錄影秒數」或 [motion] seconds 改；終點、目標點和曲線關鍵點留在 ini 裡，這次不會用到。";
    if (!cam)
      say += L"\n記完定點後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。";
  } else if (r.to.now_fixed && which == mark_end) {
    say += cam ? L"已寫入終點，但目前路徑是定點錄影（path=fixed），還沒有定點（起點）。\n要錄兩點直線：先寫入起點，再寫入一次終點。"
               : L"已記下終點，但目前路徑是定點錄影（path=fixed），還沒有定點（起點）。\n要錄兩點直線：先記起點，再記一次終點。";
  } else if (r.to.still_curve) {
    if (which == mark_target)
      say += cam ? L"目標點已設為 target=mark；路徑仍是曲線（path=curve），曲線盯住目標點（curve_look=target）時會盯這裡。\n"
                   L"若要改錄繞圈，先按「清除曲線關鍵點」，或把 [motion] path 改成 orbit。"
                 : L"目標點已設為 target=mark；路徑仍是曲線（path=curve），曲線盯住目標點（curve_look=target）時會盯這裡。\n"
                   L"若要改錄繞圈，先選「運動控制：清除曲線關鍵點」，或把 [motion] path 改成 orbit。";
    else if (which == mark_start)
      say += cam ? L"已寫入起點，但目前路徑仍是曲線（path=curve）。\n如果要改錄兩點直線，請再寫入一次終點，或先按「清除曲線關鍵點」。"
                 : L"已記下起點，但目前路徑仍是曲線（path=curve）。\n"
                   L"如果要改錄兩點直線，請再記一次終點，或先選「運動控制：清除曲線關鍵點」。";
    else
      say += cam ? L"已寫入終點，但目前路徑仍是曲線（path=curve）。\n如果要改錄兩點直線，請再寫入起點，接著再寫入一次終點，或先按「清除曲線關鍵點」。"
                 : L"已記下終點，但目前路徑仍是曲線（path=curve）。\n"
                   L"如果要改錄兩點直線，請再記起點，接著再記一次終點，或先選「運動控制：清除曲線關鍵點」。";
  } else if (r.to.now_orbit) {
    std::swprintf(text, 512, L"路徑是繞圈（path=orbit）：%ls出發，繞目標點掃 %g°。\n", r.from_mark ? L"從記下的起點" : L"從 Cam 鏡頭的位置",
                  r.sweep);
    say += text;
    say += L"盯住方式在系統選單「運動控制：繞圈的盯住方式」切換；角度、升降、半徑改 [motion] orbit_sweep／orbit_rise／orbit_widen。\n";
    if (r.from_mark && !r.has_start)
      say += cam ? L"還沒有起點：把 Cam 鏡頭調到起點，按「寫入為起點 (start)」；或在 MSFS 取景後選「運動控制：記下起點（MSFS 現在的畫面）」。"
                 : L"還沒有起點：把 MSFS 的鏡頭移到起點，選「運動控制：記下起點（MSFS 現在的畫面）」。";
    else if (r.from_mark && which == mark_target)
      say += cam ? L"起點已經有了。" : L"起點已經有了。要比對取景的話，把鏡頭移回起點再記一次起點，記完不要動鏡頭，直接開始錄。";
    else if (r.from_mark && !cam)
      say += L"起點記完之後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。";
  } else if (cam) {
    say += r.to.both           ? L"起點和終點都有了：選「運動控制測試（錄一段運鏡）」就會在兩點之間跑。"
           : which == mark_start ? L"接著把 Cam 鏡頭調到終點，按「寫入為終點 (end)」；或在 MSFS 取景後選「運動控制：記下終點（MSFS 現在的畫面）」。"
                                 : L"還沒有起點：把 Cam 鏡頭調到起點，按「寫入為起點 (start)」；或在 MSFS 取景後選「運動控制：記下起點（MSFS 現在的畫面）」。";
  } else {
    say += r.to.both           ? L"起點和終點都有了：選「運動控制測試（錄一段運鏡）」就會在兩點之間跑。\n"
                                 L"終點記完之後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。"
           : which == mark_start ? L"接著把 MSFS 的鏡頭移到終點，選「運動控制：記下終點（MSFS 現在的畫面）」。"
                                 : L"還沒有起點：把 MSFS 的鏡頭移到起點，選「運動控制：記下起點（MSFS 現在的畫面）」。";
  }
  if (cam && which != mark_target)
    say += CamViews;
  return say;
}
}  // namespace polaris_cam::motion
