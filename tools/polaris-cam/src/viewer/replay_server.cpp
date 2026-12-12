// Polaris Cam: the instant replay's door on this PC (replay_server.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>
#include "replay_server.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <vector>
#include "mp4_muxer.hpp"

namespace polaris_cam::replay {
namespace {
SOCKET as_socket(std::uintptr_t s) noexcept {
  return static_cast<SOCKET>(s);
}
std::wstring environment(const wchar_t* name) {
  const DWORD length = GetEnvironmentVariableW(name, nullptr, 0);
  if (length <= 1)
    return {};
  std::wstring value(length, L'\0');
  value.resize(GetEnvironmentVariableW(name, value.data(), length));
  while (!value.empty() && (value.back() == L'\\' || value.back() == L'/'))
    value.pop_back();
  return value;
}
char lower_ascii(char c) noexcept {
  return c >= 'A' && c <= 'Z' ? static_cast<char>(c - 'A' + 'a') : c;
}
std::string lower(std::string_view text) {
  std::string out(text);
  for (auto& c : out)
    c = lower_ascii(c);
  return out;
}
std::string_view trim(std::string_view text) noexcept {
  while (!text.empty() && (text.front() == ' ' || text.front() == '\t'))
    text.remove_prefix(1);
  while (!text.empty() && (text.back() == ' ' || text.back() == '\t' || text.back() == '\r'))
    text.remove_suffix(1);
  return text;
}
bool digits(std::string_view text) noexcept {
  return !text.empty() && std::all_of(text.begin(), text.end(), [](char c) { return c >= '0' && c <= '9'; });
}
// The same in time whatever the text: a token is never found out a character at a time.
bool same_token(std::string_view given, std::string_view token) noexcept {
  unsigned difference = static_cast<unsigned>(given.size() ^ token.size());
  for (std::size_t i = 0; i < token.size(); ++i)
    difference |= static_cast<unsigned char>(i < given.size() ? given[i] : 0) ^ static_cast<unsigned char>(token[i]);
  return difference == 0 && !token.empty();
}
std::string json_escape(std::string_view text) {
  std::string out;
  for (const char c : text) {
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (static_cast<unsigned char>(c) < 0x20) {
      char code[8];
      std::snprintf(code, sizeof(code), "\\u%04x", static_cast<unsigned>(static_cast<unsigned char>(c)));
      out += code;
    } else {
      out += c;
    }
  }
  return out;
}
std::string error_body(std::string_view why) {
  return "{\"ok\":false,\"error\":\"" + json_escape(why) + "\"}";
}
const char* reason(int code) noexcept {
  switch (code) {
    case 200: return "OK";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 413: return "Payload Too Large";
    case 500: return "Internal Server Error";
    case 503: return "Service Unavailable";
    default: return "Error";
  }
}
std::string http_response(int code, const std::string& body, bool challenge = false) {
  std::string out = "HTTP/1.1 " + std::to_string(code) + " " + reason(code) + "\r\n";
  out += "Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n";
  if (challenge)
    out += "WWW-Authenticate: Bearer\r\n";
  out += "Content-Length: " + std::to_string(body.size()) + "\r\n\r\n";
  out += body;
  return out;
}

// --- a flat JSON object's numbers -------------------------------------------------
struct Number {
  bool negative = false, integer = false;
  std::uint64_t u = 0;  // integer: its magnitude
  double d = 0;
};
// JSON's number grammar, without the locale strtod would use.
bool parse_number(std::string_view t, Number& n) {
  n = Number{};
  std::size_t i = 0;
  const auto digit = [&](std::size_t at) { return at < t.size() && t[at] >= '0' && t[at] <= '9'; };
  if (i < t.size() && t[i] == '-') {
    n.negative = true;
    ++i;
  }
  if (!digit(i))
    return false;
  std::uint64_t whole = 0;
  bool overflow = false;
  for (; digit(i); ++i) {
    const unsigned d = static_cast<unsigned>(t[i] - '0');
    if (whole > (0xFFFFFFFFFFFFFFFFull - d) / 10)
      overflow = true;
    else
      whole = whole * 10 + d;
  }
  double fraction = 0, scale = 1;
  bool has_fraction = false, has_exponent = false;
  if (i < t.size() && t[i] == '.') {
    ++i;
    has_fraction = true;
    if (!digit(i))
      return false;
    for (; digit(i); ++i) {
      scale /= 10;
      fraction += (t[i] - '0') * scale;
    }
  }
  int exponent = 0;
  if (i < t.size() && (t[i] == 'e' || t[i] == 'E')) {
    has_exponent = true;
    ++i;
    bool minus = false;
    if (i < t.size() && (t[i] == '+' || t[i] == '-'))
      minus = t[i++] == '-';
    if (!digit(i))
      return false;
    for (; digit(i); ++i)
      exponent = std::min(exponent * 10 + (t[i] - '0'), 400);
    if (minus)
      exponent = -exponent;
  }
  if (i != t.size() || overflow)
    return false;
  n.d = (static_cast<double>(whole) + fraction) * std::pow(10.0, exponent);
  if (!has_fraction && !has_exponent) {
    n.integer = true;
    n.u = whole;
  } else if (std::isfinite(n.d) && n.d == std::floor(n.d) && n.d < 9.0e15) {
    n.integer = true;
    n.u = static_cast<std::uint64_t>(n.d);
  }
  return true;
}
// {"key": number | string | true | false | null, ...}: the numbers by key.
// Anything nested, or not JSON, is refused.
bool parse_flat_json(std::string_view s, std::map<std::string, Number>& out) {
  std::size_t i = 0;
  const auto space = [&] {
    while (i < s.size() && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n'))
      ++i;
  };
  const auto string = [&](std::string& value) {
    if (i >= s.size() || s[i] != '"')
      return false;
    ++i;
    while (i < s.size() && s[i] != '"') {
      const char c = s[i++];
      if (c == '\\') {
        if (i >= s.size())
          return false;
        const char e = s[i++];
        if (e == 'u') {
          if (i + 4 > s.size())
            return false;
          i += 4;
          value += '?';
        } else {
          value += e == 'n' ? '\n' : e == 't' ? '\t' : e;
        }
      } else if (static_cast<unsigned char>(c) < 0x20) {
        return false;
      } else {
        value += c;
      }
      if (value.size() > 1024)
        return false;
    }
    if (i >= s.size())
      return false;
    ++i;
    return true;
  };
  space();
  if (i >= s.size() || s[i] != '{')
    return false;
  ++i;
  space();
  if (i < s.size() && s[i] == '}') {
    ++i;
    space();
    return i == s.size();
  }
  for (;;) {
    std::string key;
    space();
    if (!string(key))
      return false;
    space();
    if (i >= s.size() || s[i] != ':')
      return false;
    ++i;
    space();
    if (i >= s.size())
      return false;
    const char c = s[i];
    if (c == '"') {
      std::string ignored;
      if (!string(ignored))
        return false;
    } else if (c == '-' || (c >= '0' && c <= '9')) {
      const std::size_t begin = i;
      while (i < s.size() && ((s[i] >= '0' && s[i] <= '9') || s[i] == '-' || s[i] == '+' || s[i] == '.' || s[i] == 'e' || s[i] == 'E'))
        ++i;
      Number n;
      if (!parse_number(s.substr(begin, i - begin), n))
        return false;
      out[key] = n;
    } else if (s.compare(i, 4, "true") == 0 || s.compare(i, 4, "null") == 0) {
      i += 4;
    } else if (s.compare(i, 5, "false") == 0) {
      i += 5;
    } else {
      return false;
    }
    space();
    if (i >= s.size())
      return false;
    if (s[i] == ',') {
      ++i;
      continue;
    }
    if (s[i] == '}') {
      ++i;
      space();
      return i == s.size();
    }
    return false;
  }
}

bool send_all(SOCKET socket, std::string_view data) {
  while (!data.empty()) {
    const int sent = send(socket, data.data(), static_cast<int>(std::min<std::size_t>(data.size(), 1 << 20)), 0);
    if (sent <= 0)
      return false;
    data.remove_prefix(static_cast<std::size_t>(sent));
  }
  return true;
}
// Readable within ms (or the peer closed): true.
bool readable(SOCKET socket, unsigned ms) {
  fd_set set;
  FD_ZERO(&set);
  FD_SET(socket, &set);
  timeval wait{static_cast<long>(ms / 1000), static_cast<long>((ms % 1000) * 1000)};
  return select(0, &set, nullptr, nullptr, &wait) > 0;
}
std::string random_token() {
  unsigned char bytes[16]{};
  if (BCryptGenRandom(nullptr, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
    return {};
  static constexpr char Hex[] = "0123456789abcdef";
  std::string token;
  for (const auto b : bytes) {
    token += Hex[b >> 4];
    token += Hex[b & 15];
  }
  SecureZeroMemory(bytes, sizeof(bytes));
  return token;
}
std::wstring parent_of(const std::wstring& path) {
  const auto at = path.find_last_of(L"\\/");
  return at == std::wstring::npos ? std::wstring{} : path.substr(0, at);
}
std::string read_small_file(const std::wstring& path) {
  std::string out;
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return out;
  char buffer[4096];
  DWORD read = 0;
  if (ReadFile(file, buffer, sizeof(buffer), &read, nullptr))
    out.assign(buffer, read);
  CloseHandle(file);
  return out;
}
}  // namespace

std::wstring default_replay_folder() {
  const auto local = environment(L"LOCALAPPDATA");
  return local.empty() ? std::wstring{} : local + L"\\Polaris Cam";
}
std::wstring default_info_path() {
  const auto folder = default_replay_folder();
  return folder.empty() ? std::wstring{} : folder + L"\\replay.json";
}
std::wstring default_clip_dir() {
  const auto folder = default_replay_folder();
  return folder.empty() ? std::wstring{} : folder + L"\\replays";
}
std::string to_utf8(std::wstring_view text) {
  if (text.empty())
    return {};
  const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  std::string out(static_cast<std::size_t>(std::max(size, 0)), '\0');
  if (size > 0)
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size, nullptr, nullptr);
  return out;
}

bool parse_request_head(std::string_view head, HttpRequest& out) {
  out = HttpRequest{};
  std::size_t line_end = head.find("\r\n");
  if (line_end == std::string_view::npos)
    line_end = head.size();
  const std::string_view line = head.substr(0, line_end);
  const auto first = line.find(' '), second = first == std::string_view::npos ? first : line.find(' ', first + 1);
  if (first == std::string_view::npos || second == std::string_view::npos || line.find(' ', second + 1) != std::string_view::npos)
    return false;
  out.method = std::string(line.substr(0, first));
  out.target = std::string(line.substr(first + 1, second - first - 1));
  out.version = std::string(line.substr(second + 1));
  if (out.method.empty() || out.target.empty() || out.target.front() != '/' || out.version.rfind("HTTP/1.", 0) != 0)
    return false;
  for (const char c : out.method)
    if (c < 'A' || c > 'Z')
      return false;
  out.path = out.target.substr(0, out.target.find('?'));
  bool have_host = false, have_length = false;
  std::size_t at = line_end;
  while (at < head.size()) {
    at += 2;
    if (at >= head.size())
      break;
    std::size_t end = head.find("\r\n", at);
    if (end == std::string_view::npos)
      end = head.size();
    const std::string_view header = head.substr(at, end - at);
    at = end;
    if (header.empty())
      break;
    const auto colon = header.find(':');
    if (colon == std::string_view::npos || colon == 0)
      return false;
    const std::string name = lower(header.substr(0, colon));
    if (name.find_first_of(" \t") != std::string::npos)
      return false;
    const std::string_view value = trim(header.substr(colon + 1));
    if (name == "host") {
      if (have_host)
        return false;
      have_host = true;
      out.host = std::string(value);
    } else if (name == "origin") {
      out.has_origin = true;
    } else if (name == "authorization") {
      out.authorization = std::string(value);
    } else if (name == "content-length") {
      if (!digits(value) || value.size() > 9)
        return false;
      const std::size_t length = std::strtoul(std::string(value).c_str(), nullptr, 10);
      if (have_length && length != out.content_length)
        return false;
      have_length = true;
      out.content_length = length;
    } else if (name == "transfer-encoding") {
      out.chunked = true;
    }
  }
  return true;
}

ReplayServer::~ReplayServer() {
  stop();
}

std::string ReplayServer::token() const {
  std::lock_guard lock(mutex_);
  return token_;
}
std::wstring ReplayServer::info_path() const {
  return options_.info_path;
}
std::wstring ReplayServer::clip_dir() const {
  return options_.clip_dir;
}

bool ReplayServer::start(const ServerOptions& options, std::wstring* error) {
  if (running_.load())
    return true;
  const auto fail = [&](const std::wstring& why) {
    if (have_listener_)
      closesocket(as_socket(listener_));
    have_listener_ = false;
    if (wsa_)
      WSACleanup();
    wsa_ = false;
    port_ = 0;
    if (error)
      *error = why;
    return false;
  };
  options_ = options;
  if (options_.info_path.empty())
    options_.info_path = default_info_path();
  if (options_.clip_dir.empty())
    options_.clip_dir = default_clip_dir();
  if (options_.info_path.empty() || options_.clip_dir.empty())
    return fail(L"LOCALAPPDATA is not set");
  WSADATA data{};
  if (WSAStartup(MAKEWORD(2, 2), &data) != 0)
    return fail(L"Winsock did not start");
  wsa_ = true;
  std::string token = random_token();
  if (token.size() != 32)
    return fail(L"no random token");
  const auto open = [](unsigned short port) {
    SOCKET s = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, nullptr, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
    if (s == INVALID_SOCKET)
      return s;
    // No other program can take the port from under it (or share it).
    BOOL exclusive = TRUE;
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&exclusive), sizeof(exclusive));
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(s, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) != 0 || listen(s, 16) != 0) {
      closesocket(s);
      return INVALID_SOCKET;
    }
    return s;
  };
  SOCKET listener = open(options_.port);
  if (listener == INVALID_SOCKET && options_.port)
    listener = open(0);  // taken (another program, or one closing): any free one, as replay.json says
  if (listener == INVALID_SOCKET)
    return fail(L"could not listen on 127.0.0.1");
  listener_ = static_cast<std::uintptr_t>(listener);
  have_listener_ = true;
  sockaddr_in bound{};
  int bound_size = sizeof(bound);
  if (getsockname(listener, reinterpret_cast<sockaddr*>(&bound), &bound_size) != 0)
    return fail(L"no port");
  port_ = ntohs(bound.sin_port);
  {
    std::lock_guard lock(mutex_);
    token_ = token;
  }
  // Only once it listens: Polaris Navdata may connect as soon as it reads the file.
  const std::string info = "{\"port\":" + std::to_string(port_.load()) + ",\"token\":\"" + token + "\",\"pid\":" +
                           std::to_string(GetCurrentProcessId()) + ",\"app\":\"Polaris Cam\",\"version\":1}\n";
  SecureZeroMemory(token.data(), token.size());
  make_directories(parent_of(options_.info_path));
  if (!write_file_atomic(options_.info_path, info.data(), info.size()))
    return fail(L"could not write " + options_.info_path);
  make_directories(options_.clip_dir);
  stop_ = false;
  running_ = true;
  listen_thread_ = std::thread([this] { listen_loop(); });
  return true;
}

