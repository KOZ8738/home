// Polaris Cam: a batch of motion takes, queued as files beside the motion folder.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The Python scheduler and this window share one directory, <motion>\batch:
//   queue\<job_id>.ini          jobs waiting, processed in filename order
//   running\<job_id>.ini        the job this window has claimed
//   done\<job_id>.ini           the job after it ends, with <job_id>.result.json
//   stop.flag                   do not start another job; leave the rest queued
// A job's [motion] replaces only the keys it names. Everything else stays the
// user's polaris-cam.ini [motion], or the built-in default. Two kinds of key
// go together: a mark and its _world (start, end, target_mark), and a curve's
// keys (key1 .. key16 with their _world), which a job replaces as a whole.
// The take is then read as 運動控制測試 reads one (motion_settings.hpp). This
// file never writes polaris-cam.ini.
#pragma once
#include <windows.h>
#include <wtsapi32.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <vector>
#include "motion_failure.hpp"
#include "motion_settings.hpp"

namespace polaris_cam::motion::batch {
// Pause between two jobs so the simulator can have its camera back. The
// window waits on its timer; it does not sleep the UI thread.
inline constexpr unsigned BatchGapMs = 1000;

// The same keys and defaults as the window's [motion] (motion_settings.hpp):
// one table, so a key 運動控制測試 reads is never missing from a job.
using MotionDefault = MotionKeyDefault;
inline constexpr const auto& MotionDefaults = MotionKeyDefaults;

struct MotionTable {
  std::map<std::wstring, std::wstring> values;
  std::wstring get(const std::wstring& key) const {
    const auto it = values.find(key);
    return it == values.end() ? std::wstring() : it->second;
  }
};

// A key [motion] has a default for, or a curve's key (key1 .. key16, and
// their _world), which has none.
inline bool known_motion_key(const std::wstring& key) {
  for (const auto& entry : MotionDefaults)
    if (key == entry.key)
      return true;
  return curve_key_name(key);
}
// The marks whose place in the world is kept beside them as <mark>_world.
inline constexpr const wchar_t* PairedMarks[]{L"start", L"end", L"target_mark"};
inline MotionTable default_motion() {
  MotionTable table;
  for (const auto& entry : MotionDefaults)
    table.values[entry.key] = entry.value;
  return table;
}
// `over` contributes only keys [motion] already understands. Other names are
// ignored. A mark and its _world are one value: a job that names either one
// does not keep the base's other half (a world place read with another view
// would be compared with this one). A job that names any curve key replaces
// the base's whole curve: key1 .. key16 and their _world are the job's alone,
// so a job of four keys over an ini of six is a curve of four.
inline MotionTable overlay_motion(MotionTable base, const std::map<std::wstring, std::wstring>& over) {
  bool keys = false;
  for (const auto& entry : over)
    keys = keys || curve_key_name(entry.first);
  if (keys)
    for (unsigned n = 1; n <= MaximumKeys; ++n) {
      base.values.erase(curve_key(n));
      base.values.erase(curve_key(n, true));
    }
  for (const wchar_t* mark : PairedMarks) {
    const std::wstring world = std::wstring(mark) + L"_world";
    if (over.count(mark) || over.count(world)) {
      base.values[mark] = L"";
      base.values[world] = L"";
    }
  }
  // A key only the window's ini says (output_dir) is never a job's, however the map was made.
  for (const auto& entry : over)
    if (known_motion_key(entry.first) && !window_only_motion_key(entry.first))
      base.values[entry.first] = entry.second;
  return base;
}

// A job id is one path component, the same rule as the Python scheduler's
// SAFE_ID (cam_analysis/batch.py): an ASCII letter or digit first, then only
// letters, digits, '.', '_' and '-'; no "..", no trailing dot, at most 120
// characters. Anything else (a space, a slash, Chinese text) is refused, so a
// queue entry cannot leave batch\ and both sides name a job the same way.
inline constexpr std::size_t JobIdMax = 120;
inline bool job_id_safe(const std::wstring& id) {
  if (id.empty() || id.size() > JobIdMax)
    return false;
  if (id.find(L"..") != std::wstring::npos || id.back() == L'.')
    return false;
  const auto alnum = [](wchar_t c) { return (c >= L'0' && c <= L'9') || (c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z'); };
  if (!alnum(id.front()))
    return false;
  for (const wchar_t c : id)
    if (!alnum(c) && c != L'.' && c != L'_' && c != L'-')
      return false;
  return true;
}

inline std::wstring utf8_to_wide(const std::string& text) {
  if (text.empty())
    return {};
  const int flags = MB_ERR_INVALID_CHARS;
  int count = MultiByteToWideChar(CP_UTF8, flags, text.data(), static_cast<int>(text.size()), nullptr, 0);
  unsigned mode = flags;
  if (count <= 0) {
    mode = 0;
    count = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (count <= 0)
      return {};
  }
  std::wstring out(static_cast<std::size_t>(count), L'\0');
  MultiByteToWideChar(CP_UTF8, mode, text.data(), static_cast<int>(text.size()), out.data(), count);
  return out;
}
// Strict: false on any byte sequence that is not UTF-8.
inline bool utf8_to_wide_strict(const std::string& text, std::wstring& out) {
  out.clear();
  if (text.empty())
    return true;
  const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (count <= 0)
    return false;
  out.assign(static_cast<std::size_t>(count), L'\0');
  return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), out.data(), count) == count;
}
inline std::string wide_to_utf8(const std::wstring& text) {
  if (text.empty())
    return {};
  int count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  unsigned mode = WC_ERR_INVALID_CHARS;
  if (count <= 0) {
    mode = 0;
    count = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (count <= 0)
      return {};
  }
  std::string out(static_cast<std::size_t>(count), '\0');
  WideCharToMultiByte(CP_UTF8, mode, text.data(), static_cast<int>(text.size()), out.data(), count, nullptr, nullptr);
  return out;
}

inline std::wstring trim_copy(const std::wstring& text) {
  std::size_t begin = 0;
  while (begin < text.size() && (text[begin] == L' ' || text[begin] == L'\t'))
    ++begin;
  std::size_t end = text.size();
  while (end > begin && (text[end - 1] == L' ' || text[end - 1] == L'\t' || text[end - 1] == L'\r'))
    --end;
  return text.substr(begin, end - begin);
}
inline std::wstring ascii_lower(std::wstring text) {
  for (wchar_t& c : text)
    if (c >= L'A' && c <= L'Z')
      c = static_cast<wchar_t>(c - L'A' + L'a');
  return text;
}

struct IniSections {
  std::map<std::wstring, std::wstring> job;
  std::map<std::wstring, std::wstring> motion;
};

// A queue job, as the Python scheduler writes it: UTF-8 (a BOM is allowed),
// a [job] section and key=value lines. Only [job] and [motion] are kept; a
// line that starts with ';' or '#' is a comment; empty values stay empty.
// Anything else is a broken file and is refused, so a job is never recorded
// with the defaults in place of what it could not say: bytes that are not
// UTF-8 (UTF-16, cp950), a NUL, no [job] section, no key=value line at all,
// text before the first section, or a line in [job]/[motion] without '='.
inline bool parse_ini(const std::string& bytes, IniSections& out, std::wstring& error) {
  out = {};
  error.clear();
  if (bytes.size() > 1024 * 1024) {
    error = L"工作檔太大。";
    return false;
  }
  const auto* raw = reinterpret_cast<const unsigned char*>(bytes.data());
  const bool bom = bytes.size() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF;
  std::wstring text;
  if (!utf8_to_wide_strict(bom ? bytes.substr(3) : bytes, text)) {
    error = L"工作檔不是 UTF-8。";
    return false;
  }
  if (text.find(L'\0') != std::wstring::npos) {
    error = L"工作檔不是 UTF-8 文字。";
    return false;
  }
  enum class Section { none, job, motion, other };
  Section section = Section::none;
  bool saw_job = false;
  unsigned pairs = 0;
  std::size_t at = 0;
  unsigned line_no = 0;
  while (at <= text.size()) {
    std::size_t end = text.find(L'\n', at);
    if (end == std::wstring::npos)
      end = text.size();
    ++line_no;
    const std::wstring line = trim_copy(text.substr(at, end - at));
    at = end + 1;
    if (line.empty() || line[0] == L';' || line[0] == L'#')
      continue;
    if (line.front() == L'[') {
      if (line.size() < 2 || line.back() != L']') {
        error = L"工作檔第 " + std::to_wstring(line_no) + L" 行的區段名稱讀不懂。";
        return false;
      }
      const std::wstring name = ascii_lower(trim_copy(line.substr(1, line.size() - 2)));
      section = name == L"job" ? Section::job : name == L"motion" ? Section::motion : Section::other;
      saw_job = saw_job || section == Section::job;
      continue;
    }
    if (section == Section::other)
      continue;
    const auto eq = line.find(L'=');
    if (section == Section::none || eq == std::wstring::npos) {
      error = L"工作檔第 " + std::to_wstring(line_no) + L" 行讀不懂（不是 key=value）。";
      return false;
    }
    const std::wstring key = ascii_lower(trim_copy(line.substr(0, eq)));
    const std::wstring value = trim_copy(line.substr(eq + 1));
    if (key.empty()) {
      error = L"工作檔第 " + std::to_wstring(line_no) + L" 行沒有 key。";
      return false;
    }
    ++pairs;
    if (section == Section::job)
      out.job[key] = value;
    else
      out.motion[key] = value;
  }
  if (!saw_job) {
    out = {};
    error = L"工作檔沒有 [job] 區段。";
    return false;
  }
  if (!pairs) {
    out = {};
    error = L"工作檔沒有任何 key=value。";
    return false;
  }
  return true;
}

inline bool read_file(const std::wstring& path, std::string& bytes, std::wstring& error) {
  bytes.clear();
  error.clear();
  const HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                                  OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    error = L"檔案讀不了。";
    return false;
  }
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 0 || size.QuadPart > 1024 * 1024) {
    CloseHandle(file);
    error = size.QuadPart > 1024 * 1024 ? L"檔案太大。" : L"檔案讀不了。";
    return false;
  }
  bytes.resize(static_cast<std::size_t>(size.QuadPart));
  std::size_t got = 0;
  bool ok = true;
  while (ok && got < bytes.size()) {
    const std::size_t left = bytes.size() - got;
    const DWORD want = static_cast<DWORD>(left > (1u << 20) ? (1u << 20) : left);
    DWORD chunk = 0;
    ok = ReadFile(file, bytes.data() + got, want, &chunk, nullptr) != FALSE;
    if (!ok)
      break;
    if (chunk == 0)
      break;
    got += chunk;
  }
  CloseHandle(file);
  if (!ok) {
    bytes.clear();
    error = L"檔案讀不了。";
    return false;
  }
  bytes.resize(got);
  return true;
}

