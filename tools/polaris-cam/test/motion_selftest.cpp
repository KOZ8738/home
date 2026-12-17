// Polaris Cam: motion control's part of the self-test (motion_selftest.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include "motion_selftest.hpp"
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <vector>
#include "../src/camera/motion_camera.hpp"
#include "../src/shared/motion_link.hpp"
#include "../src/viewer/camera_addons.hpp"
#include "../src/viewer/motion_analysis.hpp"
#include "../src/viewer/motion_batch.hpp"
#include "../src/viewer/motion_plan.hpp"
// MSVC's rpcndr.h defines `small` as a macro. These tests use it as a name.
#ifdef small
#undef small
#endif

namespace polaris_cam::motion_test {
namespace {
using namespace polaris_cam::motion;

int failures = 0;
void expect(bool ok, const char* what) {
  std::printf("%s  %s\n", ok ? "PASS" : "FAIL", what);
  if (!ok)
    ++failures;
}
bool close_to(double a, double b, double tolerance = 1e-9) {
  return std::abs(a - b) <= tolerance;
}
constexpr double Pi = 3.14159265358979323846, Radians = Pi / 180.0;

// --- a simulator's camera and SimConnect, for the bridge's session -----------------
// What the stand-in's simulator answers through the functions of Api. One of
// it: SimConnect's functions take no pointer to whose they are.
// The views the stand-in's user can have (the game window's message
// UserViewMessage, wParam which): the one it starts with, and two to mark a
// path's start and end with.
constexpr UINT UserViewMessage = WM_APP + 1;
constexpr double UserPoses[3][PoseValues]{{0.5, 2.0, -15.0, -3.0, 20.0, 0.0, 0.9},
                                          {-3.0, 2.5, -14.0, 4.0, 6.0, 0.0, 0.80},
                                          {2.5, 3.5, -8.0, 6.0, -4.0, 1.5, 0.62}};
struct FakeSim {
  std::mutex mutex;
  // How it is made (StandInOptions).
  unsigned variant = 0;
  bool no_world = false, no_echo = false, fail_open = false;
  std::uint32_t acquire_answer = camera_acquired;
  // Where its camera's referential has its origin, from the point PLANE
  // LATITUDE, LONGITUDE and ALTITUDE give (the aircraft's right, up, forward).
  double origin[3]{0.0, 0.9, -1.2};
  Aircraft aircraft{25.0777, 121.2328, 33.5, -0.6, 0.4, 52.0, 1.8, 0.0, 1.0};
  // The camera the user has while nobody else does, and gets back: one of
  // UserPoses (the game window's message UserViewMessage chooses).
  double user_pose[PoseValues]{0.5, 2.0, -15.0, -3.0, 20.0, 0.0, 0.9};
  // A camera not asked for is not told either (the SDK's other reading).
  bool look_refused = false;
  // After this many cameras given, another add-on takes the camera; 0: never.
  std::uint64_t steal_after = 0;

  bool open = false, frames_wanted = false, status_wanted = false, each_second = false;
  HANDLE event = nullptr;
  DWORD packet = 0;
  std::deque<std::vector<unsigned char>> queue;
  std::vector<unsigned char> current;
  bool acquired = false, has_set = false;
  CameraData set{};
  std::uint64_t sets = 0;
  unsigned opens = 0, closes = 0, acquires = 0, releases = 0, refused_sets = 0;
  // The pose each camera given really was, by the count of them.
  struct Truth {
    std::uint64_t set = 0;
    double pose[PoseValues]{};
  };
  std::vector<Truth> truth;

  void reset() {
    const std::lock_guard lock(mutex);
    open = frames_wanted = status_wanted = each_second = acquired = has_set = false;
    queue.clear();
    set = {};
    sets = 0;
    opens = closes = acquires = releases = refused_sets = 0;
    packet = 0;
    truth.clear();
    variant = 0;
    no_world = no_echo = fail_open = look_refused = false;
    steal_after = 0;
    acquire_answer = camera_acquired;
    const double first[PoseValues]{0.5, 2.0, -15.0, -3.0, 20.0, 0.0, 0.9};
    std::copy(first, first + PoseValues, user_pose);
  }
  // CameraSet always [P,B,H] here (MSFS 2024). CameraGet: variant 0/2 swap to
  // [P,H,B]; variant 1 keeps Set's order (symmetric API stand-in).
  unsigned write_yaw_field() const { return 2u; }
  unsigned read_yaw_field() const { return variant == 1 ? 2u : 1u; }
  // Remap a CameraSet payload into this simulator's CameraGet layout.
  CameraData as_get(const CameraData& written) const {
    CameraData data = written;
    const unsigned write_yaw = write_yaw_field(), read_yaw = read_yaw_field();
    if (write_yaw != read_yaw) {
      data.pbh[read_yaw] = written.pbh[write_yaw];
      data.pbh[3 - read_yaw] = written.pbh[3 - write_yaw];
    }
    return data;
  }
  // A pose as this simulator tells a camera on the aircraft (CameraGet layout).
  CameraData data_of(const double* pose) const {
    const double sign_x = variant == 1 ? 1 : -1, sign_pitch = variant == 2 ? 1 : -1, sign_yaw = variant == 2 ? -1 : 1;
    const unsigned yaw_field = read_yaw_field();
    CameraData data{};
    data.position[0] = (pose[pose_right] - origin[0]) * sign_x;
    data.position[1] = pose[pose_up] - origin[1];
    data.position[2] = pose[pose_forward] - origin[2];
    data.position_referential = data.rotation_referential = ReferentialAircraft;
    data.pbh[0] = static_cast<float>(pose[pose_pitch] * sign_pitch);
    data.pbh[yaw_field] = static_cast<float>(pose[pose_yaw] * sign_yaw);
    data.pbh[3 - yaw_field] = static_cast<float>(pose[pose_roll]);
    data.fov = pose[pose_fov];
    return data;
  }
  // The pose (motion_link.hpp's: against the aircraft at the point PLANE
  // LATITUDE gives) a camera given to this simulator is (CameraSet layout).
  void true_pose(const CameraData& data, double* pose) const {
    const double sign_x = variant == 1 ? 1 : -1, sign_pitch = variant == 2 ? 1 : -1, sign_yaw = variant == 2 ? -1 : 1;
    const unsigned yaw_field = write_yaw_field();
    pose[pose_right] = origin[0] + sign_x * data.position[0];
    pose[pose_up] = origin[1] + data.position[1];
    pose[pose_forward] = origin[2] + data.position[2];
    pose[pose_pitch] = sign_pitch * data.pbh[0];
    pose[pose_yaw] = sign_yaw * data.pbh[yaw_field];
    pose[pose_roll] = data.pbh[3 - yaw_field];
    pose[pose_fov] = data.fov;
  }
  // The pose the picture is drawn from now, and the number it shows.
  void shown(double* pose, unsigned& code) const {
    if (acquired && has_set) {
      true_pose(set, pose);
      code = static_cast<unsigned>(sets & 0xFFFF);
    } else {
      std::copy(user_pose, user_pose + PoseValues, pose);
      code = 0;
    }
  }
  // That camera as the simulator tells it in the world's referential:
  // latitude, longitude, altitude; pitch (down +), and its true heading and
  // bank (left side down +) in the fields this variant has them in.
  CameraData world_of(const double* pose) const {
    using namespace level_detail;
    const Body body = body_of(aircraft);
    double cr[3], cu[3], cf[3], place[3], up[3], forward[3];
    camera_basis(pose[pose_pitch], pose[pose_yaw], pose[pose_roll], cr, cu, cf);
    for (unsigned i = 0; i < 3; ++i) {
      place[i] = body.origin[i] + body.right[i] * pose[pose_right] + body.up[i] * pose[pose_up] + body.forward[i] * pose[pose_forward];
      up[i] = body.right[i] * cu[0] + body.up[i] * cu[1] + body.forward[i] * cu[2];
      forward[i] = body.right[i] * cf[0] + body.up[i] * cf[1] + body.forward[i] * cf[2];
    }
    // The ellipsoid's latitude and height of that place, by iteration.
    const double p = std::hypot(place[0], place[1]), lon = std::atan2(place[1], place[0]);
    double lat = std::atan2(place[2], p * (1 - e2)), height = 0;
    for (unsigned pass = 0; pass < 8; ++pass) {
      const double n = a / std::sqrt(1 - e2 * std::sin(lat) * std::sin(lat));
      height = p / std::cos(lat) - n;
      lat = std::atan2(place[2], p * (1 - e2 * n / (n + height)));
    }
    const double east[3]{-std::sin(lon), std::cos(lon), 0};
    const double north[3]{-std::sin(lat) * std::cos(lon), -std::sin(lat) * std::sin(lon), std::cos(lat)};
    const double vertical[3]{std::cos(lat) * std::cos(lon), std::cos(lat) * std::sin(lon), std::sin(lat)};
    const double heading = std::atan2(dot(forward, east), dot(forward, north));
    const double pitch = -std::asin(std::clamp(dot(forward, vertical), -1.0, 1.0));
    double level_forward[3], right0[3], up0[3];
    for (unsigned i = 0; i < 3; ++i) {
      level_forward[i] = north[i] * std::cos(heading) + east[i] * std::sin(heading);
      right0[i] = east[i] * std::cos(heading) - north[i] * std::sin(heading);
      up0[i] = vertical[i] * std::cos(pitch) + level_forward[i] * std::sin(pitch);
    }
    const double bank = std::atan2(-dot(up, right0), dot(up, up0));
    CameraData data{};
    data.position[0] = lat * degrees;
    data.position[1] = lon * degrees;
    data.position[2] = height;
    data.position_referential = data.rotation_referential = ReferentialWorld;
    const unsigned heading_field = variant == 0 ? 1 : 2;
    data.pbh[0] = static_cast<float>(pitch * degrees);
    data.pbh[heading_field] = static_cast<float>(std::fmod(heading * degrees + 360.0, 360.0));
    data.pbh[3 - heading_field] = static_cast<float>(bank * degrees);
    data.fov = pose[pose_fov];
    return data;
  }

  // Packets, as SimConnect_GetNextDispatch hands them over.
  void push(DWORD id, const void* body, std::size_t size) {
    std::vector<unsigned char> out(12 + size);
    const DWORD head[3]{static_cast<DWORD>(out.size()), 6, id};
    std::memcpy(out.data(), head, 12);
    if (size)
      std::memcpy(out.data() + 12, body, size);
    queue.push_back(std::move(out));
    if (event)
      SetEvent(event);
  }
  void push_status() {
    const DWORD body[2]{acquired                            ? std::uint32_t{camera_acquired}
                        : acquire_answer == camera_acquired ? std::uint32_t{camera_not_acquired}
                                                            : acquire_answer,
                        0};
    push(41, body, sizeof(body));
  }
  void push_exception(DWORD exception, DWORD about) {
    const DWORD body[3]{exception, about, 0};
    push(1, body, sizeof(body));
  }
  void push_aircraft(DWORD request) {
    unsigned char body[28 + sizeof(Aircraft)]{};
    const DWORD head[7]{request, 0, camera_detail::AircraftDefinition, 0, 1, 1, 9};
    std::memcpy(body, head, sizeof(head));
    std::memcpy(body + 28, &aircraft, sizeof(Aircraft));
    push(8, body, sizeof(body));
  }
  // A frame drawn: the event, when asked for.
  void frame(float rate) {
    if (!open || !frames_wanted)
      return;
    unsigned char body[20]{};
    const DWORD head[3]{0, camera_detail::FrameEvent, 0};
    const float values[2]{rate, 1.f};
    std::memcpy(body, head, 12);
    std::memcpy(body + 12, values, 8);
    push(7, body, sizeof(body));
  }
};
FakeSim& sim() {
  static FakeSim one;
  return one;
}
const HANDLE FakeHandle = reinterpret_cast<HANDLE>(std::uintptr_t{0x504D});

HRESULT WINAPI fake_open(HANDLE* out, const char*, HWND, DWORD, HANDLE event, DWORD) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  if (s.fail_open)
    return E_FAIL;
  s.open = true;
  s.event = event;
  s.frames_wanted = s.status_wanted = s.each_second = false;
  s.queue.clear();
  ++s.opens;
  *out = FakeHandle;
  return S_OK;
}
HRESULT WINAPI fake_close(HANDLE) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  s.open = s.acquired = false;
  s.event = nullptr;
  s.queue.clear();
  ++s.closes;
  return S_OK;
}
HRESULT WINAPI fake_dispatch(HANDLE, void** data, DWORD* size) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  if (s.queue.empty()) {
    static const DWORD nothing[3]{12, 6, 0};
    *data = const_cast<DWORD*>(nothing);
    *size = 12;
    return S_OK;
  }
  s.current = std::move(s.queue.front());
  s.queue.pop_front();
  *data = s.current.data();
  *size = static_cast<DWORD>(s.current.size());
  return S_OK;
}
HRESULT WINAPI fake_define(HANDLE, DWORD, const char*, const char*, DWORD, float, DWORD) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  return S_OK;
}
HRESULT WINAPI fake_request(HANDLE, DWORD request, DWORD, DWORD, DWORD period, DWORD, DWORD, DWORD, DWORD) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  s.each_second = s.each_second || period == camera_detail::PeriodSecond;
  s.push_aircraft(request);
  return S_OK;
}
HRESULT WINAPI fake_subscribe(HANDLE, DWORD, const char* name) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  s.frames_wanted = s.frames_wanted || std::strcmp(name, "Frame") == 0;
  return S_OK;
}
HRESULT WINAPI fake_last_packet(HANDLE, DWORD* id) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  *id = s.packet;
  return S_OK;
}
HRESULT WINAPI fake_acquire(HANDLE, const char*) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  ++s.acquires;
  s.acquired = s.acquire_answer == camera_acquired;
  if (s.status_wanted)
    s.push_status();
  return S_OK;
}
HRESULT WINAPI fake_release(HANDLE, const char*) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  ++s.releases;
  s.acquired = s.has_set = false;
  return S_OK;
}
HRESULT WINAPI fake_set(HANDLE, CameraData data, DWORD mask) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  if (!s.acquired || mask != CameraMaskAllRotation) {
    ++s.refused_sets;
    s.push_exception(46, s.packet);
    return S_OK;
  }
  s.set = data;
  s.has_set = true;
  ++s.sets;
  FakeSim::Truth truth;
  truth.set = s.sets;
  s.true_pose(data, truth.pose);
  s.truth.push_back(truth);
  if (s.steal_after && s.sets == s.steal_after) {
    // Another add-on asks for the camera and gets it.
    s.acquired = s.has_set = false;
    s.acquire_answer = camera_acquired_by_other;
    s.push_status();
  }
  return S_OK;
}
HRESULT WINAPI fake_get(HANDLE, DWORD referential) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  double pose[PoseValues];
  unsigned code = 0;
  s.shown(pose, code);
  if (!s.acquired && s.look_refused) {
    s.push_exception(46, s.packet);
    return S_OK;
  }
  if (referential == ReferentialWorld) {
    if (s.no_world) {
      s.push_exception(46, s.packet);
      return S_OK;
    }
    const CameraData data = s.world_of(pose);
    s.push(40, &data, sizeof(data));
    return S_OK;
  }
  // The camera given, as CameraGet returns it (may reorder Bank/Heading vs Set);
  // before one is, the user's own.
  CameraData data = s.acquired && s.has_set ? s.as_get(s.set) : s.data_of(pose);
  if (s.no_echo) {
    data = {};
    data.position_referential = data.rotation_referential = ReferentialAircraft;
    data.fov = pose[pose_fov];
  }
  s.push(40, &data, sizeof(data));
  return S_OK;
}
HRESULT WINAPI fake_get_status(HANDLE) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  s.push_status();
  return S_OK;
}
HRESULT WINAPI fake_subscribe_status(HANDLE) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  s.status_wanted = true;
  return S_OK;
}
HRESULT WINAPI fake_disable_flag(HANDLE, DWORD) {
  auto& s = sim();
  const std::lock_guard lock(s.mutex);
  ++s.packet;
  return S_OK;
}
Api fake_api() {
  Api api;
  api.open = fake_open;
  api.close = fake_close;
  api.dispatch = fake_dispatch;
  api.define = fake_define;
  api.request = fake_request;
  api.subscribe = fake_subscribe;
  api.last_packet = fake_last_packet;
  api.camera_acquire = fake_acquire;
  api.camera_release = fake_release;
  api.camera_set = fake_set;
  api.camera_get = fake_get;
  api.camera_get_status = fake_get_status;
  api.camera_subscribe_status = fake_subscribe_status;
  api.camera_disable_flag = fake_disable_flag;
  return api;
}

