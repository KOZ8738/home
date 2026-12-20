// Polaris Cam: what a take is, in the words the window shows before, during and after it.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The path, which way the camera looks, and whether the target is the one
// marked earlier (target=mark), said the same way in the checklist, the title
// bar while it records, and the result or failure. A take keeps the ini's
// orbit_look, curve_look and marked target until they are changed, so a take
// says which of them it is using. Words only: nothing here plans or moves a
// camera (motion_plan.hpp does).
#pragma once
#include <cstdio>
#include <string>
#include "motion_plan.hpp"

namespace polaris_cam::motion {
// The take goes to the target marked from the menu (記下目標點): an orbit
// around target=mark, or a curve looking at it (curve_look=target).
inline bool uses_marked_target(const TakeSettings& s) noexcept {
  if (s.target_from != target_mark)
    return false;
  return s.kind == path_orbit || (s.kind == path_curve && s.curve_look == curve_target);
}
inline const wchar_t* orbit_look_word(std::uint32_t look) noexcept {
  return look == orbit_center ? L"center" : look == orbit_fixed ? L"fixed" : L"frame";
}
inline const wchar_t* curve_look_word(std::uint32_t look) noexcept {
  return look == curve_target ? L"target" : look == curve_tangent ? L"tangent" : L"keys";
}
inline const wchar_t* curve_kind_word(std::uint32_t kind) noexcept {
  return kind == curve_bezier ? L"bezier" : L"catmull";
}
// A fixed take's length as it is said: 10 秒, 2.5 秒.
inline std::wstring seconds_words(double seconds) {
  wchar_t text[48];
  std::swprintf(text, 48, L"%g 秒", seconds);
  return text;
}
// For the title bar: 直線(mount), 直線(marks), 繞圈(frame), 繞圈(center·舊目標點),
// 曲線(catmull·keys), 曲線(bezier·target·舊目標點), 定點(10 秒). A fixed take
// says no target: it has none.
inline std::wstring take_tag(const TakeSettings& s) {
  if (s.kind == path_fixed)
    return L"定點(" + seconds_words(s.seconds) + L")";
  std::wstring tag;
  if (s.kind == path_orbit)
    tag = std::wstring(L"繞圈(") + orbit_look_word(s.orbit_look);
  else if (s.kind == path_curve)
    tag = std::wstring(L"曲線(") + curve_kind_word(s.curve_kind) + L"·" + curve_look_word(s.curve_look);
  else
    tag = s.marks ? L"直線(marks" : L"直線(mount";
  if (uses_marked_target(s))
    tag += L"·舊目標點";
  return tag + L")";
}
// The lines the checklist, the result and a failure begin with: the path,
// which way the camera looks, the target, and (marked_keys: the curve keys
// polaris-cam.ini has) a curve that is not this take's path.
inline std::wstring take_words(const TakeSettings& s, unsigned marked_keys = 0) {
  wchar_t line[400];
  std::wstring text;
  const wchar_t* path_name = L"直線 mount";
  if (s.kind == path_fixed) {
    // The start alone: no end, no target, no curve, nothing to warn about them.
    std::swprintf(line, 400, L"本次路徑：定點 fixed（鏡頭停在記下的定點不動，錄 %ls，每秒 %u 張，共 %u 張）\n",
                  seconds_words(s.seconds).c_str(), s.fps, std::max(2u, static_cast<unsigned>(std::llround(s.seconds * s.fps))));
    text += line;
    text += L"鏡頭方向：照定點記下的取景（不轉、不盯目標點）。\n";
    return text;
  }
  if (s.kind == path_orbit) {
    path_name = L"繞圈 orbit";
    std::swprintf(line, 400, L"本次路徑：繞圈 orbit（從%ls出發，繞目標點%ls %g°）\n",
                  s.orbit_from_mark ? L"記下的起點" : L"選的那顆 Cam 鏡頭的位置", s.orbit_sweep < 0 ? L"逆時針" : L"順時針",
                  s.orbit_sweep < 0 ? -s.orbit_sweep : s.orbit_sweep);
    text += line;
    const wchar_t* how = s.orbit_look == orbit_center ? L"目標放正中央" : s.orbit_look == orbit_fixed ? L"姿態不轉，只平移" : L"保持起點構圖";
    std::swprintf(line, 400, L"鏡頭方向：%ls（%ls）。沿用 polaris-cam.ini 的 orbit_look，要換請用「運動控制：繞圈的盯住方式」。\n",
                  orbit_look_word(s.orbit_look), how);
    text += line;
  } else if (s.kind == path_curve) {
    std::swprintf(line, 400, L"本次路徑：曲線 curve(%ls)（沿 %u 個記下的關鍵點）\n", curve_kind_word(s.curve_kind),
                  static_cast<unsigned>(s.keys_data.size()));
    text += line;
    const wchar_t* how = s.curve_look == curve_target    ? L"一路盯住目標點"
                         : s.curve_look == curve_tangent ? L"沿行進方向"
                                                         : L"照每個關鍵點記下的取景";
    std::swprintf(line, 400, L"鏡頭方向：%ls（%ls）。沿用 polaris-cam.ini 的 curve_look，要換請用「運動控制：曲線的鏡頭方向」。\n",
                  curve_look_word(s.curve_look), how);
    text += line;
  } else if (s.marks) {
    path_name = L"直線 marks";
    text += L"本次路徑：直線 marks（從記下的起點到記下的終點）\n";
    text += L"鏡頭方向：從起點的取景轉到終點的取景（不盯目標點）。\n";
  } else {
    text += L"本次路徑：直線 mount（從選的那顆 Cam 鏡頭的位置出發，照 [motion] move／turn／zoom 走）\n";
    text += L"鏡頭方向：照 [motion] turn 轉（不盯目標點）。\n";
  }
  if (s.kind == path_curve && s.curve_kind == curve_bezier)
    path_name = L"曲線 curve(bezier)";
  else if (s.kind == path_curve)
    path_name = L"曲線 curve(catmull)";
  if (s.kind == path_orbit || (s.kind == path_curve && s.curve_look == curve_target)) {
    if (s.target_from == target_mark) {
      text +=
          L"目標點：使用已記下的目標點（target=mark）。這是之前「運動控制：記下目標點」留下的，不會自動重設；"
          L"要換目標，先在 MSFS 重新記下目標點。\n";
    } else if (s.target_from == target_ahead) {
      std::swprintf(line, 400, L"目標點：%ls正前方 %g 公尺（target=ahead:%g），不是記下的目標點。\n",
                    s.kind == path_curve ? L"第一個關鍵點" : L"起點", s.target_ahead, s.target_ahead);
      text += line;
    } else {
      std::swprintf(line, 400, L"目標點：[motion] target 的 %g, %g, %g 公尺（飛機的右、上、前），不是記下的目標點。\n", s.target[0], s.target[1],
                    s.target[2]);
      text += line;
    }
  }
  if (s.kind != path_curve && marked_keys > 0) {
    if (marked_keys < MinimumKeys)
      std::swprintf(line, 400, L"注意：只記了 %u 個曲線關鍵點（要 %u 個以上才會改成曲線），這次走的是%ls，不是曲線。\n", marked_keys,
                    MinimumKeys, path_name);
    else
      std::swprintf(line, 400, L"注意：記了 %u 個曲線關鍵點，但 path 不是 curve，這次走的是%ls，不是曲線。\n", marked_keys, path_name);
    text += line;
  }
  return text;
}
// The bridge could not keep the simulator's camera: its own words, and for a
// connection the simulator closed (MSFS quit, went to the main menu or
// reloaded the flight) what to do next.
inline std::wstring bridge_failure_words(const std::wstring& error) {
  std::wstring text = L"MSFS 裡的 Polaris Cam 拿不到主畫面鏡頭：" + error;
  if (error.find(L"closed the connection") != std::wstring::npos)
    text +=
        L"\n（MSFS 和 Polaris Cam 之間的 SimConnect 連線斷了：多半是 MSFS 關掉、回到主選單，或重新載入了飛行。"
        L"這一段沒有寫檔，motion 資料夾有 failed-*.json。回到飛行畫面、等 polaris-cam.exe 顯示已連上後再錄一次；"
        L"反覆出現就在 taxi-cam.exe 重按 Connect，或把 MSFS 整個關掉重開。）";
  return text;
}
}  // namespace polaris_cam::motion