// Reads [motion] and fills every missing key from MotionDefaults. Missing file:
// defaults. polaris-cam.ini is the window's own file, written by
// WritePrivateProfileStringW: ANSI (the system code page, e.g. cp950 for a
// Chinese usercfg= path) or UTF-16 with a BOM. So it is read the way it was
// written, key by key through GetPrivateProfileStringW, which only reads: the
// file is never created or rewritten here.
inline bool load_base_motion(const std::wstring& ini_path, MotionTable& out, std::wstring& error) {
  out = default_motion();
  error.clear();
  const DWORD attr = GetFileAttributesW(ini_path.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES)
    return true;
  if (attr & FILE_ATTRIBUTE_DIRECTORY) {
    error = L"設定檔的路徑是資料夾。";
    return false;
  }
  // A value no ini line can hold: the key is not there.
  static const wchar_t Missing[] = L"\x01polaris-missing\x01";
  std::wstring buffer(32768, L'\0');
  const auto read = [&](const std::wstring& key) {
    const DWORD got =
        GetPrivateProfileStringW(L"motion", key.c_str(), Missing, buffer.data(), static_cast<DWORD>(buffer.size()), ini_path.c_str());
    const std::wstring value(buffer.data(), got);
    if (value != Missing)
      out.values[key] = value;
  };
  for (const auto& entry : MotionDefaults)
    read(entry.key);
  // A curve's keys, as 加一個曲線關鍵點 wrote them; none has a default.
  for (unsigned n = 1; n <= MaximumKeys; ++n) {
    read(curve_key(n));
    read(curve_key(n, true));
  }
  return true;
}

struct Job {
  std::wstring id;
  std::wstring batch_id;
  std::wstring label;
  int attempt = 1;
  bool skip_confirm_dialog = false;
  std::map<std::wstring, std::wstring> motion;
};

inline bool job_from_sections(const IniSections& ini, Job& job, std::wstring& error) {
  job = {};
  error.clear();
  const auto value = [&](const wchar_t* key) -> const std::wstring* {
    const auto it = ini.job.find(key);
    return it == ini.job.end() ? nullptr : &it->second;
  };
  if (const auto* id = value(L"id"))
    job.id = *id;
  if (const auto* batch = value(L"batch_id"))
    job.batch_id = *batch;
  if (const auto* label = value(L"label"))
    job.label = *label;
  if (const auto* attempt = value(L"attempt")) {
    if (attempt->empty()) {
      error = L"[job] attempt 是空的。";
      return false;
    }
    wchar_t* end = nullptr;
    const long parsed = std::wcstol(attempt->c_str(), &end, 10);
    if (end == attempt->c_str() || *end != 0 || parsed < 0 || parsed > 1000000) {
      error = L"[job] attempt 讀不懂。";
      return false;
    }
    job.attempt = static_cast<int>(parsed);
  }
  if (const auto* skip = value(L"skip_confirm_dialog"))
    job.skip_confirm_dialog = *skip == L"1";
  for (const auto& entry : ini.motion)
    if (known_motion_key(entry.first) && !window_only_motion_key(entry.first))
      job.motion[entry.first] = entry.second;
  return true;
}
inline bool load_job_file(const std::wstring& path, Job& job, std::wstring& error) {
  std::string bytes;
  if (!read_file(path, bytes, error))
    return false;
  IniSections ini;
  if (!parse_ini(bytes, ini, error))
    return false;
  return job_from_sections(ini, job, error);
}

// A job's take: its [motion] over the base's (overlay_motion), read as
// 運動控制測試 reads polaris-cam.ini (read_take): the same numbers, the same
// path= words, an orbit's and a curve's keys, and the marks each needs. The
// table is all it reads; no file is read or written.
inline bool read_job_take(const MotionTable& table, const std::array<double, 6>* mounts, unsigned feeds, unsigned selected,
                          TakeSettings& take, TakeRead& read, std::wstring& why) {
  const ReadWords words{L"[motion]（工作檔加上 polaris-cam.ini）有一項讀不懂：\n", L""};
  return read_take([&](const wchar_t* key) { return table.get(key); }, mounts, feeds, selected, words, take, read, why);
}

struct BatchDirs {
  std::wstring root;
  std::wstring queue;
  std::wstring running;
  std::wstring done;
  std::wstring stop_flag;
};
inline BatchDirs batch_dirs(const std::wstring& motion_folder) {
  BatchDirs dirs;
  dirs.root = motion_folder + L"\\batch";
  dirs.queue = dirs.root + L"\\queue";
  dirs.running = dirs.root + L"\\running";
  dirs.done = dirs.root + L"\\done";
  dirs.stop_flag = dirs.root + L"\\stop.flag";
  return dirs;
}
inline bool ensure_directory(const std::wstring& path) {
  if (path.empty())
    return false;
  std::size_t at = 0;
  while ((at = path.find_first_of(L"\\/", at + 1)) != std::wstring::npos) {
    if (at <= 2)
      continue;
    CreateDirectoryW(path.substr(0, at).c_str(), nullptr);
  }
  CreateDirectoryW(path.c_str(), nullptr);
  const DWORD attr = GetFileAttributesW(path.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY);
}
inline bool ensure_dirs(const BatchDirs& dirs) {
  return ensure_directory(dirs.queue) && ensure_directory(dirs.running) && ensure_directory(dirs.done);
}
inline bool stop_requested(const BatchDirs& dirs) {
  const DWORD attr = GetFileAttributesW(dirs.stop_flag.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

struct QueueItem {
  std::wstring id;
  std::wstring name;
  std::wstring path;
};
inline bool queue_ini_name(const std::wstring& name, std::wstring& stem) {
  if (name.empty() || name == L"." || name == L"..")
    return false;
  if (name.size() >= 4 && _wcsicmp(name.c_str() + (name.size() - 4), L".tmp") == 0)
    return false;
  if (name.size() < 5 || _wcsicmp(name.c_str() + (name.size() - 4), L".ini") != 0)
    return false;
  stem = name.substr(0, name.size() - 4);
  return job_id_safe(stem);
}
// Filenames, lexicographical. Not an .ini, a .tmp, or an unsafe id: skipped.
inline std::vector<QueueItem> scan_queue(const std::wstring& queue_dir) {
  std::vector<QueueItem> items;
  WIN32_FIND_DATAW found{};
  const HANDLE handle = FindFirstFileW((queue_dir + L"\\*").c_str(), &found);
  if (handle == INVALID_HANDLE_VALUE)
    return items;
  do {
    if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
      continue;
    const std::wstring name = found.cFileName;
    std::wstring stem;
    if (!queue_ini_name(name, stem))
      continue;
    QueueItem item;
    item.id = stem;
    item.name = name;
    item.path = queue_dir + L"\\" + name;
    items.push_back(std::move(item));
  } while (FindNextFileW(handle, &found));
  FindClose(handle);
  std::sort(items.begin(), items.end(), [](const QueueItem& a, const QueueItem& b) { return a.name < b.name; });
  return items;
}

// A rename, tried again while the file is held open for a moment (Python
// reading it, an antivirus scan, the indexer): access denied, a sharing or a
// lock violation. Any other error, or the last try, is the answer.
inline constexpr unsigned MoveTries = 8;
inline constexpr unsigned MoveRetryMs = 60;
inline bool move_replace(const std::wstring& from, const std::wstring& to, DWORD* last_error = nullptr) {
  DWORD code = 0;
  for (unsigned attempt = 0; attempt < MoveTries; ++attempt) {
    if (MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      if (last_error)
        *last_error = 0;
      return true;
    }
    code = GetLastError();
    if (code != ERROR_ACCESS_DENIED && code != ERROR_SHARING_VIOLATION && code != ERROR_LOCK_VIOLATION)
      break;
    if (attempt + 1 < MoveTries)
      Sleep(MoveRetryMs);
  }
  if (last_error)
    *last_error = code;
  return false;
}
inline bool claim_job(const BatchDirs& dirs, const std::wstring& job_id, std::wstring& error) {
  error.clear();
  if (!job_id_safe(job_id)) {
    error = L"job id 不能用在路徑上。";
    return false;
  }
  if (!ensure_directory(dirs.running)) {
    error = L"running 資料夾建不起來。";
    return false;
  }
  if (!move_replace(dirs.queue + L"\\" + job_id + L".ini", dirs.running + L"\\" + job_id + L".ini")) {
    error = L"工作檔搬不到 running。";
    return false;
  }
  return true;
}
// False with error "stop.flag" leaves the ini in queue. The window checks this
// before every job, including the first.
inline bool claim_next(const BatchDirs& dirs, const std::wstring& job_id, std::wstring& error) {
  if (stop_requested(dirs)) {
    error = L"stop.flag";
    return false;
  }
  return claim_job(dirs, job_id, error);
}
// A claimed job taken back as it was: running\<id>.ini to queue\<id>.ini.
// Nothing goes to done\, so for Python it never ran: no result, no failure
// counted, no retry spent. Used when Windows locks during the take, or MSFS
// keeps its camera at its pause/ESC menu (take_back_after). False, and why,
// when it could not be moved: the window then writes the take's result as
// for any other.
inline bool requeue_job(const BatchDirs& dirs, const std::wstring& job_id, std::wstring& error) {
  error.clear();
  if (!job_id_safe(job_id)) {
    error = L"job id 不能用在路徑上。";
    return false;
  }
  if (!ensure_directory(dirs.queue)) {
    error = L"queue 資料夾建不起來。";
    return false;
  }
  DWORD code = 0;
  if (!move_replace(dirs.running + L"\\" + job_id + L".ini", dirs.queue + L"\\" + job_id + L".ini", &code)) {
    error = code == ERROR_FILE_NOT_FOUND ? L"running 裡已經沒有這個工作檔。" : L"工作檔搬不回 queue。";
    return false;
  }
  return true;
}

struct JobResult {
  int schema = 1;
  std::wstring job_id;
  std::wstring batch_id;
  std::wstring label;
  int attempt = 1;
  bool ok = false;
  bool cancelled = false;
  FailureKind failure_kind = FailureKind::none;  // "failure_kind": null when ok, else its name
  std::wstring started_at;
  std::wstring finished_at;
  std::wstring take_stem;
  std::wstring take_json;
  std::wstring failed_json;
  std::wstring summary;
};

inline void append_json_string(std::string& out, const std::wstring& value) {
  const std::string utf8 = wide_to_utf8(value);
  out.push_back('"');
  for (unsigned char c : utf8) {
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          char hex[8];
          std::snprintf(hex, sizeof(hex), "\\u%04x", c);
          out += hex;
        } else {
          out.push_back(static_cast<char>(c));
        }
        break;
    }
  }
  out.push_back('"');
}
inline void append_string_or_null(std::string& out, const std::wstring& value) {
  if (value.empty())
    out += "null";
  else
    append_json_string(out, value);
}
inline std::string result_json(const JobResult& result) {
  std::string out = "{\n  \"schema\": ";
  out += std::to_string(result.schema);
  out += ",\n  \"job_id\": ";
  append_json_string(out, result.job_id);
  out += ",\n  \"batch_id\": ";
  append_json_string(out, result.batch_id);
  out += ",\n  \"label\": ";
  append_json_string(out, result.label);
  out += ",\n  \"attempt\": ";
  out += std::to_string(result.attempt);
  out += ",\n  \"ok\": ";
  out += result.ok ? "true" : "false";
  out += ",\n  \"cancelled\": ";
  out += result.cancelled ? "true" : "false";
  out += ",\n  \"failure_kind\": ";
  out += failure_kind_json(result.ok, result.cancelled && result.failure_kind == FailureKind::none ? FailureKind::cancelled : result.failure_kind);
  out += ",\n  \"started_at\": ";
  append_json_string(out, result.started_at);
  out += ",\n  \"finished_at\": ";
  append_json_string(out, result.finished_at);
  out += ",\n  \"take_stem\": ";
  append_string_or_null(out, result.take_stem);
  out += ",\n  \"take_json\": ";
  append_string_or_null(out, result.take_json);
  out += ",\n  \"failed_json\": ";
  append_string_or_null(out, result.failed_json);
  out += ",\n  \"summary\": ";
  append_json_string(out, result.summary);
  out += "\n}\n";
  return out;
}

