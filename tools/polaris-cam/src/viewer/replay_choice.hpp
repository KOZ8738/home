// Polaris Cam: the cameras the instant replay keeps (the window's 落地重播 choice).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#pragma once
#include <cstdint>

namespace polaris_cam {
// The cameras the instant replay keeps pictures of, one bit each (bit 0 the
// first): those chosen (the window's 落地重播, the ini's [replay] cameras) that
// are ticked; when none of them is, the first ticked camera, so that a landing
// still has pictures while any camera is on. None while no camera is ticked.
// Polaris Navdata asks for them (GET /replay/status) and cuts the first.
inline std::uint32_t replay_cameras(std::uint32_t chosen, std::uint32_t ticked) noexcept {
  const std::uint32_t kept = chosen & ticked;
  return kept ? kept : ticked & (0u - ticked);
}
// The first camera of a mask (0 for camera 1), or `none` when it has none.
inline unsigned first_camera(std::uint32_t mask, unsigned none = 0) noexcept {
  for (unsigned camera = 0; camera < 32; ++camera)
    if ((mask >> camera) & 1u)
      return camera;
  return none;
}
}  // namespace polaris_cam
