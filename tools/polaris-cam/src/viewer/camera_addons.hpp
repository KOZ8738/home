// Polaris Cam: other add-ons that take the simulator's camera, for motion control.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// ChasePlane is looked for as its programs, as the Community package MSFS
// loads (p42-util-chaseplane / ChasePlaneModule.wasm), and as an enabled
// exe.xml launch. Closing only CP MSFS Bridge.exe is not enough: the in-sim
// module starts it again.
//
// found() blocks a take or a batch; seen() is any trace, a disabled exe.xml
// leftover too. A take keeps what its scans said (AddonWatch) and says it as
// a flag (TakeOutput::chaseplane_blocked), never as words to be searched.
#pragma once
#include <windows.h>
#include <shlobj.h>
#include <tlhelp32.h>
#include <cwctype>
#include <string>
#include <vector>

namespace polaris_cam::motion {

inline constexpr wchar_t ChasePlaneHelp[] =
    L"請在 MSFS 上方 ChasePlane 面板停用鏡頭接管，或把 p42-util-chaseplane 暫時移出 Community，"
    L"並在 exe.xml 停用 ChasePlane 項目後重開 MSFS。只關 Bridge 會被模擬器裡的模組叫回來。";

struct CameraAddonHit {
  std::wstring processes;
  bool community = false;
  bool wasm = false;
  bool exe_xml = false;           // an enabled ChasePlane launch
  bool exe_xml_disabled = false;  // ChasePlane launches present and all Disabled
  bool seen() const noexcept { return !processes.empty() || community || wasm || exe_xml || exe_xml_disabled; }
  // Community leftover does not block once no process is running and exe.xml
  // has those launches disabled. A process, an enabled launch, or a package
  // with no disabled exe.xml still blocks.
  bool found() const noexcept {
    if (!processes.empty() || exe_xml)
      return true;
    return (community || wasm) && !exe_xml_disabled;
  }
  std::wstring summary() const {
    if (!seen())
      return {};
    std::wstring out = L"ChasePlane（";
    bool first = true;
    const auto add = [&](const std::wstring& bit) {
      if (bit.empty())
        return;
      if (!first)
        out += L"、";
      out += bit;
      first = false;
    };
    add(processes);
    if (community)
      add(L"Community\\p42-util-chaseplane");
    if (wasm)
      add(L"ChasePlaneModule.wasm");
    if (exe_xml)
      add(L"exe.xml");
    else if (exe_xml_disabled)
      add(L"exe.xml 已停用");
    out += L"）";
    return out;
  }
};

namespace addon_detail {
inline std::wstring lower_copy(std::wstring text) {
  for (wchar_t& c : text)
    c = static_cast<wchar_t>(towlower(c));
  return text;
}
inline bool file_exists(const std::wstring& path) {
  const DWORD attr = GetFileAttributesW(path.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY);
}
inline bool folder_exists(const std::wstring& path) {
  const DWORD attr = GetFileAttributesW(path.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY);
}
inline std::string read_file(const std::wstring& path) {
  const HANDLE file =
      CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return {};
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 0 || size.QuadPart > 8 * 1024 * 1024) {
    CloseHandle(file);
    return {};
  }
  std::string text(static_cast<std::size_t>(size.QuadPart), '\0');
  DWORD read = 0;
  const BOOL ok = text.empty() || ReadFile(file, text.data(), static_cast<DWORD>(text.size()), &read, nullptr);
  CloseHandle(file);
  if (!ok)
    return {};
  text.resize(read);
  return text;
}
inline std::wstring parent_of(const std::wstring& path) {
  const auto slash = path.find_last_of(L"\\/");
  return slash == std::wstring::npos ? std::wstring() : path.substr(0, slash);
}
inline std::wstring packages_from_usercfg(const std::string& text) {
  const auto key = text.find("InstalledPackagesPath");
  if (key == std::string::npos)
    return {};
  const auto quote = text.find('"', key);
  if (quote == std::string::npos)
    return {};
  const auto end = text.find('"', quote + 1);
  if (end == std::string::npos)
    return {};
  const std::string value = text.substr(quote + 1, end - quote - 1);
  if (value.empty())
    return {};
  const int n = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0);
  if (n <= 0)
    return std::wstring(value.begin(), value.end());
  std::wstring wide(static_cast<std::size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), wide.data(), n);
  return wide;
}
inline bool disabled_token(const std::string& addon, std::size_t disabled) {
  const auto value = addon.find_first_not_of(" \t\r\n", disabled + 10);
  if (value == std::string::npos)
    return false;
  return addon.compare(value, 4, "true") == 0 || addon.compare(value, 1, "1") == 0 || addon.compare(value, 3, "yes") == 0;
}
inline void exe_xml_chaseplane(const std::string& text, bool& enabled, bool& all_disabled) {
  enabled = false;
  all_disabled = false;
  std::string lower = text;
  for (char& c : lower)
    c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
  std::size_t at = 0;
  unsigned seen = 0, off_count = 0;
  while ((at = lower.find("chaseplane", at)) != std::string::npos) {
    const auto block = lower.rfind("<launch.addon>", at);
    const auto end = lower.find("</launch.addon>", at);
    if (block == std::string::npos || end == std::string::npos || end < block) {
      at += 10;
      continue;
    }
    const std::string addon = lower.substr(block, end - block);
    ++seen;
    const auto disabled = addon.find("<disabled>");
    if (disabled != std::string::npos && disabled_token(addon, disabled))
      ++off_count;
    else
      enabled = true;
    at = end + 1;
  }
  all_disabled = seen > 0 && off_count == seen && !enabled;
}
inline void consider_community(const std::wstring& packages, CameraAddonHit& hit) {
  if (packages.empty())
    return;
  const std::wstring community = packages + L"\\Community\\p42-util-chaseplane";
  if (folder_exists(community))
    hit.community = true;
  if (file_exists(community + L"\\Modules\\ChasePlaneModule.wasm") ||
      file_exists(community + L"\\Modules\\ChasePlane\\ChasePlaneModule.wasm"))
    hit.wasm = true;
}
inline void consider_exe_xml(const std::wstring& xml, CameraAddonHit& hit) {
  if (xml.empty() || !file_exists(xml))
    return;
  bool enabled = false, all_disabled = false;
  exe_xml_chaseplane(read_file(xml), enabled, all_disabled);
  if (enabled)
    hit.exe_xml = true;
  if (all_disabled)
    hit.exe_xml_disabled = true;
}
inline void consider_usercfg(const std::wstring& usercfg, CameraAddonHit& hit) {
  if (usercfg.empty() || !file_exists(usercfg))
    return;
  consider_community(packages_from_usercfg(read_file(usercfg)), hit);
  consider_exe_xml(parent_of(usercfg) + L"\\exe.xml", hit);
}
}  // namespace addon_detail