// <path>.<pid>-<n>.tmp: two writers (this window and a second one, or a
// retry) never share a temporary file. Its name does not end in .result.json
// or .ini, so neither side reads it as a result or a job.
inline std::wstring temporary_name(const std::wstring& path) {
  static std::atomic<unsigned> counter{0};
  const unsigned n = ++counter;
  wchar_t tail[64];
  std::swprintf(tail, 64, L".%lu-%u-%llx.tmp", static_cast<unsigned long>(GetCurrentProcessId()), n,
                static_cast<unsigned long long>(GetTickCount64() & 0xFFFFFF));
  return path + tail;
}
inline bool write_atomic(const std::wstring& path, const std::string& bytes, std::wstring& error) {
  const std::wstring temporary = temporary_name(path);
  const HANDLE file = CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    error = L"結果暫存開不了。";
    return false;
  }
  std::size_t left = bytes.size();
  const char* at = bytes.data();
  bool ok = true;
  while (ok && left) {
    const DWORD want = static_cast<DWORD>(left > (1u << 20) ? (1u << 20) : left);
    DWORD written = 0;
    ok = WriteFile(file, at, want, &written, nullptr) && written == want;
    at += written;
    left -= written;
  }
  if (ok)
    ok = FlushFileBuffers(file) != FALSE;
  CloseHandle(file);
  if (!ok || !move_replace(temporary, path)) {
    DeleteFileW(temporary.c_str());
    error = L"結果檔寫不進去。";
    return false;
  }
  return true;
}

// Moves running\<id>.ini to done\ first, then writes done\<id>.result.json
// through a .tmp rename: once Python sees the result, running\ is already
// clean. The result's empty path strings become JSON null. A running\ ini
// that is not there (nothing to move) is not an error. When the move fails,
// the result is still written so that Python is not left waiting, and the
// answer is false: the window stops the batch. A result that cannot be
// written after WriteTries tries is false too.
inline constexpr unsigned WriteTries = 3;
inline bool complete_job(const BatchDirs& dirs, const std::wstring& job_id, const JobResult& result, std::wstring& error) {
  error.clear();
  if (!job_id_safe(job_id)) {
    error = L"job id 不能用在路徑上。";
    return false;
  }
  if (!ensure_directory(dirs.done)) {
    error = L"done 資料夾建不起來。";
    return false;
  }
  const std::wstring running_ini = dirs.running + L"\\" + job_id + L".ini";
  bool moved = true;
  if (GetFileAttributesW(running_ini.c_str()) != INVALID_FILE_ATTRIBUTES) {
    DWORD code = 0;
    moved = move_replace(running_ini, dirs.done + L"\\" + job_id + L".ini", &code);
    if (!moved && code == ERROR_FILE_NOT_FOUND)
      moved = true;
  }
  const std::string json = result_json(result);
  bool written = false;
  std::wstring write_error;
  for (unsigned attempt = 0; attempt < WriteTries && !written; ++attempt) {
    if (attempt)
      Sleep(MoveRetryMs * 2);
    written = write_atomic(dirs.done + L"\\" + job_id + L".result.json", json, write_error);
  }
  if (!written) {
    error = moved ? write_error : L"工作檔搬不到 done，結果檔也寫不進去。";
    return false;
  }
  if (!moved) {
    error = L"工作檔搬不到 done（結果檔已寫）。";
    return false;
  }
  return true;
}

// The next job of the queue as it is now: the first .ini, by filename, that
// this run has not taken yet. Jobs Python adds while a batch runs (a retake)
// are found here on the next pass. `remaining`, when asked: how many such
// files there are, this one included.
inline bool next_queue_item(const std::wstring& queue_dir, const std::set<std::wstring>& seen, QueueItem& out,
                            std::size_t* remaining = nullptr) {
  std::size_t count = 0;
  bool found = false;
  for (auto& item : scan_queue(queue_dir)) {
    if (seen.count(item.id))
      continue;
    ++count;
    if (!found) {
      out = std::move(item);
      found = true;
    }
  }
  if (remaining)
    *remaining = count;
  return found;
}

// Jobs left in running\ by a window that closed without finishing them (a
// crash, a kill, a power cut). Each is ended as Python would expect: the ini
// goes to done\ first, then a result ok false, cancelled true, unless a result
// is already there (it is kept). What was found, and what could not be moved.
struct Recovered {
  std::vector<std::wstring> ids;
  std::vector<std::wstring> failed;
};
inline Recovered recover_running(const BatchDirs& dirs, const std::wstring& now) {
  Recovered out;
  for (const auto& item : scan_queue(dirs.running)) {
    JobResult result;
    result.job_id = item.id;
    IniSections ini;
    std::string bytes;
    std::wstring ignored;
    Job job;
    if (read_file(item.path, bytes, ignored) && parse_ini(bytes, ini, ignored) && job_from_sections(ini, job, ignored)) {
      result.batch_id = job.batch_id;
      result.label = job.label;
      result.attempt = job.attempt;
    }
    result.ok = false;
    result.cancelled = true;
    result.failure_kind = FailureKind::cancelled;
    result.started_at = now;
    result.finished_at = now;
    result.summary = L"上次執行沒有正常結束（視窗關閉或當機），這一段沒有錄完；下次開始批次時收尾。";
    std::wstring error;
    if (GetFileAttributesW((dirs.done + L"\\" + item.id + L".result.json").c_str()) != INVALID_FILE_ATTRIBUTES) {
      if (!ensure_directory(dirs.done) || !move_replace(item.path, dirs.done + L"\\" + item.name))
        out.failed.push_back(item.id);
      else
        out.ids.push_back(item.id);
      continue;
    }
    if (complete_job(dirs, item.id, result, error))
      out.ids.push_back(item.id);
    else
      out.failed.push_back(item.id);
  }
  return out;
}

// Local time with a numeric offset, e.g. 2026-12-17T07:20:01+08:00.
inline std::wstring iso8601_of(const SYSTEMTIME& local) {
  TIME_ZONE_INFORMATION zone{};
  const DWORD kind = GetTimeZoneInformation(&zone);
  LONG bias = zone.Bias;
  if (kind == TIME_ZONE_ID_DAYLIGHT)
    bias += zone.DaylightBias;
  else if (kind == TIME_ZONE_ID_STANDARD)
    bias += zone.StandardBias;
  const LONG minutes = -bias;
  const wchar_t sign = minutes >= 0 ? L'+' : L'-';
  const LONG absolute = minutes >= 0 ? minutes : -minutes;
  wchar_t text[40];
  std::swprintf(text, 40, L"%04u-%02u-%02uT%02u:%02u:%02u%c%02ld:%02ld", local.wYear, local.wMonth, local.wDay, local.wHour, local.wMinute,
                local.wSecond, sign, absolute / 60, absolute % 60);
  return text;
}
inline std::wstring local_iso8601() {
  SYSTEMTIME local{};
  GetLocalTime(&local);
  return iso8601_of(local);
}

