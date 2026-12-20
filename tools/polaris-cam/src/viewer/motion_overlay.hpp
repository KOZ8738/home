// Polaris Cam: the top-down framing map (取景俯視圖) and the preview's figures
// (預覽人形框), 0.3.15, without their windows.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// Two files on this computer, never in the repository: where a show's
// characters stand (cast.json, polaris_cam_cast_export.py writes it from a
// stage scene) and the aircraft's outline seen from above
// (aircraft_outline.json, polaris_cam_topdown_outline.py draws it from the
// aircraft's model). Both are read here, strictly: a file that is not what it
// should be is refused with words that say why, and nothing else is changed.
// Without an outline the map draws a generic schematic of an airliner
// (schematic_outline: made up here, from no model).
//
// One frame for everything: the aircraft's reference point at the origin,
// right (+x), up and forward (+y on the map, seen from above) in metres, as
// a Cam camera's mount and [motion]'s marks are (motion_settings.hpp). A
// character's place is its feet; its facing degrees seen from above, 0 the
// way the nose points (+forward), 90 to the right (+right).
//
// What a camera sees is worked out as a take poses it (camera_basis,
// motion_link.hpp; polaris_cam_motion_import.py's camera_axes is the same):
// yaw right of forward, pitch up, roll turning the camera's up towards its
// right; MSFS's fov is one angle of the picture, vertical unless [framing]
// fov_axis says otherwise (horizontal_tan, motion_analysis.hpp: what the
// takes have measured). The picture's x is + right and its y + up, -1 .. 1
// edge to edge (normalised: the window scales it to its pixels).
#pragma once
#include <windows.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <string>
#include <string_view>
#include <vector>
#include "../app/json_value.hpp"
#include "motion_analysis.hpp"
#include "motion_framing.hpp"

namespace polaris_cam::motion::overlay {
namespace json = taxi_camera::standalone::json;

using Point2 = std::array<double, 2>;  // (right, forward) on the map; (x, y) in a picture
using Polygon = std::vector<Point2>;

// --- the files ------------------------------------------------------------------------------
inline constexpr char CastFormat[] = "polaris-cam-cast";
inline constexpr char OutlineFormat[] = "polaris-cam-aircraft-outline";
inline constexpr std::int64_t CastFormatVersion = 1, OutlineFormatVersion = 1;
inline constexpr wchar_t CastFileName[] = L"cast.json", OutlineFileName[] = L"aircraft_outline.json";
// More than either file can sensibly be: the A350's outline is a few kB.
inline constexpr std::size_t MaximumFileBytes = 4 * 1024 * 1024;
inline constexpr std::size_t MaximumCast = 64, MaximumNameLength = 40;
inline constexpr std::size_t MaximumPolygons = 64, MaximumOutlinePoints = 100000;
// The places a file may give: metres from the reference point, as the
// Blender scripts check them (check_cast).
inline constexpr double MaximumPlace = 1000;
inline constexpr double DefaultFigureHeight = 1.6, MaximumFigureHeight = 10;

// UTF-8 to UTF-16; empty when it is not UTF-8 (json::parse has checked).
inline std::wstring wide_of_utf8(std::string_view text) {
  if (text.empty())
    return {};
  const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (length <= 0)
    return {};
  std::wstring out(static_cast<std::size_t>(length), L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), out.data(), length);
  return out;
}
// A name as it is shown: on one line, without blanks at its ends, at most
// MaximumNameLength characters (longer ones end with …).
inline std::wstring shown_name(const std::wstring& text) {
  std::wstring out;
  for (const wchar_t c : text)
    out += c < 0x20 || c == 0x7F ? L' ' : c;
  const auto first = out.find_first_not_of(L" \t\x3000");
  if (first == std::wstring::npos)
    return {};
  out = out.substr(first, out.find_last_not_of(L" \t\x3000") - first + 1);
  if (out.size() > MaximumNameLength) {
    std::size_t cut = MaximumNameLength - 1;
    if (cut > 0 && out[cut - 1] >= 0xD800 && out[cut - 1] <= 0xDBFF)  // not half a surrogate pair
      --cut;
    out = out.substr(0, cut) + L"…";
  }
  return out;
}
inline bool finite_number(const json::Value* v, double& out) {
  if (!v || !v->is_number() || !std::isfinite(v->number))
    return false;
  out = v->number;
  return true;
}
// A file's bytes, at most `limit` of them. Read while another program may be
// writing it (a Blender script replaces it whole).
enum class FileRead { ok, missing, unreadable, too_big };
inline FileRead read_small_file(const std::wstring& path, std::string& out, std::size_t limit = MaximumFileBytes) {
  out.clear();
  if (path.empty())
    return FileRead::missing;
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    const DWORD error = GetLastError();
    return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND || error == ERROR_INVALID_NAME ? FileRead::missing
                                                                                                         : FileRead::unreadable;
  }
  LARGE_INTEGER size{};
  FileRead result = FileRead::ok;
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 0)
    result = FileRead::unreadable;
  else if (static_cast<unsigned long long>(size.QuadPart) > limit)
    result = FileRead::too_big;
  else {
    out.resize(static_cast<std::size_t>(size.QuadPart));
    std::size_t done = 0;
    while (done < out.size()) {
      DWORD got = 0;
      const DWORD want = static_cast<DWORD>(std::min<std::size_t>(out.size() - done, 1u << 20));
      if (!ReadFile(file, out.data() + done, want, &got, nullptr) || got == 0)
        break;
      done += got;
    }
    if (done != out.size())
      result = FileRead::unreadable;
  }
  CloseHandle(file);
  if (result != FileRead::ok)
    out.clear();
  return result;
}
inline std::wstring file_read_words(FileRead read) {
  switch (read) {
    case FileRead::missing:
      return L"找不到檔案";
    case FileRead::too_big:
      return L"檔案太大（超過 4 MB）";
    case FileRead::unreadable:
      return L"檔案讀不了（被鎖住或沒有權限）";
    default:
      return {};
  }
}
// The format and format_version every file has: `format` (when written) the
// file's own, `format_version` a whole number from 1. A later version is read
// for what this one knows (`note` says so).
inline bool read_format(const json::Value& document, const char* format, std::int64_t known, std::int64_t& version, std::wstring& why,
                        std::wstring& note) {
  if (!document.is_object()) {
    why = L"最外層要是一個 JSON 物件 { … }。";
    return false;
  }
  if (const auto* f = document.find("format"); f && !(f->is_string() && f->text == format)) {
    why = L"format 不是 \"" + wide_of_utf8(format) + L"\"" +
          (f->is_string() ? L"（是 \"" + shown_name(wide_of_utf8(f->text)) + L"\"：選錯檔案了嗎？）。" : std::wstring(L"。"));
    return false;
  }
  // Written as a whole number (1, not 1.0), as the Blender scripts check it.
  const auto* v = document.find("format_version");
  if (!v || !v->integer(1, 1e9, version) || v->text.find_first_of(".eE") != std::string::npos) {
    why = L"format_version 要是 1 以上的整數。";
    return false;
  }
  if (version > known)
    note = L"這是較新的 format_version " + std::to_wstring(version) + L"：只讀了這一版認得的欄位。";
  return true;
}