// --- the arithmetic ------------------------------------------------------------------
void verify_path() {
  std::printf("-- motion control: the path\n");
  expect(ease(0, ease_in_out) == 0 && ease(1, ease_in_out) == 1 && close_to(ease(0.5, ease_in_out), 0.5),
         "eased: 0 at the start, 1 at the end, half way at half time");
  expect(ease(0.001, ease_in_out) < 1e-7 && 1 - ease(0.999, ease_in_out) < 1e-7,
         "eased: it starts and stops with neither speed nor acceleration");
  expect(close_to(ease(0.3, ease_in_out) + ease(0.7, ease_in_out), 1), "eased: the same in as out");
  expect(close_to(ease(0.25, ease_linear), 0.25) && ease(-1, ease_linear) == 0 && ease(2, ease_linear) == 1, "linear, clamped");
  Path path;
  path.lead = 3;
  path.steps = 5;
  path.tail = 2;
  path.ease = ease_linear;
  const double from[PoseValues]{0, 1.5, -10, 0, 170, 0, 0.85}, to[PoseValues]{0, 1.5, -7, 0, -170, 10, 0.5};
  std::copy(from, from + PoseValues, path.from);
  std::copy(to, to + PoseValues, path.to);
  double pose[PoseValues];
  std::uint32_t phase = 99;
  expect(path_pictures(path) == 10, "a path's pictures: lead, steps and tail");
  pose_at(path, 2, pose, phase);
  expect(phase == phase_lead && pose[pose_forward] == -10 && pose[pose_yaw] == 170, "the lead holds the start");
  pose_at(path, 3, pose, phase);
  expect(phase == phase_move && pose[pose_forward] == -10, "the move's first picture is the start");
  pose_at(path, 5, pose, phase);
  expect(
      phase == phase_move && close_to(pose[pose_forward], -8.5) && close_to(std::abs(pose[pose_yaw]), 180) && close_to(pose[pose_roll], 5),
      "half way: half the move, and the yaw the short way round (170 to -170 through 180)");
  pose_at(path, 7, pose, phase);
  expect(phase == phase_move && close_to(pose[pose_forward], -7) && close_to(pose[pose_yaw], -170), "the move's last picture is the end");
  pose_at(path, 9, pose, phase);
  expect(phase == phase_tail && pose[pose_forward] == -7, "the tail holds the end");
  expect(pose[pose_fov] == static_cast<double>(static_cast<float>(0.5)), "the fov is the float the simulator is given");
  expect(valid_pose(from) && !valid_pose(std::array<double, PoseValues>{0, 0, 0, 0, 0, 0, 3.0}.data()) &&
             !valid_pose(std::array<double, PoseValues>{0, 0, 0, 0, 0, 181, 0.8}.data()) &&
             !valid_pose(std::array<double, PoseValues>{201, 0, 0, 0, 0, 0, 0.8}.data()) &&
             !valid_pose(std::array<double, PoseValues>{0, std::nan(""), 0, 0, 0, 0, 0.8}.data()),
         "a pose is refused beyond its limits or with a number that is none");

  TakeSettings settings;
  std::copy(from, from + PoseValues, settings.from);
  std::copy(to, to + PoseValues, settings.to);
  std::wstring why;
  expect(plan_take(settings, path, why) && path.steps == 150 && path.lead == 30 && path.tail == 30,
         "a take's plan: 5 s at 30 a second, a second before and after");
  settings.seconds = 70;
  expect(!plan_take(settings, path, why) && !why.empty(), "a take longer than 1800 pictures is refused, with why");
  settings.seconds = 5;
  settings.settle = 121;
  expect(!plan_take(settings, path, why), "more than 120 pictures of settling is refused");
  settings.settle = 0;
  settings.fps = 5;
  expect(!plan_take(settings, path, why), "fewer than 10 pictures a second is refused");

  std::printf("-- motion control: a pose as SimConnect takes it\n");
  const double p[PoseValues]{1.25, 2.5, -8, 4, 30, 7, 0.75};
  CameraData data = camera_data(p, Convention{});
  expect(data.position[0] == -1.25 && data.position[1] == 2.5 && data.position[2] == -8 && data.pbh[0] == -4.f && data.pbh[1] == 7.f &&
             data.pbh[2] == 30.f && data.fov == 0.75 && data.position_referential == ReferentialAircraft &&
             data.rotation_referential == ReferentialAircraft,
         "as measured in MSFS 2024: x to the left, pitch down +, CameraSet yaw in Heading (field 2)");
  Convention named;
  named.sign_x = 1;
  named.sign_pitch = 1;
  named.sign_yaw = -1;
  named.yaw_field = 1;
  named.read_yaw_field = 1;
  data = camera_data(p, named);
  expect(data.position[0] == 1.25 && data.pbh[0] == 4.f && data.pbh[1] == -30.f && data.pbh[2] == 7.f,
         "and each of them the other way when a take finds it so");
  CameraData written = camera_data(p, Convention{});
  CameraData read = written;
  read.position[2] += 0.001;
  // same layout: wrap heading (field 2 under default Set) by a turn
  read.pbh[2] += 360.f;
  expect(same_camera(written, read), "a camera read back a millimetre off, its heading a turn on: the same");
  read.pbh[2] += 0.05f;
  expect(!same_camera(written, read), "a twentieth of a degree off: not the same");
  ConfirmMatch loose{0.01, 0.05, 5e-4};
  expect(same_camera(written, read, loose), "the take's looser match accepts a twentieth of a degree");
  CameraData far_pos = written;
  far_pos.position[2] += 0.08;
  expect(!same_camera(written, far_pos, loose), "the take's default match refuses 8 cm");
  CameraData far_ang = written;
  far_ang.pbh[2] += 1.f;
  expect(!same_camera(written, far_ang, loose), "the take's default match refuses 1 degree");
  expect(CameraMaskAllRotation == 0x0B, "position, rotation and fov are set, not the target");
  {
    // A camera read from the simulator, named with any convention and given
    // back: same_camera(Set payload, Get sample, c) holds even when layouts differ.
    CameraData was{};
    was.position[0] = -3.25;
    was.position[1] = 1.5;
    was.position[2] = -12.75;
    was.position_referential = was.rotation_referential = ReferentialAircraft;
    was.pbh[0] = -4.5f;
    was.pbh[1] = 350.f;
    was.pbh[2] = 1.25f;
    was.fov = 0.75;
    bool same = true;
    for (unsigned n = 0; n < 32; ++n) {
      Convention c;
      c.sign_x = n & 1 ? 1 : -1;
      c.sign_pitch = n & 2 ? 1 : -1;
      c.sign_yaw = n & 4 ? 1 : -1;
      c.yaw_field = n & 8 ? 2 : 1;
      c.read_yaw_field = n & 16 ? 2 : 1;
      double named_pose[PoseValues];
      pose_of(was, c, named_pose);
      same = same && valid_pose(named_pose) && same_camera(camera_data(named_pose, c), was, c);
    }
    expect(same, "a camera read from the simulator is given back as it was read, whatever the convention");
    double named_pose[PoseValues];
    pose_of(was, Convention{}, named_pose);
    expect(close_to(named_pose[pose_right], 3.25) && close_to(named_pose[pose_pitch], 4.5) && close_to(named_pose[pose_yaw], -10) &&
               close_to(named_pose[pose_roll], 1.25) && close_to(named_pose[pose_fov], 0.75),
           "and named as the default convention has it: x to the left, pitch down +, CameraGet yaw in Bank");
  }
  {
    // Live MSFS 2024 evidence (take-20261215-200816): Get [P,H,B] vs Set [P,B,H].
    std::printf("-- motion control: asymmetric CameraSet vs CameraGet PBH\n");
    CameraData mark{};
    mark.position[0] = -0.004654;
    mark.position[1] = 2.295715;
    mark.position[2] = 23.950795;
    mark.position_referential = mark.rotation_referential = ReferentialAircraft;
    mark.pbh[0] = 9.32201f;
    mark.pbh[1] = -178.61534f;
    mark.pbh[2] = -0.00000f;
    mark.fov = 1.038504839;
    Convention c;  // defaults: yaw_field=2, read_yaw_field=1
    double pose[PoseValues];
    pose_of(mark, c, pose);
    expect(close_to(pose[pose_yaw], -178.61534, 1e-4) && close_to(pose[pose_roll], 0, 1e-4) && close_to(pose[pose_pitch], -9.32201, 1e-4),
           "mark Get [P,H,B]: pose_of yields yaw aft, roll level (not upside down)");
    const CameraData given = camera_data(pose, c);
    expect(close_to(double{given.pbh[0]}, 9.32201, 1e-4) && close_to(double{given.pbh[1]}, 0, 1e-4) &&
               close_to(double{given.pbh[2]}, -178.61534, 1e-4),
           "camera_data writes Set [P,B,H]: roll in Bank, yaw in Heading");
    // After a correct Set [P,B,H], Get returns [P,H,B] (fields 1 and 2 swapped).
    CameraData got = given;
    got.pbh[1] = -178.61562f;  // Get yaw (tiny noise vs Set's Heading)
    got.pbh[2] = 0.00000f;     // Get bank/roll
    expect(same_camera(given, got, c), "same_camera maps Set yaw/roll onto Get's swapped Bank/Heading");
    expect(!same_camera(given, got), "field-for-field same_camera fails on the swapped Get (as 0.3.7 did)");
    // Slate flipping only yaw_field must not corrupt a mark decoded with read_yaw_field.
    Convention after_slate = c;
    after_slate.yaw_field = 1;  // wrong write field, as a mistaken flip
    double bad[PoseValues];
    pose_of(mark, after_slate, bad);
    expect(close_to(bad[pose_yaw], pose[pose_yaw], 1e-9) && close_to(bad[pose_roll], pose[pose_roll], 1e-9),
           "changing yaw_field alone leaves pose_of(mark) unchanged");
    after_slate.yaw_field = 2;
    after_slate.read_yaw_field = 2;  // wrong read field
    pose_of(mark, after_slate, bad);
    expect(close_to(bad[pose_yaw], 0, 1e-4) && std::abs(bad[pose_roll]) > 170,
           "wrong read_yaw_field alone is what would flip the mark upside down");
    Convention same_order;
    same_order.yaw_field = 2;
    same_order.read_yaw_field = 2;
    const CameraData given_same = camera_data(pose, same_order);
    CameraData got_same = given_same;
    expect(same_camera(given_same, got_same, same_order), "same write and read fields match a same-order Get");
    Convention flipped = same_order;
    flipped.yaw_field = 1;
    flipped.read_yaw_field = 1;
    const CameraData given_flipped = camera_data(pose, flipped);
    CameraData got_flipped = given_flipped;
    expect(same_camera(given_flipped, got_flipped, flipped), "yaw_field and read_yaw_field flipped together still match");
    Convention half = same_order;
    half.yaw_field = 1;
    expect(!same_camera(camera_data(pose, half), got_flipped, half), "flipping only yaw_field leaves the read-back unmatched");
    expect(!same_camera(camera_data(pose, half), got_flipped, half, loose),
           "flipping only yaw_field still fails the take's looser match");
    Convention probe = same_order;
    flip_yaw_fields(probe);
    expect(probe.yaw_field == 1 && probe.read_yaw_field == 1, "a yaw probe flips write and read fields together");
    expect(!keep_yaw_flip(false, true, true, true), "a second slate that is not a turn restores the original pair");
    expect(!keep_yaw_flip(true, true, true, false), "a flip whose read-back does not match is not kept");
    expect(keep_yaw_flip(true, true, true, true), "a flip that turns the picture and reads back is kept");
  }
  {
    std::printf("-- motion control: ChasePlane Community and exe.xml\n");
    wchar_t temp[MAX_PATH]{};
    GetTempPathW(MAX_PATH, temp);
    const std::wstring root = std::wstring(temp) + L"polaris-cam-addon-test-" + std::to_wstring(GetTickCount64());
    const std::wstring community = root + L"\\Community\\p42-util-chaseplane";
    const std::wstring modules = community + L"\\Modules";
    CreateDirectoryW(root.c_str(), nullptr);
    CreateDirectoryW((root + L"\\Community").c_str(), nullptr);
    CreateDirectoryW(community.c_str(), nullptr);
    CreateDirectoryW(modules.c_str(), nullptr);
    const std::wstring wasm = modules + L"\\ChasePlaneModule.wasm";
    HANDLE file = CreateFileW(wasm.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file != INVALID_HANDLE_VALUE) {
      DWORD written = 0;
      WriteFile(file, "wasm", 4, &written, nullptr);
      CloseHandle(file);
    }
    const std::wstring xml_on = root + L"\\exe-on.xml";
    const std::wstring xml_off = root + L"\\exe-off.xml";
    const auto write_text = [](const std::wstring& path, const char* text) {
      HANDLE out = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
      if (out == INVALID_HANDLE_VALUE)
        return;
      DWORD written = 0;
      WriteFile(out, text, static_cast<DWORD>(std::strlen(text)), &written, nullptr);
      CloseHandle(out);
    };
    write_text(xml_on, "<SimBase><Launch.Addon><Name>ChasePlane Bridge</Name><Disabled>False</Disabled></Launch.Addon></SimBase>");
    write_text(xml_off, "<SimBase><Launch.Addon><Name>ChasePlane Bridge</Name><Disabled>True</Disabled></Launch.Addon></SimBase>");
    const CameraAddonHit on = scan_addon_files(root, xml_on);
    expect(on.community && on.wasm && on.exe_xml && on.found(), "Community package, wasm and an enabled exe.xml launch are found");
    const CameraAddonHit off = scan_addon_files(root, xml_off);
    expect(off.community && off.wasm && !off.exe_xml && off.exe_xml_disabled && !off.found(),
           "Community leftover with exe.xml disabled and no process does not block");
    const CameraAddonHit none = scan_addon_files(root + L"\\missing", root + L"\\missing.xml");
    expect(!none.found(), "no Community folder and no exe.xml: nothing found");
    DeleteFileW(wasm.c_str());
    DeleteFileW(xml_on.c_str());
    DeleteFileW(xml_off.c_str());
    RemoveDirectoryW(modules.c_str());
    RemoveDirectoryW(community.c_str());
    RemoveDirectoryW((root + L"\\Community").c_str());
    RemoveDirectoryW(root.c_str());
  }
  {
    TakeSettings confirm_settings;
    std::copy(from, from + PoseValues, confirm_settings.from);
    std::copy(to, to + PoseValues, confirm_settings.to);
    expect(confirm_settings.confirm_tries == 8 && confirm_settings.confirm_wait_ms == 3000 &&
               close_to(confirm_settings.confirm_match.position_m, 0.01) && close_to(confirm_settings.confirm_match.angle_deg, 0.05),
           "a take's confirm defaults are looser than 0.3.8");
    Path confirm_path;
    std::wstring confirm_why;
    expect(plan_take(confirm_settings, confirm_path, confirm_why), "the default confirm settings plan a take");
    confirm_settings.confirm_tries = 1;
    expect(!plan_take(confirm_settings, confirm_path, confirm_why), "confirm_tries of 1 is refused");
    confirm_settings.confirm_tries = 8;
    confirm_settings.confirm_match.position_m = 1.01;
    expect(!plan_take(confirm_settings, confirm_path, confirm_why), "confirm_pos above 1 m is refused");
    confirm_settings.confirm_match.position_m = 0.01;
    confirm_settings.confirm_match.angle_deg = 5.01;
    expect(!plan_take(confirm_settings, confirm_path, confirm_why), "confirm_deg above 5 is refused");
  }

  Block block{};
  write_request(block, [](motion::Request& r) {
    r.session = 9;
    r.step = 4;
  });
  motion::Request request{};
  expect(read_request(block, request) && request.session == 9 && request.step == 4 && (block.request.serial & 1) == 0,
         "a request is read whole");
  InterlockedIncrement(&block.request.serial);
  expect(!read_request(block, request), "a request in the middle of a write is not read");
  motion::Status status{};
  write_status(block, [](motion::Status& s) { s.frames = 77; });
  expect(read_status(block, status) && status.frames == 77, "and so is the bridge's status");
}