// After a job's take: what its result says of the next job. ChasePlane counts
// only when the take says it found it (TakeOutput::chaseplane_blocked, from
// found()); the take's words are never searched for the name, so a disabled
// exe.xml leftover, or a failure that names ChasePlane only as an example,
// lets the next job run. Of the other failures, those the next job would meet
// too are named: another add-on holding the camera, the game window minimised
// or hidden, the disk low, Windows locked, Frame Generation. The rest (a menu,
// the simulator closing the connection, an encoder) are go_on: the next job
// is a new try, and the scheduler sees each failure_kind. What the batch then
// does (go on, wait, end or halt) is after_job's.
enum class BatchStop {
  go_on,
  not_stored,
  closing,
  cancelled,
  chaseplane,
  addon,
  window_minimized,
  disk_low,
  session_locked,
  frame_generation,
  breaker,          // BreakerLimit failures in a row (after_job)
  waited_too_long,  // MSFS not back within MsfsWaitLimitMs
};
inline BatchStop batch_stop_after_take(bool stored, bool closing, bool cancelled, bool ok, bool chaseplane_blocked,
                                       FailureKind kind = FailureKind::none) noexcept {
  if (!stored)
    return BatchStop::not_stored;
  if (closing)
    return BatchStop::closing;
  if (cancelled)
    return BatchStop::cancelled;
  if (ok)
    return BatchStop::go_on;
  if (chaseplane_blocked)
    return BatchStop::chaseplane;
  switch (kind) {
    case FailureKind::addon_blocked:
      return BatchStop::addon;
    case FailureKind::window_minimized:
      return BatchStop::window_minimized;
    case FailureKind::disk_low:
      return BatchStop::disk_low;
    case FailureKind::session_locked:
      return BatchStop::session_locked;
    case FailureKind::frame_generation:
      return BatchStop::frame_generation;
    default:
      return BatchStop::go_on;
  }
}
// What the batch's summary says when it stops so (not_stored says its own why).
inline const wchar_t* batch_stop_words(BatchStop stop) noexcept {
  switch (stop) {
    case BatchStop::go_on:
    case BatchStop::not_stored:
      return L"";
    case BatchStop::closing:
      return L"視窗關閉，批次已取消。";
    case BatchStop::cancelled:
      return L"已取消。";
    case BatchStop::chaseplane:
      return L"偵測到 ChasePlane，批次已停止。";
    case BatchStop::addon:
      return L"另一個外掛拿著 MSFS 的鏡頭，批次已停止。";
    case BatchStop::window_minimized:
      return L"MSFS 的視窗被最小化或隱藏了，批次已停止，沒有再送鏡頭指令。還原視窗後再開始批次。";
    case BatchStop::disk_low:
      return L"輸出磁碟空間不足，批次已停止（已寫入 batch\\stop.flag）。";
    case BatchStop::session_locked:
      return L"Windows 已鎖定，批次已停止。解鎖後再開始批次。";
    case BatchStop::frame_generation:
      return L"畫格生成（Frame Generation）還開著，批次已停止。";
    case BatchStop::breaker:
      return L"連續 3 段失敗，批次已熔斷停止（已寫入 batch\\stop.flag）。";
    case BatchStop::waited_too_long:
      return L"等 MSFS 連線超過 2 小時，批次已停止；佇列裡沒開錄的工作原封不動。";
  }
  return L"";
}

// --- guards before a job ------------------------------------------------------------
// The output disk: below this much free, a job is not started and the batch
// stops with stop.flag written. A take of a minute at 1080p is a few hundred
// MB; the margin is for the rest of the queue and for Windows itself.
inline constexpr std::uint64_t MinimumFreeDiskBytes = 15ULL * 1024 * 1024 * 1024;
inline bool disk_low(std::uint64_t free_bytes, std::uint64_t minimum = MinimumFreeDiskBytes) noexcept {
  return free_bytes < minimum;
}
// Free bytes for this user on the disk of `folder`, or of its nearest parent
// that exists (the motion folder may not have been made yet). False when no
// part of the path exists or Windows cannot say.
inline bool free_disk_bytes(const std::wstring& folder, std::uint64_t& out_bytes) {
  out_bytes = 0;
  std::wstring at = folder;
  for (unsigned guard = 0; guard < 128 && !at.empty(); ++guard) {
    while (at.size() > 3 && (at.back() == L'\\' || at.back() == L'/'))
      at.pop_back();
    if (at.size() == 2 && at[1] == L':')
      at += L'\\';
    const DWORD attr = GetFileAttributesW(at.c_str());
    if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) {
      std::wstring directory = at;
      if (directory.back() != L'\\' && directory.back() != L'/')
        directory += L'\\';
      ULARGE_INTEGER available{};
      if (!GetDiskFreeSpaceExW(directory.c_str(), &available, nullptr, nullptr))
        return false;
      out_bytes = available.QuadPart;
      return true;
    }
    const auto slash = at.find_last_of(L"\\/");
    if (at.size() <= 3 || slash == std::wstring::npos || slash == 0)
      return false;
    at.erase(slash);
  }
  return false;
}
inline std::wstring disk_low_words(std::uint64_t free_bytes, const std::wstring& folder, std::uint64_t minimum = MinimumFreeDiskBytes) {
  wchar_t text[160];
  std::swprintf(text, 160, L"輸出磁碟只剩 %.1f GB 可用，低於 %.0f GB，這一段沒有開錄。", static_cast<double>(free_bytes) / (1024.0 * 1024 * 1024),
                static_cast<double>(minimum) / (1024.0 * 1024 * 1024));
  return std::wstring(text) + L"\n資料夾：" + folder + L"\n清出空間（或在 [motion] output_dir 換到別顆磁碟）後，刪掉 batch\\stop.flag 再開始批次。";
}
// batch\stop.flag, as the Python side writes it ("stop"), with why on the next line.
inline bool write_stop_flag(const BatchDirs& dirs, const char* reason, std::wstring& error) {
  return write_atomic(dirs.stop_flag, std::string("stop\r\n") + reason + "\r\n", error);
}
// An unattended start that stop.flag refuses says so once for each stop.flag
// (a scheduler may try every few minutes): batch\stop.flag.alerted holds the
// last write time of the stop.flag it was said for. A stop.flag written again
// (another halt, after someone deleted the last) is said again. Only this
// window reads or writes the marker; Python may ignore it.
inline std::wstring stop_flag_alerted_path(const BatchDirs& dirs) {
  return dirs.root + L"\\stop.flag.alerted";
}
inline bool stop_flag_alert_due(const BatchDirs& dirs) {
  WIN32_FILE_ATTRIBUTE_DATA data{};
  if (!GetFileAttributesExW(dirs.stop_flag.c_str(), GetFileExInfoStandard, &data))
    return true;  // its time cannot be read: said
  char stamp[24]{};
  std::snprintf(stamp, sizeof stamp, "%08lx%08lx", static_cast<unsigned long>(data.ftLastWriteTime.dwHighDateTime),
                static_cast<unsigned long>(data.ftLastWriteTime.dwLowDateTime));
  const std::wstring marker = stop_flag_alerted_path(dirs);
  std::string said;
  std::wstring error;
  if (read_file(marker, said, error) && said == stamp)
    return false;
  write_atomic(marker, stamp, error);  // not written: said again the next time, nothing worse
  return true;
}

// --- the window's heartbeat: batch\viewer.heartbeat.json -----------------------------
// Written when the batch changes state and every HeartbeatMs while it runs,
// idle when it ends or the window closes, so a scheduler can tell a window
// that is working from one that is gone (pid) or stuck (updated_at).
inline constexpr unsigned HeartbeatMs = 2000;
// Between two jobs a batch can also be: in standby (a Watch run with an empty
// queue), waiting for MSFS, paused while its window is minimised, Windows is
// locked or MSFS stays at its pause/ESC menu; and, once it has stopped itself
// (stop.flag written), halted. dialog (0.3.14f1): no batch runs, but a message
// box of the window's own is open (boxed_state), so start.flag waits for it.
enum class ViewerState {
  idle,
  starting,
  recording,
  cooldown,
  stopping,
  standby,
  waiting_msfs,
  paused_minimized,
  paused_locked,
  halted,
  paused_menu,
  dialog,
};
inline const char* viewer_state_name(ViewerState state) noexcept {
  switch (state) {
    case ViewerState::idle:
      return "idle";
    case ViewerState::starting:
      return "starting";
    case ViewerState::recording:
      return "recording";
    case ViewerState::cooldown:
      return "cooldown";
    case ViewerState::stopping:
      return "stopping";
    case ViewerState::standby:
      return "standby";
    case ViewerState::waiting_msfs:
      return "waiting_msfs";
    case ViewerState::paused_minimized:
      return "paused_minimized";
    case ViewerState::paused_locked:
      return "paused_locked";
    case ViewerState::halted:
      return "halted";
    case ViewerState::paused_menu:
      return "paused_menu";
    case ViewerState::dialog:
      return "dialog";
  }
  return "idle";
}
struct ViewerHeartbeat {
  int schema = 1;
  unsigned long pid = 0;
  ViewerState state = ViewerState::idle;
  std::wstring active_job_id;                    // empty: null
  std::wstring batch_id;                         // empty: null
  FailureKind failure_kind = FailureKind::none;  // the last job's, or why the batch stopped; none: null
  std::wstring updated_at;                       // local_iso8601
};
inline std::string heartbeat_json(const ViewerHeartbeat& beat) {
  std::string out = "{\n  \"schema\": ";
  out += std::to_string(beat.schema);
  out += ",\n  \"pid\": ";
  out += std::to_string(beat.pid);
  out += ",\n  \"state\": \"";
  out += viewer_state_name(beat.state);
  out += "\",\n  \"active_job_id\": ";
  append_string_or_null(out, beat.active_job_id);
  out += ",\n  \"batch_id\": ";
  append_string_or_null(out, beat.batch_id);
  out += ",\n  \"failure_kind\": ";
  out += failure_kind_json(beat.failure_kind == FailureKind::none, beat.failure_kind);
  out += ",\n  \"updated_at\": ";
  append_json_string(out, beat.updated_at);
  out += "\n}\n";
  return out;
}
inline std::wstring heartbeat_path(const BatchDirs& dirs) {
  return dirs.root + L"\\viewer.heartbeat.json";
}
// Through a .tmp of its own (write_atomic). batch\ is not made here: a window
// that never ran a batch does not make one to say it is idle.
inline bool write_heartbeat(const BatchDirs& dirs, const ViewerHeartbeat& beat, std::wstring& error) {
  const DWORD attr = dirs.root.empty() ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(dirs.root.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
    error = L"batch 資料夾不在。";
    return false;
  }
  return write_atomic(heartbeat_path(dirs), heartbeat_json(beat), error);
}