// Files only, for tests: a packages folder and an exe.xml, with no process scan.
inline CameraAddonHit scan_addon_files(const std::wstring& packages, const std::wstring& exe_xml) {
  CameraAddonHit hit;
  addon_detail::consider_community(packages, hit);
  addon_detail::consider_exe_xml(exe_xml, hit);
  return hit;
}

// What a take's scans have said about ChasePlane, kept from its start to its
// end. found is what blocks, and only found(): a scan that found it running,
// enabled in exe.xml, or a package with no disabled exe.xml. A disabled
// exe.xml leftover is seen and never found. Once a scan has found it, a later
// scan that sees only leftovers does not take that back, and its words stay.
struct AddonWatch {
  std::wstring summary;  // the words of the scan that found it, else of the last scan
  bool found = false;    // some scan in this take found() ChasePlane: it is what stopped the take
  bool seen = false;     // some scan saw a trace of it (seen()), leftovers included
  void take(const CameraAddonHit& hit) {
    if (hit.found() || !found)
      summary = hit.summary();
    found = found || hit.found();
    seen = seen || hit.seen();
  }
};

namespace addon_detail {
inline std::string json_text(const std::wstring& text) {
  std::string utf8;
  if (!text.empty()) {
    const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (size > 0) {
      utf8.assign(static_cast<std::size_t>(size), '\0');
      WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), utf8.data(), size, nullptr, nullptr);
    }
  }
  std::string out;
  for (const char c : utf8) {
    const auto byte = static_cast<unsigned char>(c);
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (byte < 0x20) {
      static constexpr char hex[] = "0123456789abcdef";
      out += "\\u00";
      out += hex[byte >> 4];
      out += hex[byte & 15];
    } else {
      out += c;
    }
  }
  return out;
}
}  // namespace addon_detail

// failed-*.json's add-on lines: chaseplane is found (it blocked), chaseplane_seen
// is seen (a leftover too), camera_addons the scan's words.
inline std::string addon_json_fields(const AddonWatch& watch) {
  std::string json = "  \"chaseplane\": ";
  json += watch.found ? "true" : "false";
  json += ",\n  \"chaseplane_seen\": ";
  json += watch.seen ? "true" : "false";
  json += ",\n  \"camera_addons\": \"" + addon_detail::json_text(watch.summary) + "\",\n";
  return json;
}

// The diagnosis's ChasePlane words: only when it was found. A leftover that
// does not block is not said; failed-*.json keeps it.
inline std::wstring addon_diagnosis(const AddonWatch& watch) {
  if (!watch.found)
    return {};
  return L"　ChasePlane：偵測到 " + watch.summary;
}

inline CameraAddonHit scan_camera_addons(const std::wstring& usercfg_hint = {}) {
  CameraAddonHit hit;
  const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot != INVALID_HANDLE_VALUE) {
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
      std::wstring name = entry.szExeFile, lower = addon_detail::lower_copy(name);
      if (lower.find(L"chaseplane") == std::wstring::npos && lower != L"cp msfs bridge.exe")
        continue;
      if (hit.processes.find(name) == std::wstring::npos)
        hit.processes += (hit.processes.empty() ? L"" : L"、") + name;
    }
    CloseHandle(snapshot);
  }
  if (!usercfg_hint.empty()) {
    addon_detail::consider_usercfg(usercfg_hint, hit);
    return hit;
  }
  wchar_t folder[MAX_PATH]{};
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, folder)))
    addon_detail::consider_usercfg(std::wstring(folder) + L"\\Microsoft Flight Simulator 2024\\UserCfg.opt", hit);
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, folder)))
    addon_detail::consider_usercfg(
        std::wstring(folder) + L"\\Packages\\Microsoft.Limitless_8wekyb3d8bbwe\\LocalCache\\UserCfg.opt", hit);
  return hit;
}

}  // namespace polaris_cam::motion
