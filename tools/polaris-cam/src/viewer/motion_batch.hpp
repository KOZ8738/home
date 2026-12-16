// Polaris Cam: a batch of motion takes, queued as files beside the motion folder.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The Python scheduler and this window share one directory, <motion>\batch:
//   queue\<job_id>.ini          jobs waiting, processed in filename order
//   running\<job_id>.ini        the job this window has claimed
//   done\<job_id>.ini           the job after it ends, with <job_id>.result.json
//   stop.flag                   do not start another job; leave the rest queued
// A job's [motion] replaces only the keys it names. Everything else stays the
// user's polaris-cam.ini [motion], or the built-in default. This file never
// writes polaris-cam.ini.
#pragma once
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <string>
#include <vector>

namespace polaris_cam::motion::batch {
// Pause between two jobs so the simulator can have its camera back. The
// window waits on its timer; it does not sleep the UI thread.
inline constexpr unsigned BatchGapMs = 1000;

struct MotionDefault {
  const wchar_t* key;
  const wchar_t* value;
};
// The same keys and defaults as the window's [motion] (viewer.cpp).
inline const MotionDefault MotionDefaults[] = {
    {L"camera", L"0"},
    {L"seconds", L"5"},
    {L"move", L"0,0,3"},
    {L"turn", L"0,0,0"},
    {L"zoom", L"1"},
    {L"ease", L"1"},
    {L"lead", L"1"},
    {L"tail", L"1"},
    {L"fps", L"30"},
    {L"height", L"1080"},
    {L"slate", L"3"},
    {L"slate_pitch", L"2"},
    {L"slate_roll", L"3"},
    {L"settle", L"0"},
    {L"ground", L""},
    {L"confirm", L"1"},
    {L"usercfg", L""},
    {L"path", L"mount"},
    {L"start", L""},
    {L"end", L""},
    {L"start_world", L""},
    {L"end_world", L""},
    {L"confirm_pos", L"0.01"},
    {L"confirm_deg", L"0.05"},
    {L"confirm_fov", L"0.0005"},
    {L"confirm_wait", L"3000"},
    {L"confirm_tries", L"8"},
};

struct MotionTable {
  std::map<std::wstring, std::wstring> values;
  std::wstring get(const std::wstring& key) const {
    const auto it = values.find(key);
    return it == values.end() ? std::wstring() : it->second;
  }
};

inline bool known_motion_key(const std::wstring& key) {
  for (const auto& entry : MotionDefaults)
    if (key == entry.key)
      return true;
  return false;
}
inline MotionTable default_motion() {
  MotionTable table;
  for (const auto& entry : MotionDefaults)
    table.values[entry.key] = entry.value;
  return table;
}
// `over` contributes only keys [motion] already understands. Other names are ignored.
inline MotionTable overlay_motion(MotionTable base, const std::map<std::wstring, std::wstring>& over) {
  for (const auto& entry : over)
    if (known_motion_key(entry.first))
      base.values[entry.first] = entry.second;
  return base;
}

// A job id is one path component. `..`, a slash, or any character Windows
// refuses in a file name is rejected, so a queue entry cannot leave batch\.
inline bool job_id_safe(const std::wstring& id) {
  if (id.empty() || id.size() > 120)
    return false;
  if (id == L"." || id == L".." || id.find(L"..") != std::wstring::npos)
    return false;
  if (id.front() == L' ' || id.back() == L' ' || id.back() == L'.')
    return false;
  for (const wchar_t c : id) {
    if (c < 32)
      return false;
    if (c == L'\\' || c == L'/' || c == L':' || c == L'*' || c == L'?' || c == L'"' || c == L'<' || c == L'>' || c == L'|')
      return false;
  }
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

inline std::wstring decode_ini(const std::string& bytes) {
  const auto* raw = reinterpret_cast<const unsigned char*>(bytes.data());
  if (bytes.size() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF)
    return utf8_to_wide(bytes.substr(3));
  if (bytes.size() >= 2 && raw[0] == 0xFF && raw[1] == 0xFE) {
    std::wstring out((bytes.size() - 2) / 2, L'\0');
    if (!out.empty())
      std::memcpy(out.data(), bytes.data() + 2, out.size() * sizeof(wchar_t));
    return out;
  }
  if (bytes.size() >= 2 && raw[0] == 0xFE && raw[1] == 0xFF) {
    std::wstring out((bytes.size() - 2) / 2, L'\0');
    for (std::size_t i = 0; i < out.size(); ++i)
      out[i] = static_cast<wchar_t>((raw[2 + i * 2] << 8) | raw[3 + i * 2]);
    return out;
  }
  // WritePrivateProfileStringW writes UTF-16 LE. A file without a BOM still
  // has NUL bytes in the ASCII keys.
  if (bytes.size() >= 4 && bytes.size() % 2 == 0 && raw[1] == 0 && raw[3] == 0) {
    std::wstring out(bytes.size() / 2, L'\0');
    std::memcpy(out.data(), bytes.data(), out.size() * sizeof(wchar_t));
    return out;
  }
  return utf8_to_wide(bytes);
}

// UTF-8 or UTF-16 INI text. Only [job] and [motion] are kept. A line that
// starts with ';' or '#' is a comment. Empty values stay empty strings.
inline bool parse_ini(const std::string& bytes, IniSections& out, std::wstring& error) {
  out = {};
  error.clear();
  if (bytes.size() > 1024 * 1024) {
    error = L"工作檔太大。";
    return false;
  }
  const std::wstring text = decode_ini(bytes);
  enum class Section { none, job, motion, other };
  Section section = Section::none;
  std::size_t at = 0;
  while (at <= text.size()) {
    std::size_t end = text.find(L'\n', at);
    if (end == std::wstring::npos)
      end = text.size();
    const std::wstring line = trim_copy(text.substr(at, end - at));
    at = end + 1;
    if (line.empty() || line[0] == L';' || line[0] == L'#') {
      if (end == text.size())
        break;
      continue;
    }
    if (line.front() == L'[' && line.back() == L']' && line.size() >= 2) {
      const std::wstring name = ascii_lower(trim_copy(line.substr(1, line.size() - 2)));
      section = name == L"job" ? Section::job : name == L"motion" ? Section::motion : Section::other;
      if (end == text.size())
        break;
      continue;
    }
    const auto eq = line.find(L'=');
    if (eq == std::wstring::npos || section == Section::none || section == Section::other) {
      if (end == text.size())
        break;
      continue;
    }
    const std::wstring key = ascii_lower(trim_copy(line.substr(0, eq)));
    const std::wstring value = trim_copy(line.substr(eq + 1));
    if (!key.empty()) {
      if (section == Section::job)
        out.job[key] = value;
      else
        out.motion[key] = value;
    }
    if (end == text.size())
      break;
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
// defaults. Does not create or rewrite the file.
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
  std::string bytes;
  if (!read_file(ini_path, bytes, error))
    return false;
  IniSections ini;
  if (!parse_ini(bytes, ini, error))
    return false;
  out = overlay_motion(std::move(out), ini.motion);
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
    if (known_motion_key(entry.first))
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

// Comma-separated finite numbers, the same rule as the window's [motion] reader.
inline bool parse_numbers(const std::wstring& text, double* out, unsigned count) {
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

struct MotionNumbers {
  bool ok = false;
  std::wstring why;
  double camera = 0, seconds = 5, zoom = 1, ease = 1, lead = 1, tail = 1, fps = 30, height = 1080;
  double slate = 3, slate_pitch = 2, slate_roll = 3, settle = 0, confirm = 1;
  double confirm_pos = 0.01, confirm_deg = 0.05, confirm_fov = 0.0005, confirm_wait = 3000, confirm_tries = 8;
  double move[3]{};
  double turn[3]{};
  bool marks = false;
  std::wstring path, ground, usercfg, start, end, start_world, end_world;
};

inline bool take_number(const MotionTable& table, const wchar_t* key, double* out, unsigned count, std::wstring& why) {
  if (!parse_numbers(table.get(key), out, count)) {
    why = std::wstring(L"[motion] 的 ") + key + L" 讀不懂。";
    return false;
  }
  return true;
}
// The numeric checks the window makes before it asks the simulator for a take.
// plan_take still applies the tighter limits once a take starts.
inline MotionNumbers read_motion_numbers(const MotionTable& table) {
  MotionNumbers out;
  auto need = [&](const wchar_t* key, double* slot, unsigned count) {
    return out.ok && take_number(table, key, slot, count, out.why);
  };
  out.ok = true;
  out.ok = need(L"camera", &out.camera, 1) && need(L"seconds", &out.seconds, 1) && need(L"move", out.move, 3) &&
           need(L"turn", out.turn, 3) && need(L"zoom", &out.zoom, 1) && need(L"ease", &out.ease, 1) && need(L"lead", &out.lead, 1) &&
           need(L"tail", &out.tail, 1) && need(L"fps", &out.fps, 1) && need(L"height", &out.height, 1) && need(L"slate", &out.slate, 1) &&
           need(L"slate_pitch", &out.slate_pitch, 1) && need(L"slate_roll", &out.slate_roll, 1) && need(L"settle", &out.settle, 1) &&
           need(L"confirm", &out.confirm, 1) && need(L"confirm_pos", &out.confirm_pos, 1) && need(L"confirm_deg", &out.confirm_deg, 1) &&
           need(L"confirm_fov", &out.confirm_fov, 1) && need(L"confirm_wait", &out.confirm_wait, 1) &&
           need(L"confirm_tries", &out.confirm_tries, 1);
  if (!out.ok)
    return out;
  if (!(out.zoom > 0)) {
    out.ok = false;
    out.why = L"[motion] zoom 要大於 0。";
    return out;
  }
  if (!(out.fps >= 1 && out.fps <= 1000) || !(out.height >= 1 && out.height <= 100000) || !(out.settle >= 0 && out.settle <= 100000)) {
    out.ok = false;
    out.why = L"[motion] 的 fps、height 或 settle 不對。";
    return out;
  }
  out.path = table.get(L"path");
  out.marks = out.path == L"marks";
  out.ground = table.get(L"ground");
  out.usercfg = table.get(L"usercfg");
  out.start = table.get(L"start");
  out.end = table.get(L"end");
  out.start_world = table.get(L"start_world");
  out.end_world = table.get(L"end_world");
  return out;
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

inline bool move_replace(const std::wstring& from, const std::wstring& to) {
  return MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != FALSE;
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

inline bool write_atomic(const std::wstring& path, const std::string& bytes, std::wstring& error) {
  const std::wstring temporary = path + L".tmp";
  const HANDLE file = CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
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

// Moves running\<id>.ini to done\ and writes done\<id>.result.json via a .tmp
// rename. The result's empty path strings become JSON null.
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
  const std::string json = result_json(result);
  if (!write_atomic(dirs.done + L"\\" + job_id + L".result.json", json, error))
    return false;
  if (!move_replace(dirs.running + L"\\" + job_id + L".ini", dirs.done + L"\\" + job_id + L".ini")) {
    error = L"工作檔搬不到 done。";
    return false;
  }
  return true;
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
}  // namespace polaris_cam::motion::batch
