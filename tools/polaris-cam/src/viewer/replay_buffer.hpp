// Polaris Cam: the last minute of each camera's H.264, kept in memory for an instant replay.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The back office's encoder (remote_stream.hpp, h264_encoder.hpp) already makes
// each camera's pictures as H.264 on the graphics card; for a camera whose
// replay is on, every picture it makes is also kept here (and the encoder stays
// open for it with nobody watching, or no connection at all). Nothing is
// encoded twice: a camera that is also sent goes to both from the one encoder.
//
// Each picture is kept as the encoder made it (Annex-B), with the moment it
// was taken on the shared clock: QueryPerformanceCounter in microseconds,
// which is what Node.js's process.hrtime.bigint() / 1000n reads on Windows
// (libuv's uv_hrtime is QPC too). Polaris Navdata stamps a touchdown with that
// clock, so the clip asked for lines up with the pictures to the millisecond,
// across the two programs, with no wall clock involved.
//
// Kept: at least the last window_ms of each camera (whole groups of pictures,
// from a key picture to the next, go at once, so what is kept always starts
// on a key picture), and never more than max_bytes for all four together: past
// that, the oldest group of whichever camera has the oldest goes first. A
// picture that does not follow a key picture kept (the first ones after a
// start) is not kept: nothing here is ever undecodable.
#pragma once
#include <array>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <vector>

namespace polaris_cam::replay {
inline constexpr unsigned Cams = 4;

// --- the shared clock --------------------------------------------------------------
// ticks of a counter of frequency ticks a second, in microseconds, without the
// overflow of ticks * 1000000 (split: whole seconds, then the rest).
std::uint64_t qpc_ticks_to_us(std::uint64_t ticks, std::uint64_t frequency) noexcept;
// QueryPerformanceCounter now, in microseconds.
std::uint64_t qpc_now_us() noexcept;

struct BufferOptions {
  unsigned window_ms = 60000;               // at least this much of each camera
  std::size_t max_bytes = std::size_t{128} << 20;  // all cameras together, pictures and their bookkeeping
};

struct Frame {
  std::uint64_t qpc_us = 0;
  unsigned duration_ms = 0;  // until the next picture (10..500); the newest: as the one before
  bool key = false;          // an IDR with its SPS and PPS: a clip can start here
  std::uint32_t segment = 0;  // one encoder session (another SPS or PPS: the next)
  // Annex-B, as the encoder made it; shared, never changed once kept, so a
  // clip takes its pictures without copying them (or holding up the encoder).
  std::shared_ptr<const std::vector<unsigned char>> bytes;
};

// A clip: whole pictures from a key picture on, all of one encoder session.
struct Clip {
  unsigned cam = 0;
  std::vector<Frame> frames;
  std::vector<std::uint64_t> durations_us;  // each picture's, clamped to 10..500 ms
  std::uint64_t start_qpc_us = 0;  // the first picture's
  std::uint64_t end_qpc_us = 0;    // the last picture's end
};

struct CamStats {
  std::size_t frames = 0, keys = 0, bytes = 0;
  std::uint64_t first_qpc_us = 0, last_qpc_us = 0;
  std::uint64_t buffered_ms() const noexcept { return frames ? (last_qpc_us - first_qpc_us) / 1000 : 0; }
};

inline constexpr std::uint64_t MinimumFrameUs = 10000, MaximumFrameUs = 500000, NominalFrameUs = 33333;

class ReplayBuffer {
 public:
  explicit ReplayBuffer(const BufferOptions& options = {});
  ReplayBuffer(const ReplayBuffer&) = delete;
  ReplayBuffer& operator=(const ReplayBuffer&) = delete;

  // Another window or limit: what no longer fits goes at once.
  void set_options(const BufferOptions& options);
  BufferOptions options() const;
  // A picture the encoder made (Annex-B), taken at qpc_us. False when it is
  // not kept (it does not follow a key picture kept; a camera out of range).
  bool append(unsigned cam, std::uint64_t qpc_us, const unsigned char* data, std::size_t size);
  // The pictures of cam from the last key picture at or before start_qpc_us
  // (or the first kept, if start is before it) to the last one taken at or
  // before end_qpc_us. Spanning two encoder sessions, it keeps to the newer
  // (from its first key picture). False when there is none.
  bool extract_clip(unsigned cam, std::uint64_t start_qpc_us, std::uint64_t end_qpc_us, Clip& out) const;
  // Waits (at most timeout_ms) until cam has a picture taken at or after
  // qpc_us. True when it has.
  bool wait_for(unsigned cam, std::uint64_t qpc_us, unsigned timeout_ms) const;
  CamStats stats(unsigned cam) const;
  std::size_t total_bytes() const;
  std::uint64_t evicted_frames() const;
  std::uint64_t dropped_frames() const;  // not kept: no key picture before them
  void clear(unsigned cam);
  void clear();
  // What a kept picture counts against max_bytes: its bytes and its bookkeeping.
  static std::size_t cost(const Frame& frame) noexcept { return (frame.bytes ? frame.bytes->size() : 0) + sizeof(Frame) + 64; }

 private:
  struct Cam {
    std::deque<Frame> frames;
    std::size_t bytes = 0;
    std::uint32_t segment = 0;
    std::vector<unsigned char> params;  // the last key picture's SPS and PPS
  };
  void trim_locked(unsigned cam);
  void drop_front_group_locked(unsigned cam);
  void clear_locked(unsigned cam);

  mutable std::mutex mutex_;
  mutable std::condition_variable appended_;
  BufferOptions options_;
  std::array<Cam, Cams> cams_{};
  std::size_t total_ = 0;
  std::uint64_t evicted_ = 0, dropped_ = 0;
};
}  // namespace polaris_cam::replay