void ReplayServer::stop() {
  if (!running_.exchange(false))
    return;
  stop_ = true;
  if (listen_thread_.joinable())
    listen_thread_.join();
  reap(true);  // each ends within 100 ms: its waits are short
  if (have_listener_)
    closesocket(as_socket(listener_));
  have_listener_ = false;
  // replay.json goes, unless another Polaris Cam has written its own since.
  std::string token = this->token();
  if (!token.empty() && read_small_file(options_.info_path).find("\"token\":\"" + token + "\"") != std::string::npos)
    DeleteFileW(options_.info_path.c_str());
  SecureZeroMemory(token.data(), token.size());
  {
    std::lock_guard lock(mutex_);
    SecureZeroMemory(token_.data(), token_.size());
    token_.clear();
  }
  if (wsa_)
    WSACleanup();
  wsa_ = false;
  port_ = 0;
}

void ReplayServer::reap(bool all) {
  std::list<std::unique_ptr<Connection>> finished;
  {
    std::lock_guard lock(mutex_);
    for (auto it = connections_.begin(); it != connections_.end();) {
      auto next = std::next(it);
      if (all || (*it)->done.load())
        finished.splice(finished.end(), connections_, it);
      it = next;
    }
  }
  for (auto& connection : finished)
    if (connection->thread.joinable())
      connection->thread.join();
}

