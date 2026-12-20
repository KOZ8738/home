// Polaris Cam: [motion] read into a take's settings, for one take and for a batch's job.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// 運動控制測試 reads the window's polaris-cam.ini; a batch job reads its own
// [motion] over that file's (motion_batch.hpp). Both go through read_take, so
// a job is read and refused as a single take is: the same numbers, an unknown
// path= refused (never taken for a line from the mount), an orbit's and a
// curve's words and marks read the same way. Where the text comes from is the
// caller's: read_take neither reads nor writes a file.
#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cwchar>
#include <string>
#include "motion_plan.hpp"

namespace polaris_cam::motion {
// [motion]'s keys and their defaults. What each says: the move's length in
// seconds from a camera's mount (0: the selected one; 1-4 that one), moved
// (right, up, forward metres), turned (degrees of pitch, yaw, roll) and zoomed
// (the fov divided by it), in and out eased or not, the holds before and
// after; the .mp4's pictures a second and its height (never more than the
// game window has); which path (mount: from a camera's mount by move, turn and
// zoom; marks: between start and end, the simulator's own camera as it was
// read when 記下起點 and 記下終點 were chosen, SimConnect's numbers, with where
// it said they were in the world; orbit; curve; fixed: the start held for
// `seconds`, without lead or tail); the turns the take measures
// with before it records (degrees; 0: not that one); the pictures waited after
// each pose (0: as measured); the ground's distance below the aircraft's
// reference point when known (for Blender); whether the checklist is shown
// first; MSFS's UserCfg.opt, when it is not where it usually is; and how close
// a read-back has to be, how long to wait for it and how many sends.
struct MotionKeyDefault {
  const wchar_t* key;
  const wchar_t* value;
};
inline constexpr MotionKeyDefault MotionKeyDefaults[]{
    {L"camera", L"0"}, {L"seconds", L"5"},    {L"move", L"0,0,3"}, {L"turn", L"0,0,0"},  {L"zoom", L"1"},     {L"ease", L"1"},
    {L"lead", L"1"},   {L"tail", L"1"},       {L"fps", L"30"},     {L"height", L"1080"}, {L"slate", L"3"},    {L"slate_pitch", L"2"},
    {L"slate_roll", L"3"},
    {L"settle", L"0"}, {L"ground", L""},      {L"confirm", L"1"},  {L"usercfg", L""},    {L"path", L"mount"}, {L"start", L""},
    {L"end", L""},     {L"start_world", L""}, {L"end_world", L""}, {L"confirm_pos", L"0.01"}, {L"confirm_deg", L"0.05"},
    {L"confirm_fov", L"0.0005"}, {L"confirm_wait", L"3000"}, {L"confirm_tries", L"8"},
    // path=orbit (docs/motion-curves-spec.md): around `target` (r,u,f metres, mark, or ahead:<metres>) from the
    // marked start (or the camera's mount), `orbit_sweep` degrees (+ clockwise seen from above), rising and widening
    // by so many metres, looking as `orbit_look` says, its roll kept or ending at `orbit_roll`; the fov by `zoom`.
    {L"target", L"0,0,0"}, {L"target_mark", L""}, {L"target_mark_world", L""}, {L"orbit_from", L"start"}, {L"orbit_sweep", L"90"},
    {L"orbit_rise", L"0"}, {L"orbit_widen", L"0"}, {L"orbit_look", L"frame"}, {L"orbit_roll", L"keep"},
    // path=curve: through key1 .. key16 (marked with 加一個曲線關鍵點; written only when marked, so none are defaults),
    // `curve` catmull or bezier, the camera looking as `curve_look` says (keys, target or tangent).
    {L"curve", L"catmull"}, {L"curve_look", L"keys"},
    // Where the takes and batch\ go: empty is %LOCALAPPDATA%\Polaris Cam\motion. The window's alone (a job cannot
    // move the batch's own folder), and only a local absolute path (output_dir_folder).
    {L"output_dir", L""}};

// Keys only the window's polaris-cam.ini says; a batch job's [motion] naming one is not taken.
inline bool window_only_motion_key(const std::wstring& key) {
  return key == L"output_dir";
}

// [motion] output_dir as a folder: a local absolute path, a drive letter, a
// colon and a backslash (or slash) and at least one folder, no UNC (\\server,
// \\?\), no relative path, no "..", none of < > " | ? * or a control
// character, short enough for the files written in it. Slashes become
// backslashes and a trailing one is dropped. Empty is not an error: the
// default folder (false, `why` empty). Whether the drive is a local one is the
// caller's (GetDriveTypeW).
inline constexpr std::size_t OutputDirMax = 180;
inline bool output_dir_folder(const std::wstring& text, std::wstring& folder, std::wstring& why) {
  folder.clear();
  why.clear();
  std::size_t first = 0, last = text.size();
  while (first < last && (text[first] == L' ' || text[first] == L'\t'))
    ++first;
  while (last > first && (text[last - 1] == L' ' || text[last - 1] == L'\t'))
    --last;
  std::wstring path = text.substr(first, last - first);
  if (path.empty())
    return false;
  for (wchar_t& c : path)
    if (c == L'/')
      c = L'\\';
  if (path.size() >= 2 && path[0] == L'\\' && path[1] == L'\\') {
    why = L"output_dir 不能是網路路徑（\\\\ 開頭）。";
    return false;
  }
  const bool letter = path.size() >= 3 && ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
                      path[1] == L':' && path[2] == L'\\';
  if (!letter) {
    why = L"output_dir 要是完整的本機路徑，例如 E:\\PolarisCamMotion。";
    return false;
  }
  if (path.find(L"..") != std::wstring::npos) {
    why = L"output_dir 不能有 ..。";
    return false;
  }
  for (std::size_t i = 0; i < path.size(); ++i) {
    const wchar_t c = path[i];
    if (c < 0x20 || c == L'<' || c == L'>' || c == L'"' || c == L'|' || c == L'?' || c == L'*' || (c == L':' && i != 1)) {
      why = L"output_dir 裡有路徑不能用的字。";
      return false;
    }
  }
  while (path.size() > 3 && path.back() == L'\\')
    path.pop_back();
  if (path.size() <= 3) {
    why = L"output_dir 不能是磁碟根目錄，請指定一個資料夾。";
    return false;
  }
  if (path.find(L"\\\\") != std::wstring::npos) {
    why = L"output_dir 裡有空的資料夾名稱（\\\\）。";
    return false;
  }
  if (path.size() > OutputDirMax) {
    why = L"output_dir 太長。";
    return false;
  }
  folder = path;
  return true;
}

// key1 .. key16, or key1_world .. key16_world: a curve's keys, which have no
// default. The number is 1 .. MaximumKeys, written without a leading zero.
inline bool curve_key_name(const std::wstring& key, unsigned* number = nullptr, bool* world = nullptr) {
  if (key.size() < 4 || key.compare(0, 3, L"key") != 0)
    return false;
  std::size_t at = 3;
  unsigned n = 0;
  while (at < key.size() && key[at] >= L'0' && key[at] <= L'9' && at < 6) {
    n = n * 10 + static_cast<unsigned>(key[at] - L'0');
    ++at;
  }
  if (at == 3 || key[3] == L'0' || n < 1 || n > MaximumKeys)
    return false;
  const bool is_world = key.compare(at, std::wstring::npos, L"_world") == 0;
  if (at != key.size() && !is_world)
    return false;
  if (number)
    *number = n;
  if (world)
    *world = is_world;
  return true;
}
inline std::wstring curve_key(unsigned number, bool world = false) {
  return L"key" + std::to_wstring(number) + (world ? L"_world" : L"");
}

// `count` numbers separated by commas: the window's own [motion] reader since
// 0.3.4 (wcstod skips the blanks before a number; spaces may follow one).
inline bool ini_numbers(const std::wstring& text, double* out, unsigned count) {
  const wchar_t* at = text.c_str();
  for (unsigned i = 0; i < count; ++i) {
    wchar_t* end = nullptr;
    out[i] = std::wcstod(at, &end);
    if (end == at || !std::isfinite(out[i]))
      return false;
    at = end;
    while (*at == L' ')
      ++at;
    if (i + 1 < count) {
      if (*at != L',')
        return false;
      ++at;
    }
  }
  return *at == 0;
}

// A mark as [motion] keeps it: SimConnect's own numbers on the aircraft
// (position, Pbh, fov), and in key_world where it said that was in the world.
// value(key) gives a key's text.
template <typename Value>
bool read_mark(const Value& value, const std::wstring& key, CameraData& data, double* world, bool& world_ok) {
  double v[7];
  if (!ini_numbers(value(key.c_str()), v, 7))
    return false;
  data = {};
  for (unsigned i = 0; i < 3; ++i) {
    data.position[i] = v[i];
    data.pbh[i] = static_cast<float>(v[3 + i]);
  }
  data.fov = v[6];
  data.position_referential = data.rotation_referential = ReferentialAircraft;
  world_ok = ini_numbers(value((key + L"_world").c_str()), world, 3);
  return true;
}

// A Cam camera's mount (the window's Mount: right, up, forward in metres,
// pitch and yaw in degrees, fov in radians; it has no roll) as a pose: where
// a line or an orbit from the mount starts, and what the framing panel
// writes a mark from (motion_framing.hpp).
inline void pose_of_mount(const Mount& m, double* pose) noexcept {
  pose[pose_right] = m[0];
  pose[pose_up] = m[1];
  pose[pose_forward] = m[2];
  pose[pose_pitch] = m[3];
  pose[pose_yaw] = m[4];
  pose[pose_roll] = 0;
  pose[pose_fov] = m[5];
}

// How read_take names what it could not read: `unread` before the key (and
// what is wrong with it), `where` after it. The window says polaris-cam.ini
// and its path; a batch says the job.
struct ReadWords {
  std::wstring unread;
  std::wstring where;
};
// What read_take found besides the take's settings, for the caller's checks
// and its log.
struct TakeRead {
  double confirm = 1;
  unsigned feed = 0;                         // the camera whose mount a line or an orbit from the mount starts on
  std::uint32_t choice = path_choice_mount;  // path=
  std::wstring path;                         // path= as written
  bool unknown_path = false;                 // refused: path= is none of mount, marks, orbit, curve, fixed
};

// [motion] into a take's settings, as 運動控制測試 has read it since 0.3.12:
// the numbers, the line from the mount (move, turn, zoom), and the path,
// mount, marks, orbit, curve or fixed (0.3.15: the start alone, held for
// `seconds`), with the marks each needs. value(key) gives a
// key's text (its default when the key is not there; empty for a curve's key
// that is not there). mounts: the window's cameras' mounts (right, up,
// forward, pitch, yaw, fov), `feeds` of them; `selected`: the camera picked in
// the window (camera=0). False: `why` says what is wrong, in the words the
// window shows. Nothing of the simulator is read here (UserCfg.opt,
// ChasePlane, the link): the caller checks those, and plan_take the limits.
template <typename Value>
bool read_take(const Value& value, const std::array<double, 6>* mounts, unsigned feeds, unsigned selected, const ReadWords& words,
               TakeSettings& take, TakeRead& read, std::wstring& why) {
  take = TakeSettings{};
  read = TakeRead{};
  const auto numbers = [&](const wchar_t* key, double* out, unsigned count) { return ini_numbers(value(key), out, count); };
  const auto unread = [&](const std::wstring& what) {
    why = words.unread + what + words.where;
    return false;
  };
  double camera = 0, seconds = 0, zoom = 0, ease = 0, lead = 0, tail = 0, fps = 0, height = 0, slate = 0, slate_pitch = 0, slate_roll = 0,
         settle = 0, confirm = 0, confirm_pos = 0, confirm_deg = 0, confirm_fov = 0, confirm_wait = 0, confirm_tries = 0, move[3]{},
         turn[3]{};
  struct Number {
    const wchar_t* key;
    double* out;
    unsigned count;
  };
  const Number wanted[]{{L"camera", &camera, 1},
                        {L"seconds", &seconds, 1},
                        {L"move", move, 3},
                        {L"turn", turn, 3},
                        {L"zoom", &zoom, 1},
                        {L"ease", &ease, 1},
                        {L"lead", &lead, 1},
                        {L"tail", &tail, 1},
                        {L"fps", &fps, 1},
                        {L"height", &height, 1},
                        {L"slate", &slate, 1},
                        {L"slate_pitch", &slate_pitch, 1},
                        {L"slate_roll", &slate_roll, 1},
                        {L"settle", &settle, 1},
                        {L"confirm", &confirm, 1},
                        {L"confirm_pos", &confirm_pos, 1},
                        {L"confirm_deg", &confirm_deg, 1},
                        {L"confirm_fov", &confirm_fov, 1},
                        {L"confirm_wait", &confirm_wait, 1},
                        {L"confirm_tries", &confirm_tries, 1}};
  for (const auto& n : wanted)
    if (!numbers(n.key, n.out, n.count))
      return unread(n.key);
  if (!(zoom > 0)) {
    why = L"[motion] zoom 要大於 0。";
    return false;
  }
  if (!(fps >= 1 && fps <= 1000) || !(height >= 1 && height <= 100000) || !(settle >= 0 && settle <= 100000)) {
    why = L"[motion] 的 fps、height 或 settle 不對。";
    return false;
  }
  unsigned feed = camera >= 1 && camera <= feeds ? static_cast<unsigned>(camera) - 1 : selected;
  if (feed >= feeds)
    feed = 0;
  read.feed = feed;
  read.confirm = confirm;
  take.fps = static_cast<unsigned>(fps);
  take.height = static_cast<unsigned>(height);
  take.seconds = seconds;
  take.lead_seconds = lead;
  take.tail_seconds = tail;
  take.ease = ease != 0 ? ease_in_out : ease_linear;
  take.slate_yaw = slate;
  take.slate_pitch = slate_pitch;
  take.slate_roll = slate_roll;
  take.settle = static_cast<unsigned>(settle);
  take.confirm_match.position_m = confirm_pos;
  take.confirm_match.angle_deg = confirm_deg;
  take.confirm_match.fov = confirm_fov;
  take.confirm_wait_ms = static_cast<unsigned>(confirm_wait);
  take.confirm_tries = static_cast<unsigned>(confirm_tries);
  double from[PoseValues];
  pose_of_mount(mounts[feed], from);
  std::copy(std::begin(from), std::end(from), take.from);
  std::copy(std::begin(from), std::end(from), take.to);
  for (unsigned i = 0; i < 3; ++i) {
    take.to[pose_right + i] += move[i];
    take.to[pose_pitch + i] += turn[i];
  }
  take.to[pose_yaw] = wrap180(take.to[pose_yaw]);
  take.to[pose_fov] = from[pose_fov] / zoom;
  // Which path: a value this version does not know is refused, never taken
  // for a line from the mount.
  read.path = value(L"path");
  if (!parse_path_choice(read.path, read.choice)) {
    read.unknown_path = true;
    return unread(L"path=" + read.path + L"（可以用 mount、marks、orbit、curve、fixed）");
  }
  take.zoom = zoom;
  if (read.choice == path_choice_orbit) {
    take.kind = path_orbit;
    const wchar_t* bad = nullptr;
    if (!numbers(L"orbit_sweep", &take.orbit_sweep, 1))
      bad = L"orbit_sweep";
    else if (!numbers(L"orbit_rise", &take.orbit_rise, 1))
      bad = L"orbit_rise";
    else if (!numbers(L"orbit_widen", &take.orbit_widen, 1))
      bad = L"orbit_widen";
    else if (!parse_orbit_look(value(L"orbit_look"), take.orbit_look))
      bad = L"orbit_look（frame、center 或 fixed）";
    else if (!parse_orbit_roll(value(L"orbit_roll"), take.orbit_roll_keep, take.orbit_roll))
      bad = L"orbit_roll（keep 或度數）";
    else if (!parse_orbit_from(value(L"orbit_from"), take.orbit_from_mark))
      bad = L"orbit_from（start 或 mount）";
    else if (!parse_target(value(L"target"), take.target_from, take.target, take.target_ahead))
      bad = L"target（r,u,f 三個數字、mark，或 ahead:公尺）";
    if (bad)
      return unread(bad);
    if (take.orbit_from_mark && !read_mark(value, L"start", take.from_data, take.from_world, take.from_world_ok)) {
      why =
          L"[motion] path=orbit 從記下的起點出發（orbit_from=start），但起點還沒有記下（或讀不懂）。\n"
          L"在 MSFS 把鏡頭移到起點，選「運動控制：記下起點」；或把 orbit_from 改成 mount，從 Cam 鏡頭出發。";
      return false;
    }
    if (take.target_from == target_mark && !read_mark(value, L"target_mark", take.target_data, take.target_world, take.target_world_ok)) {
      why =
          L"[motion] target=mark，但目標點還沒有記下（或讀不懂）。\n"
          L"在 MSFS 把鏡頭移到要繞的中心，選「運動控制：記下目標點」；或把 target 改成三個數字、ahead:公尺。";
      return false;
    }
  } else if (read.choice == path_choice_curve) {
    take.kind = path_curve;
    const wchar_t* bad = nullptr;
    if (!parse_curve_kind(value(L"curve"), take.curve_kind))
      bad = L"curve（catmull 或 bezier）";
    else if (!parse_curve_look(value(L"curve_look"), take.curve_look))
      bad = L"curve_look（keys、target 或 tangent）";
    else if (take.curve_look == curve_target && !parse_target(value(L"target"), take.target_from, take.target, take.target_ahead))
      bad = L"target（r,u,f 三個數字、mark，或 ahead:公尺）";
    if (bad)
      return unread(bad);
    // key1, key2, ... in turn, up to the first blank one. A key that is there
    // but not read, one after a hole, or a _world without its key refuses the
    // take: never a shorter curve than the one written.
    const auto blank = [&](const std::wstring& key) {
      const std::wstring text = value(key.c_str());
      return text.find_first_not_of(L" \t") == std::wstring::npos;
    };
    unsigned next = 1;
    for (; next <= MaximumKeys && !blank(curve_key(next)); ++next) {
      CameraData data{};
      std::array<double, 3> world{};
      bool world_ok = false;
      if (!read_mark(value, curve_key(next), data, world.data(), world_ok))
        return unread(curve_key(next) + L"（7 個數字：位置 3、Pbh 3、fov 1）");
      take.keys_data.push_back(data);
      take.keys_world.push_back(world);
      take.keys_world_ok.push_back(world_ok ? 1 : 0);
    }
    for (unsigned later = next; later <= MaximumKeys; ++later) {
      if (!blank(curve_key(later)))
        return unread(curve_key(later) + L"（關鍵點要從 key1 連續寫，" + curve_key(next) + L" 是空的）");
      if (!blank(curve_key(later, true)))
        return unread(curve_key(later, true) + L"（沒有 " + curve_key(later) + L"）");
    }
    if (take.keys_data.size() < MinimumKeys) {
      why = L"[motion] path=curve，但只有 " + std::to_wstring(take.keys_data.size()) +
            L" 個關鍵點（至少 3 個）。\n在 MSFS 把鏡頭擺到每個取景，依序選「運動控制：加一個曲線關鍵點」。";
      return false;
    }
    if (take.curve_look == curve_target && take.target_from == target_mark &&
        !read_mark(value, L"target_mark", take.target_data, take.target_world, take.target_world_ok)) {
      why =
          L"[motion] curve_look=target、target=mark，但目標點還沒有記下（或讀不懂）。\n"
          L"在 MSFS 把鏡頭移到要盯住的地方，選「運動控制：記下目標點」；或把 target 改成三個數字、ahead:公尺。";
      return false;
    }
  } else if (read.choice == path_choice_fixed) {
    // 定點錄影: the start alone. An end, a target or curve keys the ini still
    // has are neither read nor needed (nor said: they are not this take's).
    take.kind = path_fixed;
    if (!read_mark(value, L"start", take.from_data, take.from_world, take.from_world_ok)) {
      why =
          L"[motion] path=fixed（定點錄影），但定點（起點 start）還沒有記下（或讀不懂）。\n"
          L"在 MSFS 把鏡頭擺好，選「運動控制：記下定點（MSFS 現在的畫面）」；或在取景微調面板按「記為定點」。";
      return false;
    }
  } else if (read.choice == path_choice_marks) {
    if (!read_mark(value, L"start", take.from_data, take.from_world, take.from_world_ok) ||
        !read_mark(value, L"end", take.to_data, take.to_world, take.to_world_ok)) {
      why =
          L"[motion] path=marks，但起點或終點還沒有記下（或讀不懂）。\n"
          L"在 MSFS 把鏡頭移到起點，選「運動控制：記下起點」；再移到終點，選「運動控制：記下終點」。\n"
          L"要改回從 Cam 鏡頭出發，選「運動控制：改回從 Cam 鏡頭出發」。";
      return false;
    }
    take.marks = true;
  }
  if (const auto ground = value(L"ground"); !ground.empty()) {
    wchar_t* end = nullptr;
    const double metres = std::wcstod(ground.c_str(), &end);
    if (end != ground.c_str() && std::isfinite(metres))
      take.ground = metres;
  }
  return true;
}
}  // namespace polaris_cam::motion
