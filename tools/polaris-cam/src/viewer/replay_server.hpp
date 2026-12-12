// Polaris Cam: the instant replay's door on this PC, for Polaris Navdata.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// A small HTTP/1.1 server on 127.0.0.1 only (port 2051, or any free one when
// that is taken), so Polaris Navdata can ask for a clip of a touchdown it just
// saw: the camera's pictures from before_ms before it to after_ms after it,
// written as an .mp4 (mp4_muxer.hpp) to %LOCALAPPDATA%\Polaris Cam\replays,
// where OBS's Media Source plays it. The newest 20 clips are kept.
//
// Nothing on the network reaches it, and no web page either:
// - a random 128-bit token is made at each start and written, with the port
//   and this process's id, to %LOCALAPPDATA%\Polaris Cam\replay.json
//   ({"port":2051,"token":"<32 hex>","pid":1234}), which only this Windows user
//   can read; every request has to carry it (Authorization: Bearer <token>,
//   compared in constant time), or it is refused with 401;
// - any request with an Origin header (a browser's, which a page cannot leave
//   out of a POST or a CORS request) is refused with 403 before anything else,
//   and so is one whose Host is not 127.0.0.1 or localhost (DNS rebinding);
// - the file is removed when Polaris Cam closes.
//
//   GET  /replay/status -> {"ok":true,"cams":[0],"qpc_us":...,"buffered_ms":[4 numbers],...}
//   POST /replay/clip   {"cam":0,"touchdown_qpc_us":...,"before_ms":20000,"after_ms":8000,"slow":1}
//        -> {"ok":true,"path":"C:\\...\\replay-...-cam1.mp4","frames":...,"duration_ms":...,"cam":0,
//            "start_qpc_us":...,"end_qpc_us":...}
//
// touchdown_qpc_us is on the shared clock (replay_buffer.hpp: QPC in µs, Node's
// process.hrtime.bigint() / 1000n). A clip request waits, on its own
// connection's thread (never the window's or an encoder's), until the camera
// has a picture from after_ms after the touchdown, or until the clock is past
// that by grace_ms (a camera that stopped), and then takes what there is. The
// clip starts on the key picture at or before its start, so it always plays
// from its first frame. slow (1 to 4) makes each picture last that many
// times longer.
#pragma once
#include <atomic>
#include <cstdint>
#include <functional>
#include <list>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include "replay_buffer.hpp"

namespace polaris_cam::replay {
inline constexpr unsigned short DefaultPort = 2051;
// %LOCALAPPDATA%\Polaris Cam (empty when LOCALAPPDATA is not set), its replay.json and its replays folder.
std::wstring default_replay_folder();
std::wstring default_info_path();
std::wstring default_clip_dir();
std::string to_utf8(std::wstring_view text);

struct ServerOptions {
  unsigned short port = DefaultPort;  // 0: any free port; taken: any free port (replay.json says which)
  std::wstring info_path;             // empty: default_info_path()
  std::wstring clip_dir;              // empty: default_clip_dir()
  unsigned keep_clips = 20;
  unsigned default_before_ms = 20000, default_after_ms = 8000;
  unsigned max_before_ms = 60000, max_after_ms = 30000;
  unsigned grace_ms = 3000;
  unsigned max_connections = 8;
  unsigned read_timeout_ms = 5000;  // a request's headers and body
  // The cameras whose replay is on (a mask), for the status; null: those with pictures kept.
  std::function<unsigned()> cams;
};

// A request as read off the connection.
struct HttpRequest {
  std::string method, target, path, version, host, authorization, body;
  bool has_origin = false;
  bool chunked = false;
  std::size_t content_length = 0;
};
// The request line and headers (up to the empty line). False when it is not HTTP.
bool parse_request_head(std::string_view head, HttpRequest& out);

class ReplayServer {
 public:
  explicit ReplayServer(ReplayBuffer& buffer) : buffer_(buffer) {}
  ~ReplayServer();
  ReplayServer(const ReplayServer&) = delete;
  ReplayServer& operator=(const ReplayServer&) = delete;

  // Listens, then writes replay.json. False (and why) when it could not.
  bool start(const ServerOptions& options, std::wstring* error = nullptr);
  // Stops listening, ends the requests that wait (a clip asked for gets 503),
  // and removes replay.json if it is still this one's.
  void stop();
  bool running() const noexcept { return running_.load(); }
  unsigned short port() const noexcept { return port_.load(); }
  std::string token() const;
  std::wstring info_path() const;
  std::wstring clip_dir() const;
  std::uint64_t clips_written() const noexcept { return clips_.load(); }
  std::uint64_t refused() const noexcept { return refused_.load(); }
  // The whole response to a request (status line, headers, JSON). A clip waits.
  std::string respond(const HttpRequest& request);

 private:
  struct Connection {
    std::thread thread;
    std::uintptr_t socket = 0;
    std::atomic<bool> done{false};
  };
  void listen_loop();
  void serve(Connection* connection);
  bool read_request(std::uintptr_t socket, HttpRequest& request, int& error_code);
  std::string status_json();
  std::string clip(const HttpRequest& request, int& code);
  void reap(bool all);

  ReplayBuffer& buffer_;
  ServerOptions options_;
  std::atomic<bool> running_{false}, stop_{false};
  std::atomic<unsigned short> port_{0};
  std::uintptr_t listener_ = 0;
  bool have_listener_ = false;
  bool wsa_ = false;
  std::thread listen_thread_;
  mutable std::mutex mutex_;  // connections_, token_
  std::list<std::unique_ptr<Connection>> connections_;
  std::string token_;
  std::mutex write_mutex_;  // one clip written at a time
  std::atomic<std::uint64_t> clips_{0}, refused_{0};
};
}  // namespace polaris_cam::replay
