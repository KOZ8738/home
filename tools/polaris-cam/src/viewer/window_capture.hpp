// Polaris Cam: the pictures a window shows, one by one (Windows Graphics Capture).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// For motion control (motion_take.hpp): the simulator's own game window, as
// the desktop compositor gets it from the game, so with everything the game
// draws (DLSS, post-processing) and nothing that lies over it. Windows hands
// over each picture the window presents with the time it was composed
// (QueryPerformanceCounter's clock); next() takes them in order, never
// waiting. The pointer is left out and, where Windows allows it (Windows 11),
// the yellow border too.
//
// A picture is the whole window, title bar and frame with it when it has
// them; client() says where the game's own picture is in it.
#pragma once
#include <d3d11.h>
#include <windows.h>
#include <cstdint>
#include <memory>
#include <string>
#include "motion_failure.hpp"

namespace polaris_cam::motion {
struct CapturedPicture {
  ID3D11Texture2D* texture = nullptr;  // the window's; good until the next next() or release()
  std::int64_t time_us = 0;            // when it was composed, QueryPerformanceCounter in microseconds
  unsigned width = 0, height = 0;      // of the window's picture in the texture
};

class WindowCapture {
 public:
  WindowCapture();
  ~WindowCapture();
  WindowCapture(const WindowCapture&) = delete;
  WindowCapture& operator=(const WindowCapture&) = delete;

  // On the calling thread (COM set up, multithreaded), for good: next() and
  // close() from the same one. The device is made on `adapter` when given.
  bool open(HWND window, bool has_adapter, LUID adapter, std::wstring& why);
  void close() noexcept;
  bool is_open() const noexcept;
  // The next picture the window presented, when one waits.
  bool next(CapturedPicture& out);
  // The picture next() gave goes back to Windows.
  void release() noexcept;
  // Where the window's client area is in a picture of that size. False when
  // the window is gone, minimised or has no area.
  bool client(unsigned width, unsigned height, D3D11_BOX& box) const noexcept;

  ID3D11Device* device() const noexcept;
  ID3D11DeviceContext* context() const noexcept;
  bool border_removed() const noexcept;
  bool cursor_removed() const noexcept;
  // Windows hands over every picture the window presents (Windows 11 24H2);
  // false: about sixty a second at most.
  bool every_picture() const noexcept;
  std::uint64_t pictures() const noexcept;  // taken so far

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// The simulator's game window: the largest visible top-level window of that
// process by the size it has, or will have again when restored
// (pick_game_window, motion_failure.hpp). Null when it has none, or when that
// window is minimised or 0 in size: never a smaller window beside it.
HWND main_window_of(DWORD process) noexcept;

// Whether a window can be recorded from, read only: IsIconic, DWMWA_CLOAKED
// and GetClientRect, nothing that shows, restores, focuses or sends a message
// to it. A minimised MSFS may hang in D3D12; a call that waited on its thread
// would hang this one too. A window that is gone is not found.
GameWindowState window_state(HWND window) noexcept;
// The same for a process's game window, chosen as main_window_of chooses it:
// a minimised game window is minimised even with a panel open beside it.
GameWindowState game_window_state(DWORD process) noexcept;
}  // namespace polaris_cam::motion