void verify_pictures() {
  std::printf("-- motion control: how the pictures answer a new pose\n");
  // Nothing for two pictures, then a change that takes four pictures to stand.
  std::vector<double> before{0.1, 0.12, 6, 14, 19, 21, 21.1, 21.0, 21.1, 21.0, 21.1, 21.0, 21.1, 21.0, 21.1};
  std::vector<double> previous{0.1, 0.1, 6, 8, 5, 2, 0.1, 0.12, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1};
  Response r = judge_response(before, previous, 0.1);
  expect(r.changed && r.first == 3, "two pictures late: the third is the first that shows the new pose");
  expect(r.settled && r.still == 6, "and the sixth the last that still moves");
  before.assign(15, 0.1);
  previous.assign(15, 0.1);
  r = judge_response(before, previous, 0.1);
  expect(!r.changed, "a picture that stays as it was: no change");
  before = {5, 12, 20, 22, 25, 21, 24, 20, 23, 26, 22, 25};
  previous = {5, 7, 8, 3, 4, 5, 4, 5, 4, 5, 4, 3};
  r = judge_response(before, previous, 0.1);
  expect(r.changed && r.first == 1 && !r.settled, "a picture that never stands still: changed, not settled");
  before = {0.5, 0.6, 0.5, 0.7, 0.6, 0.5};
  previous = {0.5, 0.5, 0.5, 0.5, 0.5, 0.5};
  r = judge_response(before, previous, 0.5);
  expect(!r.changed, "a change no larger than what the pictures do by themselves is none");

  std::printf("-- motion control: a turn's shift, and which angle the fov is\n");
  // A row of grey columns, and the same seen 37.4 columns further right.
  const auto profile = [](double x) {
    return static_cast<float>(128 + 60 * std::sin(x * 0.031) + 40 * std::sin(x * 0.0073 + 1) + 25 * std::sin(x * 0.11 + 2));
  };
  std::vector<float> one(1920), two(1920);
  for (unsigned x = 0; x < 1920; ++x) {
    one[x] = profile(x);
    two[x] = profile(x - 37.4);
  }
  double shift = 0, quality = 0;
  expect(band_shift(one, two, shift, quality) && close_to(shift, 37.4, 0.1) && quality > 0.99,
         "a row moved 37.4 pixels to the right is measured as that");
  std::vector<float> flat(1920, 100.f);
  expect(!band_shift(flat, flat, shift, quality), "a flat row gives no shift");

  // The game window 2560 x 1417, the part recorded 2512 x 1413 at its middle;
  // MSFS's fov the vertical angle. The camera turned 3 degrees to the right:
  // everything in the picture goes to the left.
  const double view_w = 2560, view_h = 1417, crop_w = 2512, crop_h = 1413, fov = 0.85;
  const double from[PoseValues]{0, 1.5, -10, 2, 20, 0, fov}, yawed[PoseValues]{0, 1.5, -10, 2, 23, 0, fov},
      pitched[PoseValues]{0, 1.5, -10, 4, 20, 0, fov};
  const double tan_vertical = horizontal_tan(fov, fov_vertical, view_w, view_h) * crop_w / view_w;
  const double yaw_shift = predicted_shift(from, yawed, tan_vertical, crop_w, crop_h, false);
  expect(yaw_shift < -50 && close_to(yaw_shift, -(crop_w / 2) / tan_vertical * std::tan(3 * Radians), 2.0),
         "a turn to the right moves the picture left, by the focal length times the tangent (nearly)");
  FovVerdict verdict = judge_fov(yaw_shift, from, yawed, fov, view_w, view_h, crop_w, crop_h, false);
  expect(verdict.axis == fov_vertical && !verdict.reversed, "that shift is the vertical reading's");
  verdict = judge_fov(-yaw_shift, from, yawed, fov, view_w, view_h, crop_w, crop_h, false);
  expect(verdict.axis == fov_vertical && verdict.reversed, "the same shift the other way: the camera turned the other way");
  const double tan_horizontal = horizontal_tan(fov, fov_horizontal, view_w, view_h) * crop_w / view_w;
  verdict = judge_fov(predicted_shift(from, yawed, tan_horizontal, crop_w, crop_h, false), from, yawed, fov, view_w, view_h, crop_w, crop_h,
                      false);
  expect(verdict.axis == fov_horizontal, "a horizontal fov's shift is told from it");
  verdict = judge_fov(yaw_shift * 0.8, from, yawed, fov, view_w, view_h, crop_w, crop_h, false);
  expect(verdict.axis == fov_axes, "a shift that is none of the readings': not decided");
  const double pitch_shift = predicted_shift(from, pitched, tan_vertical, crop_w, crop_h, true);
  expect(pitch_shift > 30, "a turn up moves the picture down");
  verdict = judge_fov(pitch_shift, from, pitched, fov, view_w, view_h, crop_w, crop_h, true);
  expect(verdict.axis == fov_vertical && !verdict.reversed, "and by the vertical reading's amount");

  std::printf("-- motion control: the part recorded, and a picture made smaller\n");
  Crop crop = centred_crop(2560, 1417, 16, 9);
  unsigned width = 0, height = 0;
  output_size(crop, 1080, width, height);
  expect(crop.width == 2512 && crop.height == 1413 && crop.x == 24 && crop.y == 2 && width == 1920 && height == 1080,
         "a 2560 x 1417 window: the 2512 x 1413 at its middle, made 1920 x 1080");
  crop = centred_crop(3840, 2160, 16, 9);
  output_size(crop, 1080, width, height);
  expect(crop.width == 3840 && crop.height == 2160 && crop.x == 0 && width == 1920 && height == 1080,
         "a 3840 x 2160 window: all of it, made 1920 x 1080");
  crop = centred_crop(1280, 720, 16, 9);
  output_size(crop, 1080, width, height);
  expect(width == 1280 && height == 720, "a window smaller than what was asked for is not made larger");
  crop = centred_crop(1500, 900, 16, 9);
  output_size(crop, 1080, width, height);
  expect(crop.width == 1488 && crop.height == 837 && crop.x == 6 && crop.y == 31 && width == 1472 && height == 828,
         "a 1500 x 900 window: 1488 x 837, made 1472 x 828 (16:9 with even sides)");
  expect(centred_crop(0, 900, 16, 9).width == 0, "no window: no part");

  Resampler resampler;
  std::vector<unsigned char> picture(8 * 4 * 4), small;
  for (unsigned y = 0; y < 4; ++y)
    for (unsigned x = 0; x < 8; ++x) {
      unsigned char* at = picture.data() + (y * 8 + x) * 4;
      at[0] = at[1] = at[2] = (x + y) % 2 ? 255 : 0;
      at[3] = 255;
    }
  resampler.resize(picture.data(), 8, 4, 32, 8, 4, small);
  expect(small == picture, "the same size: a copy");
  resampler.resize(picture.data(), 8, 4, 32, 4, 2, small);
  bool grey = small.size() == 4 * 2 * 4;
  for (std::size_t i = 0; grey && i < small.size(); i += 4)
    grey = small[i] >= 187 && small[i] <= 189 && small[i + 1] == small[i] && small[i + 2] == small[i] && small[i + 3] == 255;
  expect(grey, "black and white pixels halved: the grey of half the light (188), not of half the number");
  std::vector<unsigned char> plain(50 * 30 * 4);
  for (std::size_t i = 0; i < plain.size(); i += 4) {
    plain[i] = 40;
    plain[i + 1] = 120;
    plain[i + 2] = 200;
    plain[i + 3] = 255;
  }
  resampler.resize(plain.data(), 50, 30, 200, 32, 18, small);
  bool same = small.size() == 32 * 18 * 4;
  for (std::size_t i = 0; same && i < small.size(); i += 4)
    same = small[i] == 40 && small[i + 1] == 120 && small[i + 2] == 200;
  expect(same, "one colour stays that colour at a ratio that is no whole number");
  // Two black pixels, then four white, 6 wide to 4: the second new pixel
  // covers half a black pixel and a whole white one, two thirds of the light.
  std::vector<unsigned char> halves(6 * 1 * 4, 255), narrow;
  for (unsigned x = 0; x < 2; ++x)
    halves[x * 4] = halves[x * 4 + 1] = halves[x * 4 + 2] = 0;
  resampler.resize(halves.data(), 6, 1, 24, 4, 1, narrow);
  expect(narrow[0] == 0 && narrow[4] >= 212 && narrow[4] <= 214 && narrow[8] == 255 && narrow[12] == 255,
         "parts of pixels count by their part: half a black pixel and a white one are two thirds of the light (213)");

  std::vector<unsigned char> still(64 * 36 * 4, 90), moved;
  moved = still;
  Look a, b;
  look_at(still.data(), 64, 36, 256, a);
  look_at(still.data(), 64, 36, 256, b);
  expect(difference(a, b) == 0, "two pictures the same: no difference");
  for (std::size_t i = 0; i < moved.size(); ++i)
    moved[i] = 100;
  look_at(moved.data(), 64, 36, 256, b);
  expect(close_to(difference(a, b), 10, 0.01), "every pixel ten steps brighter: a difference of ten");

  std::printf("-- motion control: what MSFS's settings file says\n");
  SimulatorSettings s = parse_simulator_settings(
      "Version 67\r\n{Video\r\n\tVSync 0\r\n\tHDR10 0\r\n\tWindowed 1\r\n\tResolution 2560 1417\r\n\tAntiAliasing DLSS\r\n\tDLSSMode "
      "AUTO\r\n"
      "\tFrameGeneration DLSSG\r\n}\r\n{Other\r\n\tFrameGeneration NONE\r\n}\r\n");
  expect(s.found && s.frame_generation == "DLSSG" && frame_generation_on(s) && s.hdr == "0" && s.windowed == "1" &&
             s.resolution == "2560 1417" && s.anti_aliasing == "DLSS" && s.dlss_mode == "AUTO",
         "UserCfg.opt's {Video block is read: frame generation on (DLSSG)");
  s = parse_simulator_settings("{Video\n\tFrameGeneration NONE\n\tHDR10 1\n}\n");
  expect(s.found && !frame_generation_on(s) && s.hdr == "1", "FrameGeneration NONE: off");
  s = parse_simulator_settings("nothing here");
  expect(!s.found && !frame_generation_on(s), "a file without the block: not found, and nothing claimed");
}

void verify_level() {
  std::printf("-- motion control: the level frame Blender gets\n");
  // An aircraft on the equator, level, its nose to the east.
  Aircraft aircraft{0, 10, 100, 0, 0, 90, 2, 0, 1};
  Level level = level_frame(aircraft);
  const double ahead[PoseValues]{2, 3, 10, 0, 0, 0, 0.8};
  LevelCamera camera = level_camera(level, body_of(aircraft), ahead);
  expect(close_to(camera.position[0], 2, 1e-6) && close_to(camera.position[1], 10, 1e-6) && close_to(camera.position[2], 3, 1e-6) &&
             close_to(camera.heading, 0, 1e-9) && close_to(camera.pitch, 0, 1e-9) && close_to(camera.bank, 0, 1e-9),
         "a level aircraft: right is X, forward is Y, up is Z, and its own heading is 0");
  const double turned[PoseValues]{0, 0, 0, 10, 30, 5, 0.8};
  camera = level_camera(level, body_of(aircraft), turned);
  expect(close_to(camera.heading, 30, 1e-6) && close_to(camera.pitch, 10, 1e-6) && close_to(camera.bank, 5, 1e-6),
         "a camera turned 30 right, 10 up and rolled 5: those angles");
  // The same camera on an aircraft with its nose 3 degrees up (pitch -3).
  aircraft.pitch = -3;
  level = level_frame(aircraft);
  const double straight[PoseValues]{0, 0, 10, 0, 0, 0, 0.8};
  camera = level_camera(level, body_of(aircraft), straight);
  expect(close_to(camera.pitch, 3, 1e-6) && close_to(camera.position[2], 10 * std::sin(3 * Radians), 1e-6) &&
             close_to(level.aircraft_pitch, 3),
         "an aircraft with its nose up: a camera along it looks up, and is higher ahead");
  aircraft.pitch = 0;
  aircraft.bank = -4;  // right side down
  level = level_frame(aircraft);
  camera = level_camera(level, body_of(aircraft), straight);
  expect(close_to(camera.bank, 4, 1e-6) && close_to(level.aircraft_bank, 4),
         "an aircraft with its right side down: the camera's bank with it");

  // What a simulator says in the world's referential of a camera given on the
  // aircraft comes to the same place and angles as the pose given.
  auto& fake = sim();
  fake.reset();
  for (const unsigned variant : {0u, 1u}) {
    fake.variant = variant;
    const Level here = level_frame(fake.aircraft);
    const double pose[PoseValues]{3.5, 2.25, -12, 6, -40, 8, 0.7};
    const CameraData world = fake.world_of(pose);
    LevelCamera read, given = level_camera(here, body_of(fake.aircraft), pose);
    const bool ok = level_readback(here, world, variant == 0 ? 1 : 2, read);
    double off = 0;
    for (unsigned i = 0; i < 3; ++i)
      off = std::max(off, std::abs(read.position[i] - given.position[i]));
    expect(ok && off < 0.002 && std::abs(wrap180(read.heading - given.heading)) < 0.002 && std::abs(read.pitch - given.pitch) < 0.002 &&
               std::abs(wrap180(read.bank - given.bank)) < 0.002,
           variant == 0 ? "a camera read back in the world (its heading in the field called Bank) is where it was given"
                        : "and so with its heading in the field called Heading");
  }
  fake.reset();
  Aircraft moved = fake.aircraft;
  moved.heading += 0.5;
  double metres = 0, degrees = 0;
  aircraft_moved(level_frame(fake.aircraft), fake.aircraft, moved, metres, degrees);
  expect(metres < 1e-6 && close_to(degrees, 0.5, 1e-9), "an aircraft turned half a degree: moved by that");
  expect(plausible(fake.aircraft) && !plausible(Aircraft{}), "an aircraft at 0, 0, 0 is none");
}