// --- the cast ---------------------------------------------------------------------------------
// One character: its name, where its feet are, which way it faces and how
// tall it is.
struct CastMember {
  std::wstring name;
  double right = 0, up = 0, forward = 0;  // metres from the reference point
  bool has_facing = false;
  double facing = 0;  // degrees seen from above: 0 forward, 90 right (wrapped to ±180)
  double height = DefaultFigureHeight;
};
struct CastRead {
  bool ok = false, missing = false;
  std::vector<CastMember> members;
  std::wstring why;   // not read: what is wrong
  std::wstring note;  // read, and worth saying
};
// A cast file's text (UTF-8): format "polaris-cam-cast" (when written),
// format_version 1 or later, `characters` a list of objects with `name`,
// `right`, `up`, `forward` (metres) and, when written, `facing` (degrees) and
// `height` (metres, more than 0 and at most 10; 1.6 when not written). Other
// fields are left as they are. Anything else refuses the whole file, naming
// the character: a cast with a wrong place is worse than none.
inline CastRead parse_cast(std::string_view text) {
  CastRead r;
  if (text.size() > MaximumFileBytes) {
    r.why = L"檔案太大（超過 4 MB），不像角色檔。";
    return r;
  }
  json::Value document;
  if (!json::parse(text, document)) {
    r.why = L"不是有效的 JSON（或不是 UTF-8 編碼）。";
    return r;
  }
  std::int64_t version = 0;
  if (!read_format(document, CastFormat, CastFormatVersion, version, r.why, r.note))
    return r;
  const auto* list = document.find("characters");
  if (!list || !list->is_array()) {
    r.why = L"characters 要是一個清單 [ … ]。";
    return r;
  }
  if (list->items.size() > MaximumCast) {
    r.why = L"角色太多：最多 " + std::to_wstring(MaximumCast) + L" 位（檔案裡有 " + std::to_wstring(list->items.size()) + L" 位）。";
    return r;
  }
  for (std::size_t i = 0; i < list->items.size(); ++i) {
    const auto& c = list->items[i];
    std::wstring where = L"第 " + std::to_wstring(i + 1) + L" 位角色";
    if (!c.is_object()) {
      r.why = where + L"不是一個物件 { … }。";
      return r;
    }
    CastMember m;
    const auto* name = c.find("name");
    if (!name || !name->is_string() || (m.name = shown_name(wide_of_utf8(name->text))).empty()) {
      r.why = where + L"沒有名字（name 要是文字）。";
      return r;
    }
    where += L"（" + m.name + L"）";
    const char* keys[3]{"right", "up", "forward"};
    double* places[3]{&m.right, &m.up, &m.forward};
    for (unsigned k = 0; k < 3; ++k)
      if (!finite_number(c.find(keys[k]), *places[k]) || std::abs(*places[k]) > MaximumPlace) {
        r.why = where + L"的 " + wide_of_utf8(keys[k]) + L" 要是公尺數（±1000 以內）。";
        return r;
      }
    if (const auto* facing = c.find("facing"); facing && !facing->is_null()) {
      if (!finite_number(facing, m.facing)) {
        r.why = where + L"的 facing 要是度數。";
        return r;
      }
      m.facing = plus_zero(wrap180(m.facing));
      m.has_facing = true;
    }
    if (const auto* height = c.find("height"); height && !height->is_null())
      if (!finite_number(height, m.height) || !(m.height > 0 && m.height <= MaximumFigureHeight)) {
        r.why = where + L"的 height 要是公尺數（大於 0、最多 10）。";
        return r;
      }
    for (double* p : places)
      *p = plus_zero(*p);
    r.members.push_back(std::move(m));
  }
  if (r.members.empty())
    r.note = (r.note.empty() ? L"" : r.note + L" ") + L"檔案裡沒有角色。";
  r.ok = true;
  return r;
}
inline CastRead load_cast(const std::wstring& path) {
  std::string text;
  const FileRead read = read_small_file(path, text);
  if (read != FileRead::ok) {
    CastRead r;
    r.missing = read == FileRead::missing;
    r.why = file_read_words(read) + L"。";
    return r;
  }
  return parse_cast(text);
}