void ReplayServer::listen_loop() {
  const SOCKET listener = as_socket(listener_);
  while (!stop_.load()) {
    // A short wait, so stop() never has to close a socket another thread is in.
    if (!readable(listener, 200)) {
      reap(false);
      continue;
    }
    SOCKET socket = accept(listener, nullptr, nullptr);
    if (socket == INVALID_SOCKET) {
      Sleep(10);
      continue;
    }
    reap(false);
    std::size_t active = 0;
    {
      std::lock_guard lock(mutex_);
      active = connections_.size();
    }
    if (active >= std::max(1u, options_.max_connections)) {
      ++refused_;
      send_all(socket, http_response(503, error_body("busy")));
      closesocket(socket);
      continue;
    }
    auto connection = std::make_unique<Connection>();
    connection->socket = static_cast<std::uintptr_t>(socket);
    Connection* raw = connection.get();
    {
      std::lock_guard lock(mutex_);
      connections_.push_back(std::move(connection));
    }
    raw->thread = std::thread([this, raw] { serve(raw); });
  }
}

bool ReplayServer::read_request(std::uintptr_t handle, HttpRequest& request, int& error_code) {
  const SOCKET socket = as_socket(handle);
  error_code = 0;
  std::string data;
  const std::uint64_t deadline = GetTickCount64() + options_.read_timeout_ms;
  constexpr std::size_t MaximumHead = 16384, MaximumBody = 65536;
  std::size_t head_end = std::string::npos;
  const auto more = [&]() {
    for (;;) {
      if (stop_.load() || GetTickCount64() >= deadline)
        return false;
      if (readable(socket, 100))
        break;
    }
    char buffer[4096];
    const int got = recv(socket, buffer, sizeof(buffer), 0);
    if (got <= 0)
      return false;
    data.append(buffer, static_cast<std::size_t>(got));
    return true;
  };
  while ((head_end = data.find("\r\n\r\n")) == std::string::npos) {
    if (data.size() > MaximumHead) {
      error_code = 400;
      return false;
    }
    if (!more())
      return false;
  }
  if (!parse_request_head(std::string_view(data).substr(0, head_end + 2), request)) {
    error_code = 400;
    return false;
  }
  if (request.chunked) {
    error_code = 400;
    return false;
  }
  if (request.content_length > MaximumBody) {
    error_code = 413;
    return false;
  }
  const std::size_t body_at = head_end + 4;
  while (data.size() - body_at < request.content_length)
    if (!more())
      return false;
  request.body = data.substr(body_at, request.content_length);
  return true;
}