// The bridge's camera session, each pass by hand, against the stand-in's SimConnect.
void verify_session() {
  std::printf("-- motion control: the bridge's camera session\n");
  auto& fake = sim();
  fake.reset();
  static Block block;
  block = {};
  CameraSession session;
  session.use(fake_api());
  std::uint64_t now = 1000000;
  motion::Status status{};
  session.service(block, now);
  expect(read_status(block, status) && status.version == MotionVersion && status.state == bridge_idle && fake.opens == 0,
         "no window asks: the bridge says it has motion control and opens nothing");
  const double pose[PoseValues]{1, 2, -9, 3, 25, 0, 0.8};
  const auto ask = [&](std::uint32_t session_id, std::uint32_t step, const double* p, const Convention& convention = {}) {
    write_request(block, [&](motion::Request& r) {
      r.session = session_id;
      r.step = step;
      r.look = 0;
      r.convention = convention;
      std::copy(p, p + PoseValues, r.pose);
      r.heartbeat_ms = now;
    });
  };
  ask(7, 0, pose);
  session.service(block, now);
  session.service(block, ++now);
  read_status(block, status);
  expect(status.state == bridge_open && status.session == 7 && fake.opens == 1 && fake.acquires == 1 && session.busy(),
         "a session asked for: a connection of its own, and the simulator's camera asked for");
  expect(status.status_packets >= 1 && status.acquired == camera_acquired && status.game_controlled == 0 && status.aircraft_samples >= 1 &&
             status.aircraft.heading == fake.aircraft.heading,
         "the camera's status and the aircraft are passed on");
  expect(fake.sets == 0 && status.applied_step == 0, "no step yet: no camera given");
  ask(7, 1, pose);
  session.service(block, ++now);
  read_status(block, status);
  const CameraData expected = camera_data(pose, Convention{});
  expect(status.applied_step == 1 && status.applied_result == S_OK && status.sets == 1 && fake.sets == 1 &&
             std::memcmp(&fake.set, &expected, sizeof(expected)) == 0 && status.applied_qpc_us > 0,
         "a step: that pose given once, with the time it was");
  session.service(block, ++now);
  expect(fake.sets == 1, "the same step again: not given twice");
  {
    const std::lock_guard lock(fake.mutex);
    fake.frame(60.f);
  }
  session.service(block, ++now);
  session.service(block, ++now);
  read_status(block, status);
  expect(status.frames == 1 && status.frame_rate == 60.f, "the simulator's frames are counted");
  expect(status.on_aircraft.count >= 1 && status.on_aircraft.step == 1 && same_camera(expected, status.on_aircraft.data, Convention{}),
         "on a frame the camera is read back on the aircraft: the one given, with its step");
  LevelCamera read;
  expect(
      status.in_world.count >= 1 && status.in_world.step == 1 && level_readback(level_frame(fake.aircraft), status.in_world.data, 1, read),
      "and in the world");
  Convention other;
  other.yaw_field = 2;
  other.sign_x = 1;
  ask(7, 2, pose, other);
  session.service(block, ++now);
  expect(fake.sets == 2 && fake.set.pbh[2] == 25.f && fake.set.pbh[1] == 0.f && fake.set.position[0] == 1,
         "a step carries the convention the take found");
  double bad[PoseValues];
  std::copy(pose, pose + PoseValues, bad);
  bad[pose_fov] = std::nan("");
  ask(7, 3, bad);
  session.service(block, ++now);
  read_status(block, status);
  expect(status.applied_step == 3 && status.applied_result == E_INVALIDARG && fake.sets == 2,
         "a pose that is none is refused, and said so");
  // The world's referential refused: the aircraft's read-backs go on.
  {
    const std::lock_guard lock(fake.mutex);
    fake.no_world = true;
  }
  const auto before = status.on_aircraft.count;
  for (unsigned i = 0; i < 60; ++i) {
    {
      const std::lock_guard lock(fake.mutex);
      fake.frame(60.f);
    }
    session.service(block, ++now);
  }
  read_status(block, status);
  expect(status.on_aircraft.count >= before + 55 && status.exceptions >= 55 && status.camera_exceptions >= 55,
         "read-backs the simulator refuses do not hold up the others");
  // The window stops writing.
  now += MotionStaleMs + 500;
  session.service(block, now);
  read_status(block, status);
  expect(fake.releases == 1 && fake.closes == 1 && !fake.acquired && status.state == bridge_idle && status.session == 0 && !session.busy(),
         "a window silent past MotionStaleMs: the camera goes back and the connection is closed");
  // A new session after it, and its end when the window lets go.
  ask(8, 0, pose);
  session.service(block, now);
  read_status(block, status);
  expect(status.state == bridge_open && status.session == 8 && fake.opens == 2 && status.sets == 0, "a new session starts from nothing");
  ask(0, 0, pose);
  session.service(block, ++now);
  expect(fake.releases == 2 && fake.closes == 2, "the window lets go: the camera goes back at once");
  // A simulator whose camera cannot be had.
  {
    const std::lock_guard lock(fake.mutex);
    fake.acquire_answer = camera_user_disabled;
  }
  ask(9, 0, pose);
  session.service(block, ++now);
  session.service(block, ++now);
  read_status(block, status);
  expect(status.state == bridge_open && status.acquired == camera_user_disabled, "a camera the user has disabled: the window is told so");
  const auto sets_before = fake.sets;
  ask(9, 1, pose);
  session.service(block, ++now);
  session.service(block, ++now);
  read_status(block, status);
  expect(fake.sets == sets_before && fake.refused_sets == 1 && status.exceptions >= 1 && status.camera_exceptions >= 1,
         "a camera given without having it: the simulator's refusal is counted");
  ask(0, 0, pose);
  session.service(block, ++now);
  // A session that only looks: the camera is read where the user has it,
  // and neither asked for nor moved nor given back.
  {
    {
      const std::lock_guard lock(fake.mutex);
      fake.no_world = false;
      fake.acquire_answer = camera_acquired;
    }
    const auto before_acquires = fake.acquires, before_releases = fake.releases;
    const auto before_sets = fake.sets;
    write_request(block, [&](motion::Request& r) {
      r.session = 21;
      r.step = 1;
      r.look = 1;
      r.heartbeat_ms = now;
    });
    session.service(block, ++now);
    for (unsigned i = 0; i < 3; ++i) {
      {
        const std::lock_guard lock(fake.mutex);
        fake.frame(60.f);
      }
      session.service(block, ++now);
      session.service(block, ++now);
    }
    read_status(block, status);
    const CameraData users = fake.data_of(fake.user_pose);
    expect(status.state == bridge_open && status.session == 21 && fake.acquires == before_acquires && fake.sets == before_sets &&
               status.applied_step == 0,
           "a session that only looks: the camera is not asked for, and no pose is given");
    expect(status.on_aircraft.count >= 2 && same_camera(users, status.on_aircraft.data) && status.in_world.count >= 2 &&
               status.in_world.data.position_referential == ReferentialWorld,
           "the user's own camera is read, on the aircraft and in the world");
    double named_pose[PoseValues];
    pose_of(status.on_aircraft.data, Convention{}, named_pose);
    expect(close_to(named_pose[pose_right] + fake.origin[0], fake.user_pose[pose_right], 1e-6) &&
               close_to(named_pose[pose_yaw], fake.user_pose[pose_yaw], 1e-5) && close_to(named_pose[pose_fov], fake.user_pose[pose_fov]),
           "and is the pose the user's view has");
    ask(0, 0, pose);
    session.service(block, ++now);
    expect(fake.releases == before_releases && fake.closes >= 1, "its end: the connection closed, nothing given back that was not taken");
  }
  // Another add-on takes the camera in the middle of a take.
  {
    {
      const std::lock_guard lock(fake.mutex);
      fake.steal_after = fake.sets + 2;
    }
    ask(23, 0, pose);
    session.service(block, ++now);
    session.service(block, ++now);
    ask(23, 1, pose);
    session.service(block, ++now);
    session.service(block, ++now);
    read_status(block, status);
    expect(status.acquired == camera_acquired, "a take's first pose: the camera is still ours");
    ask(23, 2, pose);
    session.service(block, ++now);
    session.service(block, ++now);
    read_status(block, status);
    expect(status.acquired == camera_acquired_by_other, "another add-on takes the camera: the window is told at once");
    ask(0, 0, pose);
    session.service(block, ++now);
    const std::lock_guard lock(fake.mutex);
    fake.steal_after = 0;
    fake.acquire_answer = camera_acquired;
  }
  {
    const std::lock_guard lock(fake.mutex);
    fake.fail_open = true;
  }
  ask(10, 0, pose);
  session.service(block, ++now);
  read_status(block, status);
  expect(status.state == bridge_failed && std::strstr(status.error, "SimConnect_Open") != nullptr, "no connection: failed, with why");
  ask(0, 0, pose);
  session.service(block, ++now);
  fake.reset();
}

// --- files -----------------------------------------------------------------------------
bool read_file(const std::wstring& path, std::string& out) {
  FILE* file = _wfopen(path.c_str(), L"rb");
  if (!file)
    return false;
  char buffer[65536];
  out.clear();
  for (std::size_t got; (got = std::fread(buffer, 1, sizeof(buffer), file)) > 0;)
    out.append(buffer, got);
  std::fclose(file);
  return true;
}
// The number after "key": from `from` on; NaN when there is none.
double json_number(const std::string& json, const char* key, std::size_t from = 0) {
  const std::string quoted = std::string("\"") + key + "\":";
  const auto at = json.find(quoted, from);
  if (at == std::string::npos)
    return std::nan("");
  const char* text = json.c_str() + at + quoted.size();
  char* end = nullptr;
  const double value = std::strtod(text, &end);
  return end == text ? std::nan("") : value;
}
std::string json_text(const std::string& json, const char* key, std::size_t from = 0) {
  const std::string quoted = std::string("\"") + key + "\": \"";
  const auto at = json.find(quoted, from);
  if (at == std::string::npos)
    return {};
  const auto end = json.find('"', at + quoted.size());
  return json.substr(at + quoted.size(), end - at - quoted.size());
}
bool json_true(const std::string& json, const char* key, std::size_t from = 0) {
  const std::string quoted = std::string("\"") + key + "\": true";
  return json.find(quoted, from) != std::string::npos;
}
std::vector<std::string> split(const std::string& line, char by) {
  std::vector<std::string> out;
  std::size_t start = 0;
  for (;;) {
    const auto end = line.find(by, start);
    out.push_back(line.substr(start, end == std::string::npos ? std::string::npos : end - start));
    if (end == std::string::npos)
      break;
    start = end + 1;
  }
  return out;
}
std::vector<std::string> lines_of(const std::string& text) {
  std::vector<std::string> out;
  std::istringstream in(text);
  for (std::string line; std::getline(in, line);) {
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n'))
      line.pop_back();
    if (!line.empty())
      out.push_back(line);
  }
  return out;
}

// The number the stand-in drew into a picture: sixteen blocks, light for 1,
// between 0.66 and 0.86 of the game window's width at 0.225 of its height.
constexpr double CodeLeft = 0.66, CodeBlock = 0.0125, CodeTop = 0.20, CodeBottom = 0.25;
constexpr unsigned CodeBits = 16;

// Every picture of an .mp4, its luma rows handed to `each` (Media Foundation's
// decoder). Its libraries are loaded here, not with the program: a computer
// without Media Foundation still runs the rest of the self-test.
template <typename Each>
bool decode_mp4(const std::wstring& path, unsigned& width, unsigned& height, Each&& each, std::string& why) {
  const HMODULE platform = LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  const HMODULE readers = LoadLibraryExW(L"mfreadwrite.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  const auto find = [](HMODULE library, const char* name) {
    return library ? reinterpret_cast<void*>(GetProcAddress(library, name)) : nullptr;
  };
  const auto startup = reinterpret_cast<HRESULT(WINAPI*)(ULONG, DWORD)>(find(platform, "MFStartup"));
  const auto shutdown = reinterpret_cast<HRESULT(WINAPI*)()>(find(platform, "MFShutdown"));
  const auto create_type = reinterpret_cast<HRESULT(WINAPI*)(IMFMediaType**)>(find(platform, "MFCreateMediaType"));
  const auto create_reader =
      reinterpret_cast<HRESULT(WINAPI*)(LPCWSTR, IMFAttributes*, IMFSourceReader**)>(find(readers, "MFCreateSourceReaderFromURL"));
  if (!startup || !shutdown || !create_type || !create_reader) {
    why = "this computer has no Media Foundation";
    return false;
  }
  struct Started {
    HRESULT(WINAPI* shutdown)();
    bool com, mf;
    ~Started() {
      if (mf)
        shutdown();
      if (com)
        CoUninitialize();
    }
  } started{shutdown, SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)), SUCCEEDED(startup(MF_VERSION, MFSTARTUP_FULL))};
  IMFSourceReader* reader = nullptr;
  HRESULT hr = create_reader(path.c_str(), nullptr, &reader);
  IMFMediaType* type = nullptr;
  if (SUCCEEDED(hr))
    hr = create_type(&type);
  if (SUCCEEDED(hr))
    hr = type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  if (SUCCEEDED(hr))
    hr = type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  if (SUCCEEDED(hr))
    hr = reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), nullptr, type);
  if (type)
    type->Release();
  type = nullptr;
  LONG stride = 0;
  if (SUCCEEDED(hr))
    hr = reader->GetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), &type);
  if (SUCCEEDED(hr)) {
    UINT64 size = 0;
    type->GetUINT64(MF_MT_FRAME_SIZE, &size);
    width = static_cast<unsigned>(size >> 32);
    height = static_cast<unsigned>(size & 0xffffffffu);
    UINT32 given = 0;
    stride = SUCCEEDED(type->GetUINT32(MF_MT_DEFAULT_STRIDE, &given)) ? static_cast<LONG>(given) : static_cast<LONG>(width);
    type->Release();
  }
  unsigned count = 0;
  while (SUCCEEDED(hr)) {
    DWORD flags = 0;
    IMFSample* sample = nullptr;
    hr = reader->ReadSample(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), 0, nullptr, &flags, nullptr, &sample);
    if (FAILED(hr) || (flags & MF_SOURCE_READERF_ENDOFSTREAM)) {
      if (sample)
        sample->Release();
      break;
    }
    if (!sample)
      continue;
    IMFMediaBuffer* buffer = nullptr;
    if (SUCCEEDED(sample->ConvertToContiguousBuffer(&buffer))) {
      IMF2DBuffer* plane = nullptr;
      BYTE* data = nullptr;
      LONG pitch = 0;
      if (SUCCEEDED(buffer->QueryInterface(IID_IMF2DBuffer, reinterpret_cast<void**>(&plane))) && SUCCEEDED(plane->Lock2D(&data, &pitch))) {
        each(count, data, pitch);
        plane->Unlock2D();
      } else if (SUCCEEDED(buffer->Lock(&data, nullptr, nullptr))) {
        each(count, data, stride);
        buffer->Unlock();
      }
      if (plane)
        plane->Release();
      buffer->Release();
      ++count;
    }
    sample->Release();
  }
  if (reader)
    reader->Release();
  if (FAILED(hr)) {
    char text[64];
    std::snprintf(text, sizeof(text), "Media Foundation 0x%08lx", static_cast<unsigned long>(hr));
    why = text;
    return false;
  }
  return true;
}
}  // namespace

