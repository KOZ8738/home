// Polaris Cam: the last minute of each camera's H.264 (replay_buffer.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include "replay_buffer.hpp"
#include <windows.h>
#include <algorithm>
#include <chrono>
#include "mp4_muxer.hpp"

namespace polaris_cam::replay {
std::uint64_t qpc_ticks_to_us(std::uint64_t ticks, std::uint64_t frequency) noexcept {
  if (!frequency)
    return 0;
  // ticks * 1000000 overflows 64 bits after a few weeks of a 10 MHz counter:
  // whole seconds first, then the rest (below one second's ticks) in 128 bits.
  const std::uint64_t seconds = ticks / frequency, rest = ticks % frequency;
  return seconds * 1000000 + static_cast<std::uint64_t>(static_cast<unsigned __int128>(rest) * 1000000 / frequency);
}

std::uint64_t qpc_now_us() noexcept {
  static const std::uint64_t frequency = [] {
    LARGE_INTEGER f{};
    return QueryPerformanceFrequency(&f) && f.QuadPart > 0 ? static_cast<std::uint64_t>(f.QuadPart) : 0;
  }();
  LARGE_INTEGER now{};
  if (!frequency || !QueryPerformanceCounter(&now))
    return 0;
  return qpc_ticks_to_us(static_cast<std::uint64_t>(now.QuadPart), frequency);
}

ReplayBuffer::ReplayBuffer(const BufferOptions& options) : options_(options) {}

void ReplayBuffer::set_options(const BufferOptions& options) {
  std::lock_guard lock(mutex_);
  options_ = options;
  for (unsigned cam = 0; cam < Cams; ++cam)
    trim_locked(cam);
}

BufferOptions ReplayBuffer::options() const {
  std::lock_guard lock(mutex_);
  return options_;
}

bool ReplayBuffer::append(unsigned cam, std::uint64_t qpc_us, const unsigned char* data, std::size_t size) {
  if (cam >= Cams || !data || !size)
    return false;
  // Read and copied before the lock: a clip being taken is never held up.
  const UnitScan scan = scan_units(data, size);
  Frame frame;
  frame.qpc_us = qpc_us;
  frame.key = scan.idr && scan.sps && scan.pps;
  std::vector<unsigned char> params;
  if (frame.key) {
    std::vector<unsigned char> sps, pps;
    parameter_units(data, size, sps, pps);
    params = std::move(sps);
    params.push_back(0xFF);  // (no unit ends with 0xFF 0x00 0x00: the two cannot run together)
    params.insert(params.end(), pps.begin(), pps.end());
  }
  frame.bytes = std::make_shared<const std::vector<unsigned char>>(data, data + size);
  {
    std::lock_guard lock(mutex_);
    auto& c = cams_[cam];
    if (c.frames.empty() && !frame.key) {
      ++dropped_;  // nothing to decode it from
      return false;
    }
    if (frame.key) {
      if (!c.params.empty() && params != c.params)
        ++c.segment;
      c.params = std::move(params);
    }
    frame.segment = c.segment;
    if (!c.frames.empty()) {
      auto& last = c.frames.back();
      if (frame.qpc_us <= last.qpc_us)
        frame.qpc_us = last.qpc_us + 1;  // the clock never goes back here
      last.duration_ms = static_cast<unsigned>(std::clamp<std::uint64_t>(frame.qpc_us - last.qpc_us, MinimumFrameUs, MaximumFrameUs) / 1000);
      frame.duration_ms = last.duration_ms;
    } else {
      frame.duration_ms = static_cast<unsigned>(NominalFrameUs / 1000);
    }
    const std::size_t added = cost(frame);
    c.bytes += added;
    total_ += added;
    c.frames.push_back(std::move(frame));
    trim_locked(cam);
  }
  appended_.notify_all();
  return true;
}

// The oldest group of pictures of cam: its key picture and what follows up to
// the next key picture (or all, when there is no other).
void ReplayBuffer::drop_front_group_locked(unsigned cam) {
  auto& c = cams_[cam];
  do {
    const std::size_t gone = cost(c.frames.front());
    c.bytes -= gone;
    total_ -= gone;
    c.frames.pop_front();
    ++evicted_;
  } while (!c.frames.empty() && !c.frames.front().key);
}

void ReplayBuffer::trim_locked(unsigned cam) {
  auto& c = cams_[cam];
  if (!c.frames.empty()) {
    const std::uint64_t newest = c.frames.back().qpc_us, window = std::uint64_t{options_.window_ms} * 1000;
    const std::uint64_t start = newest > window ? newest - window : 0;
    for (;;) {
      std::size_t next = 1;
      while (next < c.frames.size() && !c.frames[next].key)
        ++next;
      if (next < c.frames.size()) {
        // The next group still starts within reach of the window's start: this one goes.
        if (c.frames[next].qpc_us > start)
          break;
        drop_front_group_locked(cam);
        continue;
      }
      // One group only, longer than twice the window: an encoder that made no
      // key picture for that long. Let it go; the next key picture starts again.
      if (newest - c.frames.front().qpc_us > 2 * window)
        clear_locked(cam);
      break;
    }
  }
  // All cameras together: the oldest group of whichever has the oldest picture.
  while (total_ > options_.max_bytes) {
    unsigned oldest = Cams;
    for (unsigned i = 0; i < Cams; ++i)
      if (!cams_[i].frames.empty() && (oldest == Cams || cams_[i].frames.front().qpc_us < cams_[oldest].frames.front().qpc_us))
        oldest = i;
    if (oldest == Cams)
      break;
    drop_front_group_locked(oldest);
  }
}

void ReplayBuffer::clear_locked(unsigned cam) {
  auto& c = cams_[cam];
  evicted_ += c.frames.size();
  total_ -= c.bytes;
  c.frames.clear();
  c.bytes = 0;
  c.params.clear();
  ++c.segment;
}

bool ReplayBuffer::extract_clip(unsigned cam, std::uint64_t start_qpc_us, std::uint64_t end_qpc_us, Clip& out) const {
  out = Clip{};
  out.cam = cam;
  if (cam >= Cams || end_qpc_us < start_qpc_us)
    return false;
  {
    std::lock_guard lock(mutex_);
    const auto& f = cams_[cam].frames;
    const auto later = [](std::uint64_t t, const Frame& frame) { return t < frame.qpc_us; };
    const auto after_end = std::upper_bound(f.begin(), f.end(), end_qpc_us, later);
    if (after_end == f.begin())
      return false;  // nothing taken by then
    const std::size_t last = static_cast<std::size_t>(after_end - f.begin()) - 1;
    const auto after_start = std::upper_bound(f.begin(), f.end(), start_qpc_us, later);
    std::size_t first = after_start == f.begin() ? 0 : static_cast<std::size_t>(after_start - f.begin()) - 1;
    // Back to the key picture the start depends on (what is kept starts on one).
    while (first > 0 && !f[first].key)
      --first;
    if (!f[first].key)
      return false;
    const std::uint32_t segment = f[last].segment;
    if (f[first].segment != segment) {
      std::size_t k = first;
      while (k <= last && !(f[k].key && f[k].segment == segment))
        ++k;
      if (k > last)
        return false;
      first = k;
    }
    out.frames.assign(f.begin() + static_cast<std::ptrdiff_t>(first), f.begin() + static_cast<std::ptrdiff_t>(last) + 1);
  }
  const std::size_t n = out.frames.size();
  out.durations_us.resize(n);
  for (std::size_t k = 0; k < n; ++k) {
    std::uint64_t d = NominalFrameUs;
    if (k + 1 < n)
      d = out.frames[k + 1].qpc_us - out.frames[k].qpc_us;
    else if (k > 0)
      d = out.durations_us[k - 1];
    out.durations_us[k] = std::clamp(d, MinimumFrameUs, MaximumFrameUs);
    out.frames[k].duration_ms = static_cast<unsigned>(out.durations_us[k] / 1000);
  }
  out.start_qpc_us = out.frames.front().qpc_us;
  out.end_qpc_us = out.frames.back().qpc_us + out.durations_us.back();
  return true;
}

bool ReplayBuffer::wait_for(unsigned cam, std::uint64_t qpc_us, unsigned timeout_ms) const {
  if (cam >= Cams)
    return false;
  std::unique_lock lock(mutex_);
  return appended_.wait_for(lock, std::chrono::milliseconds(timeout_ms), [&] {
    const auto& f = cams_[cam].frames;
    return !f.empty() && f.back().qpc_us >= qpc_us;
  });
}

CamStats ReplayBuffer::stats(unsigned cam) const {
  CamStats s;
  if (cam >= Cams)
    return s;
  std::lock_guard lock(mutex_);
  const auto& c = cams_[cam];
  s.frames = c.frames.size();
  s.bytes = c.bytes;
  for (const auto& frame : c.frames)
    s.keys += frame.key ? 1 : 0;
  if (!c.frames.empty()) {
    s.first_qpc_us = c.frames.front().qpc_us;
    s.last_qpc_us = c.frames.back().qpc_us;
  }
  return s;
}

std::size_t ReplayBuffer::total_bytes() const {
  std::lock_guard lock(mutex_);
  return total_;
}
std::uint64_t ReplayBuffer::evicted_frames() const {
  std::lock_guard lock(mutex_);
  return evicted_;
}
std::uint64_t ReplayBuffer::dropped_frames() const {
  std::lock_guard lock(mutex_);
  return dropped_;
}
void ReplayBuffer::clear(unsigned cam) {
  if (cam >= Cams)
    return;
  std::lock_guard lock(mutex_);
  clear_locked(cam);
}
void ReplayBuffer::clear() {
  std::lock_guard lock(mutex_);
  for (unsigned cam = 0; cam < Cams; ++cam)
    clear_locked(cam);
}
}  // namespace polaris_cam::replay