void ReplayServer::serve(Connection* connection) {
  const SOCKET socket = as_socket(connection->socket);
  HttpRequest request;
  int code = 0;
  std::string response;
  if (read_request(connection->socket, request, code))
    response = respond(request);
  else if (code)
    response = http_response(code, error_body(code == 413 ? "too large" : "not a request this takes"));
  if (!response.empty() && send_all(socket, response)) {
    // The client closes first (it has the whole answer, Connection: close), so
    // the port is left free at once, not held by this side's TIME_WAIT.
    const std::uint64_t until = GetTickCount64() + 1000;
    char sink[512];
    while (!stop_.load() && GetTickCount64() < until)
      if (readable(socket, 50) && recv(socket, sink, sizeof(sink), 0) <= 0)
        break;
  }
  shutdown(socket, SD_BOTH);
  closesocket(socket);
  connection->done = true;
}

std::string ReplayServer::respond(const HttpRequest& request) {
  const auto refuse = [&](int code, const char* why, bool challenge = false) {
    ++refused_;
    return http_response(code, error_body(why), challenge);
  };
  // A web page's request (fetch, a form, a CORS preflight) always has an Origin.
  if (request.has_origin)
    return refuse(403, "requests from web pages are not taken");
  const std::string host = lower(request.host), port = ":" + std::to_string(this->port());
  if (host != "127.0.0.1" && host != "localhost" && host != "127.0.0.1" + port && host != "localhost" + port)
    return refuse(403, "only 127.0.0.1 is served");
  const std::string_view authorization = request.authorization;
  const bool bearer = authorization.size() > 7 && lower(authorization.substr(0, 7)) == "bearer ";
  if (!bearer || !same_token(trim(authorization.substr(7)), token()))
    return refuse(401, "the token in replay.json is needed (Authorization: Bearer)", true);
  if (request.path == "/replay/status") {
    if (request.method != "GET")
      return http_response(405, error_body("GET only"));
    return http_response(200, status_json());
  }
  if (request.path == "/replay/clip") {
    if (request.method != "POST")
      return http_response(405, error_body("POST only"));
    int code = 200;
    const std::string body = clip(request, code);
    return http_response(code, body);
  }
  return http_response(404, error_body("not found"));
}