// --- 0.3.14f1: the window's own message boxes ----------------------------------------------
// A message box (MessageBoxW: a question, a warning, a refusal) holds the
// window's thread in its own loop until it is answered. The timer still runs
// tick() there, so a batch that runs goes on, but nothing starts from outside
// meanwhile (start.flag, --batch / --watch: StartGate), and a heartbeat that
// would say idle says dialog, so that neither MIRAI's 重錄 nor Python's
// automatic retry writes start.flag and says the window starts by itself (on
// 12/19 a batch's summary box held a 重錄's start.flag for 10 s). cooldown
// stays: its batch goes on under the box and takes a queued job by itself.
// Counted, since a box can open while another is up (one from a message
// tick() posted): the heartbeat is said again as the first one opens and as
// the last one closes.
struct ModalBoxes {
  unsigned depth = 0;
  // True for the first box: the heartbeat is said again (dialog).
  bool open() noexcept { return depth++ == 0; }
  // True as the last box closes: the heartbeat is said again, as it is then.
  bool close() noexcept { return depth && --depth == 0; }
  bool any() const noexcept { return depth != 0; }
};
inline ViewerState boxed_state(ViewerState state, bool box_open) noexcept {
  return box_open && state == ViewerState::idle ? ViewerState::dialog : state;
}
// Whether batch\start.flag, or a launch asked for from outside, may start a run now.
struct StartGate {
  bool batch_running = false;    // a batch or Watch runs
  bool take_running = false;     // a take from the menu, or its result not shown yet
  bool marking = false;          // 記下… reads MSFS's camera
  bool summary_pending = false;  // a batch's end not yet shown (posted, MotionBatchDone)
  bool window_disabled = false;  // the main window is disabled (a box over it)
  bool box_open = false;         // a message box of the window's own (ModalBoxes)
  // The last batch's end notice, a window of its own and not modal: open or
  // not, it never holds a start; it is closed as the run begins.
  bool notice_open = false;
};
inline bool start_may_begin(const StartGate& gate) noexcept {
  return !gate.batch_running && !gate.take_running && !gate.marking && !gate.summary_pending && !gate.window_disabled && !gate.box_open;
}

// --- Level 2, round 2: started from outside, waiting, halting, alerts ------------------
// A batch can be started without anyone at the window: polaris-cam.exe --batch
// or --watch (a second start hands it to the window that runs, by
// WM_COPYDATA), or batch\start.flag while the window is idle. Such a batch
// asks nothing and shows no message box; what a person would have been told
// goes to the log and, when it needs someone, to batch\alerts\.
enum class Launch { none, batch, watch };
inline constexpr ULONG_PTR CopyDataBatch = 0x50434231;  // WM_COPYDATA dwData: a single batch
inline constexpr ULONG_PTR CopyDataWatch = 0x50434232;  // WM_COPYDATA dwData: Watch
inline Launch launch_of_copy_data(ULONG_PTR data) noexcept {
  return data == CopyDataBatch ? Launch::batch : data == CopyDataWatch ? Launch::watch : Launch::none;
}
inline ULONG_PTR copy_data_of(Launch launch) noexcept {
  return launch == Launch::watch ? CopyDataWatch : launch == Launch::batch ? CopyDataBatch : 0;
}
inline const wchar_t* launch_name(Launch launch) noexcept {
  return launch == Launch::watch ? L"watch" : launch == Launch::batch ? L"batch" : L"none";
}
// The command line's --batch or --watch (any case); both: Watch, which runs the queue too.
inline Launch launch_of_args(int argc, const wchar_t* const* argv) noexcept {
  Launch launch = Launch::none;
  for (int i = 1; argv && i < argc; ++i) {
    if (!argv[i])
      continue;
    if (_wcsicmp(argv[i], L"--watch") == 0)
      launch = Launch::watch;
    else if (_wcsicmp(argv[i], L"--batch") == 0 && launch == Launch::none)
      launch = Launch::batch;
  }
  return launch;
}

// batch\start.flag: its first line that is not blank, trimmed, in any case.
// "watch" starts Watch; "batch" or nothing a single batch; anything else a
// single batch too (known false: the log says what it was). A UTF-8 BOM is allowed.
struct StartFlag {
  Launch launch = Launch::batch;
  bool known = true;
  std::wstring words;  // the line read, for the log
};
inline StartFlag parse_start_flag(const std::string& bytes) {
  StartFlag flag;
  const auto* raw = reinterpret_cast<const unsigned char*>(bytes.data());
  const bool bom = bytes.size() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF;
  const std::wstring text = utf8_to_wide(bom ? bytes.substr(3) : bytes);
  std::size_t at = 0;
  while (at <= text.size()) {
    std::size_t end = text.find(L'\n', at);
    if (end == std::wstring::npos)
      end = text.size();
    const std::wstring line = trim_copy(text.substr(at, end - at));
    at = end + 1;
    if (line.empty())
      continue;
    flag.words = line.size() > 40 ? line.substr(0, 40) : line;
    const std::wstring word = ascii_lower(line);
    if (word == L"watch")
      flag.launch = Launch::watch;
    else if (word != L"batch")
      flag.known = false;
    break;
  }
  return flag;
}
inline std::wstring start_flag_path(const BatchDirs& dirs) {
  return dirs.root + L"\\start.flag";
}
// Read, then deleted; taken only when the delete worked, so a flag that its
// writer still holds open (held) is looked at again a second later, and two
// windows never both start from one flag. While stop.flag is there start.flag
// is left as it is (blocked): nothing would run, and it starts the batch once
// stop.flag has been deleted. Write it through a .tmp and a rename.
enum class StartFlagLook { none, held, blocked, taken };
inline StartFlagLook take_start_flag(const BatchDirs& dirs, StartFlag& out) {
  out = {};
  const std::wstring path = start_flag_path(dirs);
  const DWORD attr = dirs.root.empty() ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(path.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_DIRECTORY))
    return StartFlagLook::none;
  if (stop_requested(dirs))
    return StartFlagLook::blocked;
  std::string bytes;
  std::wstring error;
  if (!read_file(path, bytes, error) || !DeleteFileW(path.c_str()))
    return StartFlagLook::held;
  out = parse_start_flag(bytes);
  return StartFlagLook::taken;
}