bool write_bytes(const std::wstring& path, const std::string& bytes) {
  const HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return false;
  DWORD written = 0;
  const BOOL ok = bytes.empty() || (WriteFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr) && written == bytes.size());
  CloseHandle(file);
  return ok != FALSE;
}
void remove_tree(const std::wstring& dir) {
  if (dir.find(L"polaris-cam-batch-selftest") == std::wstring::npos)
    return;
  WIN32_FIND_DATAW found{};
  const HANDLE handle = FindFirstFileW((dir + L"\\*").c_str(), &found);
  if (handle != INVALID_HANDLE_VALUE) {
    do {
      const std::wstring name = found.cFileName;
      if (name == L"." || name == L"..")
        continue;
      const std::wstring path = dir + L"\\" + name;
      if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
        remove_tree(path);
      else
        DeleteFileW(path.c_str());
    } while (FindNextFileW(handle, &found));
    FindClose(handle);
  }
  RemoveDirectoryW(dir.c_str());
}
bool file_exists(const std::wstring& path) {
  const DWORD attr = GetFileAttributesW(path.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}
std::string read_bytes_or_empty(const std::wstring& path) {
  std::string bytes;
  std::wstring error;
  polaris_cam::motion::batch::read_file(path, bytes, error);
  return bytes;
}
bool has_tmp(const std::wstring& dir) {
  WIN32_FIND_DATAW found{};
  const HANDLE handle = FindFirstFileW((dir + L"\\*.tmp").c_str(), &found);
  if (handle == INVALID_HANDLE_VALUE)
    return false;
  FindClose(handle);
  return true;
}
FILETIME write_time(const std::wstring& path) {
  WIN32_FILE_ATTRIBUTE_DATA data{};
  GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &data);
  return data.ftLastWriteTime;
}
// The fixes after the review of the batch queue: broken job files, recovery of
// running\, the queue read again between jobs, result order and retries, and
// polaris-cam.ini read through the profile API.
void verify_batch_hardening(const std::wstring& root) {
  using namespace polaris_cam::motion::batch;
  std::wstring error;

  // Broken queue files are refused, never recorded with the defaults.
  IniSections ini;
  expect(!parse_ini("", ini, error) && !error.empty(), "an empty job file is refused");
  expect(!parse_ini("  \r\n\r\n\t\n", ini, error), "a blank job file is refused");
  expect(!parse_ini("; only a comment\n", ini, error), "a job file of comments is refused");
  expect(!parse_ini("[motion]\nseconds=4\n", ini, error) && error.find(L"[job]") != std::wstring::npos, "a job file without [job] is refused");
  expect(!parse_ini("[job]\n", ini, error), "a [job] without any key=value is refused");
  expect(!parse_ini("[job]\nid=a\n\xC3\x28\n", ini, error) && error.find(L"UTF-8") != std::wstring::npos, "invalid UTF-8 is refused");
  expect(!parse_ini(std::string("[job]\nid=a\n\xE9\x8F\xA1\xFF", 13), ini, error), "a truncated UTF-8 sequence is refused");
  const std::string utf16_job("\xFF\xFE[\0j\0o\0b\0]\0\n\0i\0d\0=\0a\0\n\0", 24);
  expect(!parse_ini(utf16_job, ini, error), "a UTF-16 job file is refused (queue files are UTF-8)");
  expect(!parse_ini(std::string("[job]\nid=a\0b\n", 13), ini, error), "a NUL in a job file is refused");
  expect(!parse_ini("garbage before any section\n[job]\nid=a\n", ini, error), "text before the first section is refused");
  expect(!parse_ini("[job]\nid=a\nthis line has no equals\n", ini, error), "a [job] line without '=' is refused");
  expect(!parse_ini("[job\nid=a\n", ini, error), "an unclosed section header is refused");
  expect(!parse_ini("[job]\n=value\n", ini, error), "a line without a key is refused");
  expect(parse_ini("\xEF\xBB\xBF[job]\nid=a\n", ini, error) && ini.job[L"id"] == L"a", "a UTF-8 BOM is allowed");
  expect(parse_ini("[other]\nfree text\n[job]\nid=a\n", ini, error), "a foreign section's lines are skipped");
  expect(parse_ini("[job]\nlabel=\n", ini, error) && ini.job.count(L"label") && ini.job[L"label"].empty(), "an empty value is a key=value");

  const BatchDirs dirs = batch_dirs(root + L"\\motion2");
  expect(ensure_dirs(dirs), "second batch directories are created");
  Job job;
  expect(write_bytes(dirs.queue + L"\\broken.ini", "\xFF\xFE\x00\x01 not a job"), "queue a broken job");
  expect(!load_job_file(dirs.queue + L"\\broken.ini", job, error) && !error.empty(), "a broken queue file does not load");
  expect(write_bytes(dirs.queue + L"\\nojob.ini", "[motion]\nseconds=2\n"), "queue a job without [job]");
  expect(!load_job_file(dirs.queue + L"\\nojob.ini", job, error), "a queue file without [job] does not load");
  // What the window does with one: claim it, store ok false, move it to done.
  expect(claim_next(dirs, L"broken", error), "the broken job is claimed");
  JobResult refused;
  refused.job_id = L"broken";
  refused.ok = false;
  refused.summary = L"format";
  expect(complete_job(dirs, L"broken", refused, error) && file_exists(dirs.done + L"\\broken.ini") &&
             read_bytes_or_empty(dirs.done + L"\\broken.result.json").find("\"ok\": false") != std::string::npos,
         "a broken job ends in done with ok false");
  DeleteFileW((dirs.queue + L"\\nojob.ini").c_str());

  // A temporary name is unique per write and names this process.
  const std::wstring tmp_a = temporary_name(L"x.result.json"), tmp_b = temporary_name(L"x.result.json");
  expect(tmp_a != tmp_b, "two temporary names differ");
  expect(tmp_a.find(L"." + std::to_wstring(GetCurrentProcessId()) + L"-") != std::wstring::npos && tmp_a.size() > 4 &&
             tmp_a.compare(tmp_a.size() - 4, 4, L".tmp") == 0,
         "a temporary name has the pid and ends in .tmp");
  expect(tmp_a.find(L".result.json.") != std::wstring::npos && tmp_a.compare(tmp_a.size() - 12, 12, L".result.json") != 0,
         "a temporary name does not end in .result.json");

  // The ini goes to done first: even when the result cannot be written.
  JobResult plain;
  plain.job_id = L"order";
  plain.ok = true;
  expect(write_bytes(dirs.queue + L"\\order.ini", "[job]\nid=order\n") && claim_next(dirs, L"order", error), "claim the order job");
  expect(CreateDirectoryW((dirs.done + L"\\order.result.json").c_str(), nullptr) != FALSE, "block the result with a directory");
  expect(!complete_job(dirs, L"order", plain, error), "a result that cannot be written is an error");
  expect(file_exists(dirs.done + L"\\order.ini") && !file_exists(dirs.running + L"\\order.ini"), "the ini moved to done before the result");
  expect(!has_tmp(dirs.done), "a failed write leaves no .tmp behind");
  RemoveDirectoryW((dirs.done + L"\\order.result.json").c_str());

  // A move held up by a reader that lets go is tried again and succeeds.
  expect(write_bytes(dirs.queue + L"\\held.ini", "[job]\nid=held\n") && claim_next(dirs, L"held", error), "claim the held job");
  HANDLE held = CreateFileW((dirs.running + L"\\held.ini").c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  expect(held != INVALID_HANDLE_VALUE, "hold the running ini open");
  std::thread release([held] {
    Sleep(150);
    CloseHandle(held);
  });
  plain.job_id = L"held";
  const bool held_ok = complete_job(dirs, L"held", plain, error);
  release.join();
  expect(held_ok && file_exists(dirs.done + L"\\held.ini") && file_exists(dirs.done + L"\\held.result.json"),
         "a move blocked for a moment is retried");

  // A move held up for good: the result is still written (Python is not left
  // waiting), and the answer is an error so the window stops the batch.
  expect(write_bytes(dirs.queue + L"\\stuck.ini", "[job]\nid=stuck\n") && claim_next(dirs, L"stuck", error), "claim the stuck job");
  held = CreateFileW((dirs.running + L"\\stuck.ini").c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  plain.job_id = L"stuck";
  expect(!complete_job(dirs, L"stuck", plain, error) && !error.empty(), "a move that never succeeds is an error");
  expect(file_exists(dirs.done + L"\\stuck.result.json") && file_exists(dirs.running + L"\\stuck.ini"), "the result is written even so");
  CloseHandle(held);
  DeleteFileW((dirs.running + L"\\stuck.ini").c_str());

  // running\ left over from a window that did not finish: ended as cancelled.
  expect(write_bytes(dirs.running + L"\\r1.ini", "[job]\nid=r1\nbatch_id=b-9\nlabel=left\nattempt=2\n"), "leave r1 in running");
  expect(write_bytes(dirs.running + L"\\r2.ini", "\xC3\x28 broken"), "leave a broken r2 in running");
  expect(write_bytes(dirs.running + L"\\r3.ini", "[job]\nid=r3\n") && write_bytes(dirs.done + L"\\r3.result.json", "{\"keep\": true}"),
         "leave r3 in running with a result already in done");
  expect(write_bytes(dirs.queue + L"\\q1.ini", "[job]\nid=q1\n"), "a job waits in queue");
  const auto recovered = recover_running(dirs, L"2026-12-17T08:00:00+08:00");
  expect(recovered.ids.size() == 3 && recovered.failed.empty(), "three running jobs recovered");
  expect(!file_exists(dirs.running + L"\\r1.ini") && !file_exists(dirs.running + L"\\r2.ini") && !file_exists(dirs.running + L"\\r3.ini") &&
             file_exists(dirs.done + L"\\r1.ini") && file_exists(dirs.done + L"\\r2.ini") && file_exists(dirs.done + L"\\r3.ini"),
         "recovered inis are moved to done");
  const std::string r1 = read_bytes_or_empty(dirs.done + L"\\r1.result.json");
  expect(r1.find("\"ok\": false") != std::string::npos && r1.find("\"cancelled\": true") != std::string::npos &&
             r1.find("\"batch_id\": \"b-9\"") != std::string::npos && r1.find("\"attempt\": 2") != std::string::npos &&
             r1.find("\"job_id\": \"r1\"") != std::string::npos,
         "a recovered job has a cancelled result with its own fields");
  const std::string r2 = read_bytes_or_empty(dirs.done + L"\\r2.result.json");
  expect(r2.find("\"cancelled\": true") != std::string::npos && r2.find("\"job_id\": \"r2\"") != std::string::npos,
         "a broken recovered job still gets a cancelled result");
  expect(read_bytes_or_empty(dirs.done + L"\\r3.result.json") == "{\"keep\": true}", "a result already in done is kept");
  expect(file_exists(dirs.queue + L"\\q1.ini"), "recovery does not touch queue");
  expect(recover_running(dirs, L"x").ids.empty(), "a clean running is nothing to recover");

  // The queue is read again before each job: a job added mid-run is found.
  DeleteFileW((dirs.queue + L"\\q1.ini").c_str());
  expect(write_bytes(dirs.queue + L"\\n1.ini", "[job]\nid=n1\n") && write_bytes(dirs.queue + L"\\n2.ini", "[job]\nid=n2\n"), "queue n1 and n2");
  std::set<std::wstring> seen;
  QueueItem item;
  std::size_t left = 0;
  expect(next_queue_item(dirs.queue, seen, item, &left) && item.id == L"n1" && left == 2, "the first pass takes n1 of two");
  seen.insert(item.id);
  expect(claim_next(dirs, L"n1", error), "n1 is claimed");
  expect(write_bytes(dirs.queue + L"\\n0.ini", "[job]\nid=n0\n") && write_bytes(dirs.queue + L"\\n3.ini", "[job]\nid=n3\n"),
         "Python queues n0 and n3 while n1 records");
  expect(next_queue_item(dirs.queue, seen, item, &left) && item.id == L"n0" && left == 3, "the next pass finds n0, filename first, of three");
  seen.insert(L"n0");
  claim_next(dirs, L"n0", error);
  expect(write_bytes(dirs.queue + L"\\n1.ini", "[job]\nid=n1\n"), "n1 appears in queue again");
  expect(next_queue_item(dirs.queue, seen, item, &left) && item.id == L"n2" && left == 2, "an id this run took is not taken twice");
  seen.insert(L"n2");
  seen.insert(L"n3");
  expect(!next_queue_item(dirs.queue, seen, item, &left) && left == 0, "nothing new: the batch ends");

  // polaris-cam.ini through the profile API: ANSI (the system code page) and
  // UTF-16, read key by key and never written.
  const std::wstring usercfg_wide = L"C:\\Users\\\u6E2C\u8A66\\UserCfg.opt";
  BOOL lossy = FALSE;
  char ansi[512]{};
  const int ansi_n = WideCharToMultiByte(CP_ACP, WC_NO_BEST_FIT_CHARS, usercfg_wide.c_str(), -1, ansi, sizeof(ansi), nullptr, &lossy);
  if (ansi_n > 0 && !lossy) {
    const std::string ansi_ini = std::string("[motion]\r\nusercfg=") + ansi + "\r\nseconds=7\r\n";
    const std::wstring ansi_path = root + L"\\ansi.ini";
    expect(write_bytes(ansi_path, ansi_ini), "write an ANSI ini with a Chinese usercfg path");
    const FILETIME before = write_time(ansi_path);
    MotionTable from_ansi;
    expect(load_base_motion(ansi_path, from_ansi, error), "the ANSI ini loads");
    expect(from_ansi.get(L"usercfg") == usercfg_wide && from_ansi.get(L"seconds") == L"7", "an ANSI Chinese usercfg path reads back exactly");
    const FILETIME after = write_time(ansi_path);
    expect(read_bytes_or_empty(ansi_path) == ansi_ini && CompareFileTime(&before, &after) == 0, "loading the ANSI ini does not rewrite it");
  } else {
    std::printf("  (skipped: the system code page cannot hold the Chinese test path)\n");
  }
  const std::wstring profile = root + L"\\profile-cjk.ini";
  std::string utf16_bytes("\xFF\xFE", 2);
  const std::wstring utf16_text = L"[motion]\r\nusercfg=" + usercfg_wide + L"\r\nmove=\"1,2,3\"\r\n[other]\r\nseconds=99\r\n";
  for (wchar_t ch : utf16_text) {
    utf16_bytes.push_back(static_cast<char>(ch & 0xFF));
    utf16_bytes.push_back(static_cast<char>((ch >> 8) & 0xFF));
  }
  expect(write_bytes(profile, utf16_bytes), "write a UTF-16 ini with a Chinese usercfg path");
  const FILETIME before = write_time(profile);
  MotionTable from_profile;
  expect(load_base_motion(profile, from_profile, error), "the UTF-16 profile ini loads");
  expect(from_profile.get(L"usercfg") == usercfg_wide && from_profile.get(L"move") == L"1,2,3" && from_profile.get(L"seconds") == L"5",
         "UTF-16 usercfg reads back, quotes come off, other sections stay out");
  const FILETIME after = write_time(profile);
  expect(read_bytes_or_empty(profile) == utf16_bytes && CompareFileTime(&before, &after) == 0, "loading the UTF-16 ini does not rewrite it");
  MotionTable missing;
  expect(load_base_motion(root + L"\\no-such.ini", missing, error) && missing.get(L"seconds") == L"5" &&
             !file_exists(root + L"\\no-such.ini"),
         "a missing ini is the defaults and is not created");
}
void verify_batch() {
  std::printf("-- batch queue\n");
  using namespace polaris_cam::motion::batch;
  expect(!job_id_safe(L""), "empty job id rejected");
  expect(!job_id_safe(L".."), "job id .. rejected");
  expect(!job_id_safe(L"a/b"), "job id with a slash rejected");
  expect(!job_id_safe(L"a\\b"), "job id with a backslash rejected");
  expect(!job_id_safe(L"shot..01"), "job id containing .. rejected");
  expect(!job_id_safe(L"bad:id"), "job id with a colon rejected");
  expect(job_id_safe(L"20261217-072000-shot01"), "a plain job id accepted");
  // The same rule as Python's SAFE_ID: ^[A-Za-z0-9][A-Za-z0-9._-]*$, no "..", no trailing dot, 120 at most.
  expect(job_id_safe(L"A.b_c-1") && job_id_safe(L"9") && job_id_safe(L"retake.2_x-y"), "SAFE_ID characters accepted");
  expect(!job_id_safe(L"a b") && !job_id_safe(L" a") && !job_id_safe(L"a ") && !job_id_safe(L"a\tb"), "job id with whitespace rejected");
  expect(!job_id_safe(L"\u93E1\u982D01") && !job_id_safe(L"shot\u00E9"), "job id with non-ASCII text rejected");
  expect(!job_id_safe(L"_a") && !job_id_safe(L"-a") && !job_id_safe(L".a") && !job_id_safe(L"."), "job id must start with a letter or digit");
  expect(!job_id_safe(L"a.") && !job_id_safe(L"a+b") && !job_id_safe(L"a@b") && !job_id_safe(L"a,b"), "trailing dot and other punctuation rejected");
  expect(job_id_safe(std::wstring(120, L'a')) && !job_id_safe(std::wstring(121, L'a')), "job id is at most 120 characters");

  wchar_t temp[MAX_PATH]{};
  GetTempPathW(MAX_PATH, temp);
  const std::wstring root = std::wstring(temp) + L"polaris-cam-batch-selftest-" + std::to_wstring(GetCurrentProcessId());
  remove_tree(root);
  const BatchDirs dirs = batch_dirs(root + L"\\motion");
  expect(ensure_dirs(dirs), "batch directories are created");
  const DWORD queue_attr = GetFileAttributesW(dirs.queue.c_str());
  expect(queue_attr != INVALID_FILE_ATTRIBUTES && (queue_attr & FILE_ATTRIBUTE_DIRECTORY) != 0, "queue directory exists");

  expect(write_bytes(dirs.queue + L"\\b.ini", "[job]\nid=b\n"), "write b.ini");
  expect(write_bytes(dirs.queue + L"\\a.ini", "[job]\nid=a\n"), "write a.ini");
  expect(write_bytes(dirs.queue + L"\\10.ini", "[job]\nid=10\n"), "write 10.ini");
  expect(write_bytes(dirs.queue + L"\\2.ini", "[job]\nid=2\n"), "write 2.ini");
  expect(write_bytes(dirs.queue + L"\\c.tmp", "ignore"), "write c.tmp");
  expect(write_bytes(dirs.queue + L"\\note.txt", "ignore"), "write note.txt");
  expect(write_bytes(dirs.queue + L"\\e.ini.tmp", "[job]\nid=e\n"), "write e.ini.tmp");
  expect(write_bytes(dirs.queue + L"\\bad..id.ini", "[job]\nid=bad..id\n"), "write an unsafe ini");
  const auto queued = scan_queue(dirs.queue);
  expect(queued.size() == 4, "scan keeps four ini files");
  expect(queued.size() == 4 && queued[0].name == L"10.ini" && queued[1].name == L"2.ini" && queued[2].name == L"a.ini" &&
             queued[3].name == L"b.ini",
         "queue is lexicographical and skips tmp and unsafe names");
  expect(file_exists(dirs.queue + L"\\bad..id.ini"), "an unsafe ini is left in place");

  std::wstring error;
  expect(!claim_job(dirs, L"..\\..\\outside", error), "claim rejects a path");
  expect(!file_exists(root + L"\\outside.ini"), "claim did not write outside the batch");
  expect(!complete_job(dirs, L"..\\evil", JobResult{}, error), "complete rejects a path");

  const std::string base_text = "[motion]\r\nseconds=9\r\ncamera=2\r\nmove=1,2,3\r\nground=12\r\n";
  const std::wstring base_path = root + L"\\polaris-cam.ini";
  expect(write_bytes(base_path, base_text), "write the base ini");
  std::string base_before;
  expect(polaris_cam::motion::batch::read_file(base_path, base_before, error) && base_before == base_text, "base ini bytes were stored");
  MotionTable base;
  expect(load_base_motion(base_path, base, error), "base ini loads");
  const std::string job_text =
      "[job]\r\nid=job-a\r\nbatch_id=batch-1\r\nlabel=" + wide_to_utf8(L"\u76F4\u7DDA") +
      "\r\nattempt=2\r\nskip_confirm_dialog=1\r\n\r\n[motion]\r\nfps=24\r\nseconds=4\r\nnot_a_key=5\r\n";
  IniSections job_ini;
  expect(parse_ini(job_text, job_ini, error), "job ini parses");
  Job job;
  expect(job_from_sections(job_ini, job, error), "job section parses");
  expect(job.id == L"job-a" && job.batch_id == L"batch-1" && job.label == L"\u76F4\u7DDA" && job.attempt == 2 && job.skip_confirm_dialog,
         "job fields, including a utf-8 label");
  expect(job.motion.count(L"not_a_key") == 0 && job.motion[L"fps"] == L"24" && job.motion[L"seconds"] == L"4",
         "only known motion keys are kept");
  const MotionTable merged = overlay_motion(base, job.motion);
  expect(merged.get(L"seconds") == L"4", "job seconds override the base");
  expect(merged.get(L"camera") == L"2" && merged.get(L"move") == L"1,2,3" && merged.get(L"ground") == L"12",
         "keys the job omits stay on the base values");
  expect(merged.get(L"fps") == L"24" && merged.get(L"height") == L"1080" && merged.get(L"zoom") == L"1",
         "a missing key falls back to the built-in default");
  expect(merged.values.count(L"not_a_key") == 0, "an unknown key is not merged");
  const auto numbers = read_motion_numbers(merged);
  expect(numbers.ok && numbers.seconds == 4 && numbers.fps == 24 && numbers.camera == 2 && numbers.height == 1080, "merged numbers parse");
  std::string base_after;
  expect(polaris_cam::motion::batch::read_file(base_path, base_after, error) && base_after == base_before, "reading and merging does not rewrite the base ini");

  const std::wstring profile_ini = root + L"\\profile.ini";
  expect(WritePrivateProfileStringW(L"motion", L"seconds", L"11", profile_ini.c_str()) &&
             WritePrivateProfileStringW(L"motion", L"camera", L"4", profile_ini.c_str()),
         "write an ini the way the Win32 profile API does");
  WritePrivateProfileStringW(nullptr, nullptr, nullptr, profile_ini.c_str());
  std::string profile_before;
  expect(polaris_cam::motion::batch::read_file(profile_ini, profile_before, error) && !profile_before.empty(),
         "the profile API wrote an ini");
  MotionTable from_profile;
  expect(load_base_motion(profile_ini, from_profile, error), "a profile-API ini loads");
  expect(from_profile.get(L"seconds") == L"11" && from_profile.get(L"camera") == L"4" && from_profile.get(L"height") == L"1080",
         "profile-API keys override and the rest stay defaults");
  std::string profile_after;
  expect(polaris_cam::motion::batch::read_file(profile_ini, profile_after, error) && profile_after == profile_before,
         "loading a profile-API ini does not rewrite it");

  // A new profile-API file is often ANSI. UTF-16 is what that API writes once a
  // file already has a BOM, so the decoder is checked against one written here.
  const std::wstring utf16_text = L"[motion]\r\nseconds=11\r\ncamera=4\r\nground=\u5730\u9762\r\n";
  std::string utf16_bytes;
  utf16_bytes.push_back('\xFF');
  utf16_bytes.push_back('\xFE');
  for (wchar_t ch : utf16_text) {
    utf16_bytes.push_back(static_cast<char>(ch & 0xFF));
    utf16_bytes.push_back(static_cast<char>((ch >> 8) & 0xFF));
  }
  const std::wstring utf16 = root + L"\\utf16.ini";
  expect(write_bytes(utf16, utf16_bytes), "write a UTF-16 LE ini");
  MotionTable from_utf16;
  expect(load_base_motion(utf16, from_utf16, error), "UTF-16 ini loads");
  expect(from_utf16.get(L"seconds") == L"11" && from_utf16.get(L"camera") == L"4" && from_utf16.get(L"ground") == L"\u5730\u9762" &&
             from_utf16.get(L"height") == L"1080",
         "UTF-16 keys and text override, and the rest stay defaults");
  std::string utf16_after;
  expect(polaris_cam::motion::batch::read_file(utf16, utf16_after, error) && utf16_after == utf16_bytes,
         "loading a UTF-16 ini does not rewrite it");

  const auto stamp = local_iso8601();
  expect(stamp.size() == 25 && stamp[4] == L'-' && stamp[7] == L'-' && stamp[10] == L'T' && stamp[13] == L':' && stamp[16] == L':' &&
             (stamp[19] == L'+' || stamp[19] == L'-') && stamp[22] == L':',
         "local timestamp has a numeric offset");

  JobResult success;
  success.job_id = L"20261217-072000-shot01";
  success.batch_id = L"batch-20261217-072000";
  success.label = L"taxi-straight-01";
  success.attempt = 1;
  success.ok = true;
  success.cancelled = false;
  success.started_at = L"2026-12-17T07:20:01+08:00";
  success.finished_at = L"2026-12-17T07:20:45+08:00";
  success.take_stem = L"take-20261217-072001";
  success.take_json = L"C:\\Users\\\u6E2C\u8A66\\motion\\take-20261217-072001.json";
  success.summary = L"\u9304\u597D\u4E86\uFF1A\"\u5F15\u865F\" \u8207\u53CD\u659C\u7DDA \\ \u4EE5\u53CA\n\u63DB\u884C";
  const std::string success_json = result_json(success);
  expect(success_json.find("\"schema\": 1") != std::string::npos && success_json.find("\"ok\": true") != std::string::npos &&
             success_json.find("\"cancelled\": false") != std::string::npos,
         "success result flags");
  expect(success_json.find("\"take_stem\": \"take-20261217-072001\"") != std::string::npos, "success stem");
  expect(success_json.find("\"take_json\": \"C:\\\\Users\\\\") != std::string::npos, "success path escapes backslashes");
  expect(success_json.find(wide_to_utf8(L"\u6E2C\u8A66")) != std::string::npos, "success path keeps utf-8 text");
  expect(success_json.find("\"failed_json\": null") != std::string::npos, "success failed_json is null");
  const auto summary_at = success_json.rfind("\"summary\": ");
  const auto summary_end = summary_at == std::string::npos ? std::string::npos : success_json.find('\n', summary_at);
  const std::string summary_line =
      summary_at == std::string::npos || summary_end == std::string::npos ? std::string() : success_json.substr(summary_at, summary_end - summary_at);
  expect(summary_line.find("\\\"") != std::string::npos && summary_line.find("\\\\") != std::string::npos &&
             summary_line.find("\\n") != std::string::npos,
         "summary escapes quotes, backslashes and newlines");
  expect(summary_line.find(wide_to_utf8(L"\u9304\u597D\u4E86")) != std::string::npos, "summary keeps utf-8 text");

  JobResult failed;
  failed.job_id = L"job-fail";
  failed.batch_id = L"batch-1";
  failed.label = L"fail";
  failed.attempt = 3;
  failed.ok = false;
  failed.cancelled = false;
  failed.started_at = success.started_at;
  failed.finished_at = success.finished_at;
  failed.failed_json = L"C:\\motion\\failed-1.json";
  failed.summary = L"\u958B\u9304\u524D\u88AB\u62D2\u7D55";
  const std::string failed_json = result_json(failed);
  expect(failed_json.find("\"ok\": false") != std::string::npos && failed_json.find("\"cancelled\": false") != std::string::npos &&
             failed_json.find("\"take_stem\": null") != std::string::npos && failed_json.find("\"take_json\": null") != std::string::npos &&
             failed_json.find("\"failed_json\": \"C:\\\\motion\\\\failed-1.json\"") != std::string::npos,
         "failure result leaves the take empty and keeps failed_json");

  JobResult cancelled;
  cancelled.job_id = L"job-cancel";
  cancelled.batch_id = L"batch-1";
  cancelled.label = L"cancel";
  cancelled.attempt = 1;
  cancelled.ok = false;
  cancelled.cancelled = true;
  cancelled.started_at = success.started_at;
  cancelled.finished_at = success.finished_at;
  cancelled.summary = L"stopped";
  const std::string cancel_json = result_json(cancelled);
  expect(cancel_json.find("\"ok\": false") != std::string::npos && cancel_json.find("\"cancelled\": true") != std::string::npos &&
             cancel_json.find("\"take_stem\": null") != std::string::npos && cancel_json.find("\"take_json\": null") != std::string::npos &&
             cancel_json.find("\"failed_json\": null") != std::string::npos,
         "cancelled result has no take and no failed_json");

  expect(write_bytes(dirs.queue + L"\\ok-job.ini", "[job]\nid=ok-job\n"), "queue the success job");
  expect(claim_next(dirs, L"ok-job", error) && file_exists(dirs.running + L"\\ok-job.ini") && !file_exists(dirs.queue + L"\\ok-job.ini"),
         "claim moves queue to running");
  expect(complete_job(dirs, L"ok-job", success, error) && file_exists(dirs.done + L"\\ok-job.ini") &&
             file_exists(dirs.done + L"\\ok-job.result.json") && !file_exists(dirs.running + L"\\ok-job.ini"),
         "complete moves running to done and writes the result");
  std::string written;
  expect(polaris_cam::motion::batch::read_file(dirs.done + L"\\ok-job.result.json", written, error) && written == success_json && written[0] == '{',
         "the result file is the escaped json");

  expect(write_bytes(dirs.queue + L"\\job-fail.ini", "[job]\nid=job-fail\n"), "queue the failure job");
  expect(claim_next(dirs, L"job-fail", error) && complete_job(dirs, L"job-fail", failed, error), "failure job reaches done");
  expect(polaris_cam::motion::batch::read_file(dirs.done + L"\\job-fail.result.json", written, error) && written == failed_json, "failure json was stored");
  expect(write_bytes(dirs.queue + L"\\job-cancel.ini", "[job]\nid=job-cancel\n"), "queue the cancelled job");
  expect(claim_next(dirs, L"job-cancel", error) && complete_job(dirs, L"job-cancel", cancelled, error), "cancelled job reaches done");
  expect(polaris_cam::motion::batch::read_file(dirs.done + L"\\job-cancel.result.json", written, error) && written == cancel_json, "cancelled json was stored");

  expect(write_bytes(dirs.queue + L"\\j1.ini", "[job]\nid=j1\n"), "queue j1");
  expect(write_bytes(dirs.queue + L"\\j2.ini", "[job]\nid=j2\n"), "queue j2");
  expect(write_bytes(dirs.queue + L"\\j3.ini", "[job]\nid=j3\n"), "queue j3");
  expect(claim_next(dirs, L"j1", error) && complete_job(dirs, L"j1", success, error), "j1 finishes before the stop flag");
  expect(write_bytes(dirs.stop_flag, "stop"), "write stop.flag");
  expect(stop_requested(dirs), "stop.flag is visible");
  error.clear();
  expect(!claim_next(dirs, L"j2", error) && error == L"stop.flag", "stop.flag refuses the next claim");
  expect(file_exists(dirs.queue + L"\\j2.ini") && file_exists(dirs.queue + L"\\j3.ini") && !file_exists(dirs.running + L"\\j2.ini"),
         "the rest of the queue stays queued");
  verify_batch_hardening(root);
  remove_tree(root);
}

int verify() {
  failures = 0;
  verify_path();
  verify_pictures();
  verify_level();
  verify_session();
  verify_batch();
  return failures;
}

int check_take(const std::wstring& json_path, const std::wstring& truth_path) {
  failures = 0;
  std::string json, csv, truth_text;
  if (!read_file(json_path, json)) {
    std::printf("FAIL  the take's .json cannot be read\n");
    return 1;
  }
  const std::wstring stem = json_path.substr(0, json_path.size() - 5);
  if (!read_file(stem + L".csv", csv) || !read_file(truth_path, truth_text)) {
    std::printf("FAIL  the take's .csv or the stand-in's truth cannot be read\n");
    return 1;
  }
  std::printf("-- a take against what the stand-in really drew\n");
  const unsigned frames = static_cast<unsigned>(json_number(json, "frames")), width = static_cast<unsigned>(json_number(json, "width")),
                 height = static_cast<unsigned>(json_number(json, "height"));
  const auto view_at = json.find("\"view\":");
  const double view_width = json_number(json, "width", view_at), view_height = json_number(json, "height", view_at);
  double crop[4]{};
  if (const auto at = json.find("\"crop\": [", view_at); at != std::string::npos)
    std::sscanf(json.c_str() + at + 9, "%lf, %lf, %lf, %lf", &crop[0], &crop[1], &crop[2], &crop[3]);
  expect(json_number(json, "format_version") == 2 && frames > 0 && width > 0 && height > 0 && view_width >= crop[2] && crop[2] > 0,
         "the .json: format 2, with its sizes");
  std::printf("      %u pictures, %ux%u from %.0fx%.0f of a %.0fx%.0f window\n", frames, width, height, crop[2], crop[3], view_width,
              view_height);

  // The log.
  const auto rows = lines_of(csv);
  std::map<std::string, std::size_t> column;
  if (!rows.empty()) {
    const auto names = split(rows[0], ',');
    for (std::size_t i = 0; i < names.size(); ++i)
      column[names[i]] = i;
  }
  expect(rows.size() == std::size_t{frames} + 1, "the .csv has one line for each picture");
  const char* wanted[]{"frame", "phase", "x_m", "y_m", "z_m", "heading_deg", "pitch_deg", "bank_deg", "fov_rad", "step", "still"};
  bool columns = true;
  for (const char* name : wanted)
    columns = columns && column.count(name);
  expect(columns, "and the columns Blender reads");
  if (!columns || rows.size() < 2)
    return failures;

  // The truth: the aircraft, then the pose of each camera given.
  Aircraft aircraft{};
  std::map<unsigned, std::array<double, PoseValues>> truth;
  for (const auto& line : lines_of(truth_text)) {
    const auto cells = split(line, ',');
    if (cells[0] == "aircraft" && cells.size() >= 7) {
      aircraft.latitude = std::atof(cells[1].c_str());
      aircraft.longitude = std::atof(cells[2].c_str());
      aircraft.altitude = std::atof(cells[3].c_str());
      aircraft.pitch = std::atof(cells[4].c_str());
      aircraft.bank = std::atof(cells[5].c_str());
      aircraft.heading = std::atof(cells[6].c_str());
    } else if (cells.size() >= 8 && cells[0] != "set") {
      std::array<double, PoseValues> pose{};
      for (unsigned i = 0; i < PoseValues; ++i)
        pose[i] = std::atof(cells[1 + i].c_str());
      truth[static_cast<unsigned>(std::atoi(cells[0].c_str())) & 0xFFFF] = pose;
    }
  }
  expect(!truth.empty() && plausible(aircraft), "the stand-in's truth is there");
  const auto level_at = json.find("\"level_frame\":");
  Aircraft reference = aircraft;
  reference.latitude = json_number(json, "latitude", level_at);
  reference.longitude = json_number(json, "longitude", level_at);
  reference.altitude = json_number(json, "height_m", level_at);
  reference.heading = json_number(json, "aircraft_heading_deg", level_at);
  expect(close_to(reference.latitude, aircraft.latitude, 1e-7) && close_to(reference.longitude, aircraft.longitude, 1e-7) &&
             close_to(reference.altitude, aircraft.altitude, 1e-3) && close_to(wrap180(reference.heading - aircraft.heading), 0, 1e-3),
         "the level frame is the aircraft's place and heading");
  const Level level = level_frame(reference);
  const Body body = body_of(aircraft);

  struct Line {
    unsigned step = 0;
    double place[3]{}, heading = 0, pitch = 0, bank = 0, fov = 0;
  };
  std::vector<Line> lines;
  bool numbered = true;
  for (std::size_t n = 1; n < rows.size(); ++n) {
    const auto cells = split(rows[n], ',');
    if (cells.size() < column.size()) {
      numbered = false;
      break;
    }
    Line line;
    numbered = numbered && std::atoi(cells[column["frame"]].c_str()) == static_cast<int>(n - 1);
    line.step = static_cast<unsigned>(std::atoi(cells[column["step"]].c_str()));
    line.place[0] = std::atof(cells[column["x_m"]].c_str());
    line.place[1] = std::atof(cells[column["y_m"]].c_str());
    line.place[2] = std::atof(cells[column["z_m"]].c_str());
    line.heading = std::atof(cells[column["heading_deg"]].c_str());
    line.pitch = std::atof(cells[column["pitch_deg"]].c_str());
    line.bank = std::atof(cells[column["bank_deg"]].c_str());
    line.fov = std::atof(cells[column["fov_rad"]].c_str());
    lines.push_back(line);
  }
  expect(numbered, "its lines are numbered from 0, one by one");

  // Each line's pose against where the stand-in's camera really was for that step.
  double mean[3]{}, worst_angle = 0, worst_fov = 0;
  unsigned known = 0;
  std::vector<std::array<double, 3>> off(lines.size());
  for (std::size_t n = 0; n < lines.size(); ++n) {
    const auto found = truth.find(lines[n].step & 0xFFFF);
    if (found == truth.end())
      continue;
    ++known;
    const LevelCamera real = level_camera(level, body, found->second.data());
    for (unsigned i = 0; i < 3; ++i) {
      off[n][i] = lines[n].place[i] - real.position[i];
      mean[i] += off[n][i];
    }
    worst_angle = std::max({worst_angle, std::abs(wrap180(lines[n].heading - real.heading)), std::abs(lines[n].pitch - real.pitch),
                            std::abs(wrap180(lines[n].bank - real.bank))});
    worst_fov = std::max(worst_fov, std::abs(lines[n].fov - found->second[pose_fov]));
  }
  expect(known == lines.size(), "every line's step is one the stand-in was given");
  double residual = 0;
  for (double& value : mean)
    value = known ? value / known : 0;
  for (std::size_t n = 0; n < lines.size(); ++n)
    residual = std::max(residual, std::hypot(off[n][0] - mean[0], off[n][1] - mean[1], off[n][2] - mean[2]));
  const double mean_length = std::hypot(mean[0], mean[1], mean[2]);
  std::printf(
      "      the log against the truth: place off by %.4f m on average, %.4f m beyond that at most; angles %.4f deg; fov %.7f rad\n",
      mean_length, residual, worst_angle, worst_fov);
  expect(residual <= 0.003, "the log's path is the path the camera really went (3 mm)");
  expect(worst_angle <= 0.02 && worst_fov <= 1e-6, "with its angles (0.02 degrees) and its fov");
  if (const auto marks_at = json.find("\"marks\":"); marks_at != std::string::npos && !lines.empty()) {
    // A path between two of the user's views: its ends are those views.
    const auto end_off = [&](const Line& line, const double* user) {
      const auto found = truth.find(line.step & 0xFFFF);
      if (found == truth.end())
        return 1e9;
      double worst = 0;
      for (unsigned i = 0; i < PoseValues; ++i)
        worst =
            std::max(worst, std::abs(i == pose_yaw || i == pose_roll ? wrap180(found->second[i] - user[i]) : found->second[i] - user[i]));
      return worst;
    };
    const double start_off = end_off(lines.front(), UserPoses[1]), finish_off = end_off(lines.back(), UserPoses[2]);
    std::printf("      marks: the take's first camera is %.6f off the view marked as its start, its last %.6f off the end's\n", start_off,
                finish_off);
    expect(start_off <= 1e-4 && finish_off <= 1e-4, "the path's ends are the two views the user marked (0.1 mm, 0.0001 degrees)");
    const std::string view = json_text(json, "view_before", marks_at);
    const bool pictured = json_true(json.substr(json.find("\"end_picture\":", marks_at), 120), "same");
    std::printf("      marks: the view before the take was at: %s; the end's picture the same as that view: %s\n", view.c_str(),
                pictured ? "yes" : "no");
    if (view == "end")
      expect(pictured, "and the take's last picture is the view the user had left on the end");
  }
  const bool offset_applied = json_true(json, "offset_applied");
  if (offset_applied)
    expect(mean_length <= 0.003, "and it is where the camera really was: the simulator's own reference point is taken in");
  else
    std::printf("      (no world read-back: the log is the path as given, off by the simulator's reference point)\n");

  // Each picture of the .mp4 against its line.
  unsigned decoded_width = 0, decoded_height = 0, pictures = 0, matching = 0, first_wrong = 0, wrong_shown = 0, wrong_wanted = 0;
  std::string why;
  const bool decoded = decode_mp4(
      stem + L".mp4", decoded_width, decoded_height,
      [&](unsigned index, const unsigned char* luma, long pitch) {
        unsigned code = 0;
        const double y = ((CodeTop + CodeBottom) / 2 * view_height - crop[1]) * height / crop[3];
        for (unsigned bit = 0; bit < CodeBits; ++bit) {
          const double x = ((CodeLeft + (bit + 0.5) * CodeBlock) * view_width - crop[0]) * width / crop[2];
          const auto px = static_cast<unsigned>(std::clamp(x, 0.0, width - 1.0)),
                     py = static_cast<unsigned>(std::clamp(y, 0.0, height - 1.0));
          code = (code << 1) | (luma[static_cast<std::ptrdiff_t>(py) * pitch + px] > 118 ? 1u : 0u);
        }
        ++pictures;
        const unsigned want = index < lines.size() ? lines[index].step & 0xFFFF : ~0u;
        if (code == want)
          ++matching;
        else if (!wrong_shown) {
          first_wrong = index;
          wrong_shown = code;
          wrong_wanted = want;
        }
      },
      why);
  expect(decoded, "the .mp4 plays (Media Foundation's decoder)");
  if (!decoded)
    std::printf("      %s\n", why.c_str());
  expect(decoded_width >= width && decoded_height >= height && decoded_width < width + 16 && decoded_height < height + 16,
         "at the size the .json says");
  expect(pictures == frames, "with as many pictures as the log has lines");
  expect(pictures && matching == pictures, "every picture shows the camera of its own line (the number drawn into it)");
  if (matching != pictures)
    std::printf("      %u of %u; the first wrong one is picture %u: it shows step %u, its line says %u\n", matching, pictures, first_wrong,
                wrong_shown, wrong_wanted);
  double first_least = 0, first_most = 0;
  if (const auto at = json.find("\"latency_pictures\": ["); at != std::string::npos)
    std::sscanf(json.c_str() + at + 21, "%lf, %lf", &first_least, &first_most);
  const auto generation_at = json.find("\"frame_generation\":");
  std::printf(
      "      measured: the first new picture %.0f to %.0f after a pose, the last moving one %.0f, %.0f waited; fov %s; frame generation "
      "%s\n",
      first_least, first_most, json_number(json, "last_moving_picture"), json_number(json, "settle_used"),
      json_text(json, "axis", json.find("\"fov\": {")).c_str(), json_true(json.substr(generation_at, 260), "on") ? "on" : "off");
  return failures;
}

int dump_picture(const std::wstring& mp4_path, unsigned index, const std::wstring& bmp_path) {
  unsigned width = 0, height = 0;
  std::vector<unsigned char> rows;
  long row_pitch = 0;
  std::string why;
  if (!decode_mp4(
          mp4_path, width, height,
          [&](unsigned at, const unsigned char* luma, long pitch) {
            if (at != index)
              return;
            row_pitch = pitch;
            rows.assign(luma, luma + static_cast<std::ptrdiff_t>(pitch) * height);
          },
          why) ||
      rows.empty()) {
    std::printf("FAIL  picture %u of the .mp4 could not be read %s\n", index, why.c_str());
    return 1;
  }
  // 24 bits a pixel, bottom row first, the video's 16..235 made 0..255.
  const unsigned stride = (width * 3 + 3) & ~3u;
  std::vector<unsigned char> file(54 + std::size_t{stride} * height, 0);
  const std::uint32_t size = static_cast<std::uint32_t>(file.size()), offset = 54, header = 40, planes_bits = 1 | (24 << 16);
  file[0] = 'B';
  file[1] = 'M';
  std::memcpy(&file[2], &size, 4);
  std::memcpy(&file[10], &offset, 4);
  std::memcpy(&file[14], &header, 4);
  std::memcpy(&file[18], &width, 4);
  std::memcpy(&file[22], &height, 4);
  std::memcpy(&file[26], &planes_bits, 4);
  for (unsigned y = 0; y < height; ++y)
    for (unsigned x = 0; x < width; ++x) {
      const int luma = rows[static_cast<std::size_t>(y) * row_pitch + x];
      const auto value = static_cast<unsigned char>(std::clamp((luma - 16) * 255 / 219, 0, 255));
      unsigned char* to = &file[54 + std::size_t{height - 1 - y} * stride + x * 3];
      to[0] = to[1] = to[2] = value;
    }
  FILE* out = _wfopen(bmp_path.c_str(), L"wb");
  if (!out)
    return 1;
  std::fwrite(file.data(), 1, file.size(), out);
  std::fclose(out);
  std::printf("picture %u of the .mp4 (%ux%u) written\n", index, width, height);
  return 0;
}

// --- the stand-in's game window -----------------------------------------------------
namespace {
const char VertexShader[] = R"(
float4 main(uint id : SV_VertexID) : SV_Position {
  return float4(id == 1 ? 3.0 : -1.0, id == 2 ? -3.0 : 1.0, 0.0, 1.0);
}
)";
// A room around the aircraft, in the level frame (X right, Y forward, Z up):
// its walls, floor and ceiling in grey stripes half a metre wide, each way.
// On the wall ahead (Y = 40) three white discs in black rings, of 0.6, 0.9
// and 1.2 m at X, Z = -8, 4; 6, 9; 4, 1: places test/verify_motion_import.py
// finds again through Blender's camera.
// The picture is the mean of `count` cameras: the frames a picture gathers.
const char PixelShader[] = R"(
cbuffer Constants : register(b0) {
  float4 cameras[32];  // each: place and number, right and tan x, up and tan y, forward
  float4 room;         // half its width, half its length, its floor, its ceiling
  float4 misc;         // count, stripe, the picture's width and height
};
float hash(float n) {
  return frac(sin(n * 12.9898 + 4.1414) * 43758.5453);
}
float scene(float3 p, float3 d) {
  float3 lo = float3(-room.x, -room.y, room.z), hi = float3(room.x, room.y, room.w);
  float3 t = float3(1e9, 1e9, 1e9);
  if (abs(d.x) > 1e-6) t.x = ((d.x > 0 ? hi.x : lo.x) - p.x) / d.x;
  if (abs(d.y) > 1e-6) t.y = ((d.y > 0 ? hi.y : lo.y) - p.y) / d.y;
  if (abs(d.z) > 1e-6) t.z = ((d.z > 0 ? hi.z : lo.z) - p.z) / d.z;
  float m = min(t.x, min(t.y, t.z));
  float3 h = p + d * m;
  float a, b, face;
  if (m == t.x) { a = h.y; b = h.z; face = d.x > 0 ? 1 : 2; }
  else if (m == t.y) { a = h.x; b = h.z; face = d.y > 0 ? 3 : 4; }
  else { a = h.x; b = h.y; face = d.z > 0 ? 5 : 6; }
  if (face == 3) {
    const float3 discs[3] = {float3(-8, 4, 0.6), float3(6, 9, 0.9), float3(4, 1, 1.2)};
    for (int i = 0; i < 3; ++i) {
      float away = length(float2(a, b) - discs[i].xy);
      if (away < discs[i].z) return 1.0;
      if (away < discs[i].z * 1.5) return 0.0;
    }
  }
  return 0.12 + 0.38 * hash(floor(a / misc.y) + face * 131.0) + 0.38 * hash(floor(b / misc.y) * 1.37 + 71.0 + face * 17.0);
}
float4 main(float4 at : SV_Position) : SV_Target {
  float2 uv = at.xy / misc.zw;
  float2 ndc = float2(uv.x * 2 - 1, 1 - uv.y * 2);
  bool number = uv.x >= 0.66 && uv.x < 0.86 && uv.y >= 0.20 && uv.y < 0.25;
  uint block = min((uint)((uv.x - 0.66) / 0.0125), 15u);
  float sum = 0;
  int count = (int)misc.x;
  for (int k = 0; k < count; ++k) {
    float4 place = cameras[k * 4], right = cameras[k * 4 + 1], up = cameras[k * 4 + 2], forward = cameras[k * 4 + 3];
    if (number)
      sum += (((uint)place.w >> (15u - block)) & 1u) ? 0.95 : 0.05;
    else
      sum += scene(place.xyz, forward.xyz + right.xyz * (ndc.x * right.w) + up.xyz * (ndc.y * up.w));
  }
  sum /= count;
  return float4(sum, sum, sum, 1);
}
)";
constexpr unsigned MostAccumulated = 8;
struct ShaderConstants {
  float cameras[MostAccumulated * 4][4];
  float room[4];
  float misc[4];
};
// What a frame is drawn from.
struct Drawn {
  double pose[PoseValues]{};
  unsigned code = 0;
};
LRESULT CALLBACK game_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  if (message == WM_CLOSE)
    return 0;
  if (message == UserViewMessage && wparam < std::size(UserPoses)) {
    auto& fake = sim();
    const std::lock_guard lock(fake.mutex);
    std::copy(UserPoses[wparam], UserPoses[wparam] + PoseValues, fake.user_pose);
    return 0;
  }
  return DefWindowProcW(window, message, wparam, lparam);
}
template <typename T>
void drop(T*& object) {
  if (object)
    object->Release();
  object = nullptr;
}
}  // namespace