std::string ReplayServer::status_json() {
  std::array<CamStats, Cams> stats{};
  unsigned with_pictures = 0;
  for (unsigned cam = 0; cam < Cams; ++cam) {
    stats[cam] = buffer_.stats(cam);
    if (stats[cam].frames)
      with_pictures |= 1u << cam;
  }
  const unsigned mask = options_.cams ? options_.cams() : with_pictures;
  const auto options = buffer_.options();
  std::string out = "{\"ok\":true,\"app\":\"Polaris Cam\",\"pid\":" + std::to_string(GetCurrentProcessId()) +
                    ",\"port\":" + std::to_string(port()) + ",\"qpc_us\":" + std::to_string(qpc_now_us()) + ",\"cams\":[";
  bool first = true;
  for (unsigned cam = 0; cam < Cams; ++cam)
    if ((mask >> cam) & 1u) {
      out += (first ? "" : ",") + std::to_string(cam);
      first = false;
    }
  const auto list = [&](auto value) {
    std::string items;
    for (unsigned cam = 0; cam < Cams; ++cam)
      items += (cam ? "," : "") + std::to_string(value(stats[cam]));
    return "[" + items + "]";
  };
  out += "],\"buffered_ms\":" + list([](const CamStats& s) { return s.buffered_ms(); });
  out += ",\"frames\":" + list([](const CamStats& s) { return s.frames; });
  out += ",\"keyframes\":" + list([](const CamStats& s) { return s.keys; });
  out += ",\"latest_qpc_us\":" + list([](const CamStats& s) { return s.last_qpc_us; });
  out += ",\"bytes\":" + std::to_string(buffer_.total_bytes()) + ",\"max_bytes\":" + std::to_string(options.max_bytes) +
         ",\"window_ms\":" + std::to_string(options.window_ms) + ",\"clips\":" + std::to_string(clips_.load()) + "}";
  return out;
}