// --- between two jobs: what the next one would wait for ----------------------------
// Before a job is claimed the window looks at Windows' lock, MSFS (the
// bridge's heartbeat) and MSFS's window (read only; it is never restored or
// touched). While one of them is not right the job stays in queue\ and no
// camera is asked for; the batch looks again every WaitPollMs, and goes on
// once it has been right for the settle time. A take that ended because of one
// of them has its result written first (done\, ok false); the batch then waits.
// "MSFS back" at Level 2 is Polaris Cam's bridge loaded in a new MSFS and
// heartbeating (motion_ready); MSFS may still be at its main menu. Whether it
// is in flight is Level 3's gate. A first job that then fails as MSFS's menu
// makes a take fail goes back to queue\ and waits for MSFS's flight view
// (paused_menu, take_back_after); MSFS gone again backs off (MsfsReturn).
enum class BatchWait { none, waiting_msfs, paused_minimized, paused_locked, paused_menu };
inline constexpr unsigned WaitPollMs = 1000;
inline constexpr unsigned MsfsSettleMs = 5000;    // MSFS back: its add-ons and camera time to come up
inline constexpr unsigned WindowSettleMs = 2000;  // the window restored
inline constexpr unsigned UnlockSettleMs = 2000;  // Windows unlocked
inline constexpr std::uint64_t MsfsWaitLimitMs = 2ULL * 60 * 60 * 1000;
inline const char* batch_wait_name(BatchWait wait) noexcept {
  switch (wait) {
    case BatchWait::none:
      return "none";
    case BatchWait::waiting_msfs:
      return "waiting_msfs";
    case BatchWait::paused_minimized:
      return "paused_minimized";
    case BatchWait::paused_locked:
      return "paused_locked";
    case BatchWait::paused_menu:
      return "paused_menu";
  }
  return "none";
}
inline ViewerState viewer_state_of(BatchWait wait) noexcept {
  switch (wait) {
    case BatchWait::waiting_msfs:
      return ViewerState::waiting_msfs;
    case BatchWait::paused_minimized:
      return ViewerState::paused_minimized;
    case BatchWait::paused_locked:
      return ViewerState::paused_locked;
    case BatchWait::paused_menu:
      return ViewerState::paused_menu;
    case BatchWait::none:
      break;
  }
  return ViewerState::starting;
}
inline constexpr unsigned MenuStableMs = 10000;  // paused_menu: the camera kept this long (MenuProbe)
inline unsigned wait_settle_ms(BatchWait wait) noexcept {
  switch (wait) {
    case BatchWait::waiting_msfs:
      return MsfsSettleMs;
    case BatchWait::paused_locked:
      return UnlockSettleMs;
    case BatchWait::paused_menu:
      return MenuStableMs;
    default:
      return WindowSettleMs;
  }
}
// The heartbeat's failure_kind while waiting: why MSFS is waited for (sim_quit
// after a take that saw it quit, else bridge_gone), or the window's, the
// lock's, or MSFS's menu's (game_controlled).
inline FailureKind wait_failure_kind(BatchWait wait, FailureKind reason) noexcept {
  switch (wait) {
    case BatchWait::waiting_msfs:
      return reason == FailureKind::sim_quit ? FailureKind::sim_quit : FailureKind::bridge_gone;
    case BatchWait::paused_minimized:
      return FailureKind::window_minimized;
    case BatchWait::paused_locked:
      return FailureKind::session_locked;
    case BatchWait::paused_menu:
      return FailureKind::game_controlled;
    case BatchWait::none:
      break;
  }
  return FailureKind::none;
}
// A take's failure that the next job would meet too, until it passes.
inline BatchWait wait_after_failure(FailureKind kind) noexcept {
  switch (kind) {
    case FailureKind::sim_quit:
    case FailureKind::bridge_gone:
      return BatchWait::waiting_msfs;
    case FailureKind::window_minimized:
      return BatchWait::paused_minimized;
    case FailureKind::session_locked:
      return BatchWait::paused_locked;
    default:
      return BatchWait::none;
  }
}
// Windows locked already when the window starts (a scheduler's --batch in a
// locked session): WM_WTSSESSION_CHANGE says only what changes later, so the
// window asks WTSQuerySessionInformationW(WTS_CURRENT_SESSION,
// WTSSessionInfoEx) once. Its answer is a WTSINFOEXW of Level 1, whose
// WTSInfoExLevel1.SessionFlags is, in llvm-mingw's wtsapi32.h as in the
// Windows SDK, WTS_SESSIONSTATE_LOCK 0x00000000, WTS_SESSIONSTATE_UNLOCK
// 0x00000001 or WTS_SESSIONSTATE_UNKNOWN 0xffffffff. Windows 7 and Server
// 2008 R2 have LOCK and UNLOCK the wrong way round (a defect Microsoft
// documents), so the window asks only on Windows 8 and later.
static_assert(WTS_SESSIONSTATE_LOCK == 0 && WTS_SESSIONSTATE_UNLOCK == 1, "WTSINFOEX_LEVEL1_W.SessionFlags as documented");
inline bool session_info_locked(const WTSINFOEXW* info, DWORD bytes) noexcept {
  return info && bytes >= sizeof(WTSINFOEXW) && info->Level == 1 && info->Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK;
}
// After a take that saw MSFS quit (sim_quit), MSFS may take seconds to close,
// and its bridge writes its heartbeats and status.pid until the process is
// gone: that bridge is not MSFS back. `pid` is the MSFS that quit; it is
// forgotten once no bridge is there (bridge_present false), or another
// process's is (a new pid that is not 0), and only then may the settle begin.
struct QuitWatch {
  std::uint32_t pid = 0;  // status.pid when the take ended by sim_quit; 0: none
  // True while the bridge seen is still the MSFS that quit. Asked at every look.
  bool still(bool bridge, std::uint32_t now_pid) noexcept {
    if (!pid)
      return false;
    if (!bridge || (now_pid && now_pid != pid)) {
      pid = 0;
      return false;
    }
    return true;
  }
};
struct WaitInputs {
  bool bridge = false;                // motion_ready(): MSFS with Polaris Cam's bridge and its motion control
  bool window_hidden = false;         // game_window_state(pid).hidden(), read only
  bool locked = false;                // WTS_SESSION_LOCK
  bool same_process_as_quit = false;  // QuitWatch::still: the bridge is the MSFS that quit
};
// The lock first (nothing on a locked desktop can be judged), then MSFS, then its window.
inline BatchWait wait_needed(const WaitInputs& in) noexcept {
  if (in.locked)
    return BatchWait::paused_locked;
  if (!in.bridge || in.same_process_as_quit)
    return BatchWait::waiting_msfs;
  if (in.window_hidden)
    return BatchWait::paused_minimized;
  return BatchWait::none;
}
struct Waiting {
  BatchWait state = BatchWait::none;
  FailureKind reason = FailureKind::none;  // waiting_msfs: sim_quit or bridge_gone
  std::uint64_t since = 0;                 // when this state began
  bool clearing = false;                   // what was waited for is right again, since clear_since
  std::uint64_t clear_since = 0;
  // A back-off (MsfsReturn): MSFS looked there, but the first job failed as its
  // menu makes a take fail. Settled for settle_ms, not wait_settle_ms, and said
  // only in the log. Both end when MSFS, its window or the lock really need waiting for.
  unsigned settle_ms = 0;  // 0: wait_settle_ms(state)
  bool quiet = false;
  // paused_menu: the window's probe kept MSFS's camera for MenuStableMs (MenuProbe).
  bool menu_passed = false;
};
inline unsigned settle_of(const Waiting& wait) noexcept {
  return wait.settle_ms ? wait.settle_ms : wait_settle_ms(wait.state);
}
inline void wait_enter(Waiting& wait, BatchWait state, FailureKind reason, std::uint64_t now) noexcept {
  wait = {};
  wait.state = state;
  wait.reason = state == BatchWait::waiting_msfs ? wait_failure_kind(state, reason) : wait_failure_kind(state, FailureKind::none);
  wait.since = now;
}
enum class WaitStep { go, entered, changed, waiting, settling, resumed, timed_out };
// One look. go: nothing to wait for. entered / changed: a wait began, or
// became another (each said once). waiting: still. settling: right again,
// not yet for the settle time (going wrong again starts it over). resumed:
// right for the settle time; the job may be claimed. timed_out: MSFS not back
// within MsfsWaitLimitMs (or still at its menu, paused_menu); the batch stops.
// paused_menu has no input of its own: it is over when the window's probe has
// kept MSFS's camera (menu_passed), and the lock, MSFS gone or its window
// minimised come first, as anywhere.
inline WaitStep wait_step(Waiting& wait, const WaitInputs& in, std::uint64_t now) noexcept {
  const BatchWait needed = wait_needed(in);
  if (wait.state == BatchWait::none) {
    if (needed == BatchWait::none)
      return WaitStep::go;
    wait_enter(wait, needed, FailureKind::bridge_gone, now);
    return WaitStep::entered;
  }
  if (needed != BatchWait::none) {
    wait.clearing = false;
    wait.clear_since = 0;
    if (needed != wait.state) {
      wait_enter(wait, needed, FailureKind::bridge_gone, now);
      return WaitStep::changed;
    }
    // Really waited for again: no longer a back-off.
    wait.settle_ms = 0;
    wait.quiet = false;
    if (wait.state == BatchWait::waiting_msfs && now - wait.since >= MsfsWaitLimitMs)
      return WaitStep::timed_out;
    return WaitStep::waiting;
  }
  if (wait.state == BatchWait::paused_menu) {
    if (wait.menu_passed) {
      wait = {};
      return WaitStep::resumed;
    }
    return now - wait.since >= MsfsWaitLimitMs ? WaitStep::timed_out : WaitStep::waiting;
  }
  if (!wait.clearing) {
    wait.clearing = true;
    wait.clear_since = now;
    return WaitStep::settling;
  }
  if (now - wait.clear_since < settle_of(wait))
    return WaitStep::settling;
  wait = {};
  return WaitStep::resumed;
}

// What one look between two jobs found. stop.flag first, then the queue as it
// is now, then (only with a job to take) what that job would wait for. No file
// is moved here: the window claims `item` only on claim, so a batch that waits
// leaves every job in queue\. `inputs` is asked only when there is a job.
// Windows unlocked is not yet a claim: MSFS opens its pause menu when the
// desktop locks, so its camera is asked for first (paused_menu, changed).
enum class LookAction { stop_flag, queue_empty, standby, wait, timed_out, claim };
struct Look {
  LookAction action = LookAction::queue_empty;
  WaitStep step = WaitStep::go;
  QueueItem item;
  std::size_t left = 0;  // jobs not taken yet, this one included
};
template <typename Inputs>
inline Look look_between_jobs(const BatchDirs& dirs,
                              const std::set<std::wstring>& seen,
                              bool watch,
                              Waiting& wait,
                              Inputs&& inputs,
                              std::uint64_t now) {
  Look look;
  if (stop_requested(dirs)) {
    look.action = LookAction::stop_flag;
    return look;
  }
  if (!next_queue_item(dirs.queue, seen, look.item, &look.left)) {
    // Watch: nothing to take, nothing to wait for. A single batch: done.
    look.action = watch ? LookAction::standby : LookAction::queue_empty;
    if (watch)
      wait = {};
    return look;
  }
  const BatchWait was = wait.state;
  look.step = wait_step(wait, inputs(), now);
  if (look.step == WaitStep::resumed && was == BatchWait::paused_locked) {
    wait_enter(wait, BatchWait::paused_menu, FailureKind::game_controlled, now);
    look.step = WaitStep::changed;
  }
  switch (look.step) {
    case WaitStep::go:
    case WaitStep::resumed:
      look.action = LookAction::claim;
      break;
    case WaitStep::timed_out:
      look.action = LookAction::timed_out;
      break;
    default:
      look.action = LookAction::wait;
      break;
  }
  return look;
}

