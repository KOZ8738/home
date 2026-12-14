// Polaris Cam: motion control's part of the self-test (selftest.cpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#pragma once
#include <windows.h>
#include <memory>
#include <string>

namespace polaris_cam::motion_test {
// The arithmetic (the path, what a take reads from its pictures, the level
// frame) and the bridge's camera session against a stand-in for SimConnect.
// Prints PASS and FAIL lines as the self-test does; returns how many failed.
int verify();

// A stand-in for the simulator, for the window's 運動控制測試 to be run
// against without one: a game window of this process that draws a room from
// the camera it was last given, and the bridge's own camera session
// (motion_camera.hpp) on the motion block, talking to a SimConnect of the
// stand-in's that keeps that camera. Its user has a view of their own while
// nobody holds the camera: the game window's message WM_APP + 1 (wParam 0, 1
// or 2) moves it, for a path's start and end to be marked from.
struct StandInOptions {
  unsigned width = 1280, height = 720;  // the game window's client area
  bool popup = false;                   // no title bar or frame
  double fps = 60;                      // frames drawn a second
  unsigned latency = 1;                 // frames after a pose is given before one is drawn from it
  unsigned accumulate = 4;              // frames a picture is the mean of (what DLSS or TAA gathers); 1: none
  bool generated = false;               // every frame shown twice, as frame generation would
  // How this simulator takes a pose (motion_link.hpp, Convention): 0 as
  // measured in MSFS 2024 1.9 (x to the left, pitch down +, the yaw in the
  // field called Bank), 1 as the header names them (x to the right, the yaw in
  // Heading), 2 as 0 with the yaw to the left + and the pitch up +.
  unsigned variant = 0;
  bool no_world = false;    // the camera is not read back in the world's referential
  bool no_echo = false;     // nor, as it was given, on the aircraft
  unsigned acquired = 1;    // what the simulator answers a request for its camera with (Acquired)
  bool look_refused = false;  // the camera is not told while it is not this client's
  unsigned steal = 0;         // after this many cameras given, another add-on takes the camera; 0: never
  std::wstring truth_path;  // written when it stops: the pose each camera given really was
};
class StandIn {
 public:
  StandIn();
  ~StandIn();
  bool start(const StandInOptions& options, bool has_adapter, LUID adapter);
  void stop();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// A take's files against the stand-in's truth: picture N of the .mp4 shows
// the camera line N of the .csv says, and that line's pose is where the
// stand-in's camera really was. Returns how many checks failed.
int check_take(const std::wstring& json_path, const std::wstring& truth_path);
// Picture `index` of an .mp4 as a grey .bmp (for test/verify_motion_import.py). 0 when written.
int dump_picture(const std::wstring& mp4_path, unsigned index, const std::wstring& bmp_path);
}  // namespace polaris_cam::motion_test