struct StandIn::Impl {
  StandInOptions options;
  bool has_adapter = false;
  LUID adapter{};
  std::atomic<bool> stopping{false}, drawing{false}, failed{false};
  std::thread service, render;
  MotionMapping mapping;
  std::uint64_t frames = 0;

  void serve() {
    CameraSession session;
    session.use(fake_api());
    while (!stopping.load()) {
      const auto now = GetTickCount64();
      bridge_heartbeat(now);
      session.service(*mapping.get(), now);
      if (session.busy() && session.wake())
        WaitForSingleObject(session.wake(), 1);
      else
        Sleep(session.busy() ? 1 : 20);
    }
    session.stop(mapping.get());
  }

  void draw() {
    WNDCLASSW type{};
    type.lpfnWndProc = game_proc;
    type.hInstance = GetModuleHandleW(nullptr);
    type.lpszClassName = L"PolarisCamStandInGame";
    type.hCursor = LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_ARROW));
    RegisterClassW(&type);
    const DWORD style = options.popup ? WS_POPUP : WS_OVERLAPPEDWINDOW;
    RECT area{0, 0, static_cast<LONG>(options.width), static_cast<LONG>(options.height)};
    AdjustWindowRect(&area, style, FALSE);
    HWND window =
        CreateWindowExW(0, type.lpszClassName, L"Polaris Cam self-test: the simulator's game window", style, options.popup ? 0 : 60,
                        options.popup ? 0 : 60, area.right - area.left, area.bottom - area.top, nullptr, nullptr, type.hInstance, nullptr);
    IDXGIFactory1* factory = nullptr;
    IDXGIAdapter1* chosen = nullptr;
    if (has_adapter && SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))))
      for (UINT i = 0; !chosen; ++i) {
        IDXGIAdapter1* one = nullptr;
        if (factory->EnumAdapters1(i, &one) == DXGI_ERROR_NOT_FOUND)
          break;
        DXGI_ADAPTER_DESC1 description{};
        one->GetDesc1(&description);
        if (description.AdapterLuid.LowPart == adapter.LowPart && description.AdapterLuid.HighPart == adapter.HighPart)
          chosen = one;
        else
          one->Release();
      }
    DXGI_SWAP_CHAIN_DESC chain{};
    chain.BufferCount = 2;
    chain.BufferDesc.Width = options.width;
    chain.BufferDesc.Height = options.height;
    chain.BufferDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    chain.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    chain.OutputWindow = window;
    chain.SampleDesc.Count = 1;
    chain.Windowed = TRUE;
    chain.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    IDXGISwapChain* swap = nullptr;
    ID3D11Device* device = nullptr;
    ID3D11DeviceContext* context = nullptr;
    ID3D11Texture2D* back = nullptr;
    ID3D11RenderTargetView* target = nullptr;
    ID3D11VertexShader* vertex = nullptr;
    ID3D11PixelShader* pixel = nullptr;
    ID3D11Buffer* constants = nullptr;
    ID3DBlob *vertex_code = nullptr, *pixel_code = nullptr, *errors = nullptr;
    HRESULT hr = window ? D3D11CreateDeviceAndSwapChain(chosen, chosen ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE, nullptr, 0,
                                                        nullptr, 0, D3D11_SDK_VERSION, &chain, &swap, &device, nullptr, &context)
                        : E_FAIL;
    if (SUCCEEDED(hr))
      hr = swap->GetBuffer(0, IID_PPV_ARGS(&back));
    if (SUCCEEDED(hr))
      hr = device->CreateRenderTargetView(back, nullptr, &target);
    if (SUCCEEDED(hr))
      hr = D3DCompile(VertexShader, sizeof(VertexShader) - 1, "vertex", nullptr, nullptr, "main", "vs_4_0", 0, 0, &vertex_code, &errors);
    if (SUCCEEDED(hr))
      hr = D3DCompile(PixelShader, sizeof(PixelShader) - 1, "pixel", nullptr, nullptr, "main", "ps_4_0", 0, 0, &pixel_code, &errors);
    if (errors)
      std::printf("stand-in shader: %s\n", static_cast<const char*>(errors->GetBufferPointer()));
    if (SUCCEEDED(hr))
      hr = device->CreateVertexShader(vertex_code->GetBufferPointer(), vertex_code->GetBufferSize(), nullptr, &vertex);
    if (SUCCEEDED(hr))
      hr = device->CreatePixelShader(pixel_code->GetBufferPointer(), pixel_code->GetBufferSize(), nullptr, &pixel);
    D3D11_BUFFER_DESC buffer{};
    buffer.ByteWidth = sizeof(ShaderConstants);
    buffer.Usage = D3D11_USAGE_DEFAULT;
    buffer.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    if (SUCCEEDED(hr))
      hr = device->CreateBuffer(&buffer, nullptr, &constants);
    if (FAILED(hr)) {
      std::printf("FAIL  the stand-in's game window: 0x%08lx\n", static_cast<unsigned long>(hr));
      failed = true;
    } else {
      ShowWindow(window, SW_SHOWNOACTIVATE);
      drawing = true;
    }
    HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, 0x00000002 /* high resolution */, TIMER_ALL_ACCESS);
    if (!timer)
      timer = CreateWaitableTimerW(nullptr, TRUE, nullptr);
    auto& fake = sim();
    Level level;
    Body body;
    double ground = 0;
    {
      const std::lock_guard lock(fake.mutex);
      level = level_frame(fake.aircraft);
      body = body_of(fake.aircraft);
      ground = fake.aircraft.above_ground;
    }
    std::deque<Drawn> given;  // what the simulator had on each frame, the newest last
    std::deque<Drawn> shown;  // what the last frames were drawn from
    const unsigned accumulate = std::clamp(options.accumulate, 1u, MostAccumulated);
    const double period = 1.0 / std::clamp(options.fps, 5.0, 240.0);
    std::int64_t next_us = qpc_us();
    while (!stopping.load() && !failed.load()) {
      MSG message;
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE))
        DispatchMessageW(&message);
      Drawn now;
      {
        const std::lock_guard lock(fake.mutex);
        fake.shown(now.pose, now.code);
        fake.frame(static_cast<float>(1.0 / period));
        if (fake.open && fake.each_second && frames % 60 == 59)
          fake.push_aircraft(camera_detail::AircraftEachSecond);
      }
      ++frames;
      given.push_back(now);
      while (given.size() > options.latency + 1)
        given.pop_front();
      shown.push_back(given.front());
      while (shown.size() > accumulate)
        shown.pop_front();
      ShaderConstants c{};
      for (std::size_t k = 0; k < shown.size(); ++k) {
        const Drawn& d = shown[k];
        double cr[3], cu[3], cf[3];
        camera_basis(d.pose[pose_pitch], d.pose[pose_yaw], d.pose[pose_roll], cr, cu, cf);
        const double* axes[3]{level.x, level.y, level.z};
        const double tan_y = std::tan(d.pose[pose_fov] / 2), tan_x = tan_y * options.width / options.height;
        for (unsigned i = 0; i < 3; ++i) {
          double place = 0, right = 0, up = 0, forward = 0;
          for (unsigned j = 0; j < 3; ++j) {
            place +=
                (body.right[j] * d.pose[pose_right] + body.up[j] * d.pose[pose_up] + body.forward[j] * d.pose[pose_forward]) * axes[i][j];
            right += (body.right[j] * cr[0] + body.up[j] * cr[1] + body.forward[j] * cr[2]) * axes[i][j];
            up += (body.right[j] * cu[0] + body.up[j] * cu[1] + body.forward[j] * cu[2]) * axes[i][j];
            forward += (body.right[j] * cf[0] + body.up[j] * cf[1] + body.forward[j] * cf[2]) * axes[i][j];
          }
          c.cameras[k * 4][i] = static_cast<float>(place);
          c.cameras[k * 4 + 1][i] = static_cast<float>(right);
          c.cameras[k * 4 + 2][i] = static_cast<float>(up);
          c.cameras[k * 4 + 3][i] = static_cast<float>(forward);
        }
        c.cameras[k * 4][3] = static_cast<float>(d.code);
        c.cameras[k * 4 + 1][3] = static_cast<float>(tan_x);
        c.cameras[k * 4 + 2][3] = static_cast<float>(tan_y);
      }
      c.room[0] = c.room[1] = 40;
      c.room[2] = static_cast<float>(-ground);
      c.room[3] = 30;
      c.misc[0] = static_cast<float>(shown.size());
      c.misc[1] = 0.5f;
      c.misc[2] = static_cast<float>(options.width);
      c.misc[3] = static_cast<float>(options.height);
      for (unsigned pass = 0; pass < (options.generated ? 2u : 1u); ++pass) {
        context->UpdateSubresource(constants, 0, nullptr, &c, 0, 0);
        const D3D11_VIEWPORT viewport{0, 0, static_cast<float>(options.width), static_cast<float>(options.height), 0, 1};
        context->RSSetViewports(1, &viewport);
        context->OMSetRenderTargets(1, &target, nullptr);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex, nullptr, 0);
        context->PSSetShader(pixel, nullptr, 0);
        context->PSSetConstantBuffers(0, 1, &constants);
        context->Draw(3, 0);
        swap->Present(0, 0);
        if (options.generated && pass == 0)
          Sleep(static_cast<DWORD>(period * 500));
      }
      next_us += static_cast<std::int64_t>(period * 1e6);
      const std::int64_t wait = next_us - qpc_us();
      if (wait > 200) {
        LARGE_INTEGER due;
        due.QuadPart = -wait * 10;
        if (timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE))
          WaitForSingleObject(timer, 100);
        else
          Sleep(static_cast<DWORD>(wait / 1000));
      } else if (wait < -100000) {
        next_us = qpc_us();
      }
    }
    if (timer)
      CloseHandle(timer);
    drop(constants);
    drop(pixel);
    drop(vertex);
    drop(vertex_code);
    drop(pixel_code);
    drop(errors);
    drop(target);
    drop(back);
    drop(swap);
    drop(context);
    drop(device);
    drop(chosen);
    drop(factory);
    if (window)
      DestroyWindow(window);
  }
};