// --- the breaker ---------------------------------------------------------------------
// BreakerLimit failed jobs in a row (not cancelled) halt the batch: stop.flag
// is written and no other job is taken until someone deletes it. A written
// take starts the count again; a cancel neither counts nor resets. Some
// failures halt at once: the result not stored, another add-on (ChasePlane),
// the disk low, Frame Generation.
inline constexpr unsigned BreakerLimit = 3;
static_assert(BreakerLimit == 3, "batch_stop_words(BatchStop::breaker) says 3");
struct Breaker {
  unsigned consecutive = 0;
  bool failed() noexcept { return ++consecutive >= BreakerLimit; }  // true: the limit is reached
  void passed() noexcept { consecutive = 0; }
};
inline bool halts_at_once(BatchStop stop) noexcept {
  return stop == BatchStop::not_stored || stop == BatchStop::chaseplane || stop == BatchStop::addon || stop == BatchStop::disk_low ||
         stop == BatchStop::frame_generation;
}
// stop.flag's second line when the batch halts.
inline const char* halt_reason(BatchStop stop) noexcept {
  switch (stop) {
    case BatchStop::not_stored:
      return "not_stored";
    case BatchStop::chaseplane:
    case BatchStop::addon:
      return "addon_blocked";
    case BatchStop::disk_low:
      return "disk_low";
    case BatchStop::frame_generation:
      return "frame_generation";
    case BatchStop::breaker:
      return "consecutive_failures";
    default:
      return "halted";
  }
}
enum class AfterJob { next, wait, end, halt };
struct JobVerdict {
  AfterJob after = AfterJob::next;
  BatchStop stop = BatchStop::go_on;  // end and halt: why (batch_stop_words)
  BatchWait wait = BatchWait::none;   // wait: what for
  bool counted = false;               // a failure the breaker counted
  bool backoff = false;               // wait: MSFS's first job backed off (MsfsReturn), not counted
};
// After a job's result (a take, or a job refused before its take). Not
// stored halts; the window closing or a cancel ends the batch, uncounted.
// Every other failure counts; one that halts at once, or the one that reaches
// BreakerLimit, halts; a failure the next job would meet too (MSFS gone, its
// window minimised, Windows locked) waits; the rest go on to the next job.
inline JobVerdict
after_job(Breaker& breaker, bool stored, bool closing, bool cancelled, bool ok, bool chaseplane_blocked, FailureKind kind) noexcept {
  JobVerdict verdict;
  verdict.stop = batch_stop_after_take(stored, closing, cancelled, ok, chaseplane_blocked, kind);
  switch (verdict.stop) {
    case BatchStop::not_stored:
      verdict.after = AfterJob::halt;
      return verdict;
    case BatchStop::closing:
    case BatchStop::cancelled:
      verdict.after = AfterJob::end;
      return verdict;
    default:
      break;
  }
  if (ok) {
    breaker.passed();
    return verdict;
  }
  verdict.counted = true;
  const bool tripped = breaker.failed();
  if (halts_at_once(verdict.stop)) {
    verdict.after = AfterJob::halt;
    return verdict;
  }
  if (tripped) {
    verdict.after = AfterJob::halt;
    verdict.stop = BatchStop::breaker;
    return verdict;
  }
  verdict.stop = BatchStop::go_on;
  verdict.wait = wait_after_failure(kind);
  verdict.after = verdict.wait == BatchWait::none ? AfterJob::next : AfterJob::wait;
  return verdict;
}

// --- MSFS back, but maybe still at its main menu ----------------------------------------
// The bridge loads as MSFS starts, so a waiting_msfs ends while MSFS may still
// be at its main menu (Level 2 does not tell the menu from a flight). The
// first job after it that fails as the menu makes a take fail (the camera
// game_controlled or not given, acquire_timeout; MSFS gone again, bridge_gone
// or sim_quit) has its result written as always, is not counted, and the
// batch waits for MSFS again, settling MsfsBackoffSettleMs this time. Up to
// MsfsBackoffLimit times until a take is written; after that such a failure
// counts as any other. Every other failure of that first job (bad_job,
// frame_generation, addon_blocked, disk_low, encoder ...) counts or halts as always.
inline constexpr unsigned MsfsBackoffLimit = 6;
inline constexpr unsigned MsfsBackoffSettleMs = 15000;
inline bool msfs_menu_failure(FailureKind kind) noexcept {
  return kind == FailureKind::game_controlled || kind == FailureKind::acquire_timeout || kind == FailureKind::bridge_gone ||
         kind == FailureKind::sim_quit;
}
struct MsfsReturn {
  bool waited = false;     // the batch waited for MSFS since its last claim
  bool first_job = false;  // the job claimed now is the first since MSFS was waited for
  unsigned backoffs = 0;   // backed off since the last take that was written
  // Any wait (MSFS, its window, the lock, its menu) since the last claim, and
  // whether the job claimed now is the first since: take_back_after.
  bool paused = false;
  bool first_after_wait = false;
  unsigned menu_backs = 0;  // jobs taken back for MSFS's menu since the last take that was written
  void waiting() noexcept { waited = paused = true; }
  void paused_for() noexcept { paused = true; }
  void claimed() noexcept {
    first_job = waited;
    first_after_wait = paused;
    waited = paused = false;
  }
};
inline JobVerdict after_job(Breaker& breaker,
                            MsfsReturn& back,
                            bool stored,
                            bool closing,
                            bool cancelled,
                            bool ok,
                            bool chaseplane_blocked,
                            FailureKind kind) noexcept {
  const bool first = back.first_job;
  back.first_job = back.first_after_wait = false;
  if (first && stored && !closing && !cancelled && !ok && !chaseplane_blocked && msfs_menu_failure(kind) &&
      back.backoffs < MsfsBackoffLimit) {
    ++back.backoffs;
    JobVerdict verdict;
    verdict.after = AfterJob::wait;
    verdict.wait = BatchWait::waiting_msfs;
    verdict.backoff = true;
    return verdict;
  }
  const JobVerdict verdict = after_job(breaker, stored, closing, cancelled, ok, chaseplane_blocked, kind);
  if (ok && stored)
    back.backoffs = back.menu_backs = 0;
  return verdict;
}

// --- a take Windows' lock or MSFS's menu stopped: its job back to queue\ ----------------
// Before any result is written, what a take that wrote no take means for its
// job. locked: the take was paused for the lock (MotionTake::pause), or it
// lost the game's window, its pictures or MSFS's camera while Windows was
// locked (session_locked, or such a failure seen with the lock on now). menu:
// the first take after a wait lost MSFS's camera to MSFS (game_controlled,
// acquire_timeout): MSFS is at its pause/ESC menu (after an unlock) or its main
// menu (after MSFS came back), up to MenuBackLimit times until a take is
// written. Either way the job goes back to queue\ (requeue_job) with nothing in
// done\, the breaker and the retries untouched, and the batch waits:
// paused_locked, or paused_menu. none: its result as always (after_job). A
// take the user cancelled, the window closing, or ChasePlane is never taken back.
enum class TakeBack { none, locked, menu };
inline constexpr unsigned MenuBackLimit = 6;
inline bool lock_failure(FailureKind kind) noexcept {
  return kind == FailureKind::session_locked || kind == FailureKind::game_controlled || kind == FailureKind::acquire_timeout ||
         kind == FailureKind::no_frames || kind == FailureKind::window_minimized;
}
inline TakeBack
take_back_after(MsfsReturn& back, bool paused, bool locked, bool user_ended, bool ok, bool chaseplane_blocked, FailureKind kind) noexcept {
  if (ok || user_ended || chaseplane_blocked)
    return TakeBack::none;
  TakeBack verdict = TakeBack::none;
  if (paused || kind == FailureKind::session_locked || (locked && lock_failure(kind)))
    verdict = TakeBack::locked;
  else if (back.first_after_wait && (kind == FailureKind::game_controlled || kind == FailureKind::acquire_timeout) &&
           back.menu_backs < MenuBackLimit)
    verdict = TakeBack::menu;
  if (verdict == TakeBack::none)
    return verdict;
  if (verdict == TakeBack::menu)
    ++back.menu_backs;
  back.first_job = back.first_after_wait = false;
  return verdict;
}
inline BatchWait wait_of(TakeBack back) noexcept {
  return back == TakeBack::locked ? BatchWait::paused_locked : back == TakeBack::menu ? BatchWait::paused_menu : BatchWait::none;
}

// --- paused_menu: MSFS's camera asked for now and then, and kept -----------------------
// While the batch is paused at MSFS's menu, the window asks MSFS for its camera
// every MenuProbeEveryMs (from one ask to the next, the camera left alone
// MenuProbeRestMs at least in between), as 記下起點 does when the camera cannot be read
// otherwise: a session of its own, no pose given (the view stays where it is),
// nothing written to a file, no message. given: the bridge says this session
// has the camera and MSFS does not keep it (camera_acquired, not
// game_controlled). Not given within MenuProbeAskMs, or taken back by MSFS
// before MenuStableMs, and it is given back (give_back) and asked again later;
// kept for MenuStableMs (on 12/19 MSFS's pause menu gave the camera and took it
// back about 7 s into the take) and the probe has passed: the camera goes back
// and the job is claimed again, from its beginning.
inline constexpr unsigned MenuProbeEveryMs = 12000;
inline constexpr unsigned MenuProbeAskMs = 6000;
inline constexpr unsigned MenuProbeRestMs = 3000;
inline constexpr unsigned MenuProbeBeatMs = 100;     // the probe's request heartbeat
inline constexpr unsigned MenuAlertAfterMs = 20000;  // paused_menu said (alert) once it has lasted this long
enum class MenuProbeAction { none, ask, keep, give_back, passed };
struct MenuProbe {
  bool asking = false;     // a session is open, the camera asked for
  bool holding = false;    // and given since began_ms
  bool held_said = false;  // this holding is in the log (menu_probe_held_news), 0.3.14f1
  std::uint64_t asked_ms = 0, began_ms = 0, next_ms = 0;
  unsigned tries = 0;
};
inline MenuProbeAction menu_probe_step(MenuProbe& probe, bool given, std::uint64_t now) noexcept {
  if (!probe.asking) {
    if (now < probe.next_ms)
      return MenuProbeAction::none;
    probe.asking = true;
    probe.holding = false;
    probe.held_said = false;
    probe.asked_ms = probe.began_ms = now;
    ++probe.tries;
    return MenuProbeAction::ask;
  }
  if (!probe.holding) {
    if (given) {
      probe.holding = true;
      probe.held_said = false;
      probe.began_ms = now;
      return MenuProbeAction::keep;
    }
    if (now - probe.began_ms < MenuProbeAskMs)
      return MenuProbeAction::keep;
  } else if (given) {
    if (now - probe.began_ms < MenuStableMs)
      return MenuProbeAction::keep;
    probe.asking = probe.holding = false;
    return MenuProbeAction::passed;
  }
  probe.asking = probe.holding = false;
  probe.next_ms = std::max<std::uint64_t>(probe.asked_ms + MenuProbeEveryMs, now + MenuProbeRestMs);
  return MenuProbeAction::give_back;
}
// MSFS has given its camera and the probe keeps it (MenuStableMs to pass), 0.3.14f1.
inline bool probe_holding(const MenuProbe& probe) noexcept {
  return probe.asking && probe.holding;
}
// True once for each holding: its one line in the log. Two passes in one tick
// of the clock (GetTickCount64 moves in steps of about 16 ms) both saw
// now == began_ms and wrote it twice on 12/19.
inline bool menu_probe_held_news(MenuProbe& probe) noexcept {
  if (!probe_holding(probe) || probe.held_said)
    return false;
  probe.held_said = true;
  return true;
}

