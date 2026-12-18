// Polaris Cam: other add-ons that take the simulator's camera, for motion control.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// ChasePlane is looked for as its programs, as the Community package MSFS
// loads (p42-util-chaseplane / ChasePlaneModule.wasm), and as an enabled
// exe.xml launch. Closing only CP MSFS Bridge.exe is not enough: the in-sim
// module starts it again. An enabled launch whose <Path> names a program no
// longer on disk (the package was deleted or moved away) starts nothing: it
// is a leftover, like a disabled one.
//
// found() blocks a take or a batch; seen() is any trace, a disabled or
// missing-program exe.xml leftover too. A take keeps what its scans said
// (AddonWatch) and says it as a flag (TakeOutput::chaseplane_blocked), never
// as words to be searched.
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
  bool exe_xml = false;           // an enabled ChasePlane launch (its program there, or a <Path> that cannot be checked)
  bool exe_xml_disabled = false;  // ChasePlane launches present and all those that count Disabled
  bool exe_xml_missing = false;   // an enabled ChasePlane launch whose <Path> program is not on disk: a leftover
  bool seen() const noexcept { return !processes.empty() || community || wasm || exe_xml || exe_xml_disabled || exe_xml_missing; }
  // Community leftover does not block once no process is running and exe.xml
  // has those launches disabled. A process, an enabled launch, or a package
  // with no disabled exe.xml still blocks. A launch whose program is gone
  // blocks nothing by itself, and is not a disabled one either: a package
  // still in Community beside it blocks.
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
    if (exe_xml_missing && !exe_xml)
      add(L"exe.xml 項目的程式已不在");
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
// What kind of drive a root (X:\) is (GetDriveTypeW); tests give their own.
inline unsigned drive_type(const std::wstring& root) {
  return GetDriveTypeW(root.c_str());
}
// The program an exe.xml launch names is not on disk. Only for a path that
// can be checked: a drive letter's (X:\...) on a drive that is not a network
// one, with no %VARIABLE% in it, and Windows says that it, its folder or its
// drive is not there. A program (or a folder by that name) that is there, a
// path that cannot be checked (relative, \\server's, or on a mapped network
// drive: a share that is away would hold every rescan up for seconds) or any
// other error (access denied) is not missing: the launch still counts.
inline bool program_missing_on(const std::wstring& path, unsigned (*type_of)(const std::wstring& root)) {
  const bool drive = path.size() >= 3 && iswalpha(path[0]) && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/');
  if (!drive || path.find(L'%') != std::wstring::npos)
    return false;
  if (type_of(std::wstring{path[0], L':', L'\\'}) == DRIVE_REMOTE)
    return false;
  if (GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES)
    return false;
  switch (GetLastError()) {
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND:
    case ERROR_INVALID_DRIVE:
    case ERROR_NOT_READY:
    case ERROR_BAD_NETPATH:
    case ERROR_BAD_NET_NAME:
      return true;
    default:
      return false;
  }
}
inline bool program_missing(const std::wstring& path) {
  return program_missing_on(path, drive_type);
}
// An element's text as written, the five predefined entities read, trimmed.
inline std::string xml_text(const std::string& raw) {
  static constexpr struct {
    const char* name;
    std::size_t size;
    char value;
  } entities[] = {{"&amp;", 5, '&'}, {"&lt;", 4, '<'}, {"&gt;", 4, '>'}, {"&quot;", 6, '"'}, {"&apos;", 6, '\''}};
  std::string out;
  for (std::size_t i = 0; i < raw.size();) {
    bool read = false;
    if (raw[i] == '&') {
      for (const auto& entity : entities) {
        if (raw.compare(i, entity.size, entity.name) == 0) {
          out += entity.value;
          i += entity.size;
          read = true;
          break;
        }
      }
    }
    if (!read)
      out += raw[i++];
  }
  const auto first = out.find_first_not_of(" \t\r\n");
  if (first == std::string::npos)
    return {};
  return out.substr(first, out.find_last_not_of(" \t\r\n") - first + 1);
}
// UTF-8 to UTF-16; false when the bytes are not UTF-8 (a path in another code
// page is not guessed at).
inline bool utf8_wide(const std::string& text, std::wstring& wide) {
  wide.clear();
  if (text.empty())
    return true;
  const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (n <= 0)
    return false;
  wide.assign(static_cast<std::size_t>(n), L'\0');
  return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), wide.data(), n) == n;
}
// A launch's <Path> names a program that is not on disk (missing). addon is
// the entry as written, lower the same bytes in lower case. No <Path>, an
// empty one, one that is not UTF-8, or one with a character reference
// (&#233; &#x738B;, which xml_text does not read) cannot be checked: not
// missing.
inline bool launch_program_missing(const std::string& addon, const std::string& lower, bool (*missing)(const std::wstring&)) {
  const auto open = lower.find("<path>");
  if (open == std::string::npos)
    return false;
  const auto from = open + 6;
  const auto close = lower.find("</path>", from);
  if (close == std::string::npos)
    return false;
  const std::string raw = addon.substr(from, close - from);
  if (raw.find("&#") != std::string::npos)
    return false;
  std::wstring path;
  if (!utf8_wide(xml_text(raw), path) || path.empty())
    return false;
  return missing(path);
}
// ChasePlane's <Launch.Addon> entries in exe.xml. Each is disabled
// (<Disabled>True</Disabled>), missing (not disabled, and its <Path> program
// is not on disk: it starts nothing), or enabled. A missing one is neither
// enabled nor disabled: all_disabled is over the others, and only when one
// of them is disabled. missing is asked of a <Path>; tests give their own.
struct ExeXmlLaunches {
  bool enabled = false;       // a launch that may start ChasePlane
  bool all_disabled = false;  // disabled launches there, and every one that is not missing is disabled
  bool missing = false;       // a launch not disabled whose program is not on disk
};
inline ExeXmlLaunches exe_xml_chaseplane(const std::string& text, bool (*missing)(const std::wstring&) = program_missing) {
  ExeXmlLaunches out;
  std::string lower = text;
  for (char& c : lower)
    c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
  std::size_t at = 0;
  unsigned seen = 0, off_count = 0, gone_count = 0;
  while ((at = lower.find("chaseplane", at)) != std::string::npos) {
    const auto block = lower.rfind("<launch.addon>", at);
    const auto end = lower.find("</launch.addon>", at);
    // Only a mention inside an entry: one between entries (a comment) is not
    // read with the entry before it.
    if (block == std::string::npos || end == std::string::npos || end < block || lower.find("</launch.addon>", block) != end) {
      at += 10;
      continue;
    }
    const std::string addon = lower.substr(block, end - block);
    ++seen;
    const auto disabled = addon.find("<disabled>");
    if (disabled != std::string::npos && disabled_token(addon, disabled)) {
      ++off_count;
    } else if (launch_program_missing(text.substr(block, end - block), addon, missing)) {
      ++gone_count;
      out.missing = true;
    } else {
      out.enabled = true;
    }
    at = end + 1;
  }
  out.all_disabled = off_count > 0 && off_count + gone_count == seen && !out.enabled;
  return out;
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
  const ExeXmlLaunches launches = exe_xml_chaseplane(read_file(xml));
  if (launches.enabled)
    hit.exe_xml = true;
  if (launches.all_disabled)
    hit.exe_xml_disabled = true;
  if (launches.missing)
    hit.exe_xml_missing = true;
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
// exe.xml leftover, or one whose program is gone, is seen and never found. Once a scan has found it, a later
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