StandIn::StandIn() : impl_(std::make_unique<Impl>()) {}
StandIn::~StandIn() {
  stop();
}
bool StandIn::start(const StandInOptions& options, bool has_adapter, LUID adapter) {
  auto& fake = sim();
  fake.reset();
  fake.variant = options.variant;
  fake.no_world = options.no_world;
  fake.no_echo = options.no_echo;
  fake.acquire_answer = options.acquired;
  fake.look_refused = options.look_refused;
  fake.steal_after = options.steal;
  impl_->options = options;
  impl_->has_adapter = has_adapter;
  impl_->adapter = adapter;
  if (!impl_->mapping.open())
    return false;
  bridge_block.store(impl_->mapping.get());
  impl_->stopping = false;
  impl_->render = std::thread([this] { impl_->draw(); });
  for (unsigned i = 0; i < 500 && !impl_->drawing.load() && !impl_->failed.load(); ++i)
    Sleep(10);
  if (!impl_->drawing.load()) {
    stop();
    return false;
  }
  impl_->service = std::thread([this] { impl_->serve(); });
  std::printf(
      "motion control: a game window %ux%u at %.0f frames a second, a pose shown %u frame(s) late, pictures the mean of %u, variant "
      "%u%s%s%s\n",
      options.width, options.height, options.fps, options.latency, std::clamp(options.accumulate, 1u, MostAccumulated), options.variant,
      options.generated ? ", every frame shown twice" : "", options.no_world ? ", no world read-back" : "",
      options.no_echo ? ", no read-back of what was given" : "");
  return true;
}
void StandIn::stop() {
  impl_->stopping = true;
  if (impl_->service.joinable())
    impl_->service.join();
  if (impl_->render.joinable())
    impl_->render.join();
  bridge_block.store(nullptr);
  auto& fake = sim();
  const std::lock_guard lock(fake.mutex);
  if (!impl_->options.truth_path.empty() && impl_->drawing.load()) {
    if (FILE* out = _wfopen(impl_->options.truth_path.c_str(), L"w")) {
      std::fprintf(out, "aircraft,%.9f,%.9f,%.4f,%.6f,%.6f,%.6f\n", fake.aircraft.latitude, fake.aircraft.longitude, fake.aircraft.altitude,
                   fake.aircraft.pitch, fake.aircraft.bank, fake.aircraft.heading);
      std::fprintf(out, "set,right_m,up_m,forward_m,pitch_deg,yaw_deg,roll_deg,fov_rad\n");
      for (const auto& truth : fake.truth)
        std::fprintf(out, "%llu,%.9f,%.9f,%.9f,%.9f,%.9f,%.9f,%.12f\n", static_cast<unsigned long long>(truth.set), truth.pose[0],
                     truth.pose[1], truth.pose[2], truth.pose[3], truth.pose[4], truth.pose[5], truth.pose[6]);
      std::fclose(out);
    }
    std::printf("motion control: %llu cameras given, %u refused, the camera asked for %u time(s) and given back %u, %llu frames drawn\n",
                static_cast<unsigned long long>(fake.sets), fake.refused_sets, fake.acquires, fake.releases,
                static_cast<unsigned long long>(impl_->frames));
  }
  impl_->drawing = false;
}
}  // namespace polaris_cam::motion_test