// How a batch ended, for its batch_stopped alert.
enum class BatchEnd { queue_empty, stop_flag, cancelled, closing, halted, waited_too_long };
inline const char* batch_end_name(BatchEnd end) noexcept {
  switch (end) {
    case BatchEnd::queue_empty:
      return "queue_empty";
    case BatchEnd::stop_flag:
      return "stop_flag";
    case BatchEnd::cancelled:
      return "cancelled";
    case BatchEnd::closing:
      return "closing";
    case BatchEnd::halted:
      return "halted";
    case BatchEnd::waited_too_long:
      return "waited_too_long";
  }
  return "stopped";
}
// A batch no one watches says that it stopped when a job failed, or when it
// stopped for anything but its queue, stop.flag or a cancel. A halt has said
// so already (halted).
inline bool batch_stopped_alert(bool unattended, BatchEnd end, unsigned failures) noexcept {
  if (!unattended || end == BatchEnd::halted)
    return false;
  if (end == BatchEnd::queue_empty || end == BatchEnd::stop_flag || end == BatchEnd::cancelled)
    return failures > 0;
  return true;
}

// --- batch\alerts\<stamp>-<seq>-<kind>.alert.json ----------------------------------
// One file per event that needs someone: a wait or a pause began, it is over,
// the batch halted or stopped, MSFS's settings could not be read. Written
// through a .tmp of its own and a rename; read only *.alert.json.
enum class AlertKind { waiting_msfs, paused_minimized, paused_locked, resumed, halted, batch_stopped, usercfg_missing, paused_menu };
inline const char* alert_kind_name(AlertKind kind) noexcept {
  switch (kind) {
    case AlertKind::waiting_msfs:
      return "waiting_msfs";
    case AlertKind::paused_minimized:
      return "paused_minimized";
    case AlertKind::paused_locked:
      return "paused_locked";
    case AlertKind::resumed:
      return "resumed";
    case AlertKind::halted:
      return "halted";
    case AlertKind::batch_stopped:
      return "batch_stopped";
    case AlertKind::usercfg_missing:
      return "usercfg_missing";
    case AlertKind::paused_menu:
      return "paused_menu";
  }
  return "batch_stopped";
}
inline AlertKind alert_kind_of(BatchWait wait) noexcept {
  return wait == BatchWait::paused_minimized ? AlertKind::paused_minimized
         : wait == BatchWait::paused_locked  ? AlertKind::paused_locked
         : wait == BatchWait::paused_menu    ? AlertKind::paused_menu
                                             : AlertKind::waiting_msfs;
}
struct AlertEvent {
  int schema = 1;
  std::wstring alert_id;  // alert-<stamp>-<seq>, set by write_alert
  AlertKind kind = AlertKind::batch_stopped;
  FailureKind failure_kind = FailureKind::none;  // none: null
  std::wstring batch_id;                         // empty: null
  std::wstring job_id;                           // empty: null
  std::wstring message;                          // for a person, UTF-8
  std::wstring created_at;                       // local_iso8601, set by write_alert
};
inline std::string alert_json(const AlertEvent& event) {
  std::string out = "{\n  \"schema\": ";
  out += std::to_string(event.schema);
  out += ",\n  \"alert_id\": ";
  append_json_string(out, event.alert_id);
  out += ",\n  \"kind\": \"";
  out += alert_kind_name(event.kind);
  out += "\",\n  \"failure_kind\": ";
  out += failure_kind_json(event.failure_kind == FailureKind::none, event.failure_kind);
  out += ",\n  \"batch_id\": ";
  append_string_or_null(out, event.batch_id);
  out += ",\n  \"job_id\": ";
  append_string_or_null(out, event.job_id);
  out += ",\n  \"message\": ";
  append_json_string(out, event.message);
  out += ",\n  \"created_at\": ";
  append_json_string(out, event.created_at);
  out += "\n}\n";
  return out;
}
inline std::wstring alerts_dir(const BatchDirs& dirs) {
  return dirs.root + L"\\alerts";
}
inline std::wstring alert_stamp(const SYSTEMTIME& at) {
  wchar_t text[24];
  std::swprintf(text, 24, L"%04u%02u%02u-%02u%02u%02u", at.wYear, at.wMonth, at.wDay, at.wHour, at.wMinute, at.wSecond);
  return text;
}
// `seq` is the window's own count, one more for each alert; a stamp and seq
// already used by any alert (a window started again within the second) takes
// the next one, so no alert is written over another and no two share an
// alert_id. Sets the event's alert_id and created_at.
inline bool write_alert(const BatchDirs& dirs,
                        AlertEvent& event,
                        const SYSTEMTIME& at,
                        unsigned& seq,
                        std::wstring& path,
                        std::wstring& error) {
  path.clear();
  error.clear();
  const DWORD attr = dirs.root.empty() ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(dirs.root.c_str());
  if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
    error = L"batch 資料夾不在。";
    return false;
  }
  const std::wstring folder = alerts_dir(dirs);
  if (!ensure_directory(folder)) {
    error = L"alerts 資料夾建不起來。";
    return false;
  }
  const std::wstring stamp = alert_stamp(at);
  wchar_t number[16]{};
  for (unsigned tries = 0; tries < 1000; ++tries) {
    ++seq;
    std::swprintf(number, 16, L"%03u", seq);
    WIN32_FIND_DATAW found{};
    const HANDLE used = FindFirstFileW((folder + L"\\" + stamp + L"-" + number + L"-*").c_str(), &found);
    if (used == INVALID_HANDLE_VALUE)
      break;
    FindClose(used);
  }
  path = folder + L"\\" + stamp + L"-" + number + L"-" + utf8_to_wide(alert_kind_name(event.kind)) + L".alert.json";
  event.alert_id = L"alert-" + stamp + L"-" + number;
  event.created_at = iso8601_of(at);
  const std::string json = alert_json(event);
  bool written = false;
  for (unsigned attempt = 0; attempt < WriteTries && !written; ++attempt) {
    if (attempt)
      Sleep(MoveRetryMs * 2);
    written = write_atomic(path, json, error);
  }
  if (!written)
    error = L"告警檔寫不進去：" + error;
  return written;
}
// A halt on disk: batch\stop.flag with why (halt_reason), then a halted
// alert. `event` has the job, the batch, the failure and the words; its kind
// is set here. Both are tried whatever became of the other.
struct HaltWritten {
  bool flag = false;
  bool alert = false;
  std::wstring flag_error;
  std::wstring alert_path;
  std::wstring alert_error;
};
inline HaltWritten write_halt(const BatchDirs& dirs, BatchStop stop, AlertEvent event, const SYSTEMTIME& at, unsigned& seq) {
  HaltWritten out;
  out.flag = write_stop_flag(dirs, halt_reason(stop), out.flag_error);
  event.kind = AlertKind::halted;
  out.alert = write_alert(dirs, event, at, seq, out.alert_path, out.alert_error);
  return out;
}
// A wait or pause is said once: again only after it is really over (resumed),
// when it becomes another, or after AlertRepeatMs of the same. paused_menu is
// said only once it has lasted MenuAlertAfterMs (wait_alert_ready): MSFS's
// menu after an unlock is often gone by the first probe. Nor while the probe
// keeps MSFS's camera (0.3.14f1): on 12/19 the second probe was given it at
// 12 s, paused_menu was said at 20 s (請按「繼續」) and resumed 2 s later. Taken
// back before MenuStableMs, it is said at the next look past MenuAlertAfterMs.
inline constexpr std::uint64_t AlertRepeatMs = 30ULL * 60 * 1000;
struct AlertGate {
  BatchWait said = BatchWait::none;
  std::uint64_t said_at = 0;
  bool due(BatchWait wait, std::uint64_t now) noexcept {
    if (wait == BatchWait::none || (wait == said && now - said_at < AlertRepeatMs))
      return false;
    said = wait;
    said_at = now;
    return true;
  }
  // The wait is over. True when it had been said (a resumed alert is due).
  // (Its kind is `said` until then.)
  bool recovered() noexcept {
    const bool was = said != BatchWait::none;
    said = BatchWait::none;
    said_at = 0;
    return was;
  }
};
// menu_holding: probe_holding of the window's MenuProbe.
inline bool wait_alert_ready(const Waiting& wait, std::uint64_t now, bool menu_holding) noexcept {
  if (wait.state != BatchWait::paused_menu)
    return true;
  if (menu_holding || wait.menu_passed)
    return false;
  return now - wait.since >= MenuAlertAfterMs;
}
}  // namespace polaris_cam::motion::batch