// --- the aircraft's outline -------------------------------------------------------------------
struct OutlineRead {
  bool ok = false, missing = false;
  bool schematic = false;  // schematic_outline's, not a file's
  std::vector<Polygon> polygons;  // (right, forward) metres
  std::wstring name;
  bool has_nose = false, has_ground = false;
  double nose_forward = 0;  // metres the nose tip is ahead of the reference point
  double ground = 0;        // metres the ground is below the reference point
  std::wstring why, note;
};
// An outline file's text (UTF-8): format "polaris-cam-aircraft-outline"
// (when written), format_version 1 or later, `polygons` a list of 1 to 64
// polygons, each a list of at least 3 points [right, forward] in metres.
// `name`, `nose_forward_m` and `ground_m` are read when they are there.
inline OutlineRead parse_outline(std::string_view text) {
  OutlineRead r;
  if (text.size() > MaximumFileBytes) {
    r.why = L"檔案太大（超過 4 MB），不像輪廓檔。";
    return r;
  }
  json::Value document;
  if (!json::parse(text, document)) {
    r.why = L"不是有效的 JSON（或不是 UTF-8 編碼）。";
    return r;
  }
  std::int64_t version = 0;
  if (!read_format(document, OutlineFormat, OutlineFormatVersion, version, r.why, r.note))
    return r;
  const auto* list = document.find("polygons");
  if (!list || !list->is_array() || list->items.empty() || list->items.size() > MaximumPolygons) {
    r.why = L"polygons 要是 1 到 64 個多邊形的清單。";
    return r;
  }
  std::size_t total = 0;
  for (std::size_t i = 0; i < list->items.size(); ++i) {
    const auto& polygon = list->items[i];
    const std::wstring where = L"第 " + std::to_wstring(i + 1) + L" 個多邊形";
    if (!polygon.is_array() || polygon.items.size() < 3) {
      r.why = where + L"要是至少 3 個點的清單。";
      return r;
    }
    total += polygon.items.size();
    if (total > MaximumOutlinePoints) {
      r.why = L"點太多（超過 " + std::to_wstring(MaximumOutlinePoints) + L" 個）。";
      return r;
    }
    Polygon points;
    points.reserve(polygon.items.size());
    for (std::size_t k = 0; k < polygon.items.size(); ++k) {
      const auto& point = polygon.items[k];
      Point2 p{};
      if (!point.is_array() || point.items.size() != 2 || !finite_number(&point.items[0], p[0]) || !finite_number(&point.items[1], p[1]) ||
          std::abs(p[0]) > MaximumPlace || std::abs(p[1]) > MaximumPlace) {
        r.why = where + L"的第 " + std::to_wstring(k + 1) + L" 個點要是 [右, 前] 兩個公尺數（±1000 以內）。";
        return r;
      }
      points.push_back({plus_zero(p[0]), plus_zero(p[1])});
    }
    r.polygons.push_back(std::move(points));
  }
  if (const auto* name = document.find("name"); name && name->is_string())
    r.name = shown_name(wide_of_utf8(name->text));
  if (finite_number(document.find("nose_forward_m"), r.nose_forward) && std::abs(r.nose_forward) <= MaximumPlace)
    r.has_nose = true;
  if (finite_number(document.find("ground_m"), r.ground) && r.ground >= 0 && r.ground <= 100)
    r.has_ground = true;
  r.ok = true;
  return r;
}
inline OutlineRead load_outline(const std::wstring& path) {
  std::string text;
  const FileRead read = read_small_file(path, text);
  if (read != FileRead::ok) {
    OutlineRead r;
    r.missing = read == FileRead::missing;
    r.why = file_read_words(read) + L"。";
    return r;
  }
  return parse_outline(text);
}
// A generic airliner seen from above, for when there is no outline file: a
// fuselage, a pair of swept wings and a tailplane, in round numbers made up
// here (not this aircraft's, nor any model's), the wing near the reference
// point. Each polygon counter-clockwise, x right and y forward.
inline OutlineRead schematic_outline() {
  OutlineRead r;
  r.ok = r.schematic = true;
  r.name = L"通用示意（不是這架飛機的實際外形）";
  r.polygons = {
      // fuselage: the nose 34 m ahead, the tail 38 m behind, 6 m wide
      {{0, 34}, {-1.6, 33.2}, {-2.6, 31.5}, {-3, 28.5}, {-3, -24}, {-2.4, -32}, {-1, -38}, {0, -38.5}, {1, -38}, {2.4, -32}, {3, -24},
       {3, 28.5}, {2.6, 31.5}, {1.6, 33.2}},
      // the wings: 64 m across, swept back
      {{0, 7}, {-3, 6}, {-32, -12}, {-31.5, -15.5}, {-3, -7}, {0, -7}, {3, -7}, {31.5, -15.5}, {32, -12}, {3, 6}},
      // the tailplane: 21 m across
      {{0, -29}, {-2, -29.5}, {-10.5, -35.5}, {-10, -37.5}, {-2, -35}, {0, -35.5}, {2, -35}, {10, -37.5}, {10.5, -35.5}, {2, -29.5}},
  };
  return r;
}
// Twice the signed area (+ counter-clockwise with y up).
inline double twice_area(const Polygon& p) noexcept {
  double sum = 0;
  for (std::size_t i = 0, n = p.size(); i < n; ++i) {
    const auto& a = p[i];
    const auto& b = p[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

// --- [framing]'s keys ------------------------------------------------------------------------
// fov_axis: vertical (the default: what every take has measured), horizontal
// or diagonal. False for anything else (the window then says so and keeps
// vertical).
inline bool parse_fov_axis(const std::wstring& text, unsigned& axis) {
  std::wstring word;
  for (const wchar_t c : text)
    if (c != L' ' && c != L'\t')
      word += static_cast<wchar_t>(c >= L'A' && c <= L'Z' ? c + 32 : c);
  if (word.empty() || word == L"vertical")
    axis = fov_vertical;
  else if (word == L"horizontal")
    axis = fov_horizontal;
  else if (word == L"diagonal")
    axis = fov_diagonal;
  else
    return false;
  return true;
}
inline const wchar_t* fov_axis_words(unsigned axis) noexcept {
  return axis == fov_horizontal ? L"水平角" : axis == fov_diagonal ? L"對角角" : L"垂直角";
}
// A file's path as [framing] cast= or outline= gives it: empty is the default
// (%LOCALAPPDATA%\Polaris Cam\<file>); quotes around it are dropped,
// %VARIABLES% expanded, and a relative path is taken from `base` (the ini's
// folder).
inline std::wstring resolve_framing_path(const std::wstring& text, const std::wstring& base, const std::wstring& fallback) {
  std::wstring path = text;
  const auto first = path.find_first_not_of(L" \t");
  if (first == std::wstring::npos)
    return fallback;
  path = path.substr(first, path.find_last_not_of(L" \t") - first + 1);
  if (path.size() >= 2 && path.front() == L'"' && path.back() == L'"')
    path = path.substr(1, path.size() - 2);
  if (path.empty())
    return fallback;
  if (path.find(L'%') != std::wstring::npos) {
    const DWORD length = ExpandEnvironmentStringsW(path.c_str(), nullptr, 0);
    if (length > 1) {
      std::wstring expanded(length, L'\0');
      const DWORD written = ExpandEnvironmentStringsW(path.c_str(), expanded.data(), length);
      if (written > 0 && written <= length) {
        expanded.resize(written - 1);
        path = expanded;
      }
    }
  }
  for (auto& c : path)
    if (c == L'/')
      c = L'\\';
  const bool absolute = (path.size() >= 3 && path[1] == L':' && path[2] == L'\\') || path.compare(0, 2, L"\\\\") == 0;
  if (!absolute && !base.empty())
    path = base + (base.back() == L'\\' ? L"" : L"\\") + path;
  return path;
}
// The last part of a path, for the status line.
inline std::wstring file_part(const std::wstring& path) {
  const auto slash = path.find_last_of(L"\\/");
  return slash == std::wstring::npos ? path : path.substr(slash + 1);
}

// --- a camera's view -------------------------------------------------------------------------
// Nearer than this along the camera's line of sight a point is not drawn:
// what is behind (or at) the camera is clipped away, never projected.
inline constexpr double NearPlane = 0.05;
// The view of a camera posed as `pose` (right, up, forward, pitch, yaw, roll,
// fov), on a picture of width x height (the view's own: a Cam camera's is
// pane_height rows high), its fov read as `axis`.
struct ViewCamera {
  bool ok = false;
  double place[3]{};
  double right[3]{}, up[3]{}, forward[3]{};  // camera_basis
  double tan_h = 0, tan_v = 0;               // tan of half the picture's horizontal and vertical angles
  double yaw = 0;                            // the camera's yaw, degrees
};
inline ViewCamera view_camera(const double* pose, double width, double height, unsigned axis = fov_vertical) {
  ViewCamera v;
  for (unsigned i = 0; i < PoseValues; ++i)
    if (!std::isfinite(pose[i]))
      return v;
  if (!(width > 0 && height > 0) || !(pose[pose_fov] > 0 && pose[pose_fov] < 3.1) || std::abs(pose[pose_pitch]) > 90)
    return v;
  for (unsigned i = 0; i < 3; ++i)
    v.place[i] = pose[pose_right + i];
  camera_basis(pose[pose_pitch], pose[pose_yaw], pose[pose_roll], v.right, v.up, v.forward);
  v.tan_h = horizontal_tan(pose[pose_fov], axis < fov_axes ? axis : fov_vertical, width, height);
  v.tan_v = v.tan_h * height / width;
  v.yaw = pose[pose_yaw];
  v.ok = std::isfinite(v.tan_h) && v.tan_h > 0 && std::isfinite(v.tan_v) && v.tan_v > 0;
  return v;
}
// The picture's whole horizontal and vertical angles, degrees.
inline double horizontal_degrees(const ViewCamera& v) noexcept {
  return 2 * std::atan(v.tan_h) / PathRadians;
}
inline double vertical_degrees(const ViewCamera& v) noexcept {
  return 2 * std::atan(v.tan_v) / PathRadians;
}
// A point (right, up, forward) in the camera's own axes: x right, y up, z
// along its line of sight.
struct Seen3 {
  double x = 0, y = 0, z = 0;
};
inline Seen3 in_camera(const ViewCamera& v, const double* p) noexcept {
  const double d[3]{p[0] - v.place[0], p[1] - v.place[1], p[2] - v.place[2]};
  const auto dot = [&](const double* a) { return a[0] * d[0] + a[1] * d[1] + a[2] * d[2]; };
  return {dot(v.right), dot(v.up), dot(v.forward)};
}
// Where a point in the camera's axes is in the picture; false when it is not
// in front of the camera (nearer than NearPlane).
inline bool picture_of(const ViewCamera& v, const Seen3& s, Point2& out) noexcept {
  if (!(s.z >= NearPlane))
    return false;
  out = {s.x / (s.z * v.tan_h), s.y / (s.z * v.tan_v)};
  return std::isfinite(out[0]) && std::isfinite(out[1]);
}
inline bool project(const ViewCamera& v, const double* p, Point2& out) noexcept {
  return v.ok && picture_of(v, in_camera(v, p), out);
}
// A polygon in the camera's axes, cut where it passes behind NearPlane
// (Sutherland-Hodgman against z = NearPlane), then put in the picture.
inline Polygon clipped_picture(const ViewCamera& v, const std::vector<Seen3>& points, bool& cut) {
  std::vector<Seen3> kept;
  cut = false;
  for (std::size_t i = 0, n = points.size(); i < n; ++i) {
    const Seen3& a = points[i];
    const Seen3& b = points[(i + 1) % n];
    const bool a_in = a.z >= NearPlane, b_in = b.z >= NearPlane;
    if (a_in)
      kept.push_back(a);
    else
      cut = true;
    if (a_in != b_in) {
      const double t = (NearPlane - a.z) / (b.z - a.z);
      kept.push_back({a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, NearPlane});
    }
  }
  Polygon out;
  for (const auto& s : kept) {
    Point2 p{};
    if (picture_of(v, s, p))
      out.push_back(p);
  }
  if (out.size() < 3)
    out.clear();
  return out;
}

// --- a character in the picture --------------------------------------------------------------
// How much of a character the picture shows.
enum Seen : unsigned { seen_behind, seen_outside, seen_partly, seen_inside };
inline const wchar_t* seen_words(unsigned seen) noexcept {
  return seen == seen_inside ? L"在畫面內" : seen == seen_partly ? L"部分入鏡" : seen == seen_outside ? L"在畫面外" : L"在鏡頭後方";
}
inline bool in_picture(unsigned seen) noexcept {
  return seen == seen_inside || seen == seen_partly;
}
// A figure's outline, as fractions of its height: across (+ to the camera's
// right) and up from its feet. Shoulders 0.28 of the height across, the head
// a disc 0.15 of it across with its top at the height.
inline constexpr Point2 FigureBody[]{{-0.09, 0},    {0.09, 0},     {0.12, 0.47},   {0.14, 0.79},  {0.11, 0.835},
                                     {0.035, 0.85}, {-0.035, 0.85}, {-0.11, 0.835}, {-0.14, 0.79}, {-0.12, 0.47}};
inline constexpr double HeadRadius = 0.075, HeadMiddle = 1 - HeadRadius;
inline constexpr unsigned HeadPoints = 20;
struct Figure {
  unsigned seen = seen_behind;
  Polygon body, head;                         // in the picture, cut at NearPlane
  double left = 0, right = 0, bottom = 0, top = 0;  // what of them there is, in the picture
  Point2 label{};                             // over its head (or what is left of it)
  double distance = 0;                        // metres from the camera to its feet
};
// A character as the camera sees it: a flat figure standing at its feet,
// turned square to the camera (its across is level and at right angles to
// the way from the camera to it, seen from above), `height` tall.
inline Figure figure_of(const ViewCamera& v, const CastMember& m) {
  Figure f;
  if (!v.ok)
    return f;
  const double feet[3]{m.right, m.up, m.forward};
  f.distance = std::sqrt((feet[0] - v.place[0]) * (feet[0] - v.place[0]) + (feet[1] - v.place[1]) * (feet[1] - v.place[1]) +
                         (feet[2] - v.place[2]) * (feet[2] - v.place[2]));
  // Its across: level, square to the way to it; straight under or over the
  // camera, the camera's right made level.
  double across[3]{feet[2] - v.place[2], 0, -(feet[0] - v.place[0])};
  double length = std::hypot(across[0], across[2]);
  if (length < 1e-6) {
    across[0] = v.right[0];
    across[2] = v.right[2];
    length = std::hypot(across[0], across[2]);
    if (length < 1e-9) {
      across[0] = std::cos(v.yaw * PathRadians);
      across[2] = -std::sin(v.yaw * PathRadians);
      length = 1;
    }
  }
  across[0] /= length;
  across[2] /= length;
  const double h = m.height;
  const auto at = [&](double a, double u) {
    const double p[3]{feet[0] + across[0] * a * h, feet[1] + u * h, feet[2] + across[2] * a * h};
    return in_camera(v, p);
  };
  std::vector<Seen3> body, head;
  for (const auto& p : FigureBody)
    body.push_back(at(p[0], p[1]));
  for (unsigned i = 0; i < HeadPoints; ++i) {
    const double angle = 2 * 3.14159265358979323846 * i / HeadPoints;
    head.push_back(at(HeadRadius * std::cos(angle), HeadMiddle + HeadRadius * std::sin(angle)));
  }
  bool cut_body = false, cut_head = false;
  f.body = clipped_picture(v, body, cut_body);
  f.head = clipped_picture(v, head, cut_head);
  if (f.body.empty() && f.head.empty())
    return f;  // seen_behind
  f.left = f.bottom = 1e300;
  f.right = f.top = -1e300;
  for (const auto* part : {&f.body, &f.head})
    for (const auto& p : *part) {
      f.left = std::min(f.left, p[0]);
      f.right = std::max(f.right, p[0]);
      f.bottom = std::min(f.bottom, p[1]);
      f.top = std::max(f.top, p[1]);
    }
  Point2 crown{};
  const double top[3]{feet[0], feet[1] + h, feet[2]};
  f.label = project(v, top, crown) ? crown : Point2{(f.left + f.right) / 2, f.top};
  if (f.right < -1 || f.left > 1 || f.top < -1 || f.bottom > 1)
    f.seen = seen_outside;
  else if (!cut_body && !cut_head && f.left >= -1 && f.right <= 1 && f.bottom >= -1 && f.top <= 1)
    f.seen = seen_inside;
  else
    f.seen = seen_partly;
  return f;
}

// --- the camera seen from above ---------------------------------------------------------------
// A ray through the picture at (x, y), in the aircraft's axes.
inline void picture_ray(const ViewCamera& v, double x, double y, double* out) noexcept {
  for (unsigned i = 0; i < 3; ++i)
    out[i] = v.forward[i] + x * v.tan_h * v.right[i] + y * v.tan_v * v.up[i];
}
// Points around the picture's edge, `per_side` on each side (at least 1),
// clockwise from its top left corner as the picture is seen.
inline std::vector<Point2> picture_edge(unsigned per_side) {
  per_side = std::max(1u, per_side);
  std::vector<Point2> edge;
  const Point2 corners[4]{{-1, 1}, {1, 1}, {1, -1}, {-1, -1}};
  for (unsigned side = 0; side < 4; ++side)
    for (unsigned i = 0; i < per_side; ++i) {
      const double t = static_cast<double>(i) / per_side;
      const auto& a = corners[side];
      const auto& b = corners[(side + 1) % 4];
      edge.push_back({a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t});
    }
  return edge;
}
// Which way (degrees seen from above: 0 forward, + right) the camera looks,
// and the two directions the picture's sides reach out to, seen from above:
// the view's angle across as the map draws it. Level, that is the picture's
// horizontal angle (2 atan(tan_h)); pitched, the rays of its corners spread
// wider seen from above. Not `ok` when the picture takes in half the
// horizon or more (a camera looking (nearly) straight down): only its
// footprint on the ground then says what it sees.
struct Sector {
  bool ok = false;
  double heading = 0;            // degrees
  double left = 0, right = 0;    // degrees, left <= heading <= right (not wrapped)
};
inline Sector view_sector(const ViewCamera& v, unsigned per_side = 8) {
  Sector s;
  if (!v.ok)
    return s;
  // The line of sight seen from above; straight down or up, the yaw.
  s.heading = std::hypot(v.forward[0], v.forward[2]) > 1e-6 ? std::atan2(v.forward[0], v.forward[2]) / PathRadians : v.yaw;
  double low = 1e300, high = -1e300;
  for (const auto& p : picture_edge(per_side)) {
    double d[3];
    picture_ray(v, p[0], p[1], d);
    if (std::hypot(d[0], d[2]) < 1e-6)
      return s;
    const double turn = wrap180(std::atan2(d[0], d[2]) / PathRadians - s.heading);
    low = std::min(low, turn);
    high = std::max(high, turn);
  }
  if (!(high - low < 180) || low >= 0 || high <= 0)
    return s;
  s.left = s.heading + low;
  s.right = s.heading + high;
  s.ok = true;
  return s;
}
// What of the ground `ground_up` (metres up from the reference point: under
// the reference point, negative) the picture takes in, seen from above:
// where the rays around its edge meet the ground, or, for those that do not
// within `reach` metres across, the point `reach` away along them. Empty
// when the camera is not above that ground.
inline Polygon view_footprint(const ViewCamera& v, double ground_up, double reach, unsigned per_side = 12) {
  Polygon out;
  if (!v.ok || !(v.place[1] > ground_up + 1e-3) || !(reach > 0))
    return out;
  for (const auto& p : picture_edge(per_side)) {
    double d[3];
    picture_ray(v, p[0], p[1], d);
    const double across = std::hypot(d[0], d[2]);
    if (d[1] < 0) {
      const double s = (ground_up - v.place[1]) / d[1];
      if (s * across <= reach) {
        out.push_back({v.place[0] + d[0] * s, v.place[2] + d[2] * s});
        continue;
      }
    }
    if (across > 1e-9)
      out.push_back({v.place[0] + d[0] / across * reach, v.place[2] + d[2] / across * reach});
  }
  if (out.size() < 3)
    out.clear();
  return out;
}

// --- the map ---------------------------------------------------------------------------------
// What the map shows: the point at the middle of its area (right, forward)
// and how many pixels a metre is.
inline constexpr double MinimumScale = 0.25, MaximumScale = 400;
struct MapView {
  double x = 0, y = 0;
  double scale = 5;
};
inline Point2 map_to_screen(const MapView& m, double width, double height, double x, double y) noexcept {
  return {width / 2 + (x - m.x) * m.scale, height / 2 - (y - m.y) * m.scale};
}
inline Point2 screen_to_map(const MapView& m, double width, double height, double sx, double sy) noexcept {
  return {m.x + (sx - width / 2) / m.scale, m.y - (sy - height / 2) / m.scale};
}
// Zoomed by `factor` about the screen point (sx, sy): the map's point under
// it stays under it.
inline MapView zoom_at(MapView m, double width, double height, double sx, double sy, double factor) noexcept {
  const Point2 held = screen_to_map(m, width, height, sx, sy);
  m.scale = std::clamp(m.scale * factor, MinimumScale, MaximumScale);
  m.x = held[0] - (sx - width / 2) / m.scale;
  m.y = held[1] + (sy - height / 2) / m.scale;
  return m;
}
// Dragged by (dx, dy) pixels: the map moves with the pointer.
inline MapView panned(MapView m, double dx, double dy) noexcept {
  m.x -= dx / m.scale;
  m.y += dy / m.scale;
  return m;
}
struct Bounds {
  bool any = false;
  double left = 0, right = 0, back = 0, front = 0;
  void add(double x, double y) noexcept {
    if (!std::isfinite(x) || !std::isfinite(y))
      return;
    if (!any) {
      left = right = x;
      back = front = y;
      any = true;
      return;
    }
    left = std::min(left, x);
    right = std::max(right, x);
    back = std::min(back, y);
    front = std::max(front, y);
  }
};
// The view that shows `b` whole, `margin` pixels in from the area's edges.
inline MapView fit_view(const Bounds& b, double width, double height, double margin) noexcept {
  MapView m;
  if (!b.any || !(width > 2 * margin + 1) || !(height > 2 * margin + 1))
    return m;
  m.x = (b.left + b.right) / 2;
  m.y = (b.back + b.front) / 2;
  const double across = std::max(b.right - b.left, 1.0), along = std::max(b.front - b.back, 1.0);
  m.scale = std::clamp(std::min((width - 2 * margin) / across, (height - 2 * margin) / along), MinimumScale, MaximumScale);
  return m;
}
// The grid's step in metres: 1, 2 or 5 times a power of ten, at least
// `minimum` pixels apart.
inline double grid_step(double scale, double minimum = 48) noexcept {
  if (!(scale > 0))
    return 10;
  const double wanted = minimum / scale;
  double step = std::pow(10.0, std::floor(std::log10(wanted)));
  for (const double k : {1.0, 2.0, 5.0, 10.0})
    if (step * k >= wanted * (1 - 1e-9))
      return step * k;
  return step * 10;
}

// --- the marks and the path ------------------------------------------------------------------
// The marked points as the map shows them: the start, the end, the target and
// the curve's keys, each where [motion] says (named with the convention a
// take reads them with before it measures: pose_of, Convention{}).
struct MapMark {
  std::wstring key, label;
  unsigned which = mark_start;  // MarkWhich
  double place[3]{};
  bool has_look = false;  // the target has no look of its own
  double yaw = 0, pitch = 0;
};
template <typename Value>
std::vector<MapMark> map_marks(const Value& value) {
  std::vector<MapMark> marks;
  const auto add_mark = [&](const std::wstring& key, const std::wstring& label, unsigned which) {
    CameraData d{};
    double world[3]{};
    bool world_ok = false;
    if (!read_mark(value, key, d, world, world_ok))
      return false;
    double pose[PoseValues];
    pose_of(d, Convention{}, pose);
    MapMark m;
    m.key = key;
    m.label = label;
    m.which = which;
    for (unsigned i = 0; i < 3; ++i)
      m.place[i] = pose[pose_right + i];
    m.has_look = true;
    m.yaw = pose[pose_yaw];
    m.pitch = pose[pose_pitch];
    if (!std::isfinite(m.place[0]) || !std::isfinite(m.place[1]) || !std::isfinite(m.place[2]) || !std::isfinite(m.yaw))
      return false;
    marks.push_back(m);
    return true;
  };
  add_mark(L"start", L"起點", mark_start);
  add_mark(L"end", L"終點", mark_end);
  {
    double place[3]{};
    std::wstring said;
    const unsigned kind = target_place(value, place, said);
    if (kind == target_place_numbers || kind == target_place_mark) {
      MapMark m;
      m.key = L"target";
      m.label = L"目標點";
      m.which = mark_target;
      std::copy(place, place + 3, m.place);
      marks.push_back(m);
    }
  }
  for (unsigned n = 1; n <= MaximumKeys; ++n)
    if (!add_mark(curve_key(n), curve_key(n), mark_key))
      break;
  return marks;
}
// The path [motion] says, as a take would move along it: read_take and
// plan_take, then sample_pose at `samples` + 1 even steps of its progress.
// Not `ok` when a take would refuse it (`why` says why, in the take's words).
// A fixed path (定點錄影) has every pose its start's: the map draws the point
// and the view it holds, not a line, and says how long it is held.
struct PathPreview {
  bool ok = false;
  std::uint32_t kind = path_line;
  std::uint32_t choice = path_choice_mount;
  std::vector<std::array<double, PoseValues>> poses;
  std::wstring why;
  double seconds = 0;       // [motion] seconds
  std::uint32_t pictures = 0;  // the take's, lead and tail with them
};
inline const wchar_t* path_words(std::uint32_t choice) noexcept {
  return choice == path_choice_orbit   ? L"繞圈（orbit）"
         : choice == path_choice_curve ? L"曲線（curve）"
         : choice == path_choice_marks ? L"直線：起點→終點（marks）"
         : choice == path_choice_fixed ? L"定點（fixed）"
                                       : L"直線：從 Cam 鏡頭（mount）";
}
// Whether the path [motion] says uses a mark: a fixed path only its start
// (an end, a target or curve keys left in the ini are drawn faint, as not
// this take's). Every other path: all of them, drawn as they are.
inline bool mark_in_path(std::uint32_t choice, unsigned which) noexcept {
  return choice != path_choice_fixed || which == mark_start;
}
// A fixed path's label on the map: 定點 10 秒.
inline std::wstring fixed_words(const PathPreview& p) {
  wchar_t text[64];
  std::swprintf(text, 64, L"定點 %g 秒", p.seconds);
  return text;
}
template <typename Value>
PathPreview path_preview(const Value& value, const std::array<double, 6>* mounts, unsigned feeds, unsigned selected, unsigned samples = 120) {
  PathPreview preview;
  TakeSettings take;
  TakeRead read;
  // The path= chosen, even when no take can be made of it yet (a fixed one
  // without its start: the end and the target are still not its).
  parse_path_choice(value(L"path"), preview.choice);
  if (!read_take(value, mounts, feeds, selected, ReadWords{L"[motion] 讀不懂 ", L""}, take, read, preview.why))
    return preview;
  preview.choice = read.choice;
  preview.seconds = take.seconds;
  Path path;
  if (!plan_take(take, path, preview.why))
    return preview;
  preview.kind = path.kind;
  preview.pictures = path_pictures(path);
  samples = std::max(1u, samples);
  for (unsigned i = 0; i <= samples; ++i) {
    std::array<double, PoseValues> pose{};
    sample_pose(path, static_cast<double>(i) / samples, pose.data());
    preview.poses.push_back(pose);
  }
  preview.ok = true;
  return preview;
}
}  // namespace polaris_cam::motion::overlay