std::string ReplayServer::clip(const HttpRequest& request, int& code) {
  std::map<std::string, Number> json;
  if (!parse_flat_json(request.body, json)) {
    code = 400;
    return error_body("the body is not a flat JSON object");
  }
  const auto field = [&](const char* key) -> const Number* {
    const auto it = json.find(key);
    return it == json.end() ? nullptr : &it->second;
  };
  unsigned cam = 0;
  if (const Number* n = field("cam")) {
    if (!n->integer || n->negative || n->u >= Cams) {
      code = 400;
      return error_body("cam is 0 to 3");
    }
    cam = static_cast<unsigned>(n->u);
  }
  const Number* touchdown_field = field("touchdown_qpc_us");
  if (!touchdown_field || !touchdown_field->integer || touchdown_field->negative || !touchdown_field->u) {
    code = 400;
    return error_body("touchdown_qpc_us is needed (QueryPerformanceCounter in microseconds)");
  }
  const std::uint64_t touchdown = touchdown_field->u, now = qpc_now_us();
  if (touchdown > now + 60000000ull) {
    code = 400;
    return error_body("touchdown_qpc_us is not on this computer's clock");
  }
  const auto milliseconds = [&](const char* key, unsigned fallback, unsigned most) {
    const Number* n = field(key);
    if (!n || n->negative || !std::isfinite(n->d))
      return std::min(fallback, most);
    return static_cast<unsigned>(std::min(n->d, static_cast<double>(most)));
  };
  const unsigned before = milliseconds("before_ms", options_.default_before_ms, options_.max_before_ms);
  const unsigned after = milliseconds("after_ms", options_.default_after_ms, options_.max_after_ms);
  double slow = 1;
  if (const Number* n = field("slow"); n && !n->negative && std::isfinite(n->d))
    slow = std::clamp(n->d, 1.0, 4.0);
  const std::uint64_t start = touchdown > std::uint64_t{before} * 1000 ? touchdown - std::uint64_t{before} * 1000 : 0;
  const std::uint64_t end = touchdown + std::uint64_t{after} * 1000;
  // Until the camera has a picture from the clip's end, or the clock is well
  // past it (a camera that stopped): on this connection's own thread.
  const std::uint64_t give_up = end + std::uint64_t{options_.grace_ms} * 1000;
  while (!stop_.load()) {
    if (buffer_.wait_for(cam, end, 100) || qpc_now_us() >= give_up)
      break;
  }
  if (stop_.load()) {
    code = 503;
    return error_body("Polaris Cam is closing");
  }
  Clip pictures;
  if (!buffer_.extract_clip(cam, start, end, pictures)) {
    code = 404;
    return error_body("no pictures of camera " + std::to_string(cam + 1) + " kept for that time (its replay on, and the camera live?)");
  }
  std::vector<MuxFrame> frames;
  frames.reserve(pictures.frames.size());
  for (std::size_t k = 0; k < pictures.frames.size(); ++k) {
    const auto& bytes = *pictures.frames[k].bytes;
    frames.push_back({bytes.data(), bytes.size(), pictures.frames[k].key,
                      static_cast<std::uint64_t>(std::llround(static_cast<double>(pictures.durations_us[k]) * slow))});
  }
  std::vector<unsigned char> file;
  MuxResult made;
  std::string why;
  if (!mux_mp4(frames, file, &made, &why)) {
    code = 500;
    return error_body("the clip could not be made: " + why);
  }
  std::wstring path;
  {
    std::lock_guard lock(write_mutex_);
    if (!make_directories(options_.clip_dir)) {
      code = 500;
      return error_body("the replays folder could not be made");
    }
    const std::wstring name = clip_file_name(cam), stem = name.substr(0, name.size() - 4);
    path = options_.clip_dir + L"\\" + name;
    for (unsigned n = 2; GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES && n < 1000; ++n)
      path = options_.clip_dir + L"\\" + stem + L"-" + std::to_wstring(n) + L".mp4";
    if (!write_file_atomic(path, file.data(), file.size())) {
      code = 500;
      return error_body("the clip could not be written");
    }
    prune_clips(options_.clip_dir, std::max(1u, options_.keep_clips));
  }
  ++clips_;
  code = 200;
  char slow_text[32];
  std::snprintf(slow_text, sizeof(slow_text), "%.3g", slow);
  return "{\"ok\":true,\"path\":\"" + json_escape(to_utf8(path)) + "\",\"frames\":" + std::to_string(made.samples) +
         ",\"keyframes\":" + std::to_string(made.keys) + ",\"duration_ms\":" + std::to_string(made.duration_us / 1000) +
         ",\"cam\":" + std::to_string(cam) + ",\"start_qpc_us\":" + std::to_string(pictures.start_qpc_us) +
         ",\"end_qpc_us\":" + std::to_string(pictures.end_qpc_us) + ",\"touchdown_qpc_us\":" + std::to_string(touchdown) +
         ",\"width\":" + std::to_string(made.width) + ",\"height\":" + std::to_string(made.height) +
         ",\"bytes\":" + std::to_string(file.size()) + ",\"slow\":" + slow_text + "}";
}
}  // namespace polaris_cam::replay
