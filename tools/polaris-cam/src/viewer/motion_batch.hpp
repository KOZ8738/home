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
inline std::wstring local_iso8601() {
  SYSTEMTIME local{};
  GetLocalTime(&local);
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

// After a job's take: whether the batch goes on, and if not, why. ChasePlane
// stops it only when the take says it found it (TakeOutput::chaseplane_blocked,
// from found()); the take's words are never searched for the name, so a
// disabled exe.xml leftover, or a failure that names ChasePlane only as an
// example, lets the next job run. Of the other failures, those the next job
// would meet too stop it: another add-on holding the camera, the game window
// minimised or hidden, the disk low, Windows locked, Frame Generation. The
// rest (a menu, the simulator closing the connection, an encoder) go on: the
// next job is a new try, and the scheduler sees each failure_kind.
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

// --- the window's heartbeat: batch\viewer.heartbeat.json -----------------------------
// Written when the batch changes state and every HeartbeatMs while it runs,
// idle when it ends or the window closes, so a scheduler can tell a window
// that is working from one that is gone (pid) or stuck (updated_at).
inline constexpr unsigned HeartbeatMs = 2000;
enum class ViewerState { idle, starting, recording, cooldown, stopping };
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
}  // namespace polaris_cam::motion::batch
