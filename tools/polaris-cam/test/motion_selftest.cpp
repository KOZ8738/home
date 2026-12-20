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
#include <initializer_list>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <tuple>
#include <vector>
#include "../src/camera/motion_camera.hpp"
#include "../src/shared/motion_link.hpp"
#include "../src/viewer/camera_addons.hpp"
#include "../src/viewer/motion_analysis.hpp"
#include "../src/viewer/motion_batch.hpp"
#include "../src/viewer/motion_framing.hpp"
#include "../src/viewer/motion_overlay.hpp"
#include "../src/viewer/motion_plan.hpp"
#include "../src/viewer/motion_words.hpp"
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
    const CameraAddonHit bare = scan_addon_files(root, root + L"\\missing.xml");
    expect(bare.community && bare.wasm && !bare.exe_xml_disabled && bare.found(),
           "Community package with no disabled exe.xml launch is found");

    std::printf("-- motion control: ChasePlane as a take's flag, not its words\n");
    using polaris_cam::motion::batch::BatchStop;
    using polaris_cam::motion::batch::batch_stop_after_take;
    const auto has_text = [](const std::string& text, const char* part) { return text.find(part) != std::string::npos; };
    {
      // A disabled exe.xml leftover only; the take fails for another reason
      // (the simulator closed the connection).
      AddonWatch leftover;
      leftover.take(off);
      leftover.take(off);
      const std::string json = addon_json_fields(leftover);
      expect(off.seen() && !off.found() && !leftover.found && leftover.seen,
             "CP1 a disabled exe.xml leftover is seen, not found: the take's flag stays false");
      expect(has_text(json, "\"chaseplane\": false,") && has_text(json, "\"chaseplane_seen\": true,") &&
                 has_text(json, "exe.xml 已停用") && has_text(json, "Community\\\\p42-util-chaseplane"),
             "CP1 failed-*.json: chaseplane false, chaseplane_seen true, the leftover kept in camera_addons");
      expect(addon_diagnosis(leftover).empty(), "CP1 the diagnosis does not say a leftover as ChasePlane found");
      expect(batch_stop_after_take(true, false, false, false, leftover.found) == BatchStop::go_on,
             "CP1 a failure beside a leftover lets the batch go on");
    }
    {
      // ChasePlane really there: an enabled exe.xml launch, or a package with
      // no disabled exe.xml.
      for (const CameraAddonHit* hit : {&on, &bare}) {
        AddonWatch found;
        found.take(*hit);
        const std::string json = addon_json_fields(found);
        expect(found.found && found.seen, "CP2 ChasePlane found: the take's flag is true");
        expect(has_text(json, "\"chaseplane\": true,") && has_text(json, "\"chaseplane_seen\": true,"),
               "CP2 failed-*.json: chaseplane true, chaseplane_seen true");
        const std::wstring words = addon_diagnosis(found);
        expect(words.find(L"ChasePlane：偵測到 ChasePlane（") != std::wstring::npos,
               "CP2 the diagnosis says ChasePlane found, with what was found");
        expect(batch_stop_after_take(true, false, false, false, found.found) == BatchStop::chaseplane,
               "CP2 a take that found ChasePlane stops the batch");
      }
      // Found during the take, then only the leftover: found stays, with its words.
      AddonWatch later;
      later.take(on);
      later.take(off);
      expect(later.found && addon_diagnosis(later).find(L"exe.xml）") != std::wstring::npos,
             "CP2 a later scan of only the leftover does not take back what was found");
      AddonWatch clean;
      clean.take(none);
      const std::string json = addon_json_fields(clean);
      expect(!clean.found && !clean.seen && has_text(json, "\"chaseplane\": false,") && has_text(json, "\"chaseplane_seen\": false,") &&
                 has_text(json, "\"camera_addons\": \"\","),
             "CP3 nothing there: both false, camera_addons empty");
    }
    expect(batch_stop_after_take(false, true, true, false, true) == BatchStop::not_stored &&
               batch_stop_after_take(true, true, true, false, true) == BatchStop::closing &&
               batch_stop_after_take(true, false, true, false, true) == BatchStop::cancelled &&
               batch_stop_after_take(true, false, false, true, true) == BatchStop::go_on &&
               batch_stop_after_take(true, false, false, false, false) == BatchStop::go_on,
           "CP4 the batch stops for a result not stored, closing and cancelling first; a take that ended ok goes on");
    std::printf("-- motion control: ChasePlane exe.xml launch whose program is gone\n");
    // A launch's <Path> as exe.xml has it: the package deleted or moved out of
    // Community leaves an enabled entry that starts nothing.
    using polaris_cam::motion::batch::wide_to_utf8;
    const std::wstring bridge = root + L"\\CP MSFS Bridge.exe";
    write_text(bridge, "MZ");
    const std::string gone_path = wide_to_utf8(root + L"\\gone\\p42-util-chaseplane\\bin\\CP MSFS Bridge.exe");
    const std::string there_path = wide_to_utf8(bridge);
    const auto launch = [](const char* disabled, const std::string& path) {
      std::string entry = "<Launch.Addon>\r\n  <Name>ChasePlane Bridge</Name>\r\n";
      if (disabled)
        entry += std::string("  <Disabled>") + disabled + "</Disabled>\r\n";
      entry += "  <Path>" + path + "</Path>\r\n  <NewConsole>False</NewConsole>\r\n</Launch.Addon>\r\n";
      return entry;
    };
    const auto exe_xml = [](const std::string& entries) {
      return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n<SimBase.Document Type=\"Launch\" version=\"1,0\">\r\n" + entries +
             "</SimBase.Document>\r\n";
    };
    const std::wstring nowhere = root + L"\\no-community";
    const std::vector<std::wstring> xml_more = {
        root + L"\\exe-gone-on.xml", root + L"\\exe-gone-bare.xml",    root + L"\\exe-gone-off.xml",   root + L"\\exe-there-on.xml",
        root + L"\\exe-no-path.xml", root + L"\\exe-gone-and-off.xml", root + L"\\exe-gone-and-on.xml"};
    write_text(xml_more[0], exe_xml(launch("False", gone_path)).c_str());
    write_text(xml_more[1], exe_xml(launch(nullptr, gone_path)).c_str());
    write_text(xml_more[2], exe_xml(launch("True", gone_path)).c_str());
    write_text(xml_more[3], exe_xml(launch("False", "  " + there_path + "\r\n  ")).c_str());
    write_text(xml_more[4], exe_xml(launch("False", "")).c_str());
    write_text(xml_more[5], exe_xml(launch("True", there_path) + launch("False", gone_path)).c_str());
    write_text(xml_more[6], exe_xml(launch("False", there_path) + launch("False", gone_path)).c_str());
    const CameraAddonHit gone_on = scan_addon_files(nowhere, xml_more[0]);
    expect(!gone_on.exe_xml && gone_on.exe_xml_missing && !gone_on.exe_xml_disabled && !gone_on.found() && gone_on.seen(),
           "CP5 an enabled exe.xml launch whose <Path> program is not on disk does not block, and is seen as a leftover");
    const CameraAddonHit gone_bare = scan_addon_files(nowhere, xml_more[1]);
    expect(!gone_bare.exe_xml && gone_bare.exe_xml_missing && !gone_bare.found(),
           "CP5 a launch with no <Disabled> whose <Path> program is not on disk does not block");
    const CameraAddonHit gone_off = scan_addon_files(nowhere, xml_more[2]);
    expect(!gone_off.exe_xml && !gone_off.exe_xml_missing && gone_off.exe_xml_disabled && !gone_off.found(),
           "CP5 a disabled launch stays a disabled one, whatever its <Path>");
    const CameraAddonHit there_on = scan_addon_files(nowhere, xml_more[3]);
    expect(there_on.exe_xml && !there_on.exe_xml_missing && there_on.found(),
           "CP5 an enabled launch whose <Path> program is on disk (spaces around it) still blocks");
    const CameraAddonHit no_path = scan_addon_files(nowhere, xml_more[4]);
    expect(no_path.exe_xml && !no_path.exe_xml_missing && no_path.found(), "CP5 an enabled launch with an empty <Path> still blocks");
    expect(scan_addon_files(nowhere, xml_on).found(), "CP5 an enabled launch with no <Path> still blocks");
    const CameraAddonHit gone_live = scan_addon_files(root, xml_more[0]);
    expect(gone_live.community && gone_live.wasm && gone_live.exe_xml_missing && !gone_live.exe_xml_disabled && gone_live.found(),
           "CP5 a launch whose program is gone is not a disabled one: the package still in Community blocks");
    const CameraAddonHit gone_and_off = scan_addon_files(root, xml_more[5]);
    expect(gone_and_off.exe_xml_disabled && gone_and_off.exe_xml_missing && !gone_and_off.exe_xml && !gone_and_off.found(),
           "CP5 a disabled launch beside one whose program is gone: the Community leftover does not block");
    const CameraAddonHit gone_and_on = scan_addon_files(nowhere, xml_more[6]);
    expect(gone_and_on.exe_xml && gone_and_on.found(), "CP5 an enabled launch on disk beside one whose program is gone still blocks");
    expect(gone_on.summary().find(L"exe.xml 項目的程式已不在") != std::wstring::npos &&
               there_on.summary().find(L"已不在") == std::wstring::npos,
           "CP5 the words say the launch's program is gone only for such a leftover");
    {
      AddonWatch leftover;
      leftover.take(gone_on);
      const std::string json = addon_json_fields(leftover);
      expect(!leftover.found && leftover.seen && has_text(json, "\"chaseplane\": false,") && has_text(json, "\"chaseplane_seen\": true,"),
             "CP5 failed-*.json: a launch whose program is gone is chaseplane false, chaseplane_seen true");
      expect(addon_diagnosis(leftover).empty() && batch_stop_after_take(true, false, false, false, leftover.found) == BatchStop::go_on,
             "CP5 the diagnosis does not say it as ChasePlane found, and the batch goes on");
    }
    {
      // The parser on its own, with a stand-in for the disk.
      using polaris_cam::motion::addon_detail::exe_xml_chaseplane;
      static std::vector<std::wstring> asked;
      const auto all_gone = [](const std::wstring& path) {
        asked.push_back(path);
        return true;
      };
      asked.clear();
      const auto read = exe_xml_chaseplane(
          "<launch.addon><NAME>chaseplane</NAME><Path>\r\n D:\\2024\\Community\\P42-Util-ChasePlane\\R&amp;D\\CP MSFS Bridge.exe \t</Path>"
          "</launch.addon>",
          all_gone);
      expect(asked.size() == 1 && asked[0] == L"D:\\2024\\Community\\P42-Util-ChasePlane\\R&D\\CP MSFS Bridge.exe" && read.missing &&
                 !read.enabled && !read.all_disabled,
             "CP6 <Path> is read as written: its case kept, trimmed, entities read");
      asked.clear();
      const auto off = exe_xml_chaseplane(
          "<Launch.Addon><Name>ChasePlane</Name><Disabled>True</Disabled><Path>D:\\x.exe</Path></Launch.Addon>", all_gone);
      expect(asked.empty() && off.all_disabled && !off.missing && !off.enabled, "CP6 a disabled launch's <Path> is not looked at");
      asked.clear();
      const auto between = exe_xml_chaseplane(
          "<Launch.Addon><Name>Other</Name><Path>D:\\other.exe</Path></Launch.Addon><!-- chaseplane was here -->"
          "<Launch.Addon><Name>Another</Name></Launch.Addon>",
          all_gone);
      expect(asked.empty() && !between.enabled && !between.missing && !between.all_disabled,
             "CP6 ChasePlane named between entries is no entry: the one before is not read as ChasePlane");
      using polaris_cam::motion::addon_detail::program_missing;
      expect(!program_missing(L"bin\\CP MSFS Bridge.exe") && !program_missing(L"%LOCALAPPDATA%\\gone\\CP MSFS Bridge.exe") &&
                 !program_missing(L"\\\\nowhere.invalid\\share\\CP MSFS Bridge.exe") &&
                 program_missing(root + L"\\gone\\CP MSFS Bridge.exe") && program_missing(root + L"\\gone.exe") &&
                 !program_missing(bridge) && !program_missing(root),
             "CP6 only a drive letter's path Windows says is not there is missing; relative, \\\\server, %VARIABLE% paths are not");
      expect(exe_xml_chaseplane("<Launch.Addon><Name>ChasePlane</Name><Path>bin\\CP MSFS Bridge.exe</Path></Launch.Addon>").enabled &&
                 exe_xml_chaseplane("<Launch.Addon><Name>ChasePlane</Name><Path>D:\\\xE9\\CP.exe</Path></Launch.Addon>", all_gone).enabled,
             "CP6 a launch whose <Path> cannot be checked (relative, not UTF-8) still counts as enabled");
      asked.clear();
      const auto referenced = exe_xml_chaseplane(
          "<Launch.Addon><Name>ChasePlane</Name><Path>D:\\&#x738B;\\CP MSFS Bridge.exe</Path></Launch.Addon>", all_gone);
      expect(asked.empty() && referenced.enabled && !referenced.missing,
             "CP6 a <Path> with a character reference (&#x738B;, not read) cannot be checked: the launch still counts as enabled");
      // A drive letter on a network drive is not looked at: one that is away
      // would hold the rescan up. The root asked about is the path's own.
      using polaris_cam::motion::addon_detail::program_missing_on;
      static std::wstring drive_asked;
      const auto network = [](const std::wstring& at) -> unsigned {
        drive_asked = at;
        return DRIVE_REMOTE;
      };
      const auto local = [](const std::wstring& at) -> unsigned {
        drive_asked = at;
        return DRIVE_FIXED;
      };
      const bool away = program_missing_on(root + L"\\gone.exe", network);
      const std::wstring away_root = drive_asked;
      expect(!away && away_root == root.substr(0, 2) + L"\\" && program_missing_on(root + L"\\gone.exe", local) &&
                 !program_missing_on(L"Z:/gone/CP MSFS Bridge.exe", network) && drive_asked == L"Z:\\",
             "CP6 a drive letter on a network drive is not looked at (not missing); on a local drive the same path is missing");
    }
    for (const std::wstring& path : xml_more)
      DeleteFileW(path.c_str());
    DeleteFileW(bridge.c_str());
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

// --- the shapes of a path: the line as before, and an orbit (docs/motion-curves-spec.md) ---
// 0.3.10's pose_at, kept here word for word: a line's poses must stay these, bit for bit.
void line_pose_before(const Path& p, std::uint32_t index, double* out, std::uint32_t& phase) {
  const std::uint32_t move_end = p.lead + p.steps;
  if (index < p.lead) {
    std::memcpy(out, p.from, sizeof(p.from));
    phase = phase_lead;
  } else if (index < move_end) {
    const double t = ease(p.steps > 1 ? static_cast<double>(index - p.lead) / (p.steps - 1) : 1.0, p.ease);
    for (unsigned i = 0; i < PoseValues; ++i)
      out[i] = p.from[i] + (p.to[i] - p.from[i]) * t;
    out[pose_yaw] = wrap180(p.from[pose_yaw] + wrap180(p.to[pose_yaw] - p.from[pose_yaw]) * t);
    out[pose_roll] = wrap180(p.from[pose_roll] + wrap180(p.to[pose_roll] - p.from[pose_roll]) * t);
    phase = phase_move;
  } else {
    std::memcpy(out, p.to, sizeof(p.to));
    phase = phase_tail;
  }
  out[pose_fov] = static_cast<double>(static_cast<float>(out[pose_fov]));
}
// A camera as MSFS would be read with convention c (Get layout), for a pose.
CameraData mark_of(const double* pose, const Convention& c) {
  CameraData d{};
  d.position[0] = pose[pose_right] * c.sign_x;
  d.position[1] = pose[pose_up];
  d.position[2] = pose[pose_forward];
  d.position_referential = d.rotation_referential = ReferentialAircraft;
  const unsigned yaw = pbh_yaw_index(c.read_yaw_field);
  d.pbh[0] = static_cast<float>(pose[pose_pitch] * c.sign_pitch);
  d.pbh[yaw] = static_cast<float>(pose[pose_yaw] * c.sign_yaw);
  d.pbh[3 - yaw] = static_cast<float>(pose[pose_roll] * c.sign_roll);
  d.fov = pose[pose_fov];
  return d;
}
bool has(const std::wstring& text, const wchar_t* part) {
  return text.find(part) != std::wstring::npos;
}
// An orbit's settings from the mount (`from`) around numbers.
TakeSettings orbit_settings(const double* from, double r, double u, double f, double sweep, std::uint32_t look, std::uint32_t eased) {
  TakeSettings s;
  s.kind = path_orbit;
  s.orbit_from_mark = false;
  std::copy(from, from + PoseValues, s.from);
  std::copy(from, from + PoseValues, s.to);
  s.target_from = target_numbers;
  s.target[0] = r;
  s.target[1] = u;
  s.target[2] = f;
  s.orbit_sweep = sweep;
  s.orbit_look = look;
  s.ease = eased;
  return s;
}
double horizontal(const double* pose, const double* target) {
  return std::hypot(pose[pose_right] - target[0], pose[pose_forward] - target[2]);
}

void verify_line_regression() {
  std::printf("-- motion control: a line's poses as 0.3.10 gave them\n");
  std::uint64_t seed = 0x9E3779B97F4A7C15ull;
  const auto next = [&] {
    seed = seed * 6364136223846793005ull + 1442695040888963407ull;
    return static_cast<double>(seed >> 11) / 9007199254740992.0;
  };
  bool same = true;
  unsigned compared = 0;
  for (unsigned n = 0; n < 1000 && same; ++n) {
    Path path;
    path.lead = static_cast<std::uint32_t>(next() * 5);
    path.steps = 2 + static_cast<std::uint32_t>(next() * 199);
    path.tail = static_cast<std::uint32_t>(next() * 5);
    path.ease = next() < 0.5 ? ease_linear : ease_in_out;
    for (unsigned i = 0; i < 3; ++i) {
      path.from[i] = (next() - 0.5) * 400;
      path.to[i] = (next() - 0.5) * 400;
    }
    path.from[pose_pitch] = (next() - 0.5) * 178;
    path.to[pose_pitch] = (next() - 0.5) * 178;
    // Often across ±180, for the yaw and the roll.
    path.from[pose_yaw] = n % 3 ? 170 + next() * 10 : (next() - 0.5) * 360;
    path.to[pose_yaw] = n % 3 ? -170 - next() * 10 : (next() - 0.5) * 360;
    path.from[pose_roll] = n % 2 ? 175 : (next() - 0.5) * 360;
    path.to[pose_roll] = n % 2 ? -175 : (next() - 0.5) * 360;
    path.from[pose_fov] = 0.05 + next() * 1.5;
    path.to[pose_fov] = 0.05 + next() * 1.5;
    for (std::uint32_t k = 0; k < path_pictures(path); ++k) {
      double now[PoseValues], before[PoseValues];
      std::uint32_t phase_now = 99, phase_before = 98;
      pose_at(path, k, now, phase_now);
      line_pose_before(path, k, before, phase_before);
      same = same && phase_now == phase_before && std::memcmp(now, before, sizeof(now)) == 0;
      ++compared;
    }
  }
  std::printf("      (%u pictures of 1000 lines)\n", compared);
  expect(same, "C1-1 a line's every picture is 0.3.10's, bit for bit (lead, move, tail; yaw and roll across 180)");

  TakeSettings settings;
  const double from[PoseValues]{0, 1.5, -10, 0, 170, 0, 0.85}, to[PoseValues]{0, 1.5, -7, 0, -170, 10, 0.5};
  std::copy(from, from + PoseValues, settings.from);
  std::copy(to, to + PoseValues, settings.to);
  Path path;
  std::wstring why;
  expect(plan_take(settings, path, why) && path.kind == path_line && path.steps == 150 && path.lead == 30 && path.tail == 30 &&
             std::memcmp(path.from, from, sizeof(from)) == 0 && std::memcmp(path.to, to, sizeof(to)) == 0,
         "C1-3 a line's plan is as before (5 s at 30 a second, its ends as given)");
  settings.to[pose_pitch] = 120;
  expect(!plan_take(settings, path, why) && why == L"起點或終點超出範圍（位置 ±200 m、俯仰 ±89°、航向 ±180°、側傾 ±180°、FOV 2.9°–88.8°）。",
         "C1-3 and a line beyond the limits is refused in the same words");
  // A line between marks: named with the convention as before.
  TakeSettings marked;
  const Convention c;
  marked.marks = true;
  marked.from_data = mark_of(from, c);
  marked.to_data = mark_of(to, c);
  Path line_marks;
  bool ends = plan_take(marked, line_marks, why);
  double named[PoseValues];
  pose_of(marked.from_data, c, named);
  ends = ends && std::memcmp(named, line_marks.from, sizeof(named)) == 0;
  pose_of(marked.to_data, c, named);
  ends = ends && std::memcmp(named, line_marks.to, sizeof(named)) == 0;
  Path again = line_marks;
  Convention flipped = c;
  flip_yaw_fields(flipped);
  ends = ends && build_path(marked, flipped, again, why);
  pose_of(marked.from_data, flipped, named);
  ends = ends && std::memcmp(named, again.from, sizeof(named)) == 0 && again.steps == line_marks.steps;
  expect(ends, "C1-3 a line between marks: its ends pose_of the marks, again with a convention found later");
  expect(start_mark(marked) == &marked.from_data && end_mark(marked) == &marked.to_data, "C1-20 a line between marks: both ends compared");
  expect(!start_mark(settings) && !end_mark(settings), "C1-20 a line from a mount: none");
}

void verify_orbit() {
  std::printf("-- motion control: an orbit\n");
  std::wstring why;
  Path path;
  double pose[PoseValues];
  std::uint32_t phase = 0;
  {
    // C1-5: behind the target, a quarter round, looking at it.
    const double start[PoseValues]{0, 0, -20, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 90, orbit_center, ease_linear);
    expect(plan_take(s, path, why) && path.kind == path_orbit, "C1-5 an orbit is planned");
    expect(close_to(path.orbit.azimuth0, 180) && close_to(path.orbit.radius0, 20), "C1-5 it starts behind the target, 20 m from it");
    pose_at(path, path.lead + path.steps - 1, pose, phase);
    expect(close_to(pose[pose_right], -20) && close_to(pose[pose_up], 0) && close_to(pose[pose_forward], 0, 1e-9) &&
               close_to(pose[pose_yaw], 90) && close_to(pose[pose_pitch], 0),
           "C1-5 a quarter round clockwise: to the target's left, looking right at it");
    bool round = true;
    for (std::uint32_t k = 0; k < path.steps; ++k) {
      pose_at(path, path.lead + k, pose, phase);
      round = round && close_to(horizontal(pose, path.orbit.target), 20, 1e-9);
    }
    expect(round, "C1-5 every picture 20 m from the target");
  }
  {
    // C1-6: clockwise seen from above is to the aircraft's right first.
    const double start[PoseValues]{0, 0, 20, 0, 180, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 10, orbit_center, ease_linear);
    expect(plan_take(s, path, why), "C1-6 planned");
    pose_at(path, path.lead + 1, pose, phase);
    expect(pose[pose_right] > 0, "C1-6 a positive sweep from in front of the target goes to the right (clockwise seen from above)");
  }
  {
    // C1-4: frame and fixed start on the start itself.
    const double start[PoseValues]{3, 2, -15, -4, 25, 7, 0.9};
    bool exact = true;
    for (std::uint32_t look : {orbit_frame, orbit_fixed}) {
      TakeSettings s = orbit_settings(start, 0, 1, 0, 60, look, ease_in_out);
      exact = exact && plan_take(s, path, why);
      sample_pose(path, 0, pose);
      for (unsigned i = 0; i < PoseValues; ++i)
        exact = exact && pose[i] == start[i];
    }
    expect(exact, "C1-4 frame and fixed: the first picture is the start, exactly");
    // C1-7: a spiral, rising and coming in.
    TakeSettings s = orbit_settings(start, 0, 1, 0, 60, orbit_frame, ease_linear);
    s.orbit_rise = 10;
    s.orbit_widen = -5;
    expect(plan_take(s, path, why), "C1-7 a spiral is planned");
    sample_pose(path, 0.5, pose);
    const double r0 = std::hypot(3, -15);
    expect(close_to(pose[pose_up] - 1, 1 + 5) && close_to(horizontal(pose, path.orbit.target), r0 - 2.5),
           "C1-7 half way: 5 m up and 2.5 m in");
  }
  {
    // C1-8: a whole turn, looking at the target.
    const double start[PoseValues]{0, 5, -30, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 360, orbit_center, ease_in_out);
    expect(plan_take(s, path, why), "C1-8 a whole turn is planned");
    double first[PoseValues], before[PoseValues];
    pose_at(path, path.lead, first, phase);
    pose_at(path, path.lead + path.steps - 1, pose, phase);
    expect(close_to(pose[pose_right], first[pose_right], 1e-9) && close_to(pose[pose_forward], first[pose_forward], 1e-9),
           "C1-8 it ends where it started");
    double sum = 0;
    bool steady = true;
    std::copy(first, first + PoseValues, before);
    for (std::uint32_t k = 1; k < path.steps; ++k) {
      pose_at(path, path.lead + k, pose, phase);
      const double turn = wrap180(pose[pose_yaw] - before[pose_yaw]);
      steady = steady && turn >= 0 && turn <= MaximumTurnPerPicture && pose[pose_yaw] > -180 && pose[pose_yaw] <= 180;
      sum += turn;
      std::copy(pose, pose + PoseValues, before);
    }
    expect(steady && close_to(sum, 360, 1e-6), "C1-8 its yaw turns one way, at most 45° a picture, 360° in all, always within ±180");
  }
  {
    // C1-9: across ±180, 60 pictures, linear.
    const double r = 20, a = -5 * Radians;
    const double start[PoseValues]{r * std::sin(a), 0, r * std::cos(a), 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 30, orbit_center, ease_linear);
    s.fps = 30;
    s.seconds = 2;
    expect(plan_take(s, path, why) && path.steps == 60, "C1-9 planned, 60 pictures");
    pose_at(path, path.lead, pose, phase);
    expect(close_to(pose[pose_yaw], 175, 1e-6), "C1-9 it starts looking at 175°");
    double before[PoseValues];
    std::copy(pose, pose + PoseValues, before);
    bool small = true, crossed = false;
    for (std::uint32_t k = 1; k < path.steps; ++k) {
      pose_at(path, path.lead + k, pose, phase);
      small = small && std::abs(wrap180(pose[pose_yaw] - before[pose_yaw])) < 2;
      crossed = crossed || (before[pose_yaw] > 0 && pose[pose_yaw] < 0);
      std::copy(pose, pose + PoseValues, before);
    }
    expect(small && crossed, "C1-9 it crosses ±180 with every step under 2° (no 355° jump)");
  }
  {
    // C1-10, C1-11: right above the target.
    const double above[PoseValues]{0, 5, 0, -80, 0, 0, 0.8};
    for (std::uint32_t look : {orbit_frame, orbit_center}) {
      TakeSettings s = orbit_settings(above, 0.1, 0, 0, 90, look, ease_linear);
      expect(!plan_take(s, path, why) && has(why, L"0.10 m") && has(why, L"至少 0.25 m"),
             look == orbit_frame ? "C1-10 frame: 0.1 m from the target's side is refused, with how far"
                                 : "C1-10 center: the same");
    }
    TakeSettings fixed = orbit_settings(above, 0.1, 0, 0, 90, orbit_fixed, ease_linear);
    expect(plan_take(fixed, path, why), "C1-10 fixed: a camera that does not turn may circle 0.1 m round");
    const double high[PoseValues]{0, 100, 1, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(high, 0, 0, 0, 90, orbit_center, ease_linear);
    expect(!plan_take(s, path, why) && has(why, L"第 1 張") && has(why, L"-89.4"), "C1-11 looking 89.4° down is refused at picture 1");
  }
  {
    // C1-12: out beyond 200 m on the way.
    const double start[PoseValues]{100, 0, -150, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 100, 0, 0, -180, orbit_center, ease_linear);
    expect(!plan_take(s, path, why) && has(why, L"超過 ±200 m") && has(why, L"第 "), "C1-12 a picture beyond 200 m is refused, which one said");
    // C1-13: what the sweep and the radius cannot be.
    const double behind[PoseValues]{0, 0, -20, 0, 0, 0, 0.8};
    bool refused = true;
    for (double sweep : {0.0, 361.0, -361.0, std::nan("")}) {
      TakeSettings t = orbit_settings(behind, 0, 0, 0, sweep, orbit_center, ease_linear);
      refused = refused && !plan_take(t, path, why) && has(why, L"orbit_sweep");
    }
    TakeSettings whole = orbit_settings(behind, 0, 0, 0, -360, orbit_center, ease_linear);
    expect(refused && plan_take(whole, path, why), "C1-13 a sweep of 0, beyond 360 or none is refused; -360 is not");
    TakeSettings shrink = orbit_settings(behind, 0, 0, 0, 90, orbit_fixed, ease_linear);
    shrink.orbit_widen = -21;
    expect(!plan_take(shrink, path, why) && has(why, L"縮到 0 以下"), "C1-13 widening it below nothing is refused");
  }
  {
    // C1-14: a whole turn in 10 pictures: 40° each, linear; about 75° at the middle, eased.
    const double start[PoseValues]{0, 0, -20, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 360, orbit_center, ease_linear);
    s.fps = 10;
    s.seconds = 1;
    s.lead_seconds = s.tail_seconds = 0;
    expect(plan_take(s, path, why) && path.steps == 10, "C1-14 linear: 40° a picture is taken");
    s.ease = ease_in_out;
    expect(!plan_take(s, path, why) && has(why, L"seconds") && has(why, L"45°"), "C1-14 eased in and out (about 75° at the middle): refused, seconds named");
    // Two pictures only: 360° (or 320°) between them is not 0° (or 40°) once wrapped.
    bool refused = true;
    for (double sweep : {360.0, 320.0, -340.0}) {
      TakeSettings two = orbit_settings(start, 0, 0, 0, sweep, orbit_center, ease_linear);
      two.fps = 10;
      two.seconds = 0.1;
      refused = refused && !plan_take(two, path, why) && path.steps == 2 && has(why, L"45°") && has(why, L"第 2 張");
    }
    expect(refused, "C1-14 two pictures (seconds 0.1 at 10 fps) a sweep of 360°, 320° or -340° apart are refused");
  }
  {
    // C1-15, C1-25: the fov zooms by equal factors, and by zoom once.
    const double start[PoseValues]{0, 0, -20, 0, 0, 0, 1.0};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 90, orbit_center, ease_linear);
    s.zoom = 2;
    s.to[pose_fov] = start[pose_fov] / s.zoom;  // as the window makes the line's end
    expect(plan_take(s, path, why), "C1-15 planned with zoom 2");
    sample_pose(path, 0.5, pose);
    expect(close_to(std::tan(pose[pose_fov] / 2), std::sqrt(std::tan(0.5) * std::tan(0.25)), 1e-12),
           "C1-15 half way, tan(fov/2) is the geometric mean of the ends'");
    pose_at(path, path_pictures(path) - 1, pose, phase);
    expect(close_to(pose[pose_fov], 0.5, 1e-6), "C1-25 the last fov is the first divided by zoom once (0.5, not 0.25)");
    // An end fov out of range is refused as one, before tan's period can
    // bring it back within range (zoom 0.11: 9.1 rad) or make it no number (zoom 0.2: 5 rad).
    TakeSettings wide = s;
    wide.zoom = 0.11;
    const bool far_out = !plan_take(wide, path, why) && has(why, L"FOV");
    wide.zoom = 0.2;
    expect(far_out && !plan_take(wide, path, why) && has(why, L"FOV") && has(why, L"zoom"),
           "C1-25 zoom 0.11 and 0.2 (an end fov beyond 88.8°) are refused as a fov out of range");
  }
  {
    // C1-16: a target on the start's line of sight: center and frame are one.
    const double start[PoseValues]{2, 3, -12, -10, 30, 5, 0.9};
    Path framed, centered;
    TakeSettings s = orbit_settings(start, 0, 0, 0, 120, orbit_frame, ease_in_out);
    s.target_from = target_ahead;
    s.target_ahead = 20;
    bool both = plan_take(s, framed, why);
    s.orbit_look = orbit_center;
    both = both && plan_take(s, centered, why);
    bool same = both;
    for (std::uint32_t k = 0; k < path_pictures(framed) && same; ++k) {
      double a[PoseValues], b[PoseValues];
      pose_at(framed, k, a, phase);
      pose_at(centered, k, b, phase);
      for (unsigned i = 0; i < PoseValues; ++i)
        same = same && close_to(i == pose_yaw || i == pose_roll ? wrap180(a[i] - b[i]) : a[i] - b[i], 0, 1e-9);
    }
    expect(same, "C1-16 target=ahead: center and frame give the same pictures");
    s.target_ahead = 0;
    TakeSettings none = s;
    s.target_ahead = -5;
    expect(!plan_take(none, path, why) && has(why, L"大於 0") && !plan_take(s, path, why) && has(why, L"大於 0"),
           "C1-26 ahead:0 and ahead:-5 are refused");
  }
  {
    // C1-17, C1-18, C1-21: the start and target read from the simulator, named again.
    const Convention c;
    const double start[PoseValues]{6, 2, -14, -5, 20, 0, 0.8}, target[PoseValues]{1, 0.5, 3, 0, 0, 0, 0.8};
    TakeSettings s;
    s.kind = path_orbit;
    s.orbit_from_mark = true;
    s.from_data = mark_of(start, c);
    s.target_from = target_mark;
    s.target_data = mark_of(target, c);
    s.orbit_sweep = 90;
    Path first;
    expect(plan_take(s, first, why), "C1-17 an orbit from a marked start around a marked target");
    Convention mirrored = c;
    mirrored.sign_x = 1;
    Path again = first;
    expect(build_path(s, mirrored, again, why) && close_to(again.orbit.radius0, first.orbit.radius0) &&
               close_to(again.orbit.height0, first.orbit.height0) && close_to(again.orbit.azimuth0, -first.orbit.azimuth0) &&
               again.steps == first.steps && again.lead == first.lead,
           "C1-17 x found the other way: the same radius and height, the azimuth mirrored");
    TakeSettings numbers = s;
    numbers.target_from = target_numbers;
    numbers.target[0] = 1;
    numbers.target[1] = 0.5;
    numbers.target[2] = 3;
    Convention flipped = c;
    flip_yaw_fields(flipped);
    Path named = first;
    double expected[PoseValues];
    pose_of(numbers.from_data, flipped, expected);
    bool ok = plan_take(numbers, named, why) && build_path(numbers, flipped, named, why);
    for (unsigned i = 0; i < PoseValues; ++i)
      ok = ok && named.orbit.start[i] == expected[i];
    expect(ok && named.orbit.target[0] == 1 && named.orbit.target[1] == 0.5 && named.orbit.target[2] == 3,
           "C1-18 yaw fields flipped: the start is the marked camera named anew; numbers for a target stay");
    // C1-21: ahead follows the start's new line of sight when the yaw's sign is found the other way.
    TakeSettings ahead = s;
    ahead.target_from = target_ahead;
    ahead.target_ahead = 20;
    Convention yawed = c;
    yawed.sign_yaw = -1;
    Path before_flip, after_flip;
    ok = plan_take(ahead, before_flip, why);
    after_flip = before_flip;
    ok = ok && build_path(ahead, yawed, after_flip, why);
    double s2[PoseValues], forward[3];
    pose_of(ahead.from_data, yawed, s2);
    forward_of(s2[pose_pitch], s2[pose_yaw], forward);
    for (unsigned i = 0; i < 3; ++i)
      ok = ok && close_to(after_flip.orbit.target[i], s2[i] + forward[i] * 20, 1e-9);
    expect(ok && !close_to(after_flip.orbit.target[0], before_flip.orbit.target[0], 1e-3),
           "C1-21 target=ahead: after sign_yaw flips, the target is 20 m along the start's new line of sight");
    Path numbers_flip = named;
    ok = build_path(numbers, yawed, numbers_flip, why) && numbers_flip.orbit.target[0] == 1 && numbers_flip.orbit.target[1] == 0.5 &&
         numbers_flip.orbit.target[2] == 3;
    expect(ok, "C1-21 and numbers for a target stay as they are");
    // C1-20: which ends are compared.
    s.orbit_look = orbit_frame;
    const bool frame_ends = start_mark(s) == &s.from_data && !end_mark(s) && !s.marks;
    s.orbit_look = orbit_center;
    const bool center_ends = !start_mark(s) && !end_mark(s);
    s.orbit_look = orbit_fixed;
    s.orbit_from_mark = false;
    expect(frame_ends && center_ends && !start_mark(s) && !end_mark(s),
           "C1-20 an orbit: its marked start when it keeps the framing, never an end; none from a mount");
  }
  {
    // C1-19: eased: half the sweep at half time, and a slow first step.
    const double start[PoseValues]{0, 0, -20, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 90, orbit_center, ease_in_out);
    expect(plan_take(s, path, why) && path.steps == 150, "C1-19 planned, 150 pictures");
    sample_pose(path, 0.5, pose);
    expect(close_to(pose[pose_yaw], wrap180(180 + 45 + 180), 1e-9), "C1-19 half the sweep at half time");
    double a[PoseValues], b[PoseValues];
    pose_at(path, path.lead, a, phase);
    pose_at(path, path.lead + 1, b, phase);
    expect(std::abs(wrap180(b[pose_yaw] - a[pose_yaw])) < 0.01 * 90.0 / 149, "C1-19 the first step is under 1% of a linear one");
  }
  {
    // C1-22: coming in until it grazes the target.
    const double start[PoseValues]{0, 0, -5, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 90, orbit_center, ease_linear);
    s.orbit_widen = -4.9;
    plan_take(s, path, why);
    std::uint32_t first = 0;
    for (std::uint32_t k = 0; k < path.steps; ++k)
      if (5 - 4.9 * (static_cast<double>(k) / (path.steps - 1)) < MinimumHorizontal) {
        first = k + 1;
        break;
      }
    wchar_t expected[32];
    std::swprintf(expected, 32, L"第 %u 張", first);
    expect(!plan_take(s, path, why) && has(why, expected) && has(why, L"水平距離"), "C1-22 grazing the target (0.1 m, pitch still within 89°) is refused, which picture said");
  }
  {
    // C1-24: the line's end made from move and turn is not an orbit's.
    const double start[PoseValues]{0, 0, -20, 0, 0, 0, 0.8};
    TakeSettings s = orbit_settings(start, 0, 0, 0, 90, orbit_frame, ease_in_out);
    s.to[pose_pitch] = 120;
    s.to[pose_forward] = 500;
    expect(plan_take(s, path, why), "C1-24 an orbit is not refused for the line's end left far out by move and turn");
    s.kind = path_line;
    expect(!plan_take(s, path, why) && has(why, L"起點或終點超出範圍"), "C1-24 the same settings as a line are");
    s.kind = 7;
    expect(!plan_take(s, path, why), "a path of no known kind is refused");
  }
  {
    // C1-23, C1-27: [motion]'s words.
    std::uint32_t choice = 99;
    bool ok = parse_path_choice(L"mount", choice) && choice == path_choice_mount && parse_path_choice(L"marks", choice) &&
              choice == path_choice_marks && parse_path_choice(L"orbit", choice) && choice == path_choice_orbit &&
              parse_path_choice(L" Orbit ", choice) && choice == path_choice_orbit;
    expect(ok, "C1-23 path: mount, marks, orbit (case and spaces aside)");
    expect(!parse_path_choice(L"curves", choice) && !parse_path_choice(L"orbits", choice) && !parse_path_choice(L"", choice),
           "C1-23 path: a typo or nothing is refused, not taken for mount (curve is C2-21's)");
    std::uint32_t look = 99;
    ok = parse_orbit_look(L"frame", look) && look == orbit_frame && parse_orbit_look(L"CENTER", look) && look == orbit_center &&
         parse_orbit_look(L"fixed ", look) && look == orbit_fixed && !parse_orbit_look(L"middle", look);
    bool keep = false;
    double roll = 7;
    ok = ok && parse_orbit_roll(L"keep", keep, roll) && keep && parse_orbit_roll(L"-12.5", keep, roll) && !keep && roll == -12.5 &&
         !parse_orbit_roll(L"level", keep, roll);
    bool from_mark = false;
    ok = ok && parse_orbit_from(L"start", from_mark) && from_mark && parse_orbit_from(L"Mount", from_mark) && !from_mark &&
         !parse_orbit_from(L"end", from_mark);
    std::uint32_t from = 99;
    double target[3]{}, ahead = 0;
    ok = ok && parse_target(L"mark", from, target, ahead) && from == target_mark && parse_target(L"ahead:25", from, target, ahead) &&
         from == target_ahead && ahead == 25 && parse_target(L"1.5, -2, 30", from, target, ahead) && from == target_numbers &&
         target[0] == 1.5 && target[1] == -2 && target[2] == 30 && !parse_target(L"1,2", from, target, ahead) &&
         !parse_target(L"ahead:", from, target, ahead) && !parse_target(L"centre", from, target, ahead);
    expect(ok, "C1-27 orbit_look, orbit_roll, orbit_from and target are read; what is not theirs is refused");
  }
}

// --- a curve through marked views (C2) --------------------------------------------------
TakeSettings curve_settings(const double (*keys)[PoseValues], unsigned count, std::uint32_t kind, std::uint32_t look, std::uint32_t eased) {
  TakeSettings s;
  s.kind = path_curve;
  s.curve_kind = kind;
  s.curve_look = look;
  s.ease = eased;
  for (unsigned i = 0; i < count; ++i) {
    s.keys_data.push_back(mark_of(keys[i], Convention{}));
    s.keys_world.push_back({0, 0, 0});
    s.keys_world_ok.push_back(0);
  }
  return s;
}
// A curve's path straight from poses (no marks, no float), for its arithmetic.
Path curve_path(const double (*keys)[PoseValues], unsigned count, std::uint32_t kind, std::uint32_t look, std::uint32_t eased,
                std::uint32_t steps) {
  Path p;
  p.kind = path_curve;
  p.steps = steps;
  p.ease = eased;
  shape_curve(&keys[0][0], count, kind, p.curve);
  p.curve.look = look;
  return p;
}
double angle_between(const double* a, const double* b) {
  const double dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const double la = std::sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]), lb = std::sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
  return std::acos(std::clamp(dot / (la * lb), -1.0, 1.0));
}
// The centripetal Catmull-Rom curve as Barry and Goldman evaluate it, at t in [t1, t2].
void barry_goldman(const double* p0, const double* p1, const double* p2, const double* p3, double u, double* out) {
  const double t0 = 0, t1 = std::sqrt(distance3(p0, p1)), t2 = t1 + std::sqrt(distance3(p1, p2)), t3 = t2 + std::sqrt(distance3(p2, p3));
  const double t = t1 + u * (t2 - t1);
  for (unsigned i = 0; i < 3; ++i) {
    const double a1 = (t1 - t) / (t1 - t0) * p0[i] + (t - t0) / (t1 - t0) * p1[i];
    const double a2 = (t2 - t) / (t2 - t1) * p1[i] + (t - t1) / (t2 - t1) * p2[i];
    const double a3 = (t3 - t) / (t3 - t2) * p2[i] + (t - t2) / (t3 - t2) * p3[i];
    const double b1 = (t2 - t) / (t2 - t0) * a1 + (t - t0) / (t2 - t0) * a2;
    const double b2 = (t3 - t) / (t3 - t1) * a2 + (t - t1) / (t3 - t1) * a3;
    out[i] = (t2 - t) / (t2 - t1) * b1 + (t - t1) / (t2 - t1) * b2;
  }
}

void verify_curve() {
  std::printf("-- motion control: a curve through marked views\n");
  std::wstring why;
  Path path;
  double pose[PoseValues];
  std::uint32_t phase = 0;
  {
    // C2-1: the Bézier form is the Barry-Goldman curve.
    const double sets[3][4][3]{{{0, 0, 0}, {1, 0.5, 3}, {1.2, 0.4, 3.3}, {8, -2, 12}},
                               {{-5, 1, 2}, {0, 0, 0}, {30, 2, 1}, {31, 2, 40}},
                               {{0, 0, 10}, {0, 0, 0}, {1, 0, 0}, {1, 0, 10}}};
    double worst = 0;
    for (const auto& set : sets) {
      const auto b = catmull_rom_bezier(set[0], set[1], set[2], set[3]);
      for (unsigned j = 0; j <= 50; ++j) {
        double a[3], g[3];
        bezier_point(b, j / 50.0, a);
        barry_goldman(set[0], set[1], set[2], set[3], j / 50.0, g);
        worst = std::max(worst, distance3(a, g));
      }
    }
    std::printf("      (largest difference %.3g m)\n", worst);
    expect(worst <= 1e-9, "C2-1 each Catmull-Rom segment as a Bézier is the Barry-Goldman curve (<= 1e-9 m)");
  }
  const double five[5][PoseValues]{{0, 2, 0, 0, 0, 0, 0.9},
                                   {4, 2.5, 6, 3, 20, 0, 0.8},
                                   {5, 3, 15, -2, 40, 5, 0.7},
                                   {-2, 3, 22, 0, 60, 0, 0.7},
                                   {-6, 2, 30, 4, 80, -3, 0.9}};
  {
    // C2-2, C2-4: through every key; one direction at the inner keys.
    Path p = curve_path(five, 5, curve_catmull_rom, curve_keys, ease_linear, 200);
    bool through = true, smooth = true;
    for (std::size_t i = 0; i < p.curve.segments.size(); ++i) {
      double a[3], b[3];
      bezier_point(p.curve.segments[i], 0, a);
      bezier_point(p.curve.segments[i], 1, b);
      through = through && distance3(a, five[i]) <= 1e-9 && distance3(b, five[i + 1]) <= 1e-9;
      if (i + 1 < p.curve.segments.size()) {
        double out[3], in[3];
        bezier_velocity(p.curve.segments[i], 1, out);
        bezier_velocity(p.curve.segments[i + 1], 0, in);
        smooth = smooth && angle_between(out, in) < 1e-6;
      }
    }
    expect(through, "C2-2 every segment starts and ends on its keys");
    bool views = true;
    for (unsigned k = 0; k < 5; ++k) {
      sample_pose(p, p.curve.weight[k] / p.curve.weight.back(), pose);
      views = views && distance3(pose, five[k]) <= 1e-6 && close_to(wrap180(pose[pose_yaw] - five[k][pose_yaw]), 0, 1e-6) &&
              close_to(pose[pose_pitch], five[k][pose_pitch], 1e-6) && close_to(wrap180(pose[pose_roll] - five[k][pose_roll]), 0, 1e-6) &&
              close_to(pose[pose_fov], five[k][pose_fov], 1e-9);
    }
    expect(views, "C2-2 at each key's time the camera is that key's view (keys)");
    expect(smooth, "C2-4 the way it goes turns smoothly through the inner keys (directions within 1e-6 rad)");
  }
  {
    // C2-3: two keys close together between two far ones: no cusp, no loop.
    const double b[4][3]{{0, 0, 10}, {0, 0, 0}, {1, 0, 0}, {1, 0, 10}};
    const auto seg = catmull_rom_bezier(b[0], b[1], b[2], b[3]);
    const double chord[3]{1, 0, 0};
    bool forward = true;
    for (unsigned j = 0; j <= 200; ++j) {
      double v[3];
      bezier_velocity(seg, j / 200.0, v);
      forward = forward && std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) > 1e-6 && v[0] * chord[0] + v[1] * chord[1] + v[2] * chord[2] > 0;
    }
    expect(forward, "C2-3 centripetal: between two close keys it never stops and always goes their way (no cusp, no loop)");
  }
  {
    // C2-5, C2-6: one speed however the keys are spaced (0.5, 30, 2, 15 m).
    const double uneven[5][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0.4, 1, 0.3, 0, 0, 0, 0.8}, {20, 1, 22.7, 0, 0, 0, 0.8},
                                       {21, 1, 24.4, 0, 0, 0, 0.8}, {30, 1, 36.5, 0, 0, 0, 0.8}};
    Path p = curve_path(uneven, 5, curve_catmull_rom, curve_keys, ease_linear, 300);
    std::vector<double> step;
    double was[PoseValues], now[PoseValues];
    pose_at(p, 0, was, phase);
    for (std::uint32_t k = 1; k < p.steps; ++k) {
      pose_at(p, k, now, phase);
      step.push_back(distance3(was, now));
      std::copy(now, now + PoseValues, was);
    }
    double mean = 0, spread = 0;
    for (double d : step)
      mean += d;
    mean /= static_cast<double>(step.size());
    for (double d : step)
      spread = std::max(spread, std::abs(d - mean) / mean);
    std::printf("      (steps of %.4f m, the most off %.3f%%)\n", mean, spread * 100);
    expect(spread <= 0.01, "C2-5 linear: every step is the mean step within 1%, keys 0.5 to 30 m apart");
    p.ease = ease_in_out;
    double total = 0;
    for (double l : p.curve.length)
      total += l;
    bool follows = true;
    pose_at(p, 0, was, phase);
    double first = 0, last = 0;
    for (std::uint32_t k = 1; k < p.steps; ++k) {
      pose_at(p, k, now, phase);
      const double d = distance3(was, now);
      const double expected = total * (ease(k / 299.0, ease_in_out) - ease((k - 1) / 299.0, ease_in_out));
      if (expected > 1e-3)
        follows = follows && std::abs(d - expected) <= 0.01 * expected;
      if (k == 1)
        first = d;
      last = d;
      std::copy(now, now + PoseValues, was);
    }
    expect(follows && first < 1e-3 * mean && last < 1e-3 * mean, "C2-6 eased: each step is the ease's share of the length within 1%; it starts and stops still");
  }
  {
    // C2-7: three keys on a line, evenly, turning evenly, one fov: the line's pictures.
    const double three[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {2, 1, 5, 2, 10, 1, 0.8}, {4, 1, 10, 4, 20, 2, 0.8}};
    bool same = true;
    for (std::uint32_t eased : {ease_linear, ease_in_out}) {
      Path c = curve_path(three, 3, curve_catmull_rom, curve_keys, eased, 120);
      c.lead = 5;
      c.tail = 5;
      Path line;
      line.lead = 5;
      line.tail = 5;
      line.steps = 120;
      line.ease = eased;
      std::copy(three[0], three[0] + PoseValues, line.from);
      std::copy(three[2], three[2] + PoseValues, line.to);
      for (std::uint32_t k = 0; k < path_pictures(c); ++k) {
        double a[PoseValues], b[PoseValues];
        pose_at(c, k, a, phase);
        pose_at(line, k, b, phase);
        for (unsigned i = 0; i < pose_fov; ++i)
          same = same && close_to(i == pose_yaw || i == pose_roll ? wrap180(a[i] - b[i]) : a[i] - b[i], 0, 1e-6);
      }
    }
    expect(same, "C2-7 three even keys on a line, one fov: the line's place and Pbh at every picture (<= 1e-6)");
  }
  {
    // C2-8, C2-9, C2-10: no overshoot; across ±180; the fov by equal factors.
    const double keys[3][PoseValues]{{0, 1, 0, 80, 170, 0, 60 * Radians}, {0, 1, 8, 89, -170, 0, 30 * Radians},
                                     {0, 1, 16, 85, -150, 0, 30 * Radians}};
    Path p = curve_path(keys, 3, curve_catmull_rom, curve_keys, ease_in_out, 150);
    bool within = true, across = true, monotone = true, held = true;
    double was[PoseValues];
    pose_at(p, 0, was, phase);
    for (std::uint32_t k = 0; k < p.steps; ++k) {
      pose_at(p, k, pose, phase);
      within = within && pose[pose_pitch] <= 89 + 1e-12 && valid_pose(pose);
      across = across && std::abs(pose[pose_yaw]) >= 150 - 1e-9 && std::abs(wrap180(pose[pose_yaw] - was[pose_yaw])) < 2;
      monotone = monotone && pose[pose_fov] <= was[pose_fov] + 1e-12;
      const double e = ease(k / 149.0, ease_in_out) * p.curve.weight.back();
      if (e >= p.curve.weight[1])
        held = held && close_to(pose[pose_fov], static_cast<double>(static_cast<float>(30 * Radians)), 1e-7);
      std::copy(pose, pose + PoseValues, was);
    }
    expect(within, "C2-8 pitch keys 80, 89, 85: never beyond 89 between them");
    expect(across, "C2-9 yaw keys 170, -170, -150: through 180, not round by 0, every step small");
    sample_pose(p, p.curve.weight[1] / 2 / p.curve.weight.back(), pose);
    expect(monotone && held, "C2-10 fov keys 60, 30, 30: it only narrows, then stays");
    expect(pose[pose_fov] < 60 * Radians && pose[pose_fov] > 30 * Radians, "C2-10 and is between them on the way");
  }
  const double line3[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {3, 1, 6, 0, 10, 0, 0.8}, {0, 1, 12, 0, 20, 0, 0.8}};
  {
    // C2-11: how many keys.
    std::vector<std::array<double, PoseValues>> many;
    for (unsigned i = 0; i < 17; ++i)
      many.push_back({std::sin(i * 0.7) * 5, 1, i * 3.0, 0, 0, 0, 0.8});
    const auto keys_of = [&](unsigned) { return reinterpret_cast<const double(*)[PoseValues]>(many.data()->data()); };
    TakeSettings two = curve_settings(keys_of(2), 2, curve_catmull_rom, curve_keys, ease_in_out);
    TakeSettings seventeen = curve_settings(keys_of(17), 17, curve_catmull_rom, curve_keys, ease_in_out);
    TakeSettings three = curve_settings(keys_of(3), 3, curve_catmull_rom, curve_keys, ease_in_out);
    TakeSettings sixteen = curve_settings(keys_of(16), 16, curve_catmull_rom, curve_keys, ease_in_out);
    const bool count_ok = !plan_take(two, path, why) && has(why, L"3 到 16") && !plan_take(seventeen, path, why) &&
                          plan_take(three, path, why) && plan_take(sixteen, path, why);
    TakeSettings six = curve_settings(keys_of(6), 6, curve_bezier, curve_keys, ease_in_out);
    TakeSettings seven = curve_settings(keys_of(7), 7, curve_bezier, curve_keys, ease_in_out);
    expect(count_ok && !plan_take(six, path, why) && has(why, L"4、7、10、13 或 16") && plan_take(seven, path, why),
           "C2-11 2 and 17 keys refused, 3 and 16 taken; a Bézier curve of 6 refused, of 7 taken");
    // C2-17: the picture of each key.
    plan_take(sixteen, path, why);
    bool frames = path.curve.key_frames.size() == 16 && path.curve.key_frames.front() == path.lead &&
                  path.curve.key_frames.back() == path.lead + path.steps - 1;
    for (std::size_t i = 1; i < path.curve.key_frames.size(); ++i)
      frames = frames && path.curve.key_frames[i] >= path.curve.key_frames[i - 1];
    expect(frames, "C2-17 each key's picture: in order, the first the move's first, the last its last");
    // C2-20: sixteen keys in the .json, whole.
    const std::string json = path_json(path, sixteen);
    const auto keys_at = json.find("\"keys\": ["), frames_at = json.find("\"key_frames\"");
    const bool balanced = std::count(json.begin(), json.end(), '[') == std::count(json.begin(), json.end(), ']') &&
                          std::count(json.begin(), json.end(), '{') == std::count(json.begin(), json.end(), '}');
    const auto inner = keys_at == std::string::npos || frames_at == std::string::npos
                           ? 0
                           : std::count(json.begin() + static_cast<std::ptrdiff_t>(keys_at), json.begin() + static_cast<std::ptrdiff_t>(frames_at), '[');
    std::printf("      (path is %zu bytes)\n", json.size());
    expect(json.size() > 1536 && balanced && inner == 17 && json.find("\"kind\": \"curve\"") != std::string::npos &&
               json.compare(json.size() - 3, 3, "},\n") == 0 && json.find("\"fov_blend\": \"log-tan\"}") != std::string::npos,
           "C2-20 a curve of 16 keys is written whole (over 1536 bytes, brackets balanced, all 16 keys)");
  }
  {
    // C2-12: keys on top of each other; a key beyond the limits.
    double close[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 0.005, 0, 0, 0, 0.8}, {0, 1, 10, 0, 0, 0, 0.8}};
    TakeSettings s = curve_settings(close, 3, curve_catmull_rom, curve_keys, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"至少 0.01 m"), "C2-12 two keys 5 mm apart are refused");
    close[1][pose_forward] = 5;
    close[1][pose_pitch] = 95;
    s = curve_settings(close, 3, curve_catmull_rom, curve_keys, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"第 2 個關鍵點"), "C2-12 a key looking 95° up is refused, which one said");
    close[1][pose_pitch] = 0;
    close[1][pose_fov] = 1.6;
    s = curve_settings(close, 3, curve_catmull_rom, curve_keys, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"FOV"), "C2-12 a key's fov beyond 88.8° is refused before it is zoomed in log-tan");
    // C2-13: the keys within 200 m, the curve not.
    const double edge[4][PoseValues]{{150, 1, 0, 0, 0, 0, 0.8}, {199.5, 1, 10, 0, 0, 0, 0.8}, {199.5, 1, 20, 0, 0, 0, 0.8},
                                     {150, 1, 30, 0, 0, 0, 0.8}};
    s = curve_settings(edge, 4, curve_catmull_rom, curve_keys, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"超過 ±200 m") && has(why, L"第 "), "C2-13 a curve bulging beyond 200 m between keys within it is refused");
  }
  {
    // C2-14, C2-14b: Bézier anchors are passed; a handle's view does not count.
    double bez[4][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {5, 1, 2, 0, 0, 0, 0.8}, {5, 1, 8, 0, 0, 0, 0.8}, {0, 1, 10, 0, 30, 0, 0.6}};
    Path a = curve_path(bez, 4, curve_bezier, curve_keys, ease_in_out, 100);
    bez[1][pose_pitch] = 120;
    bez[2][pose_fov] = 3.0;
    bez[1][pose_yaw] = -90;
    Path b = curve_path(bez, 4, curve_bezier, curve_keys, ease_in_out, 100);
    bool same = a.curve.segments.size() == 1;
    for (std::uint32_t k = 0; k < 100; ++k) {
      double x[PoseValues], y[PoseValues];
      pose_at(a, k, x, phase);
      pose_at(b, k, y, phase);
      for (unsigned i = 0; i < PoseValues; ++i)
        same = same && x[i] == y[i];
    }
    pose_at(a, 0, pose, phase);
    double end[PoseValues];
    pose_at(a, 99, end, phase);
    expect(same && distance3(pose, bez[0]) <= 1e-9 && distance3(end, bez[3]) <= 1e-9,
           "C2-14 a Bézier curve passes its anchors; its handles' views change nothing");
    TakeSettings s = curve_settings(bez, 4, curve_bezier, curve_keys, ease_in_out);
    expect(plan_take(s, path, why), "C2-14b a handle looking 120° up with a 3-radian fov is taken: only its place is used");
  }
  {
    // C2-15: along the way it goes.
    const double ess[4][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {10, 1, 10, 0, 0, 0, 0.8}, {0, 1, 20, 0, 0, 0, 0.8}, {10, 1, 30, 0, 0, 0, 0.8}};
    Path p = curve_path(ess, 4, curve_catmull_rom, curve_tangent, ease_linear, 600);
    bool along = true;
    double was[PoseValues], now[PoseValues];
    for (std::uint32_t k = 1; k + 1 < p.steps; ++k) {
      pose_at(p, k - 1, was, phase);
      pose_at(p, k + 1, now, phase);
      pose_at(p, k, pose, phase);
      const double way = std::atan2(now[pose_right] - was[pose_right], now[pose_forward] - was[pose_forward]) / Radians;
      along = along && std::abs(wrap180(pose[pose_yaw] - way)) <= 0.5;
    }
    expect(along, "C2-15 tangent: the yaw is the way it goes (B'(u)), within 0.5°");
    const double up[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 51, 0.1, 0, 0, 0, 0.8}, {0, 101, 0.2, 0, 0, 0, 0.8}};
    TakeSettings s = curve_settings(up, 3, curve_catmull_rom, curve_tangent, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"俯仰"), "C2-15 tangent: a curve going straight up is refused");
    const double stop[4][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 0, 0, 0, 0, 0.8}, {5, 1, 10, 0, 0, 0, 0.8}, {10, 1, 10, 0, 0, 0, 0.8}};
    s = curve_settings(stop, 4, curve_bezier, curve_tangent, ease_in_out);
    expect(!plan_take(s, path, why) && has(why, L"行進方向"), "C2-15 tangent: a handle on its anchor (B'(0) = 0) is refused");
    // C2-15b: looking at a target the curve passes 0.1 m beside (pitch 88°).
    const double past[3][PoseValues]{{0, 1, -10, 0, 0, 0, 0.8}, {0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 10, 0, 0, 0, 0.8}};
    s = curve_settings(past, 3, curve_catmull_rom, curve_target, ease_linear);
    s.target_from = target_numbers;
    s.target[0] = 0.1;
    s.target[1] = -3;
    s.target[2] = 0;
    expect(!plan_take(s, path, why) && has(why, L"水平距離") && has(why, L"第 "), "C2-15b target: passing 0.1 m beside it is refused, which picture said");
    s.target[0] = 20;
    expect(plan_take(s, path, why) && !start_mark(s) && !end_mark(s), "C2-15b and 20 m beside it is taken, its ends not compared");
  }
  {
    // C2-16: a key that turns where it stands gets time to turn.
    const double turn[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 0.02, 0, 60, 0, 0.8}, {0, 1, 5, 0, 60, 0, 0.8}};
    Path p = curve_path(turn, 3, curve_catmull_rom, curve_keys, ease_linear, 300);
    bool numbers = true;
    unsigned turning = 0;
    for (std::uint32_t k = 0; k < p.steps; ++k) {
      pose_at(p, k, pose, phase);
      for (double v : pose)
        numbers = numbers && std::isfinite(v);
      if (k / 299.0 * p.curve.weight.back() < p.curve.weight[1])
        ++turning;
    }
    const double share = 3 / (3 + p.curve.length[1]);
    std::printf("      (%u of 300 pictures turn, %.0f expected)\n", turning, share * 300);
    expect(numbers && std::abs(turning - share * 300) <= 3, "C2-16 60° turned in 2 cm is timed as 3 m of travel, with no number lost");
  }
  {
    // A whole turn of yaw between two pictures: not 0° once wrapped.
    const double round[4][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 10, 0, 120, 0, 0.8}, {0, 1, 20, 0, -120, 0, 0.8}, {0, 1, 30, 0, 0, 0, 0.8}};
    TakeSettings s = curve_settings(round, 4, curve_catmull_rom, curve_keys, ease_linear);
    s.fps = 10;
    s.seconds = 0.1;
    expect(!plan_take(s, path, why) && has(why, L"45°"), "C2-19 a curve whose yaw goes round 360° between two pictures is refused (45° per picture)");
    s.seconds = 3;
    expect(plan_take(s, path, why), "C2-19 and in 30 pictures it is taken");
  }
  {
    // Two neighbouring keys both at the pitch limit: never a rounding beyond it.
    for (double limit : {89.0, -89.0}) {
      const double edge[4][PoseValues]{{0, 1, 0, limit, 0, 0, 0.8}, {1, 1, 7, limit, 10, 0, 0.8}, {3, 1, 13, limit, 20, 0, 0.8},
                                       {2, 1, 21, limit * 0.9, 30, 0, 0.8}};
      for (std::uint32_t kind : {curve_catmull_rom, curve_bezier}) {
        TakeSettings s = curve_settings(edge, 4, kind, curve_keys, ease_in_out);
        s.fps = 60;
        s.seconds = 7;
        bool within = plan_take(s, path, why);
        for (std::uint32_t k = 0; within && k < path_pictures(path); ++k) {
          pose_at(path, k, pose, phase);
          within = std::abs(pose[pose_pitch]) <= 89;
        }
        std::printf("      (pitch %g, %s: %s)\n", limit, kind == curve_bezier ? "bezier" : "catmull", within ? "taken" : "refused");
        expect(within, limit > 0 ? "C2-22 neighbouring keys at pitch 89: taken, no picture beyond 89"
                                 : "C2-22 neighbouring keys at pitch -89: taken, no picture beyond -89");
      }
    }
    std::vector<double> y{89, 89, 40}, x{0, 1, 2};
    const auto d = monotone_slopes(x, y);
    bool exact = true;
    for (unsigned j = 0; j <= 1000; ++j)
      exact = exact && hermite(y, d, x, 0, j / 1000.0) == 89;
    expect(exact, "C2-22 between two equal keys the blend is exactly theirs");
  }
  {
    // C2-23: a turn there and back between two pictures is a turn.
    const double back[3][PoseValues]{{0, 1, 0, 0, 0, 0, 0.8}, {0, 1, 5, 0, 40, 0, 0.8}, {0, 1, 10, 0, 0, 0, 0.8}};
    TakeSettings s = curve_settings(back, 3, curve_catmull_rom, curve_keys, ease_linear);
    s.fps = 10;
    s.seconds = 0.1;
    expect(!plan_take(s, path, why) && has(why, L"45°"), "C2-23 yaw 0, 40, 0 in two pictures: 80° turned, refused though they look alike");
    s.seconds = 3;
    expect(plan_take(s, path, why), "C2-23 and in 30 pictures it is taken");
  }
  {
    // C2-18: named again with what a take finds.
    TakeSettings s = curve_settings(five, 5, curve_catmull_rom, curve_keys, ease_in_out);
    Path first;
    bool ok = plan_take(s, first, why);
    Convention flipped;
    flip_yaw_fields(flipped);
    Path again = first;
    ok = ok && build_path(s, flipped, again, why);
    double expected[PoseValues];
    pose_of(s.keys_data[0], flipped, expected);
    for (unsigned i = 0; i < PoseValues; ++i)
      ok = ok && again.curve.keys[i] == expected[i];
    Convention mirrored;
    mirrored.sign_x = 1;
    Path third = first;
    ok = ok && build_path(s, mirrored, third, why);
    double total_a = 0, total_b = 0;
    for (double l : first.curve.length)
      total_a += l;
    for (double l : third.curve.length)
      total_b += l;
    expect(ok && close_to(total_a, total_b, 1e-9) && close_to(third.curve.keys[pose_right], -first.curve.keys[pose_right], 1e-9),
           "C2-18 the keys named again (yaw fields flipped, x the other way): the curve rebuilt, as long as before");
    // C2-2 (ends): its first and last pictures are the first and last keys, which are compared.
    double a[PoseValues], b[PoseValues];
    pose_at(first, 0, a, phase);
    pose_at(first, path_pictures(first) - 1, b, phase);
    double k0[PoseValues], k4[PoseValues];
    pose_of(s.keys_data[0], Convention{}, k0);
    pose_of(s.keys_data[4], Convention{}, k4);
    bool ends = true;
    for (unsigned i = 0; i < pose_fov; ++i)
      ends = ends && a[i] == k0[i] && b[i] == k4[i];
    expect(ends && start_mark(s) == &s.keys_data.front() && end_mark(s) == &s.keys_data.back() && !s.marks,
           "C2-2 keys: the first and last pictures are the first and last keys, both compared");
  }
  {
    // C2-21: [motion]'s words for a curve.
    std::uint32_t choice = 99, kind = 99, look = 99;
    const bool ok = parse_path_choice(L"curve", choice) && choice == path_choice_curve && parse_curve_kind(L"catmull", kind) &&
                    kind == curve_catmull_rom && parse_curve_kind(L" Bezier", kind) && kind == curve_bezier &&
                    !parse_curve_kind(L"spline", kind) && parse_curve_look(L"keys", look) && look == curve_keys &&
                    parse_curve_look(L"TARGET", look) && look == curve_target && parse_curve_look(L"tangent", look) && look == curve_tangent &&
                    !parse_curve_look(L"forward", look) && !parse_curve_look(L"", look);
    expect(ok, "C2-21 path=curve, curve (catmull, bezier) and curve_look (keys, target, tangent) are read; others refused");
    TakeSettings s = curve_settings(line3, 3, 7, curve_keys, ease_in_out);
    expect(!plan_take(s, path, why), "C2-21 a curve of no known kind is refused");
  }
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
// A mark as polaris-cam.ini keeps it (記下起點 writes these seven numbers):
// read back by ini_numbers to the very same CameraData.
std::wstring mark_text(const CameraData& d) {
  wchar_t text[320];
  std::swprintf(text, 320, L"%.17g,%.17g,%.17g,%.9g,%.9g,%.9g,%.17g", d.position[0], d.position[1], d.position[2], double{d.pbh[0]},
                double{d.pbh[1]}, double{d.pbh[2]}, d.fov);
  return text;
}
// What a refused read said, when a check that wanted it read fails.
void say_why(bool ok, const std::wstring& why) {
  if (!ok && !why.empty())
    std::printf("      (%s)\n", polaris_cam::motion::batch::wide_to_utf8(why).c_str());
}
bool same_mark(const CameraData& a, const CameraData& b) {
  return std::memcmp(a.position, b.position, sizeof(a.position)) == 0 && std::memcmp(a.pbh, b.pbh, sizeof(a.pbh)) == 0 && a.fov == b.fov &&
         a.position_referential == b.position_referential && a.rotation_referential == b.rotation_referential;
}
// A queue job as the Python scheduler writes it: UTF-8 with a BOM, CRLF.
std::string queue_job(const std::wstring& id, const std::vector<std::pair<std::wstring, std::wstring>>& motion) {
  using polaris_cam::motion::batch::wide_to_utf8;
  std::string text = "\xEF\xBB\xBF[job]\r\nid=" + wide_to_utf8(id) + "\r\nbatch_id=b12\r\nlabel=" + wide_to_utf8(L"\u7E5E\u5708 " + id) +
                     "\r\nattempt=1\r\nskip_confirm_dialog=1\r\n\r\n[motion]\r\n";
  for (const auto& [key, value] : motion)
    text += wide_to_utf8(key) + "=" + wide_to_utf8(value) + "\r\n";
  return text;
}
// 0.3.12's paths through the batch queue: a job's path=orbit and path=curve
// (with their marks and keys) read from its UTF-8 queue file over
// polaris-cam.ini, as 運動控制測試 reads the ini (read_take), then planned;
// the base filling what the job leaves out, and the base never written.
void verify_batch_paths(const std::wstring& root) {
  using polaris_cam::motion::batch::BatchDirs;
  using polaris_cam::motion::batch::Job;
  using polaris_cam::motion::batch::MotionTable;
  namespace batch = polaris_cam::motion::batch;
  std::printf("-- batch queue: 0.3.12 orbit and curve jobs\n");
  std::wstring error, why;

  // Every key 運動控制測試 reads is a job's to name, with the same defaults.
  bool known = true;
  for (const wchar_t* key : {L"path", L"orbit_from", L"target", L"target_mark", L"target_mark_world", L"orbit_sweep", L"orbit_rise",
                             L"orbit_widen", L"orbit_look", L"orbit_roll", L"curve", L"curve_look"})
    known = known && batch::known_motion_key(key);
  for (unsigned n = 1; n <= MaximumKeys; ++n)
    known = known && batch::known_motion_key(curve_key(n)) && batch::known_motion_key(curve_key(n, true));
  expect(known,
         "B12-1 every 0.3.12 [motion] key is a job's to name (orbit_*, target, target_mark(_world), curve, curve_look, "
         "key1..key16(_world))");
  expect(!batch::known_motion_key(L"key0") && !batch::known_motion_key(L"key17") && !batch::known_motion_key(L"key01") &&
             !batch::known_motion_key(L"key1_worlds") && !batch::known_motion_key(L"key") && !batch::known_motion_key(L"keys") &&
             !batch::known_motion_key(L"key1world") && !batch::known_motion_key(L"target_world"),
         "B12-1 and names that are none of them are not (key0, key17, key01, target_world: 0.3.12 says target_mark_world)");
  const MotionTable defaults = batch::default_motion();
  bool same_defaults = true;
  for (const auto& entry : MotionKeyDefaults)
    same_defaults = same_defaults && defaults.get(entry.key) == entry.value;
  expect(same_defaults && defaults.get(L"orbit_sweep") == L"90" && defaults.get(L"orbit_look") == L"frame" &&
             defaults.get(L"orbit_from") == L"start" && defaults.get(L"orbit_roll") == L"keep" && defaults.get(L"target") == L"0,0,0" &&
             defaults.get(L"curve") == L"catmull" && defaults.get(L"curve_look") == L"keys" && defaults.values.count(L"key1") == 0,
         "B12-1 a job's defaults are the window's (one table), and a curve key has none");

  // The user's polaris-cam.ini, as the window writes it: the profile API.
  const Convention c;
  const double start_pose[PoseValues]{-4, 2.5, -18, -3, 15, 0, 0.85}, end_pose[PoseValues]{6, 3, -9, 2, -20, 0, 0.7};
  const double target_pose[PoseValues]{0, 1.5, 8, 0, 0, 0, 0.8};
  const double keys[6][PoseValues]{{0, 2, 0, 0, 0, 0, 0.9},     {4, 2.5, 6, 3, 20, 0, 0.8},  {5, 3, 15, -2, 40, 5, 0.7},
                                   {-2, 3, 22, 0, 60, 0, 0.7},  {-6, 2, 30, 4, 80, -3, 0.9}, {-9, 2, 38, 2, 95, 0, 0.9}};
  const CameraData start_mark_data = mark_of(start_pose, c), end_mark_data = mark_of(end_pose, c), target_data = mark_of(target_pose, c);
  const std::wstring base_path = root + L"\\paths-polaris-cam.ini";
  bool wrote = WritePrivateProfileStringW(L"motion", L"seconds", L"6", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"camera", L"2", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"path", L"mount", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"orbit_look", L"fixed", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"curve_look", L"tangent", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"start", mark_text(start_mark_data).c_str(), base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"start_world", L"24.1,121.2,30.5", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"end", mark_text(end_mark_data).c_str(), base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"end_world", L"24.2,121.3,31.5", base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"target_mark", mark_text(target_data).c_str(), base_path.c_str()) &&
               WritePrivateProfileStringW(L"motion", L"target_mark_world", L"24.3,121.4,32.5", base_path.c_str());
  for (unsigned i = 0; i < 6; ++i)
    wrote = wrote &&
            WritePrivateProfileStringW(L"motion", curve_key(i + 1).c_str(), mark_text(mark_of(keys[i], c)).c_str(), base_path.c_str()) &&
            WritePrivateProfileStringW(L"motion", curve_key(i + 1, true).c_str(), (L"25," + std::to_wstring(i) + L",40").c_str(),
                                       base_path.c_str());
  WritePrivateProfileStringW(nullptr, nullptr, nullptr, base_path.c_str());
  expect(wrote, "B12-2 a polaris-cam.ini with marks, a target and six curve keys, written the way the window writes it");
  std::string base_before;
  batch::read_file(base_path, base_before, error);
  const FILETIME base_time = write_time(base_path);
  MotionTable base;
  expect(batch::load_base_motion(base_path, base, error) && base.get(L"key6") == mark_text(mark_of(keys[5], c)) &&
             base.get(L"key6_world") == L"25,5,40" && base.get(L"key7").empty() && base.get(L"target_mark") == mark_text(target_data) &&
             base.get(L"orbit_look") == L"fixed" && base.get(L"orbit_sweep") == L"90" && base.get(L"seconds") == L"6",
         "B12-2 load_base_motion reads the curve keys, the target and 0.3.12's words, and fills the rest with defaults");

  std::array<std::array<double, 6>, 4> mounts{};
  mounts[0] = {1, 2, -20, 0, 10, 0.9};
  mounts[1] = {0, 1.5, -10, 0, 0, 0.85};
  const BatchDirs dirs = batch::batch_dirs(root + L"\\motion-paths");
  expect(batch::ensure_dirs(dirs), "B12-2 a queue for 0.3.12's jobs");
  // As the window takes a job: claimed into running\, read, its [motion] over the base, read as a take.
  const auto take_job = [&](const std::wstring& id, const std::vector<std::pair<std::wstring, std::wstring>>& motion, TakeSettings& take,
                            TakeRead& read, std::wstring& said) {
    std::wstring problem;
    Job job;
    if (!write_bytes(dirs.queue + L"\\" + id + L".ini", queue_job(id, motion)) || !batch::claim_next(dirs, id, problem) ||
        !batch::load_job_file(dirs.running + L"\\" + id + L".ini", job, problem) || job.id != id) {
      said = L"not loaded: " + problem;
      return false;
    }
    batch::JobResult result;
    result.job_id = id;
    batch::complete_job(dirs, id, result, problem);
    const MotionTable merged = batch::overlay_motion(base, job.motion);
    return batch::read_job_take(merged, mounts.data(), static_cast<unsigned>(mounts.size()), 0, take, read, said);
  };
  TakeSettings take;
  TakeRead read;
  Path path;
  {
    // An orbit from the camera's mount around numbers: the job's words, the base's seconds and camera.
    const bool got = take_job(L"orbit-01",
                              {{L"path", L"orbit"},
                               {L"orbit_from", L"mount"},
                               {L"target", L"0,1.5,10"},
                               {L"orbit_sweep", L"-120"},
                               {L"orbit_rise", L"1.5"},
                               {L"orbit_widen", L"2"},
                               {L"orbit_look", L"center"},
                               {L"orbit_roll", L"keep"},
                               {L"zoom", L"1.25"}},
                              take, read, why);
    say_why(got, why);
    const double mount_pose[PoseValues]{0, 1.5, -10, 0, 0, 0, 0.85};
    expect(got && read.choice == path_choice_orbit && take.kind == path_orbit && !take.orbit_from_mark && take.orbit_sweep == -120 &&
               take.orbit_rise == 1.5 && take.orbit_widen == 2 && take.orbit_look == orbit_center && take.orbit_roll_keep &&
               take.target_from == target_numbers && take.target[0] == 0 && take.target[1] == 1.5 && take.target[2] == 10 &&
               take.zoom == 1.25,
           "B12-3 a queue job's path=orbit is read from its UTF-8 file: orbit_from, target, sweep, rise, widen, orbit_look, "
           "orbit_roll, zoom");
    expect(got && take.seconds == 6 && take.fps == 30 && take.height == 1080 && read.feed == 1 &&
               std::memcmp(take.from, mount_pose, sizeof(mount_pose)) == 0,
           "B12-3 what the job leaves out is the base's (seconds, camera=2's mount) or the default (fps, height)");
    const bool planned = got && plan_take(take, path, why);
    say_why(planned, why);
    const std::string json = planned ? path_json(path, take) : std::string();
    expect(planned && path.kind == path_orbit && close_to(path.orbit.sweep, -120) &&
               json.find("\"kind\": \"orbit\"") != std::string::npos &&
               json.find("\"look\": \"center\"") != std::string::npos && json.find("\"from\": \"mount\"") != std::string::npos,
           "B12-3 and plan_take plans it: an orbit, its .json path as a single take's");
  }
  {
    // An orbit from the base's marked start around its marked target: the job names neither.
    const bool got = take_job(L"orbit-02", {{L"path", L"orbit"}, {L"target", L"mark"}, {L"orbit_look", L"frame"}, {L"orbit_sweep", L"75"}},
                              take, read, why);
    say_why(got, why);
    expect(got && take.kind == path_orbit && take.orbit_from_mark && same_mark(take.from_data, start_mark_data) && take.from_world_ok &&
               take.from_world[0] == 24.1 && take.target_from == target_mark && same_mark(take.target_data, target_data) &&
               take.target_world_ok && take.target_world[2] == 32.5 && take.orbit_look == orbit_frame,
           "B12-4 path=orbit with orbit_from left out (start) and target=mark: the base's start and target, with their world places");
    expect(got && plan_take(take, path, why) && path.kind == path_orbit && start_mark(take) == &take.from_data,
           "B12-4 planned, and its first picture compared with the marked start (frame)");
  }
  {
    // A curve of the job's own four keys over the base's six.
    std::vector<std::pair<std::wstring, std::wstring>> motion{
        {L"path", L"curve"}, {L"curve", L"catmull"}, {L"curve_look", L"target"}, {L"target", L"ahead:60"}};
    for (unsigned i = 0; i < 4; ++i) {
      motion.push_back({curve_key(i + 1), mark_text(mark_of(keys[i], c))});
      if (i < 3)
        motion.push_back({curve_key(i + 1, true), L"26," + std::to_wstring(i) + L",41"});
    }
    const bool got = take_job(L"curve-01", motion, take, read, why);
    say_why(got, why);
    bool keys_same = got && take.keys_data.size() == 4 && take.keys_world.size() == 4 && take.keys_world_ok.size() == 4;
    for (unsigned i = 0; keys_same && i < 4; ++i)
      keys_same = same_mark(take.keys_data[i], mark_of(keys[i], c)) && take.keys_world_ok[i] == (i < 3 ? 1 : 0) &&
                  (i == 3 || take.keys_world[i][1] == static_cast<double>(i));
    expect(got && read.choice == path_choice_curve && take.kind == path_curve && take.curve_kind == curve_catmull_rom &&
               take.curve_look == curve_target && take.target_from == target_ahead && take.target_ahead == 60,
           "B12-5 a queue job's path=curve is read: curve, curve_look=target, target=ahead:60");
    expect(keys_same,
           "B12-5 its key1..key4 are the job's alone: not the base's six, and key4 without a _world is not given key4's of the base");
    const bool planned = got && plan_take(take, path, why);
    say_why(planned, why);
    const std::string json = planned ? path_json(path, take) : std::string();
    expect(planned && path.kind == path_curve && path.curve.count == 4 && json.find("\"kind\": \"curve\"") != std::string::npos &&
               json.find("\"look\": \"target\"") != std::string::npos && json.find("\"target_from\": \"ahead\"") != std::string::npos,
           "B12-5 and plan_take plans a curve through four keys, its .json path as a single take's");
  }
  {
    // A Bézier curve, the camera along its way.
    std::vector<std::pair<std::wstring, std::wstring>> motion{{L"path", L"curve"}, {L"curve", L"bezier"}, {L"curve_look", L"tangent"}};
    for (unsigned i = 0; i < 4; ++i)
      motion.push_back({curve_key(i + 1), mark_text(mark_of(keys[i], c))});
    const bool got = take_job(L"curve-02", motion, take, read, why);
    say_why(got, why);
    expect(got && take.curve_kind == curve_bezier && take.curve_look == curve_tangent && take.keys_data.size() == 4 &&
               plan_take(take, path, why) && path.kind == path_curve && path.curve.kind == curve_bezier,
           "B12-6 path=curve, curve=bezier, curve_look=tangent with four keys: read and planned");
  }
  {
    // A curve job that names no key: the base's keys, and the base's curve_look.
    const bool got = take_job(L"curve-03", {{L"path", L"curve"}}, take, read, why);
    say_why(got, why);
    expect(got && take.keys_data.size() == 6 && same_mark(take.keys_data[5], mark_of(keys[5], c)) && take.keys_world_ok[5] == 1 &&
               take.keys_world[5][1] == 5 && take.curve_look == curve_tangent,
           "B12-7 path=curve naming no key: the base's six keys with their world places, and its curve_look");
    expect(got && plan_take(take, path, why) && path.curve.count == 6, "B12-7 planned through six");
  }
  {
    // What a job must not get through.
    using Pairs = std::vector<std::pair<std::wstring, std::wstring>>;
    const auto refused = [&](const std::wstring& id, const Pairs& motion, const wchar_t* says) {
      TakeSettings t;
      TakeRead r;
      std::wstring w;
      return !take_job(id, motion, t, r, w) && w.find(says) != std::wstring::npos;
    };
    TakeSettings t;
    TakeRead r;
    std::wstring w;
    expect(!take_job(L"bad-01", {{L"path", L"spiral"}}, t, r, w) && r.unknown_path && w.find(L"path=spiral") != std::wstring::npos &&
               t.kind == path_line && !t.marks,
           "B12-8 path=spiral is refused, never taken for a line from the mount");
    expect(refused(L"bad-02", {{L"path", L"orbit"}, {L"orbit_look", L"sideways"}}, L"orbit_look") &&
               refused(L"bad-03", {{L"path", L"orbit"}, {L"orbit_sweep", L"nan"}}, L"orbit_sweep") &&
               refused(L"bad-04", {{L"path", L"orbit"}, {L"orbit_roll", L"tilt"}}, L"orbit_roll") &&
               refused(L"bad-05", {{L"path", L"orbit"}, {L"orbit_from", L"there"}}, L"orbit_from") &&
               refused(L"bad-06", {{L"path", L"orbit"}, {L"target", L"1,2"}}, L"target"),
           "B12-8 an orbit's words a single take refuses are refused the same way");
    expect(refused(L"bad-07", {{L"path", L"curve"}, {L"curve", L"nurbs"}}, L"curve（catmull 或 bezier）") &&
               refused(L"bad-08", {{L"path", L"curve"}, {L"curve_look", L"up"}}, L"curve_look") &&
               refused(L"bad-09", {{L"path", L"curve"}, {L"curve_look", L"target"}, {L"target", L"ahead:x"}}, L"target"),
           "B12-8 a curve's words too");
    expect(refused(L"bad-10", {{L"path", L"curve"}, {L"key1", mark_text(mark_of(keys[0], c))}, {L"key2", mark_text(mark_of(keys[1], c))}},
                   L"只有 2 個關鍵點") &&
               refused(L"bad-11",
                       {{L"path", L"curve"},
                        {L"key1", mark_text(mark_of(keys[0], c))},
                        {L"key2", mark_text(mark_of(keys[1], c))},
                        {L"key4", mark_text(mark_of(keys[3], c))}},
                       L"key4（關鍵點要從 key1 連續寫，key3 是空的）") &&
               refused(L"bad-12", {{L"path", L"curve"}, {L"key1", L"1,2,3"}}, L"key1（7 個數字"),
           "B12-8 a job's keys are its curve: two keys, a gap, or a key that is not seven numbers are not filled from the base");
    // Three good keys and then something wrong: refused, never a curve through the three.
    const auto three = [&](const Pairs& more) {
      Pairs motion{{L"path", L"curve"}};
      for (unsigned i = 0; i < 3; ++i)
        motion.push_back({curve_key(i + 1), mark_text(mark_of(keys[i], c))});
      motion.insert(motion.end(), more.begin(), more.end());
      return motion;
    };
    expect(refused(L"bad-18", three({{L"key5", mark_text(mark_of(keys[4], c))}}),
                   L"key5（關鍵點要從 key1 連續寫，key4 是空的）") &&
               refused(L"bad-19", three({{L"key16", mark_text(mark_of(keys[5], c))}}),
                       L"key16（關鍵點要從 key1 連續寫，key4 是空的）"),
           "B12-12 key1, key2, key3 and then key5 (or key16): the hole is refused, not a three-key curve");
    expect(refused(L"bad-20", three({{L"key4", L"1,2,3"}}), L"key4（7 個數字") &&
               refused(L"bad-21", three({{L"key4", L"x"}, {L"key4_world", L"26,3,41"}}), L"key4（7 個數字"),
           "B12-12 key1..key3 and a fourth key that is not seven numbers: refused as that key, not a three-key curve");
    expect(refused(L"bad-22", three({{L"key4_world", L"26,3,41"}}), L"key4_world（沒有 key4）") &&
               refused(L"bad-23", three({{L"key9_world", L"26,8,41"}}), L"key9_world（沒有 key9）") &&
               refused(L"bad-24", {{L"path", L"curve"}, {L"key1_world", L"26,0,41"}}, L"key1_world（沒有 key1）"),
           "B12-12 a keyN_world without its keyN (just after the keys, further on, or with no key at all): refused");
    expect(take_job(L"three-01", three({}), t, r, w) && t.keys_data.size() == 3 && plan_take(t, path, w) && path.curve.count == 3,
           "B12-12 and three good keys alone are still a curve");
    expect(refused(L"bad-13", {{L"path", L"orbit"}, {L"start", L""}}, L"起點還沒有記下") &&
               refused(L"bad-14", {{L"path", L"orbit"}, {L"target", L"mark"}, {L"target_mark", L"0,0"}}, L"目標點還沒有記下") &&
               refused(L"bad-15", {{L"path", L"marks"}, {L"end", L"x"}}, L"起點或終點還沒有記下"),
           "B12-8 a mark the job empties or breaks is missing, not the base's");
    expect(refused(L"bad-16", {{L"path", L"orbit"}, {L"seconds", L"1e999"}}, L"seconds") &&
               refused(L"bad-17", {{L"path", L"curve"}, {L"zoom", L"0"}}, L"zoom 要大於 0"),
           "B12-8 the numbers are checked before the path");
  }
  {
    // The window's own take reads polaris-cam.ini through the same read_take: a
    // curve key that is not there is empty (it has no default), every other key
    // its default. The same holes, broken keys and lone _world are refused.
    using Pairs = std::vector<std::pair<std::wstring, std::wstring>>;
    const auto single = [&](const Pairs& ini, TakeSettings& t, std::wstring& w) {
      const auto value = [&](const wchar_t* key) -> std::wstring {
        for (const auto& entry : ini)
          if (entry.first == key)
            return entry.second;
        for (const auto& entry : MotionKeyDefaults)
          if (std::wcscmp(entry.key, key) == 0)
            return entry.value;
        return {};
      };
      TakeRead r;
      return read_take(value, mounts.data(), static_cast<unsigned>(mounts.size()), 0,
                       ReadWords{L"polaris-cam.ini 的 [motion] 有一項讀不懂：\n", L"\npolaris-cam.ini"}, t, r, w);
    };
    Pairs ini{{L"path", L"curve"}};
    for (unsigned i = 0; i < 3; ++i) {
      ini.push_back({curve_key(i + 1), mark_text(mark_of(keys[i], c))});
      ini.push_back({curve_key(i + 1, true), L"25," + std::to_wstring(i) + L",40"});
    }
    TakeSettings t;
    std::wstring w;
    const bool three = single(ini, t, w);
    say_why(three, w);
    expect(three && t.keys_data.size() == 3 && t.keys_world_ok.size() == 3 && t.keys_world_ok[2] == 1,
           "B12-13 the window's take: key1..key3 with their world places are a three-key curve");
    // Blank keys after the last are the same as none (a hand-edited key4= ), and so is a blank _world.
    Pairs blank = ini;
    blank.push_back({L"key4", L""});
    blank.push_back({L"key4_world", L"  "});
    expect(single(blank, t, w) && t.keys_data.size() == 3, "B12-13 a blank key4 and key4_world after them change nothing");
    Pairs gap = ini, broken = ini, lone = ini;
    gap.push_back({L"key5", mark_text(mark_of(keys[4], c))});
    broken.push_back({L"key4", L"1,2,3"});
    lone.push_back({L"key4_world", L"25,3,40"});
    expect(!single(gap, t, w) && w.find(L"key5（關鍵點要從 key1 連續寫，key4 是空的）") != std::wstring::npos &&
               w.find(L"polaris-cam.ini 的 [motion]") == 0,
           "B12-13 the window's take refuses key1, key2, key3, key5, naming key5 and polaris-cam.ini");
    expect(!single(broken, t, w) && w.find(L"key4（7 個數字") != std::wstring::npos,
           "B12-13 the window's take refuses a fourth key that is not seven numbers");
    expect(!single(lone, t, w) && w.find(L"key4_world（沒有 key4）") != std::wstring::npos,
           "B12-13 the window's take refuses key4_world without key4");
  }
  {
    // A mark and its world place are one value.
    const double moved_pose[PoseValues]{-5, 2.5, -17, -2, 14, 0, 0.84};
    const CameraData moved = mark_of(moved_pose, c);
    const bool got = take_job(L"marks-01", {{L"path", L"marks"}, {L"start", mark_text(moved)}}, take, read, why);
    say_why(got, why);
    expect(got && take.marks && same_mark(take.from_data, moved) && !take.from_world_ok && take.to_world_ok && take.to_world[2] == 31.5,
           "B12-9 a job's start without start_world does not keep the base's start_world (the end keeps its own)");
  }
  {
    // A line from the mount: 0.3.10's arithmetic, bit for bit, and its every picture.
    const bool got = take_job(L"line-01", {{L"path", L"mount"}, {L"camera", L"1"}, {L"move", L"1.25,-0.5,3"}, {L"turn", L"4,-175,6"},
                                           {L"zoom", L"1.5"}, {L"ease", L"0"}},
                              take, read, why);
    say_why(got, why);
    const auto& m = mounts[0];
    double from[PoseValues]{m[0], m[1], m[2], m[3], m[4], 0, m[5]}, to[PoseValues];
    std::copy(from, from + PoseValues, to);
    const double move[3]{1.25, -0.5, 3}, turn[3]{4, -175, 6};
    for (unsigned i = 0; i < 3; ++i) {
      to[pose_right + i] += move[i];
      to[pose_pitch + i] += turn[i];
    }
    to[pose_yaw] = wrap180(to[pose_yaw]);
    to[pose_fov] = from[pose_fov] / 1.5;
    expect(got && take.kind == path_line && !take.marks && std::memcmp(take.from, from, sizeof(from)) == 0 &&
               std::memcmp(take.to, to, sizeof(to)) == 0 && take.ease == ease_linear,
           "B12-10 a batch job's path=mount line is 0.3.10's from and to, bit for bit");
    bool same = got && plan_take(take, path, why) && path.kind == path_line;
    for (std::uint32_t k = 0; same && k < path_pictures(path); ++k) {
      double now[PoseValues], before[PoseValues];
      std::uint32_t phase_now = 99, phase_before = 98;
      pose_at(path, k, now, phase_now);
      line_pose_before(path, k, before, phase_before);
      same = phase_now == phase_before && std::memcmp(now, before, sizeof(now)) == 0;
    }
    expect(same, "B12-10 and its every picture is 0.3.10's, bit for bit");
    const bool marks = take_job(L"line-02", {{L"path", L"marks"}}, take, read, why) && take.marks && plan_take(take, path, why);
    double named[PoseValues];
    pose_of(start_mark_data, Convention{}, named);
    bool ends = marks && std::memcmp(named, path.from, sizeof(named)) == 0;
    pose_of(end_mark_data, Convention{}, named);
    ends = ends && std::memcmp(named, path.to, sizeof(named)) == 0;
    expect(ends && take.from_world_ok && take.to_world_ok, "B12-10 a path=marks job between the base's marks: its ends pose_of the marks");
  }
  std::string base_after;
  batch::read_file(base_path, base_after, error);
  const FILETIME base_time_after = write_time(base_path);
  expect(!base_before.empty() && base_after == base_before && CompareFileTime(&base_time, &base_time_after) == 0,
         "B12-11 none of it wrote polaris-cam.ini (its bytes and time are as they were)");
  expect(!file_exists(dirs.running + L"\\orbit-01.ini") && file_exists(dirs.done + L"\\curve-01.ini"), "B12-11 each job went to done");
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
  {
    // The merged [motion] read as the window reads a job (read_job_take): the job's
    // seconds and fps, the base's camera=2, the default height.
    std::array<std::array<double, 6>, 4> job_mounts{};
    job_mounts[1] = {0, 1.5, -10, 0, 0, 0.85};
    TakeSettings job_take;
    TakeRead job_read;
    std::wstring job_why;
    const bool read_ok =
        read_job_take(merged, job_mounts.data(), static_cast<unsigned>(job_mounts.size()), 0, job_take, job_read, job_why);
    say_why(read_ok, job_why);
    expect(read_ok && job_take.seconds == 4 && job_take.fps == 24 && job_read.feed == 1 && job_take.height == 1080 &&
               job_take.kind == path_line,
           "merged numbers parse (read_job_take: seconds and fps from the job, camera from the base, height the default)");
  }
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
  verify_batch_paths(root);
  remove_tree(root);
}

// What a take says it is before, during and after it (motion_words.hpp): the
// path, the camera's look, and whether the target is the one marked earlier.
// Words only: no picture of any path changes (C1-1 holds the line to 0.3.10).
void verify_words() {
  const auto has = [](const std::wstring& text, const wchar_t* part) { return text.find(part) != std::wstring::npos; };
  TakeSettings line;
  expect(take_tag(line) == L"直線(mount)" && !uses_marked_target(line) && has(take_words(line), L"本次路徑：直線 mount") &&
             !has(take_words(line), L"目標點："),
         "W1 a line from the mount says 直線(mount), and no target");
  TakeSettings marks;
  marks.marks = true;
  marks.target_from = target_mark;  // left in the ini by an orbit: a line does not use it
  expect(take_tag(marks) == L"直線(marks)" && !uses_marked_target(marks) && has(take_words(marks), L"本次路徑：直線 marks（從記下的起點到記下的終點）") &&
             !has(take_words(marks), L"目標點："),
         "W1 a line between marks says 直線(marks), not the target=mark the ini still has");
  TakeSettings orbit;
  orbit.kind = path_orbit;
  orbit.target_from = target_mark;
  orbit.orbit_sweep = -120;
  std::wstring words = take_words(orbit);
  expect(take_tag(orbit) == L"繞圈(frame·舊目標點)" && uses_marked_target(orbit) &&
             has(words, L"本次路徑：繞圈 orbit（從記下的起點出發，繞目標點逆時針 120°）") &&
             has(words, L"鏡頭方向：frame（保持起點構圖）。沿用 polaris-cam.ini 的 orbit_look") &&
             has(words, L"目標點：使用已記下的目標點（target=mark）。這是之前「運動控制：記下目標點」留下的，不會自動重設"),
         "W2 an orbit around the marked target: 繞圈(frame·舊目標點), its look kept from the ini, the old target named");
  orbit.orbit_look = orbit_center;
  orbit.target_from = target_ahead;
  orbit.target_ahead = 25;
  orbit.orbit_from_mark = false;
  words = take_words(orbit);
  expect(take_tag(orbit) == L"繞圈(center)" && !uses_marked_target(orbit) && has(words, L"從選的那顆 Cam 鏡頭的位置出發，繞目標點逆時針 120°") &&
             has(words, L"鏡頭方向：center（目標放正中央）") && has(words, L"目標點：起點正前方 25 公尺（target=ahead:25），不是記下的目標點") &&
             !has(words, L"target=mark"),
         "W2 an orbit from the mount around ahead:25, center: 繞圈(center), no old target");
  orbit.orbit_look = orbit_fixed;
  orbit.target_from = target_numbers;
  orbit.target[1] = 1.5;
  orbit.target[2] = 10;
  words = take_words(orbit);
  expect(take_tag(orbit) == L"繞圈(fixed)" && has(words, L"鏡頭方向：fixed（姿態不轉，只平移）") &&
             has(words, L"目標點：[motion] target 的 0, 1.5, 10 公尺"),
         "W2 an orbit around numbers, fixed: 繞圈(fixed) and the numbers");
  TakeSettings curve;
  curve.kind = path_curve;
  curve.keys_data.resize(4);
  curve.target_from = target_mark;  // still in the ini; curve_look=keys does not look at it
  words = take_words(curve);
  expect(take_tag(curve) == L"曲線(catmull·keys)" && !uses_marked_target(curve) && has(words, L"本次路徑：曲線 curve(catmull)（沿 4 個記下的關鍵點）") &&
             has(words, L"鏡頭方向：keys（照每個關鍵點記下的取景）。沿用 polaris-cam.ini 的 curve_look") && !has(words, L"目標點："),
         "W3 a Catmull-Rom curve looking as its keys: 曲線(catmull·keys), no target");
  curve.curve_kind = curve_bezier;
  curve.curve_look = curve_target;
  words = take_words(curve);
  expect(take_tag(curve) == L"曲線(bezier·target·舊目標點)" && uses_marked_target(curve) && has(words, L"本次路徑：曲線 curve(bezier)") &&
             has(words, L"鏡頭方向：target（一路盯住目標點）") && has(words, L"目標點：使用已記下的目標點（target=mark）"),
         "W3 a curve that keeps curve_look=target and target=mark: 曲線(bezier·target·舊目標點), the old target named");
  curve.target_from = target_ahead;
  curve.target_ahead = 40;
  expect(take_tag(curve) == L"曲線(bezier·target)" && has(take_words(curve), L"目標點：第一個關鍵點正前方 40 公尺（target=ahead:40）"),
         "W3 a curve looking at ahead:40: 曲線(bezier·target), along key 1's line of sight");
  curve.curve_look = curve_tangent;
  expect(take_tag(curve) == L"曲線(bezier·tangent)" && !has(take_words(curve), L"目標點："), "W3 a tangent curve: 曲線(bezier·tangent)");
  // Keys the ini has that are not this take's path.
  orbit.target_from = target_mark;
  orbit.orbit_look = orbit_frame;
  expect(has(take_words(orbit, 2), L"注意：只記了 2 個曲線關鍵點（要 3 個以上才會改成曲線），這次走的是繞圈 orbit，不是曲線") &&
             has(take_words(line, 5), L"注意：記了 5 個曲線關鍵點，但 path 不是 curve，這次走的是直線 mount") &&
             !has(take_words(orbit, 0), L"注意：") && !has(take_words(curve, 5), L"注意："),
         "W4 two curve keys under path=orbit: the take says it is an orbit, not a curve (and a curve says nothing of its keys)");
  // A connection the simulator closed.
  const std::wstring closed = bridge_failure_words(L"the simulator closed the connection");
  expect(has(closed, L"MSFS 裡的 Polaris Cam 拿不到主畫面鏡頭：the simulator closed the connection") && has(closed, L"SimConnect 連線斷了") &&
             has(closed, L"failed-*.json") && has(closed, L"taxi-cam.exe 重按 Connect") &&
             bridge_failure_words(L"SimConnect_Open failed (0x80004005)") == L"MSFS 裡的 Polaris Cam 拿不到主畫面鏡頭：SimConnect_Open failed (0x80004005)",
         "W5 the simulator closed the connection: what happened and what to do; other bridge failures as before");
  // As the window reads polaris-cam.ini (read_take): an orbit around the
  // target marked before, two curve keys that do not make a curve yet.
  const Convention c{};
  const double start_pose[PoseValues]{2, 1.5, -15, -5, 20, 0, 0.9};
  const double target_pose[PoseValues]{0, 1, 5, 0, 0, 0, 0.9};
  std::vector<std::pair<std::wstring, std::wstring>> ini{{L"path", L"orbit"},
                                                         {L"target", L"mark"},
                                                         {L"orbit_look", L"frame"},
                                                         {L"start", mark_text(mark_of(start_pose, c))},
                                                         {L"target_mark", mark_text(mark_of(target_pose, c))},
                                                         {L"key1", mark_text(mark_of(start_pose, c))},
                                                         {L"key2", mark_text(mark_of(target_pose, c))}};
  const auto value = [&](const wchar_t* key) -> std::wstring {
    for (const auto& entry : ini)
      if (entry.first == key)
        return entry.second;
    for (const auto& entry : MotionKeyDefaults)
      if (std::wcscmp(entry.key, key) == 0)
        return entry.value;
    return {};
  };
  const std::array<double, 6> mounts[1]{{1, 2, -20, 0, 10, 0.9}};
  TakeSettings take;
  TakeRead read;
  std::wstring why;
  const bool got = read_take(value, mounts, 1, 0, ReadWords{L"", L""}, take, read, why);
  say_why(got, why);
  words = got ? take_words(take, 2) : std::wstring();
  expect(got && take.kind == path_orbit && take_tag(take) == L"繞圈(frame·舊目標點)" && has(words, L"使用已記下的目標點（target=mark）") &&
             has(words, L"只記了 2 個曲線關鍵點"),
         "W6 polaris-cam.ini with path=orbit, target=mark and two keys: an orbit around the old target, and said so");
  ini[0].second = L"curve";
  ini.push_back({L"key3", mark_text(mark_of(start_pose, c))});
  ini.push_back({L"curve_look", L"target"});
  ini[5].second = mark_text(mark_of(target_pose, c));
  const double third[PoseValues]{-3, 2, 2, -10, 40, 0, 0.8};
  ini[6].second = mark_text(mark_of(third, c));
  const bool curved = read_take(value, mounts, 1, 0, ReadWords{L"", L""}, take, read, why);
  say_why(curved, why);
  expect(curved && take.kind == path_curve && take_tag(take) == L"曲線(catmull·target·舊目標點)" &&
             has(take_words(take, 3), L"鏡頭方向：target（一路盯住目標點）。沿用 polaris-cam.ini 的 curve_look") &&
             has(take_words(take, 3), L"使用已記下的目標點（target=mark）"),
         "W6 path=curve with curve_look=target left from before: 曲線(catmull·target·舊目標點), and said so");
}

// Level 2, round one: why a take failed as a stable word, the guards a batch
// job meets before it starts (the window read only, the disk, the lock),
// [motion] output_dir, and the window's heartbeat file.
void verify_level2() {
  std::printf("-- level 2 round 1: failure_kind, guards, output_dir, heartbeat\n");
  namespace b = polaris_cam::motion::batch;
  {
    // L2-1 every kind's name, stable and distinct; none is null in JSON.
    const std::pair<FailureKind, const char*> names[]{
        {FailureKind::sim_quit, "sim_quit"},
        {FailureKind::bridge_gone, "bridge_gone"},
        {FailureKind::acquire_timeout, "acquire_timeout"},
        {FailureKind::game_controlled, "game_controlled"},
        {FailureKind::window_minimized, "window_minimized"},
        {FailureKind::no_frames, "no_frames"},
        {FailureKind::addon_blocked, "addon_blocked"},
        {FailureKind::frame_generation, "frame_generation"},
        {FailureKind::disk_low, "disk_low"},
        {FailureKind::session_locked, "session_locked"},
        {FailureKind::cancelled, "cancelled"},
        {FailureKind::bad_job, "bad_job"},
        {FailureKind::encoder, "encoder"},
        {FailureKind::unknown, "unknown"},
    };
    bool named = std::string(failure_kind_name(FailureKind::none)).empty();
    std::set<std::string> seen;
    for (const auto& [kind, name] : names) {
      named = named && std::string(failure_kind_name(kind)) == name && seen.insert(name).second;
      named = named && failure_kind_json(false, kind) == std::string("\"") + name + "\"" && failure_kind_json(true, kind) == "null";
    }
    expect(named && seen.size() == 14 && std::size(AllFailureKinds) == 15,
           "L2-1 the fifteen kinds: none is \"\" (null), the others their stable names, each once");
    expect(failure_kind_json(true, FailureKind::none) == "null" && failure_kind_json(false, FailureKind::none) == "\"unknown\"",
           "L2-1 a written take is null; a failure without a kind is unknown, never null");
    expect(bridge_failure_kind("the simulator closed the connection") == FailureKind::sim_quit &&
               bridge_failure_kind("SimConnect_Open failed") == FailureKind::bridge_gone &&
               bridge_failure_kind("SimConnect_CameraAcquire failed") == FailureKind::bridge_gone && bridge_failure_kind("") == FailureKind::bridge_gone,
           "L2-2 the bridge's SimConnect quit is sim_quit; its other failures are bridge_gone");
    expect(with_session_lock(FailureKind::no_frames, true) == FailureKind::session_locked &&
               with_session_lock(FailureKind::window_minimized, true) == FailureKind::session_locked &&
               with_session_lock(FailureKind::no_frames, false) == FailureKind::no_frames &&
               with_session_lock(FailureKind::game_controlled, true) == FailureKind::session_locked &&
               with_session_lock(FailureKind::acquire_timeout, true) == FailureKind::session_locked &&
               with_session_lock(FailureKind::game_controlled, false) == FailureKind::game_controlled &&
               with_session_lock(FailureKind::encoder, true) == FailureKind::encoder,
           "L2-3 pictures, the window or MSFS's camera lost while Windows is locked are session_locked; other failures keep their kind");
    GameWindowState minimised{true, true, false, true}, cloaked{true, false, true, false}, zero{true, false, false, true}, fine{true, false, false, false},
        gone{};
    expect(minimised.hidden() && cloaked.hidden() && zero.hidden() && !fine.hidden() && !gone.hidden(),
           "L2-4 minimised, cloaked or 0 in size is hidden; a window not found is not (the take says that itself)");
    expect(has(game_window_words(minimised), L"最小化") && has(game_window_words(cloaked), L"隱藏") && has(game_window_words(zero), L"大小是 0") &&
               game_window_words(fine).empty(),
           "L2-4 the words say which");
  }
  {
    // L2-5 result.json's failure_kind.
    b::JobResult ok;
    ok.job_id = L"ok-1";
    ok.ok = true;
    ok.failure_kind = FailureKind::encoder;  // a written take is null whatever was left here
    b::JobResult minimised;
    minimised.job_id = L"min-1";
    minimised.failure_kind = FailureKind::window_minimized;
    b::JobResult bare;
    bare.job_id = L"bare-1";
    b::JobResult cancelled;
    cancelled.job_id = L"cancel-1";
    cancelled.cancelled = true;
    expect(b::result_json(ok).find("\"failure_kind\": null,") != std::string::npos &&
               b::result_json(minimised).find("\"failure_kind\": \"window_minimized\",") != std::string::npos &&
               b::result_json(bare).find("\"failure_kind\": \"unknown\",") != std::string::npos &&
               b::result_json(cancelled).find("\"failure_kind\": \"cancelled\",") != std::string::npos,
           "L2-5 result.json: ok is null, a failure its kind, a failure with none unknown, a cancel with none cancelled");
  }
  {
    // L2-6 the disk: below 15 GiB is low, 15 GiB is enough; any threshold can be given.
    constexpr std::uint64_t gib = 1024ULL * 1024 * 1024;
    expect(b::MinimumFreeDiskBytes == 15 * gib && b::disk_low(15 * gib - 1) && !b::disk_low(15 * gib) && !b::disk_low(200 * gib) &&
               b::disk_low(0) && b::disk_low(9, 10) && !b::disk_low(10, 10),
           "L2-6 disk_low: < 15 GiB stops (disk_low), >= 15 GiB goes on; the threshold can be injected");
    const std::wstring words = b::disk_low_words(12 * gib + gib / 2, L"E:\\PolarisCamMotion");
    expect(has(words, L"12.5 GB") && has(words, L"15 GB") && has(words, L"E:\\PolarisCamMotion") && has(words, L"stop.flag"),
           "L2-6 the words say how many GB are left, the minimum, the folder and stop.flag");
    wchar_t temp[MAX_PATH]{};
    GetTempPathW(MAX_PATH, temp);
    std::uint64_t free_here = 0, free_missing = 0;
    const bool here = b::free_disk_bytes(temp, free_here);
    const bool missing = b::free_disk_bytes(std::wstring(temp) + L"polaris-cam-batch-selftest-none\\a\\b\\c", free_missing);
    expect(here && free_here > 0 && missing && free_missing > 0, "L2-6 free_disk_bytes reads a folder, or the nearest parent that exists");
    std::uint64_t ignored = 0;
    wchar_t letter = 0;
    const DWORD drives = GetLogicalDrives();
    for (wchar_t c = L'Z'; c >= L'D' && !letter; --c)
      if (!(drives & (1u << (c - L'A'))))
        letter = c;
    const bool no_drive = letter ? !b::free_disk_bytes(std::wstring(1, letter) + L":\\motion", ignored) : true;
    expect(!b::free_disk_bytes(L"", ignored) && !b::free_disk_bytes(L"motion", ignored) && no_drive,
           "L2-6 an empty path, a relative one, or a drive that is not there has no free space to say");
  }
  {
    // L2-7 [motion] output_dir.
    std::wstring folder, why;
    const auto takes = [&](const wchar_t* text, const wchar_t* want) { return output_dir_folder(text, folder, why) && folder == want && why.empty(); };
    const auto refuses = [&](const std::wstring& text) { return !output_dir_folder(text, folder, why) && folder.empty() && !why.empty(); };
    expect(takes(L"E:\\PolarisCamMotion", L"E:\\PolarisCamMotion") && takes(L"  d:/Polaris/motion/ ", L"d:\\Polaris\\motion") &&
               takes(L"C:\\\u9304\u5F71\\motion\\\\", L"C:\\\u9304\u5F71\\motion"),
           "L2-7 a local absolute path is taken, slashes made backslashes, blanks and trailing ones dropped");
    expect(!output_dir_folder(L"", folder, why) && why.empty() && folder.empty() && !output_dir_folder(L"   ", folder, why) && why.empty(),
           "L2-7 empty is the default folder, not an error");
    expect(refuses(L"\\\\server\\share\\motion") && refuses(L"//server/share") && refuses(L"\\\\?\\C:\\motion"),
           "L2-7 UNC paths are refused");
    expect(refuses(L"motion") && refuses(L"\\motion") && refuses(L"C:motion") && refuses(L".\\motion") && refuses(L"1:\\motion"),
           "L2-7 relative paths are refused");
    expect(refuses(L"C:\\a\\..\\b") && refuses(L"C:\\..") && refuses(L"C:\\a..b"), "L2-7 a path with .. is refused");
    expect(refuses(L"C:\\") && refuses(L"C:/") && refuses(L"C:\\a<b") && refuses(L"C:\\a|b") && refuses(L"C:\\a?") && refuses(L"C:\\a:b") &&
               refuses(L"C:\\a\\\\b") && refuses(L"C:\\" + std::wstring(OutputDirMax, L'a')),
           "L2-7 a drive's root, characters a path cannot have, an empty folder name or a path too long are refused");
    bool listed = false;
    for (const auto& entry : MotionKeyDefaults)
      listed = listed || (std::wstring(entry.key) == L"output_dir" && std::wstring(entry.value).empty());
    b::IniSections ini;
    std::wstring error;
    b::Job job;
    const bool parsed = b::parse_ini("[job]\nid=out-1\n[motion]\noutput_dir=E:\\elsewhere\nseconds=4\n", ini, error) &&
                        b::job_from_sections(ini, job, error);
    expect(listed && window_only_motion_key(L"output_dir") && !window_only_motion_key(L"seconds") && parsed && job.motion.count(L"output_dir") == 0 &&
               job.motion.count(L"seconds") == 1,
           "L2-7 output_dir is [motion]'s with an empty default, and the window's alone: a job naming it is not taken");
  }
  {
    // L2-8 to L2-10: the heartbeat, stop.flag and the batch's decision after a take.
    wchar_t temp[MAX_PATH]{};
    GetTempPathW(MAX_PATH, temp);
    const std::wstring root = std::wstring(temp) + L"polaris-cam-batch-selftest-l2-" + std::to_wstring(GetCurrentProcessId());
    remove_tree(root);
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\motion");
    b::ViewerHeartbeat beat;
    beat.pid = GetCurrentProcessId();
    beat.state = b::ViewerState::recording;
    beat.active_job_id = L"job-1";
    beat.batch_id = L"batch-1";
    beat.updated_at = L"2026-12-18T06:10:00+08:00";
    std::wstring error;
    expect(!b::write_heartbeat(dirs, beat, error) && !file_exists(b::heartbeat_path(dirs)) &&
               GetFileAttributesW(dirs.root.c_str()) == INVALID_FILE_ATTRIBUTES,
           "L2-8 no batch folder: the heartbeat is not written and batch\\ is not made");
    expect(b::ensure_dirs(dirs), "L2-8 the batch folders");
    std::string json;
    const bool written = b::write_heartbeat(dirs, beat, error) && b::read_file(b::heartbeat_path(dirs), json, error);
    const std::string pid = "\"pid\": " + std::to_string(GetCurrentProcessId()) + ",";
    expect(written && json.rfind("{\n  \"schema\": 1,", 0) == 0 && json.find(pid) != std::string::npos &&
               json.find("\"state\": \"recording\",") != std::string::npos && json.find("\"active_job_id\": \"job-1\",") != std::string::npos &&
               json.find("\"batch_id\": \"batch-1\",") != std::string::npos && json.find("\"failure_kind\": null,") != std::string::npos &&
               json.find("\"updated_at\": \"2026-12-18T06:10:00+08:00\"\n}") != std::string::npos,
           "L2-8 viewer.heartbeat.json: schema 1, pid, state, active_job_id, batch_id, failure_kind, updated_at");
    beat.state = b::ViewerState::idle;
    beat.active_job_id.clear();
    beat.batch_id.clear();
    beat.failure_kind = FailureKind::disk_low;
    const bool idle = b::write_heartbeat(dirs, beat, error) && b::read_file(b::heartbeat_path(dirs), json, error);
    bool no_tmp = true;
    WIN32_FIND_DATAW found{};
    const HANDLE look = FindFirstFileW((dirs.root + L"\\*.tmp").c_str(), &found);
    if (look != INVALID_HANDLE_VALUE) {
      no_tmp = false;
      FindClose(look);
    }
    expect(idle && json.find("\"state\": \"idle\",") != std::string::npos && json.find("\"active_job_id\": null,") != std::string::npos &&
               json.find("\"batch_id\": null,") != std::string::npos && json.find("\"failure_kind\": \"disk_low\",") != std::string::npos && no_tmp,
           "L2-8 written again in place (idle, nulls, why it stopped), no .tmp left");
    const char* states[]{"idle", "starting", "recording", "cooldown", "stopping"};
    bool state_names = true;
    for (unsigned i = 0; i < 5; ++i)
      state_names = state_names && std::string(b::viewer_state_name(static_cast<b::ViewerState>(i))) == states[i];
    expect(state_names, "L2-8 the states: idle, starting, recording, cooldown, stopping");

    expect(!b::stop_requested(dirs) && b::write_stop_flag(dirs, "disk_low", error) && b::stop_requested(dirs) &&
               b::read_file(dirs.stop_flag, json, error) && json == "stop\r\ndisk_low\r\n",
           "L2-9 disk_low writes batch\\stop.flag (stop, then why), which stops the next claim");

    // A job left in running\ by a window that closed is ended as cancelled.
    expect(write_bytes(dirs.running + L"\\left-1.ini", "[job]\nid=left-1\nbatch_id=batch-1\n"), "L2-9 a job left in running");
    const auto recovered = b::recover_running(dirs, L"2026-12-18T06:10:00+08:00");
    expect(recovered.ids.size() == 1 && b::read_file(dirs.done + L"\\left-1.result.json", json, error) &&
               json.find("\"cancelled\": true") != std::string::npos && json.find("\"failure_kind\": \"cancelled\",") != std::string::npos,
           "L2-9 a job recovered from running is failure_kind cancelled");
    remove_tree(root);

    using b::BatchStop;
    const auto after = [](bool ok, bool chase, FailureKind kind) { return b::batch_stop_after_take(true, false, false, ok, chase, kind); };
    expect(after(false, false, FailureKind::disk_low) == BatchStop::disk_low &&
               after(false, false, FailureKind::window_minimized) == BatchStop::window_minimized &&
               after(false, false, FailureKind::addon_blocked) == BatchStop::addon &&
               after(false, false, FailureKind::session_locked) == BatchStop::session_locked &&
               after(false, false, FailureKind::frame_generation) == BatchStop::frame_generation,
           "L2-10 a take failed for the disk, the window, another add-on, the lock or Frame Generation names what the next job meets too");
    bool goes_on = true;
    for (const FailureKind kind : {FailureKind::sim_quit, FailureKind::bridge_gone, FailureKind::acquire_timeout, FailureKind::game_controlled,
                                   FailureKind::no_frames, FailureKind::bad_job, FailureKind::encoder, FailureKind::unknown, FailureKind::none})
      goes_on = goes_on && after(false, false, kind) == BatchStop::go_on;
    expect(goes_on, "L2-10 a failure the next job may not meet (a menu, the connection closed, an encoder, unknown) lets it run");
    expect(after(true, false, FailureKind::disk_low) == BatchStop::go_on && after(false, true, FailureKind::sim_quit) == BatchStop::chaseplane &&
               after(false, true, FailureKind::addon_blocked) == BatchStop::chaseplane &&
               b::batch_stop_after_take(true, false, true, false, false, FailureKind::window_minimized) == BatchStop::cancelled &&
               b::batch_stop_after_take(true, true, true, false, false, FailureKind::disk_low) == BatchStop::closing &&
               b::batch_stop_after_take(false, false, false, false, false, FailureKind::disk_low) == BatchStop::not_stored,
           "L2-10 a written take goes on; the ChasePlane flag first; not stored, closing and cancelling before any kind");
    bool worded = true;
    for (const BatchStop stop : {BatchStop::closing, BatchStop::cancelled, BatchStop::chaseplane, BatchStop::addon, BatchStop::window_minimized,
                                 BatchStop::disk_low, BatchStop::session_locked, BatchStop::frame_generation})
      worded = worded && std::wcslen(b::batch_stop_words(stop)) > 0;
    expect(worded && has(b::batch_stop_words(BatchStop::disk_low), L"stop.flag") && has(b::batch_stop_words(BatchStop::chaseplane), L"ChasePlane"),
           "L2-10 each stop says why in the batch's summary");
  }
  {
    // L2-11 the game window among several of the process's top-level windows:
    // the largest by the size it has or will have again (pick_game_window).
    const auto window = [](long long normal, long long client, bool iconic, bool cloaked = false) {
      WindowCandidate c;
      c.normal_area = normal;
      c.client_area = client;
      c.iconic = iconic;
      c.cloaked = cloaked;
      return c;
    };
    const long long game = 2560LL * 1440, panel = 800LL * 600;
    // The game window minimised, a panel open beside it (listed before or after).
    for (const auto& windows : {std::vector<WindowCandidate>{window(game, 0, true), window(panel, panel, false)},
                                std::vector<WindowCandidate>{window(panel, panel, false), window(game, 0, true)}}) {
      const GameWindowState state = game_window_of(windows);
      const int picked = pick_game_window(windows);
      expect(picked >= 0 && windows[static_cast<std::size_t>(picked)].iconic && state.found && state.minimized && state.hidden() &&
                 capture_window_index(windows) == -1,
             "L2-11 a minimised 2560x1440 game window beside an open 800x600 panel: minimized, and no window to record (not the panel)");
    }
    {
      const std::vector<WindowCandidate> windows{window(panel, 0, true), window(game, game, false)};
      const GameWindowState state = game_window_of(windows);
      expect(pick_game_window(windows) == 1 && state.found && !state.minimized && !state.hidden() && capture_window_index(windows) == 1,
             "L2-11 the game window open and a small panel minimised: not minimized, the game window is recorded");
    }
    {
      const std::vector<WindowCandidate> windows{window(panel, panel, false), window(game, game, false, true)};
      expect(game_window_of(windows).cloaked && game_window_of(windows).hidden(), "L2-11 the game window cloaked beside a panel: hidden");
      const std::vector<WindowCandidate> zero{window(0, 0, false), window(0, 0, true)};
      expect(pick_game_window(zero) == 1 && game_window_of(zero).minimized && capture_window_index(zero) == -1,
             "L2-11 no window with any size: a minimised one is said, none recorded");
      const std::vector<WindowCandidate> none;
      expect(pick_game_window(none) == -1 && !game_window_of(none).found && !game_window_of(none).hidden() && capture_window_index(none) == -1,
             "L2-11 no window at all: not found (the take says that itself)");
      const std::vector<WindowCandidate> one{window(game, game, false)};
      expect(capture_window_index(one) == 0 && !game_window_of(one).hidden(), "L2-11 one game window, shown: recorded as before");
    }
  }
  {
    // L2-12 output_dir is the window's alone however a job's map is made.
    b::MotionTable base = b::default_motion();
    base.values[L"output_dir"] = L"E:\\PolarisCamMotion";
    const std::map<std::wstring, std::wstring> over{{L"output_dir", L"F:\\elsewhere"}, {L"seconds", L"4"}};
    const b::MotionTable merged = b::overlay_motion(base, over);
    expect(merged.get(L"output_dir") == L"E:\\PolarisCamMotion" && merged.get(L"seconds") == L"4",
           "L2-12 overlay_motion does not take output_dir from a job; its other keys it does");
  }
}

// Level 2, round two: a batch started from outside (--batch, --watch,
// WM_COPYDATA, start.flag), what it waits for between two jobs without taking
// one from the queue, the breaker, alerts, and the heartbeat's new states.
void verify_level2_round2() {
  std::printf("-- level 2 round 2: start.flag, waits, breaker, alerts\n");
  namespace b = polaris_cam::motion::batch;
  wchar_t temp[MAX_PATH]{};
  GetTempPathW(MAX_PATH, temp);
  const std::wstring root = std::wstring(temp) + L"polaris-cam-batch-selftest-r2-" + std::to_wstring(GetCurrentProcessId());
  remove_tree(root);
  {
    // R2-1 the command line and WM_COPYDATA.
    const wchar_t* batch[]{L"polaris-cam.exe", L"--batch"};
    const wchar_t* watch[]{L"polaris-cam.exe", L"--watch"};
    const wchar_t* both[]{L"polaris-cam.exe", L"--batch", L"--watch"};
    const wchar_t* upper[]{L"polaris-cam.exe", L"--WATCH", L"--batch"};
    const wchar_t* plain[]{L"polaris-cam.exe"};
    const wchar_t* check[]{L"polaris-cam.exe", L"--check", L"out.txt"};
    expect(b::launch_of_args(2, batch) == b::Launch::batch && b::launch_of_args(2, watch) == b::Launch::watch &&
               b::launch_of_args(3, both) == b::Launch::watch && b::launch_of_args(3, upper) == b::Launch::watch &&
               b::launch_of_args(1, plain) == b::Launch::none && b::launch_of_args(3, check) == b::Launch::none &&
               b::launch_of_args(0, nullptr) == b::Launch::none,
           "R2-1 --batch is a batch, --watch Watch (with --batch too, any case); none, or --check, is neither");
    expect(b::CopyDataBatch == 0x50434231 && b::CopyDataWatch == 0x50434232 && b::launch_of_copy_data(0x50434231) == b::Launch::batch &&
               b::launch_of_copy_data(0x50434232) == b::Launch::watch && b::launch_of_copy_data(0) == b::Launch::none &&
               b::launch_of_copy_data(0x50434233) == b::Launch::none && b::copy_data_of(b::Launch::watch) == b::CopyDataWatch &&
               b::copy_data_of(b::Launch::batch) == b::CopyDataBatch && b::copy_data_of(b::Launch::none) == 0,
           "R2-1 WM_COPYDATA: 0x50434231 a batch, 0x50434232 Watch, anything else nothing");
  }
  {
    // R2-2 start.flag: what it says, then taken from the disk once.
    const auto says = [](const std::string& bytes, b::Launch launch, bool known) {
      const auto flag = b::parse_start_flag(bytes);
      return flag.launch == launch && flag.known == known;
    };
    expect(says("watch", b::Launch::watch, true) && says("WATCH\r\n", b::Launch::watch, true) &&
               says("\xEF\xBB\xBF  Watch \r\n", b::Launch::watch, true) && says("\r\n\r\nwatch\r\n", b::Launch::watch, true),
           "R2-2 \"watch\" (any case, blanks, a BOM, after empty lines) is Watch");
    expect(says("batch", b::Launch::batch, true) && says("batch\r\nwatch\r\n", b::Launch::batch, true) &&
               says("", b::Launch::batch, true) && says("\r\n \r\n", b::Launch::batch, true),
           "R2-2 \"batch\", or nothing at all, is a single batch (only the first line that is not blank counts)");
    const auto other = b::parse_start_flag("please go\r\n");
    expect(other.launch == b::Launch::batch && !other.known && other.words == L"please go",
           "R2-2 anything else is a single batch too, said as it was (known false)");
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\flag\\motion");
    const std::wstring flag_path = b::start_flag_path(dirs);
    b::StartFlag flag;
    expect(flag_path == dirs.root + L"\\start.flag" && b::take_start_flag(dirs, flag) == b::StartFlagLook::none &&
               GetFileAttributesW(dirs.root.c_str()) == INVALID_FILE_ATTRIBUTES,
           "R2-2 no batch folder: nothing, and nothing made");
    expect(b::ensure_dirs(dirs), "R2-2 the batch folders");
    expect(b::take_start_flag(dirs, flag) == b::StartFlagLook::none, "R2-2 no start.flag: nothing");
    expect(write_bytes(flag_path, "watch\r\n") && b::take_start_flag(dirs, flag) == b::StartFlagLook::taken &&
               flag.launch == b::Launch::watch && !file_exists(flag_path) && b::take_start_flag(dirs, flag) == b::StartFlagLook::none,
           "R2-2 start.flag saying watch: taken as Watch, deleted, and not taken twice");
    expect(write_bytes(flag_path, "") && b::take_start_flag(dirs, flag) == b::StartFlagLook::taken && flag.launch == b::Launch::batch &&
               !file_exists(flag_path),
           "R2-2 an empty start.flag: a single batch, deleted");
    std::wstring error;
    expect(write_bytes(flag_path, "batch") && b::write_stop_flag(dirs, "test", error) &&
               b::take_start_flag(dirs, flag) == b::StartFlagLook::blocked && file_exists(flag_path) &&
               DeleteFileW(dirs.stop_flag.c_str()) && b::take_start_flag(dirs, flag) == b::StartFlagLook::taken &&
               flag.launch == b::Launch::batch && !file_exists(flag_path),
           "R2-2 with stop.flag there start.flag is left as it is; once stop.flag is deleted it starts the batch");
    expect(write_bytes(flag_path, "watch"), "R2-2 a start.flag its writer holds");
    const HANDLE held =
        CreateFileW(flag_path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    const bool waits = held != INVALID_HANDLE_VALUE && b::take_start_flag(dirs, flag) == b::StartFlagLook::held && file_exists(flag_path);
    if (held != INVALID_HANDLE_VALUE)
      CloseHandle(held);
    expect(waits && b::take_start_flag(dirs, flag) == b::StartFlagLook::taken && flag.launch == b::Launch::watch && !file_exists(flag_path),
           "R2-2 a start.flag that cannot be deleted (held open) does not start anything; it does once it can be");
    expect(CreateDirectoryW(flag_path.c_str(), nullptr) && b::take_start_flag(dirs, flag) == b::StartFlagLook::none &&
               RemoveDirectoryW(flag_path.c_str()),
           "R2-2 a folder named start.flag is not a flag");
  }
  {
    // R2-3 what a job waits for, and for how long once it is right again.
    using b::BatchWait;
    using b::WaitStep;
    const auto in = [](bool bridge, bool hidden, bool locked) {
      b::WaitInputs i;
      i.bridge = bridge;
      i.window_hidden = hidden;
      i.locked = locked;
      return i;
    };
    expect(b::wait_needed(in(true, false, false)) == BatchWait::none && b::wait_needed(in(false, true, true)) == BatchWait::paused_locked &&
               b::wait_needed(in(false, true, false)) == BatchWait::waiting_msfs &&
               b::wait_needed(in(true, true, false)) == BatchWait::paused_minimized,
           "R2-3 the lock first, then MSFS, then its window");
    expect(b::WaitPollMs == 1000 && b::MsfsSettleMs == 5000 && b::WindowSettleMs == 2000 && b::UnlockSettleMs == 2000 &&
               b::MsfsWaitLimitMs == 2ULL * 60 * 60 * 1000 && b::wait_settle_ms(BatchWait::waiting_msfs) == 5000 &&
               b::wait_settle_ms(BatchWait::paused_minimized) == 2000 && b::wait_settle_ms(BatchWait::paused_locked) == 2000,
           "R2-3 looked at every second; MSFS back for 5 s, the window or the unlock for 2 s; MSFS waited for 2 h");
    // MSFS gone, back, gone again, back for good.
    b::Waiting w;
    const std::uint64_t t = 50000;
    bool msfs = b::wait_step(w, in(false, false, false), t) == WaitStep::entered && w.state == BatchWait::waiting_msfs &&
                w.reason == FailureKind::bridge_gone && w.since == t;
    msfs = msfs && b::wait_step(w, in(false, false, false), t + 1000) == WaitStep::waiting;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 2000) == WaitStep::settling && w.state == BatchWait::waiting_msfs;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 4999) == WaitStep::settling;
    msfs = msfs && b::wait_step(w, in(false, false, false), t + 5500) == WaitStep::waiting && !w.clearing;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 6000) == WaitStep::settling;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 10999) == WaitStep::settling;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 11000) == WaitStep::resumed && w.state == BatchWait::none;
    msfs = msfs && b::wait_step(w, in(true, false, false), t + 12000) == WaitStep::go;
    expect(msfs, "R2-3 waiting_msfs: entered without MSFS; back for 5000 ms resumes, gone again in between starts it over");
    // The window minimised, then MSFS gone, then all right.
    b::Waiting m;
    bool window = b::wait_step(m, in(true, true, false), t) == WaitStep::entered && m.state == BatchWait::paused_minimized &&
                  b::wait_failure_kind(m.state, m.reason) == FailureKind::window_minimized;
    window = window && b::wait_step(m, in(true, false, false), t + 1000) == WaitStep::settling;
    window = window && b::wait_step(m, in(true, false, false), t + 2999) == WaitStep::settling;
    window = window && b::wait_step(m, in(true, false, false), t + 3000) == WaitStep::resumed && m.state == BatchWait::none;
    expect(window, "R2-3 paused_minimized: the window restored for 2000 ms resumes");
    b::Waiting g;
    bool gone = b::wait_step(g, in(true, true, false), t) == WaitStep::entered;
    gone = gone && b::wait_step(g, in(false, false, false), t + 1000) == WaitStep::changed && g.state == BatchWait::waiting_msfs &&
           g.since == t + 1000;
    gone = gone && b::wait_step(g, in(true, false, false), t + 2000) == WaitStep::settling &&
           b::wait_step(g, in(true, false, false), t + 6999) == WaitStep::settling &&
           b::wait_step(g, in(true, false, false), t + 7000) == WaitStep::resumed;
    expect(gone, "R2-3 paused_minimized and MSFS gone: waiting_msfs, and MSFS's 5000 ms then");
    b::Waiting l;
    bool lock = b::wait_step(l, in(true, false, true), t) == WaitStep::entered && l.state == BatchWait::paused_locked &&
                b::wait_failure_kind(l.state, l.reason) == FailureKind::session_locked;
    lock = lock && b::wait_step(l, in(true, false, true), t + 60000) == WaitStep::waiting;
    lock = lock && b::wait_step(l, in(true, false, false), t + 61000) == WaitStep::settling &&
           b::wait_step(l, in(true, false, false), t + 63000) == WaitStep::resumed;
    expect(lock, "R2-3 paused_locked: unlocked for 2000 ms resumes; a lock waits for ever (no limit)");
    b::Waiting o;
    bool limit = b::wait_step(o, in(false, false, false), t) == WaitStep::entered;
    limit = limit && b::wait_step(o, in(false, false, false), t + b::MsfsWaitLimitMs - 1) == WaitStep::waiting;
    limit = limit && b::wait_step(o, in(false, false, false), t + b::MsfsWaitLimitMs) == WaitStep::timed_out;
    expect(limit, "R2-3 MSFS not back within 2 h: timed_out (the batch stops)");
    // After a take that saw MSFS quit (sim_quit): the MSFS that quit (pid 4242)
    // still closing, its bridge still beating, is not MSFS back.
    b::Waiting q;
    b::QuitWatch quit;
    b::wait_enter(q, BatchWait::waiting_msfs, FailureKind::sim_quit, t);
    quit.pid = 4242;
    const auto qin = [&](bool bridge, std::uint32_t pid) {
      b::WaitInputs i = in(bridge, false, false);
      i.same_process_as_quit = quit.still(bridge, pid);
      return i;
    };
    bool quits = q.state == BatchWait::waiting_msfs && b::wait_failure_kind(q.state, q.reason) == FailureKind::sim_quit;
    quits = quits && b::wait_step(q, qin(true, 4242), t + 1000) == WaitStep::waiting && !q.clearing && quit.pid == 4242;
    quits = quits && b::wait_step(q, qin(true, 4242), t + 30000) == WaitStep::waiting && !q.clearing;
    expect(quits, "R2-3 sim_quit, the same MSFS (pid) still there: waiting_msfs, never settling");
    quits = quits && b::wait_step(q, qin(false, 4242), t + 31000) == WaitStep::waiting && quit.pid == 0;
    quits = quits && b::wait_step(q, qin(false, 0), t + 40000) == WaitStep::waiting;
    expect(quits, "R2-3 sim_quit, then its bridge gone: still waiting_msfs, and that pid forgotten");
    quits = quits && b::wait_step(q, qin(true, 5151), t + 50000) == WaitStep::settling;
    quits = quits && b::wait_step(q, qin(true, 5151), t + 54999) == WaitStep::settling;
    quits = quits && b::wait_step(q, qin(true, 5151), t + 55000) == WaitStep::resumed && q.state == BatchWait::none;
    expect(quits, "R2-3 sim_quit, then a new MSFS (another pid) there for 5000 ms: resumed");
    b::QuitWatch swap;
    swap.pid = 4242;
    const bool kept = swap.still(true, 4242) && swap.pid == 4242;
    const bool other = !swap.still(true, 5151) && swap.pid == 0 && !swap.still(true, 4242);
    b::QuitWatch none_quit;
    expect(kept && other && !none_quit.still(true, 4242) && !none_quit.still(false, 0),
           "R2-3 QuitWatch: the same pid is still it; another pid (with no gap) forgets it; nothing quit, nothing held");
    b::WaitInputs same = in(true, false, false);
    same.same_process_as_quit = true;
    b::WaitInputs locked_too = same;
    locked_too.locked = true;
    expect(b::wait_needed(same) == BatchWait::waiting_msfs && b::wait_needed(locked_too) == BatchWait::paused_locked,
           "R2-3 the MSFS that quit is waiting_msfs (the lock still first)");
    expect(b::wait_after_failure(FailureKind::sim_quit) == BatchWait::waiting_msfs &&
               b::wait_after_failure(FailureKind::bridge_gone) == BatchWait::waiting_msfs &&
               b::wait_after_failure(FailureKind::window_minimized) == BatchWait::paused_minimized &&
               b::wait_after_failure(FailureKind::session_locked) == BatchWait::paused_locked &&
               b::wait_after_failure(FailureKind::encoder) == BatchWait::none &&
               b::wait_after_failure(FailureKind::bad_job) == BatchWait::none &&
               b::wait_after_failure(FailureKind::acquire_timeout) == BatchWait::none &&
               b::wait_after_failure(FailureKind::none) == BatchWait::none,
           "R2-3 sim_quit and bridge_gone wait for MSFS, window_minimized and session_locked pause; the rest do not wait");
    expect(b::viewer_state_of(BatchWait::waiting_msfs) == b::ViewerState::waiting_msfs &&
               b::viewer_state_of(BatchWait::paused_minimized) == b::ViewerState::paused_minimized &&
               b::viewer_state_of(BatchWait::paused_locked) == b::ViewerState::paused_locked &&
               b::wait_failure_kind(BatchWait::waiting_msfs, FailureKind::encoder) == FailureKind::bridge_gone &&
               b::wait_failure_kind(BatchWait::none, FailureKind::sim_quit) == FailureKind::none,
           "R2-3 each wait is its heartbeat state; MSFS waited for is sim_quit or bridge_gone");
  }
  {
    // R2-4 a look between jobs never takes a job from queue\ while it waits.
    using b::LookAction;
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\look\\motion");
    expect(b::ensure_dirs(dirs) && write_bytes(dirs.queue + L"\\q-1.ini", "[job]\nid=q-1\n") &&
               write_bytes(dirs.queue + L"\\q-2.ini", "[job]\nid=q-2\n"),
           "R2-4 two queued jobs");
    const auto queued = [&] {
      return file_exists(dirs.queue + L"\\q-1.ini") && file_exists(dirs.queue + L"\\q-2.ini") && b::scan_queue(dirs.running).empty();
    };
    unsigned asked = 0;
    bool bridge = false;
    const auto inputs = [&] {
      ++asked;
      b::WaitInputs i;
      i.bridge = bridge;
      return i;
    };
    b::Waiting w;
    const std::set<std::wstring> none;
    const std::uint64_t t = 90000;
    auto look = b::look_between_jobs(dirs, none, false, w, inputs, t);
    bool waits =
        look.action == LookAction::wait && look.step == b::WaitStep::entered && look.item.id == L"q-1" && look.left == 2 && queued();
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 1000);
    waits = waits && look.action == LookAction::wait && look.step == b::WaitStep::waiting && queued();
    bridge = true;
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 2000);
    waits = waits && look.action == LookAction::wait && look.step == b::WaitStep::settling && queued();
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 6999);
    waits = waits && look.action == LookAction::wait && queued();
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 7000);
    waits = waits && look.action == LookAction::claim && look.step == b::WaitStep::resumed && look.item.id == L"q-1" && queued();
    expect(waits && asked == 5,
           "R2-4 without MSFS the first job waits in queue\\ (nothing in running\\); MSFS back 5 s: claim q-1, still queued until claimed");
    std::wstring error;
    expect(b::claim_next(dirs, L"q-1", error) && file_exists(dirs.running + L"\\q-1.ini") && file_exists(dirs.queue + L"\\q-2.ini"),
           "R2-4 only the window's claim moves it");
    const std::set<std::wstring> seen{L"q-1"};
    look = b::look_between_jobs(dirs, seen, false, w, inputs, t + 8000);
    expect(look.action == LookAction::claim && look.step == b::WaitStep::go && look.item.id == L"q-2" && look.left == 1,
           "R2-4 the next look: q-2, nothing to wait for");
    b::Waiting o;
    bridge = false;
    b::look_between_jobs(dirs, seen, false, o, inputs, t);
    look = b::look_between_jobs(dirs, seen, false, o, inputs, t + b::MsfsWaitLimitMs);
    expect(look.action == LookAction::timed_out && file_exists(dirs.queue + L"\\q-2.ini"),
           "R2-4 MSFS not back in 2 h: timed_out, q-2 still queued");
    asked = 0;
    expect(b::write_stop_flag(dirs, "test", error), "R2-4 stop.flag");
    look = b::look_between_jobs(dirs, seen, true, w, inputs, t + 9000);
    expect(look.action == LookAction::stop_flag && asked == 0 && file_exists(dirs.queue + L"\\q-2.ini"),
           "R2-4 stop.flag first: the batch or Watch ends, q-2 stays queued, MSFS is not even looked at");
    DeleteFileW(dirs.stop_flag.c_str());
    const b::BatchDirs empty = b::batch_dirs(root + L"\\empty\\motion");
    expect(b::ensure_dirs(empty), "R2-4 an empty queue");
    b::Waiting s;
    b::wait_enter(s, b::BatchWait::waiting_msfs, FailureKind::sim_quit, t);
    look = b::look_between_jobs(empty, none, true, s, inputs, t + 1000);
    expect(look.action == LookAction::standby && s.state == b::BatchWait::none && asked == 0,
           "R2-4 Watch with an empty queue: standby (a wait with nothing to take is dropped; MSFS is not looked at)");
    look = b::look_between_jobs(empty, none, false, s, inputs, t + 2000);
    expect(look.action == LookAction::queue_empty, "R2-4 a single batch with an empty queue: done");
    expect(write_bytes(empty.queue + L"\\new-1.ini", "[job]\nid=new-1\n"), "R2-4 a job added while Watch stands by");
    bridge = true;
    look = b::look_between_jobs(empty, none, true, s, inputs, t + 3000);
    expect(look.action == LookAction::claim && look.item.id == L"new-1" && asked == 1,
           "R2-4 Watch takes the job added later (scan_queue again)");
  }
  {
    // R2-5 the breaker.
    using b::AfterJob;
    using b::BatchStop;
    b::Breaker breaker;
    const auto fail = [&](FailureKind kind) { return b::after_job(breaker, true, false, false, false, false, kind); };
    const auto pass = [&] { return b::after_job(breaker, true, false, false, true, false, FailureKind::none); };
    auto v = fail(FailureKind::encoder);
    bool reset = v.after == AfterJob::next && v.counted && breaker.consecutive == 1;
    v = fail(FailureKind::bad_job);
    reset = reset && v.after == AfterJob::next && breaker.consecutive == 2;
    v = pass();
    reset = reset && v.after == AfterJob::next && !v.counted && breaker.consecutive == 0;
    v = fail(FailureKind::no_frames);
    reset = reset && v.after == AfterJob::next && breaker.consecutive == 1;
    expect(reset, "R2-5 two failures, then a written take: the count is 0 again");
    v = fail(FailureKind::acquire_timeout);
    bool trips = v.after == AfterJob::next && breaker.consecutive == 2;
    v = fail(FailureKind::game_controlled);
    trips = trips && v.after == AfterJob::halt && v.stop == BatchStop::breaker && breaker.consecutive == 3;
    expect(trips && b::BreakerLimit == 3, "R2-5 three failures in a row: halt (breaker)");
    breaker = {};
    v = fail(FailureKind::sim_quit);
    bool waits = v.after == AfterJob::wait && v.wait == b::BatchWait::waiting_msfs && v.counted;
    v = fail(FailureKind::window_minimized);
    waits = waits && v.after == AfterJob::wait && v.wait == b::BatchWait::paused_minimized && v.stop == BatchStop::go_on;
    v = fail(FailureKind::bridge_gone);
    waits = waits && v.after == AfterJob::halt && v.stop == BatchStop::breaker;
    expect(waits, "R2-5 sim_quit and window_minimized count and wait; the third failure in a row halts rather than waits");
    breaker = {};
    v = fail(FailureKind::session_locked);
    expect(v.after == AfterJob::wait && v.wait == b::BatchWait::paused_locked && breaker.consecutive == 1,
           "R2-5 session_locked counts and pauses");
    breaker = {};
    const auto at_once = [&](FailureKind kind, bool chaseplane, BatchStop stop) {
      b::Breaker fresh;
      const auto verdict = b::after_job(fresh, true, false, false, false, chaseplane, kind);
      return verdict.after == AfterJob::halt && verdict.stop == stop && fresh.consecutive == 1;
    };
    expect(at_once(FailureKind::disk_low, false, BatchStop::disk_low) &&
               at_once(FailureKind::frame_generation, false, BatchStop::frame_generation) &&
               at_once(FailureKind::addon_blocked, false, BatchStop::addon) && at_once(FailureKind::sim_quit, true, BatchStop::chaseplane),
           "R2-5 disk_low, frame_generation, addon_blocked and ChasePlane halt at the first failure");
    b::Breaker kept;
    kept.consecutive = 2;
    const auto lost = b::after_job(kept, false, false, false, true, false, FailureKind::none);
    const auto cancelled = b::after_job(kept, true, false, true, false, false, FailureKind::cancelled);
    const auto closing = b::after_job(kept, true, true, true, false, false, FailureKind::cancelled);
    expect(lost.after == AfterJob::halt && lost.stop == BatchStop::not_stored && cancelled.after == AfterJob::end &&
               cancelled.stop == BatchStop::cancelled && !cancelled.counted && closing.after == AfterJob::end &&
               closing.stop == BatchStop::closing && kept.consecutive == 2,
           "R2-5 a result not stored halts (even a written take's); a cancel or the window closing ends the batch, not counted");
    expect(b::halts_at_once(BatchStop::not_stored) && b::halts_at_once(BatchStop::disk_low) &&
               !b::halts_at_once(BatchStop::window_minimized) && !b::halts_at_once(BatchStop::breaker) &&
               std::string(b::halt_reason(BatchStop::not_stored)) == "not_stored" &&
               std::string(b::halt_reason(BatchStop::chaseplane)) == "addon_blocked" &&
               std::string(b::halt_reason(BatchStop::addon)) == "addon_blocked" &&
               std::string(b::halt_reason(BatchStop::disk_low)) == "disk_low" &&
               std::string(b::halt_reason(BatchStop::frame_generation)) == "frame_generation" &&
               std::string(b::halt_reason(BatchStop::breaker)) == "consecutive_failures",
           "R2-5 what halts at once, and stop.flag's reason for each");
    expect(has(b::batch_stop_words(BatchStop::breaker), L"連續 3 段失敗") && has(b::batch_stop_words(BatchStop::breaker), L"stop.flag") &&
               has(b::batch_stop_words(BatchStop::waited_too_long), L"2 小時"),
           "R2-5 the summary says three in a row and stop.flag; a wait too long says 2 hours");
    // On disk: stop.flag and a halted alert.
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\halt\\motion");
    expect(b::ensure_dirs(dirs), "R2-5 the batch folders");
    b::AlertEvent event;
    event.failure_kind = FailureKind::encoder;
    event.batch_id = L"batch-7";
    event.job_id = L"batch-7-003";
    event.message = L"連續 3 段失敗，批次已熔斷停止。";
    SYSTEMTIME at{2026, 12, 5, 18, 7, 1, 2, 0};
    unsigned seq = 0;
    const auto halted = b::write_halt(dirs, BatchStop::breaker, event, at, seq);
    std::string flag, json;
    std::wstring error;
    expect(halted.flag && halted.alert && b::stop_requested(dirs) && b::read_file(dirs.stop_flag, flag, error) &&
               flag == "stop\r\nconsecutive_failures\r\n" && b::read_file(halted.alert_path, json, error) &&
               has(halted.alert_path, L"\\alerts\\20261218-070102-001-halted.alert.json") &&
               json.find("\"kind\": \"halted\",") != std::string::npos &&
               json.find("\"failure_kind\": \"encoder\",") != std::string::npos &&
               json.find("\"job_id\": \"batch-7-003\",") != std::string::npos,
           "R2-5 a breaker halt writes stop.flag (stop, consecutive_failures) and a halted alert");
  }
  {
    // R2-6 an unattended batch says it stopped when a job failed, or when it stopped unexpectedly.
    using b::BatchEnd;
    bool attended = true;
    for (const auto end :
         {BatchEnd::queue_empty, BatchEnd::stop_flag, BatchEnd::cancelled, BatchEnd::closing, BatchEnd::halted, BatchEnd::waited_too_long})
      attended = attended && !b::batch_stopped_alert(false, end, 5);
    expect(attended, "R2-6 a batch started from the menu (attended) writes no batch_stopped");
    expect(!b::batch_stopped_alert(true, BatchEnd::queue_empty, 0) && b::batch_stopped_alert(true, BatchEnd::queue_empty, 1) &&
               !b::batch_stopped_alert(true, BatchEnd::stop_flag, 0) && b::batch_stopped_alert(true, BatchEnd::stop_flag, 2) &&
               !b::batch_stopped_alert(true, BatchEnd::cancelled, 0) && b::batch_stopped_alert(true, BatchEnd::closing, 0) &&
               b::batch_stopped_alert(true, BatchEnd::waited_too_long, 0) && !b::batch_stopped_alert(true, BatchEnd::halted, 3),
           "R2-6 unattended: failures, the window closing or a wait too long say batch_stopped; a halt has said halted");
    expect(std::string(b::batch_end_name(BatchEnd::waited_too_long)) == "waited_too_long" &&
               std::string(b::batch_end_name(BatchEnd::halted)) == "halted",
           "R2-6 each end has a name for the log");
  }
  {
    // R2-7 batch\alerts\: one file each, atomic, UTF-8, unique ids; and the gate.
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\alerts\\motion");
    b::AlertEvent event;
    event.kind = b::AlertKind::paused_minimized;
    event.failure_kind = FailureKind::window_minimized;
    event.batch_id = L"batch-20261218";
    event.job_id = L"batch-20261218-001-orbit";
    event.message = L"MSFS 的視窗被最小化或隱藏了，已暫停批次（沒有再送鏡頭指令）。請還原 MSFS 視窗。";
    SYSTEMTIME at{2026, 12, 5, 18, 6, 40, 0, 0};
    unsigned seq = 0;
    std::wstring path, error;
    expect(!b::write_alert(dirs, event, at, seq, path, error) && GetFileAttributesW(dirs.root.c_str()) == INVALID_FILE_ATTRIBUTES,
           "R2-7 no batch folder: no alert, and nothing made");
    expect(b::ensure_dirs(dirs) && b::write_alert(dirs, event, at, seq, path, error), "R2-7 an alert is written");
    std::string json;
    std::wstring wide;
    const std::string message = b::wide_to_utf8(event.message);
    const bool read = b::read_file(path, json, error);
    expect(read && has(path, L"\\batch\\alerts\\20261218-064000-001-paused_minimized.alert.json") &&
               event.alert_id == L"alert-20261218-064000-001" && event.created_at.rfind(L"2026-12-18T06:40:00", 0) == 0 && seq == 1,
           "R2-7 alerts\\<stamp>-<seq>-<kind>.alert.json, alert_id alert-<stamp>-<seq>, created_at the same moment");
    expect(json.rfind("{\n  \"schema\": 1,\n  \"alert_id\": \"alert-20261218-064000-001\",\n  \"kind\": \"paused_minimized\",\n", 0) == 0 &&
               json.find("\"failure_kind\": \"window_minimized\",") != std::string::npos &&
               json.find("\"batch_id\": \"batch-20261218\",") != std::string::npos &&
               json.find("\"job_id\": \"batch-20261218-001-orbit\",") != std::string::npos &&
               json.find("\"message\": \"" + message + "\",") != std::string::npos &&
               json.find("\"created_at\": \"2026-12-18T06:40:00") != std::string::npos && b::utf8_to_wide_strict(json, wide) &&
               has(wide, L"已暫停批次"),
           "R2-7 every field: schema, alert_id, kind, failure_kind, batch_id, job_id, message (UTF-8 Chinese), created_at");
    b::AlertEvent resumed;
    resumed.kind = b::AlertKind::resumed;
    resumed.message = L"MSFS 的視窗已還原，批次繼續。";
    std::wstring second;
    expect(b::write_alert(dirs, resumed, at, seq, second, error) && b::read_file(second, json, error) &&
               has(second, L"20261218-064000-002-resumed.alert.json") && json.find("\"failure_kind\": null,") != std::string::npos &&
               json.find("\"batch_id\": null,") != std::string::npos && json.find("\"job_id\": null,") != std::string::npos,
           "R2-7 the next in the same second is 002; no failure, batch or job is null");
    // A window started again within the second counts from 1: no alert is written over, no alert_id used twice.
    std::string first_before;
    b::read_file(path, first_before, error);
    unsigned again = 0;
    b::AlertEvent halted;
    halted.kind = b::AlertKind::halted;
    std::wstring third;
    std::string first_after;
    expect(b::write_alert(dirs, halted, at, again, third, error) && has(third, L"20261218-064000-003-halted.alert.json") &&
               halted.alert_id == L"alert-20261218-064000-003" && b::read_file(path, first_after, error) && first_after == first_before,
           "R2-7 an id already used (of any kind) is skipped: 003, and 001 is as it was");
    bool no_tmp = true;
    WIN32_FIND_DATAW found{};
    const HANDLE look = FindFirstFileW((b::alerts_dir(dirs) + L"\\*.tmp").c_str(), &found);
    if (look != INVALID_HANDLE_VALUE) {
      no_tmp = false;
      FindClose(look);
    }
    expect(no_tmp, "R2-7 no .tmp left (each written through a .tmp of its own and a rename)");
    const char* kinds[]{"waiting_msfs", "paused_minimized", "paused_locked",   "resumed",
                        "halted",       "batch_stopped",    "usercfg_missing", "paused_menu"};
    bool named = true;
    for (unsigned i = 0; i < 8; ++i)
      named = named && std::string(b::alert_kind_name(static_cast<b::AlertKind>(i))) == kinds[i];
    expect(named && b::alert_kind_of(b::BatchWait::waiting_msfs) == b::AlertKind::waiting_msfs &&
               b::alert_kind_of(b::BatchWait::paused_minimized) == b::AlertKind::paused_minimized &&
               b::alert_kind_of(b::BatchWait::paused_locked) == b::AlertKind::paused_locked &&
               b::alert_kind_of(b::BatchWait::paused_menu) == b::AlertKind::paused_menu,
           "R2-7 the kinds' names; each wait's alert kind");
    // Said once: again after it is over, when it becomes another, or after 30 minutes of the same.
    b::AlertGate gate;
    const std::uint64_t t = 70000;
    bool once = gate.due(b::BatchWait::waiting_msfs, t) && !gate.due(b::BatchWait::waiting_msfs, t + 1000) &&
                !gate.due(b::BatchWait::waiting_msfs, t + b::AlertRepeatMs - 1) &&
                gate.due(b::BatchWait::waiting_msfs, t + b::AlertRepeatMs);
    once = once && gate.due(b::BatchWait::paused_minimized, t + b::AlertRepeatMs + 1) &&
           gate.due(b::BatchWait::waiting_msfs, t + b::AlertRepeatMs + 2);
    once = once && gate.recovered() && !gate.recovered() && gate.due(b::BatchWait::waiting_msfs, t + b::AlertRepeatMs + 3) &&
           !gate.due(b::BatchWait::none, t + b::AlertRepeatMs + 4);
    expect(once && b::AlertRepeatMs == 30ULL * 60 * 1000,
           "R2-7 the gate: the same wait once; again after 30 min, when it becomes another, or after it is over (resumed once)");
  }
  {
    // R2-8 the heartbeat's states.
    const char* states[]{"idle",         "starting",         "recording",     "cooldown", "stopping",   "standby",
                         "waiting_msfs", "paused_minimized", "paused_locked", "halted",   "paused_menu"};
    bool named = true;
    std::set<std::string> seen;
    for (unsigned i = 0; i < 11; ++i)
      named = named && std::string(b::viewer_state_name(static_cast<b::ViewerState>(i))) == states[i] && seen.insert(states[i]).second;
    expect(named && seen.size() == 11, "R2-8 the eleven states, each its own name");
    const auto beat_of = [](b::ViewerState state, FailureKind kind) {
      b::ViewerHeartbeat beat;
      beat.pid = 4242;
      beat.state = state;
      beat.failure_kind = kind;
      beat.updated_at = L"2026-12-18T06:40:00+08:00";
      return b::heartbeat_json(beat);
    };
    const auto says = [](const std::string& json, const char* state, const char* kind) {
      return json.find(std::string("\"state\": \"") + state + "\",") != std::string::npos &&
             json.find(std::string("\"failure_kind\": ") + kind + ",") != std::string::npos;
    };
    expect(says(beat_of(b::ViewerState::standby, FailureKind::none), "standby", "null") &&
               says(beat_of(b::ViewerState::waiting_msfs, FailureKind::sim_quit), "waiting_msfs", "\"sim_quit\"") &&
               says(beat_of(b::ViewerState::paused_minimized, FailureKind::window_minimized), "paused_minimized", "\"window_minimized\"") &&
               says(beat_of(b::ViewerState::paused_locked, FailureKind::session_locked), "paused_locked", "\"session_locked\"") &&
               says(beat_of(b::ViewerState::halted, FailureKind::frame_generation), "halted", "\"frame_generation\"") &&
               says(beat_of(b::ViewerState::paused_menu, FailureKind::game_controlled), "paused_menu", "\"game_controlled\""),
           "R2-8 heartbeat_json: standby, waiting_msfs, paused_minimized, paused_locked, paused_menu and halted with their failure_kind");
    expect(std::string(b::batch_wait_name(b::BatchWait::paused_locked)) == "paused_locked" &&
               std::string(b::batch_wait_name(b::BatchWait::none)) == "none",
           "R2-8 the waits' names for the log");
  }
  {
    // R2-9 MSFS back (its bridge), but maybe still at its main menu: the first job backs off.
    using b::AfterJob;
    using b::BatchStop;
    using b::BatchWait;
    expect(b::MsfsBackoffLimit == 6 && b::MsfsBackoffSettleMs == 15000 && b::msfs_menu_failure(FailureKind::game_controlled) &&
               b::msfs_menu_failure(FailureKind::acquire_timeout) && b::msfs_menu_failure(FailureKind::bridge_gone) &&
               b::msfs_menu_failure(FailureKind::sim_quit) && !b::msfs_menu_failure(FailureKind::bad_job) &&
               !b::msfs_menu_failure(FailureKind::frame_generation) && !b::msfs_menu_failure(FailureKind::addon_blocked) &&
               !b::msfs_menu_failure(FailureKind::disk_low) && !b::msfs_menu_failure(FailureKind::encoder) &&
               !b::msfs_menu_failure(FailureKind::no_frames) && !b::msfs_menu_failure(FailureKind::none),
           "R2-9 6 back-offs of 15 s; game_controlled, acquire_timeout, bridge_gone and sim_quit are MSFS's menu, the rest not");
    b::Breaker breaker;
    b::MsfsReturn back;
    const auto fail = [&](FailureKind kind, bool chaseplane) {
      return b::after_job(breaker, back, true, false, false, false, chaseplane, kind);
    };
    // The window: a wait for MSFS (back.waiting) and the next claim (back.claimed).
    const auto waited_then_claimed = [&] {
      back.waiting();
      back.claimed();
      return back.first_job;
    };
    back.claimed();
    auto v = fail(FailureKind::game_controlled, false);
    expect(!back.first_job && v.after == AfterJob::next && v.counted && !v.backoff && breaker.consecutive == 1 && back.backoffs == 0,
           "R2-9 game_controlled with no wait for MSFS before it: counted as always, no back-off");
    breaker = {};
    back = {};
    bool backs = true;
    for (unsigned n = 1; n <= b::MsfsBackoffLimit; ++n) {
      const FailureKind kind = n % 2 ? FailureKind::game_controlled : FailureKind::acquire_timeout;
      backs = backs && waited_then_claimed();
      v = fail(kind, false);
      backs = backs && v.after == AfterJob::wait && v.wait == BatchWait::waiting_msfs && v.backoff && !v.counted &&
              v.stop == BatchStop::go_on && breaker.consecutive == 0 && back.backoffs == n && !back.first_job;
    }
    expect(backs, "R2-9 the first job after MSFS is back fails (game_controlled / acquire_timeout): waits again, not counted, 6 times");
    backs = waited_then_claimed();
    v = fail(FailureKind::game_controlled, false);
    backs = backs && v.after == AfterJob::next && v.counted && !v.backoff && breaker.consecutive == 1 && back.backoffs == 6;
    back.claimed();  // game_controlled goes on (no wait): the next job is not a first one
    v = fail(FailureKind::acquire_timeout, false);
    backs = backs && !back.first_job && v.after == AfterJob::next && v.counted && breaker.consecutive == 2;
    back.claimed();
    v = fail(FailureKind::game_controlled, false);
    backs = backs && v.after == AfterJob::halt && v.stop == BatchStop::breaker && breaker.consecutive == 3;
    expect(backs, "R2-9 past the limit such failures count again: three in a row halt (consecutive_failures)");
    breaker = {};
    back = {};
    backs = waited_then_claimed();
    v = fail(FailureKind::sim_quit, false);
    backs = backs && v.backoff && v.after == AfterJob::wait && v.wait == BatchWait::waiting_msfs && breaker.consecutive == 0;
    backs = backs && waited_then_claimed();
    v = fail(FailureKind::bridge_gone, false);
    backs = backs && v.backoff && breaker.consecutive == 0 && back.backoffs == 2;
    backs = backs && waited_then_claimed();
    v = b::after_job(breaker, back, true, false, false, true, false, FailureKind::none);
    backs = backs && v.after == AfterJob::next && !v.counted && back.backoffs == 0 && !back.first_job;
    expect(backs, "R2-9 sim_quit and bridge_gone back off too; a written take starts the back-offs again");
    const auto first_fails = [](FailureKind kind, bool chaseplane, AfterJob after) {
      b::Breaker fresh;
      b::MsfsReturn first;
      first.waiting();
      first.claimed();
      const auto verdict = b::after_job(fresh, first, true, false, false, false, chaseplane, kind);
      return verdict.after == after && verdict.counted && !verdict.backoff && fresh.consecutive == 1 && first.backoffs == 0;
    };
    expect(first_fails(FailureKind::bad_job, false, AfterJob::next) && first_fails(FailureKind::encoder, false, AfterJob::next) &&
               first_fails(FailureKind::no_frames, false, AfterJob::next) &&
               first_fails(FailureKind::frame_generation, false, AfterJob::halt) &&
               first_fails(FailureKind::addon_blocked, false, AfterJob::halt) &&
               first_fails(FailureKind::disk_low, false, AfterJob::halt) && first_fails(FailureKind::game_controlled, true, AfterJob::halt),
           "R2-9 the first job's other failures count or halt as always (bad_job, encoder, frame_generation, addon_blocked, disk_low, "
           "ChasePlane)");
    const auto first_ends = [](bool stored, bool closing, bool cancelled, AfterJob after) {
      b::Breaker fresh;
      b::MsfsReturn first;
      first.waiting();
      first.claimed();
      const auto verdict = b::after_job(fresh, first, stored, closing, cancelled, false, false, FailureKind::game_controlled);
      return verdict.after == after && !verdict.backoff && first.backoffs == 0;
    };
    expect(first_ends(false, false, false, AfterJob::halt) && first_ends(true, false, true, AfterJob::end) &&
               first_ends(true, true, true, AfterJob::end),
           "R2-9 a first job not stored halts; cancelled or the window closing ends the batch: no back-off");
    // The back-off's wait: 15 s of MSFS, said only in the log; MSFS really gone again is a wait as always.
    const std::uint64_t t = 70000;
    b::WaitInputs there;
    there.bridge = true;
    const b::WaitInputs gone{};
    b::Waiting w;
    b::wait_enter(w, BatchWait::waiting_msfs, FailureKind::game_controlled, t);
    w.settle_ms = b::MsfsBackoffSettleMs;
    w.quiet = true;
    bool settles = b::settle_of(w) == 15000 && b::wait_failure_kind(w.state, w.reason) == FailureKind::bridge_gone;
    settles = settles && b::wait_step(w, there, t + 1000) == b::WaitStep::settling && w.quiet;
    settles = settles && b::wait_step(w, there, t + 15999) == b::WaitStep::settling;
    settles =
        settles && b::wait_step(w, there, t + 16000) == b::WaitStep::resumed && w.state == BatchWait::none && !w.quiet && w.settle_ms == 0;
    expect(settles, "R2-9 a back-off settles for 15000 ms, quietly");
    b::wait_enter(w, BatchWait::waiting_msfs, FailureKind::acquire_timeout, t);
    w.settle_ms = b::MsfsBackoffSettleMs;
    w.quiet = true;
    settles = b::wait_step(w, there, t + 1000) == b::WaitStep::settling;
    settles = settles && b::wait_step(w, gone, t + 2000) == b::WaitStep::waiting && !w.quiet && w.settle_ms == 0 &&
              b::settle_of(w) == b::MsfsSettleMs;
    settles = settles && b::wait_step(w, there, t + 3000) == b::WaitStep::settling &&
              b::wait_step(w, there, t + 7999) == b::WaitStep::settling && b::wait_step(w, there, t + 8000) == b::WaitStep::resumed;
    expect(settles, "R2-9 MSFS gone during a back-off: a wait as any other (said), and MSFS's 5000 ms then");
  }
  {
    // R2-10 Windows locked already as the window starts (WTSSessionInfoEx, SessionFlags).
    WTSINFOEXW info{};
    const DWORD size = sizeof info;
    info.Level = 1;
    info.Data.WTSInfoExLevel1.SessionFlags = WTS_SESSIONSTATE_LOCK;
    const bool locked = b::session_info_locked(&info, size) && b::session_info_locked(&info, size + 8);
    info.Data.WTSInfoExLevel1.SessionFlags = WTS_SESSIONSTATE_UNLOCK;
    const bool unlocked = !b::session_info_locked(&info, size);
    info.Data.WTSInfoExLevel1.SessionFlags = static_cast<LONG>(WTS_SESSIONSTATE_UNKNOWN);
    const bool unknown = !b::session_info_locked(&info, size);
    info.Data.WTSInfoExLevel1.SessionFlags = WTS_SESSIONSTATE_LOCK;
    info.Level = 2;
    const bool level = !b::session_info_locked(&info, size);
    info.Level = 1;
    const bool short_or_none = !b::session_info_locked(&info, size - 1) && !b::session_info_locked(nullptr, size);
    expect(WTS_SESSIONSTATE_LOCK == 0 && WTS_SESSIONSTATE_UNLOCK == 1 && WTS_SESSIONSTATE_UNKNOWN == 0xffffffffu &&
               static_cast<int>(WTSSessionInfoEx) == 25,
           "R2-10 llvm-mingw's wtsapi32.h: WTS_SESSIONSTATE_LOCK 0, UNLOCK 1, UNKNOWN 0xffffffff; WTSSessionInfoEx 25");
    expect(locked && unlocked && unknown && level && short_or_none,
           "R2-10 SessionFlags LOCK (0) of a Level 1 answer is locked; UNLOCK, UNKNOWN, another level, too few bytes or none are not");
  }
  {
    // R2-11 an unattended start that stop.flag refuses: its alert once for each stop.flag.
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\stopped\\motion");
    std::wstring error;
    expect(b::ensure_dirs(dirs) && b::write_stop_flag(dirs, "consecutive_failures", error), "R2-11 a stop.flag left by a halt");
    const std::wstring marker = b::stop_flag_alerted_path(dirs);
    bool once = marker == dirs.root + L"\\stop.flag.alerted" && !file_exists(marker) && b::stop_flag_alert_due(dirs) && file_exists(marker);
    once = once && !b::stop_flag_alert_due(dirs) && !b::stop_flag_alert_due(dirs);
    expect(once, "R2-11 the first refusal is said (stop.flag.alerted written); the scheduler's next tries are not");
    bool moved = false;
    const HANDLE flag = CreateFileW(dirs.stop_flag.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                    nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (flag != INVALID_HANDLE_VALUE) {
      FILETIME written{};
      if (GetFileTime(flag, nullptr, nullptr, &written)) {
        ULARGE_INTEGER time{};
        time.LowPart = written.dwLowDateTime;
        time.HighPart = written.dwHighDateTime;
        time.QuadPart += 60ULL * 10000000ULL;  // a minute later
        FILETIME later{};
        later.dwLowDateTime = time.LowPart;
        later.dwHighDateTime = time.HighPart;
        moved = SetFileTime(flag, nullptr, nullptr, &later) != FALSE;
      }
      CloseHandle(flag);
    }
    expect(moved && b::stop_flag_alert_due(dirs) && !b::stop_flag_alert_due(dirs),
           "R2-11 the stop.flag written again (another last write time): said again, once");
    expect(DeleteFileW(dirs.stop_flag.c_str()) && b::write_stop_flag(dirs, "frame_generation", error) && b::stop_flag_alert_due(dirs) &&
               !b::stop_flag_alert_due(dirs),
           "R2-11 deleted, then another halt writes it: said again, once");
  }
  {
    // M14-1 0.3.14: a take Windows' lock stopped goes back to queue\ (take_back_after), not a failure.
    using b::TakeBack;
    b::MsfsReturn back;
    const auto after = [&](bool paused, bool locked, bool user_ended, bool ok, bool chaseplane, FailureKind kind) {
      return b::take_back_after(back, paused, locked, user_ended, ok, chaseplane, kind);
    };
    const bool locks = after(true, true, false, false, false, FailureKind::cancelled) == TakeBack::locked &&
                       after(true, false, false, false, false, FailureKind::cancelled) == TakeBack::locked &&
                       after(false, false, false, false, false, FailureKind::session_locked) == TakeBack::locked &&
                       after(false, true, false, false, false, FailureKind::game_controlled) == TakeBack::locked &&
                       after(false, true, false, false, false, FailureKind::acquire_timeout) == TakeBack::locked &&
                       after(false, true, false, false, false, FailureKind::no_frames) == TakeBack::locked &&
                       after(false, true, false, false, false, FailureKind::window_minimized) == TakeBack::locked &&
                       after(false, true, false, false, false, FailureKind::encoder) == TakeBack::none &&
                       after(false, false, false, false, false, FailureKind::no_frames) == TakeBack::none &&
                       after(false, false, false, false, false, FailureKind::game_controlled) == TakeBack::none;
    expect(locks && back.menu_backs == 0,
           "M14-1 paused for the lock, session_locked, or MSFS's camera, its window or its pictures lost with the lock on: taken back "
           "(paused_locked); the rest not");
    expect(after(true, true, true, false, false, FailureKind::cancelled) == TakeBack::none &&
               after(true, true, false, true, false, FailureKind::none) == TakeBack::none &&
               after(false, true, false, false, true, FailureKind::game_controlled) == TakeBack::none,
           "M14-1 cancelled by the user or the window closing, a take written, ChasePlane: never taken back");
    // M14-2 the first take after any wait that loses MSFS's camera: MSFS's pause/ESC or main menu (paused_menu).
    back = {};
    back.paused_for();
    bool menu = back.paused && !back.waited;
    back.claimed();
    menu = menu && back.first_after_wait && !back.first_job && !back.paused;
    menu = menu && after(false, false, false, false, false, FailureKind::game_controlled) == TakeBack::menu && back.menu_backs == 1 &&
           !back.first_after_wait && !back.first_job;
    menu = menu && after(false, false, false, false, false, FailureKind::game_controlled) == TakeBack::none;
    expect(menu,
           "M14-2 the first take after a wait (the lock, the window) that loses MSFS's camera: taken back (paused_menu); "
           "a later one is not");
    back = {};
    bool limit = true;
    for (unsigned n = 1; n <= b::MenuBackLimit; ++n) {
      back.paused_for();
      back.claimed();
      const FailureKind kind = n % 2 ? FailureKind::game_controlled : FailureKind::acquire_timeout;
      limit = limit && after(false, false, false, false, false, kind) == TakeBack::menu && back.menu_backs == n;
    }
    back.paused_for();
    back.claimed();
    limit = limit && after(false, false, false, false, false, FailureKind::game_controlled) == TakeBack::none && back.first_after_wait;
    b::Breaker breaker;
    auto v = b::after_job(breaker, back, true, false, false, false, false, FailureKind::game_controlled);
    limit = limit && v.counted && !v.backoff && !back.first_after_wait && breaker.consecutive == 1;
    back.paused_for();
    back.claimed();
    v = b::after_job(breaker, back, true, false, false, true, false, FailureKind::none);
    limit = limit && back.menu_backs == 0 && breaker.consecutive == 0;
    expect(limit && b::MenuBackLimit == 6,
           "M14-2 6 such take-backs until a take is written, then such a failure counts as always; a written take starts them again");
    back = {};
    breaker = {};
    back.waiting();
    back.claimed();
    bool msfs = back.first_job && back.first_after_wait;
    msfs = msfs && after(false, false, false, false, false, FailureKind::bridge_gone) == TakeBack::none && back.first_job;
    v = b::after_job(breaker, back, true, false, false, false, false, FailureKind::bridge_gone);
    msfs = msfs && v.backoff && v.wait == b::BatchWait::waiting_msfs && back.backoffs == 1;
    back.waiting();
    back.claimed();
    msfs = msfs && after(false, false, false, false, false, FailureKind::acquire_timeout) == TakeBack::menu && !back.first_job &&
           !back.first_after_wait && back.backoffs == 1;
    expect(msfs,
           "M14-2 MSFS back at its main menu: game_controlled / acquire_timeout taken back (paused_menu); bridge_gone and "
           "sim_quit back off as before (R2-9)");
    expect(b::wait_of(TakeBack::locked) == b::BatchWait::paused_locked && b::wait_of(TakeBack::menu) == b::BatchWait::paused_menu &&
               b::wait_of(TakeBack::none) == b::BatchWait::none,
           "M14-2 locked waits as paused_locked, menu as paused_menu");
  }
  {
    // M14-3 requeue_job: running\<id>.ini back to queue\<id>.ini as it was, and taken again first.
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\requeue\\motion");
    std::wstring error;
    const std::string body = "[job]\nid=r-1\nattempt=2\nlabel=locked\n";
    expect(b::ensure_dirs(dirs) && write_bytes(dirs.queue + L"\\r-1.ini", body) &&
               write_bytes(dirs.queue + L"\\r-2.ini", "[job]\nid=r-2\n") && b::claim_next(dirs, L"r-1", error) &&
               file_exists(dirs.running + L"\\r-1.ini"),
           "M14-3 r-1 claimed (in running\\)");
    std::string again;
    expect(b::requeue_job(dirs, L"r-1", error) && error.empty() && !file_exists(dirs.running + L"\\r-1.ini") &&
               b::read_file(dirs.queue + L"\\r-1.ini", again, error) && again == body && b::scan_queue(dirs.queue).size() == 2 &&
               b::scan_queue(dirs.running).empty() && b::scan_queue(dirs.done).empty(),
           "M14-3 back in queue\\ byte for byte; nothing in running\\ or done\\");
    expect(!b::requeue_job(dirs, L"r-1", error) && error == L"running 裡已經沒有這個工作檔。",
           "M14-3 a job no longer in running\\: refused, and said");
    expect(!b::requeue_job(dirs, L"..\\r-1", error) && !error.empty(), "M14-3 an id that is no file name: refused");
    b::Waiting w;
    const std::set<std::wstring> none;
    const auto there = [] {
      b::WaitInputs i;
      i.bridge = true;
      return i;
    };
    const auto look = b::look_between_jobs(dirs, none, false, w, there, 1000);
    expect(look.action == b::LookAction::claim && look.item.id == L"r-1" && look.left == 2,
           "M14-3 the next look takes r-1 again (the window forgets it was seen)");
  }
  {
    // M14-4 paused_menu waits for the probe; the lock, MSFS and its window first; 2 h at most.
    using b::BatchWait;
    using b::WaitStep;
    const auto in = [](bool bridge, bool hidden, bool locked) {
      b::WaitInputs i;
      i.bridge = bridge;
      i.window_hidden = hidden;
      i.locked = locked;
      return i;
    };
    const std::uint64_t t = 80000;
    b::Waiting m;
    b::wait_enter(m, BatchWait::paused_menu, FailureKind::none, t);
    bool waits = b::wait_failure_kind(m.state, m.reason) == FailureKind::game_controlled &&
                 b::viewer_state_of(m.state) == b::ViewerState::paused_menu && b::alert_kind_of(m.state) == b::AlertKind::paused_menu &&
                 std::string(b::batch_wait_name(m.state)) == "paused_menu" && b::settle_of(m) == b::MenuStableMs &&
                 b::wait_after_failure(FailureKind::game_controlled) == BatchWait::none;
    waits = waits && b::wait_step(m, in(true, false, false), t + 1000) == WaitStep::waiting &&
            b::wait_step(m, in(true, false, false), t + 3600000) == WaitStep::waiting && !m.clearing;
    m.menu_passed = true;
    waits =
        waits && b::wait_step(m, in(true, false, false), t + 3601000) == WaitStep::resumed && m.state == BatchWait::none && !m.menu_passed;
    expect(waits, "M14-4 paused_menu (game_controlled): waits while MSFS is there until the probe kept its camera, then resumed at once");
    bool first = true;
    for (const auto& [bridge, hidden, locked, to] :
         {std::tuple{true, false, true, BatchWait::paused_locked}, std::tuple{false, false, false, BatchWait::waiting_msfs},
          std::tuple{true, true, false, BatchWait::paused_minimized}}) {
      b::Waiting l;
      b::wait_enter(l, BatchWait::paused_menu, FailureKind::none, t);
      l.menu_passed = true;
      first = first && b::wait_step(l, in(bridge, hidden, locked), t + 1000) == WaitStep::changed && l.state == to && !l.menu_passed;
    }
    expect(first, "M14-4 the lock, MSFS gone or its window hidden come first (a probe passed before is forgotten)");
    b::Waiting o;
    b::wait_enter(o, BatchWait::paused_menu, FailureKind::none, t);
    expect(b::wait_step(o, in(true, false, false), t + b::MsfsWaitLimitMs - 1) == WaitStep::waiting &&
               b::wait_step(o, in(true, false, false), t + b::MsfsWaitLimitMs) == WaitStep::timed_out,
           "M14-4 MSFS at its menu for 2 h: timed_out (the batch stops), as for MSFS gone");
    b::Waiting a;
    b::wait_enter(a, BatchWait::paused_menu, FailureKind::none, t);
    b::Waiting k;
    b::wait_enter(k, BatchWait::paused_locked, FailureKind::none, t);
    expect(!b::wait_alert_ready(a, t, false) && !b::wait_alert_ready(a, t + b::MenuAlertAfterMs - 1, false) &&
               b::wait_alert_ready(a, t + b::MenuAlertAfterMs, false) && b::MenuAlertAfterMs >= 15000 && b::MenuAlertAfterMs <= 30000 &&
               b::wait_alert_ready(k, t, false) && b::wait_alert_ready(k, t, true),
           "M14-4 paused_menu is said (alert) after 20 s of it (a probe may pass first); the other waits at once");
  }
  {
    // M14-5 Windows unlocked: MSFS's camera is asked for before the job (paused_locked, then paused_menu).
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\unlock\\motion");
    expect(b::ensure_dirs(dirs) && write_bytes(dirs.queue + L"\\u-1.ini", "[job]\nid=u-1\n"), "M14-5 a queued job");
    bool locked = true;
    const auto inputs = [&] {
      b::WaitInputs i;
      i.bridge = true;
      i.locked = locked;
      return i;
    };
    b::Waiting w;
    const std::set<std::wstring> none;
    const std::uint64_t t = 100000;
    auto look = b::look_between_jobs(dirs, none, false, w, inputs, t);
    bool menu = look.action == b::LookAction::wait && look.step == b::WaitStep::entered && w.state == b::BatchWait::paused_locked;
    locked = false;
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 1000);
    menu = menu && look.action == b::LookAction::wait && look.step == b::WaitStep::settling;
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 3000);
    menu = menu && look.action == b::LookAction::wait && look.step == b::WaitStep::changed && w.state == b::BatchWait::paused_menu &&
           w.since == t + 3000 && b::wait_failure_kind(w.state, w.reason) == FailureKind::game_controlled;
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 60000);
    menu = menu && look.action == b::LookAction::wait && look.step == b::WaitStep::waiting && file_exists(dirs.queue + L"\\u-1.ini") &&
           b::scan_queue(dirs.running).empty();
    w.menu_passed = true;
    look = b::look_between_jobs(dirs, none, false, w, inputs, t + 61000);
    menu = menu && look.action == b::LookAction::claim && look.step == b::WaitStep::resumed && look.item.id == L"u-1";
    expect(menu, "M14-5 unlocked 2 s: paused_menu, no claim; u-1 stays queued until the probe has passed, then it is claimed");
    b::Waiting m;
    b::wait_enter(m, b::BatchWait::paused_minimized, FailureKind::none, t);
    look = b::look_between_jobs(dirs, none, false, m, inputs, t + 1000);
    look = b::look_between_jobs(dirs, none, false, m, inputs, t + 3000);
    expect(look.action == b::LookAction::claim && look.step == b::WaitStep::resumed,
           "M14-5 the window restored: claimed as before (its first take is watched by take_back_after)");
  }
  {
    // M14-6 paused_menu's probe: asked every 12 s, given back after 6 s not given or taken back, kept 10 s to pass.
    using A = b::MenuProbeAction;
    b::MenuProbe p;
    const std::uint64_t t = 50000;
    bool probe = b::menu_probe_step(p, false, t) == A::ask && p.asking && p.tries == 1;
    probe = probe && b::menu_probe_step(p, false, t + 100) == A::keep && b::menu_probe_step(p, false, t + b::MenuProbeAskMs - 1) == A::keep;
    probe =
        probe && b::menu_probe_step(p, false, t + b::MenuProbeAskMs) == A::give_back && !p.asking && p.next_ms == t + b::MenuProbeEveryMs;
    probe = probe && b::menu_probe_step(p, false, p.next_ms - 1) == A::none;
    expect(probe && b::MenuProbeEveryMs >= 10000 && b::MenuProbeEveryMs <= 15000,
           "M14-6 not given within 6 s: given back, asked again 12 s after the last ask");
    const std::uint64_t again = p.next_ms;
    bool lost = b::menu_probe_step(p, false, again) == A::ask && p.tries == 2;
    lost = lost && b::menu_probe_step(p, true, again + 500) == A::keep && p.holding && p.began_ms == again + 500;
    lost = lost && b::menu_probe_step(p, true, again + 7400) == A::keep;
    lost = lost && b::menu_probe_step(p, false, again + 7500) == A::give_back && !p.asking && !p.holding &&
           p.next_ms == again + b::MenuProbeEveryMs;
    expect(lost, "M14-6 given, then taken back by MSFS about 7 s in (as on 12/19): given back, not passed");
    const std::uint64_t late = p.next_ms;
    bool rest = b::menu_probe_step(p, false, late) == A::ask && b::menu_probe_step(p, true, late + 100) == A::keep;
    rest = rest && b::menu_probe_step(p, false, late + 11500) == A::give_back && p.next_ms == late + 11500 + b::MenuProbeRestMs;
    expect(rest, "M14-6 the camera left alone 3 s at least before it is asked again");
    const std::uint64_t last = p.next_ms;
    bool passed = b::menu_probe_step(p, false, last) == A::ask && b::menu_probe_step(p, true, last + 300) == A::keep;
    passed = passed && b::menu_probe_step(p, true, last + 300 + b::MenuStableMs - 1) == A::keep;
    passed = passed && b::menu_probe_step(p, true, last + 300 + b::MenuStableMs) == A::passed && !p.asking && !p.holding && p.tries == 4;
    expect(passed && b::MenuStableMs == 10000, "M14-6 given and kept for 10 s: passed (the camera given back, the job taken again)");
  }
  {
    // F1-1 0.3.14f1: paused_menu is not said while the probe keeps MSFS's camera. On 12/19 the
    // second probe was given it 12 s in, paused_menu was said at 20 s and resumed at 22 s.
    using A = b::MenuProbeAction;
    using b::BatchWait;
    constexpr std::uint64_t t = 70000;
    const auto s = [](std::uint64_t ms) { return t + ms; };  // ms after paused_menu began
    b::Waiting w;
    b::wait_enter(w, BatchWait::paused_menu, FailureKind::none, t);
    b::MenuProbe p;
    bool kept = b::menu_probe_step(p, false, s(0)) == A::ask && b::menu_probe_step(p, false, s(6000)) == A::give_back &&
                p.next_ms == s(12000);
    kept = kept && b::menu_probe_step(p, false, s(12000)) == A::ask && !b::probe_holding(p);
    kept = kept && b::menu_probe_step(p, true, s(12100)) == A::keep && b::probe_holding(p);
    kept = kept && b::menu_probe_step(p, true, s(20000)) == A::keep && !b::wait_alert_ready(w, s(20000), b::probe_holding(p));
    kept = kept && b::menu_probe_step(p, true, s(21000)) == A::keep && !b::wait_alert_ready(w, s(21000), b::probe_holding(p));
    kept = kept && b::menu_probe_step(p, true, s(22100)) == A::passed && !b::probe_holding(p);
    w.menu_passed = true;  // batch_menu_probe on passed
    kept = kept && !b::wait_alert_ready(w, s(22100), b::probe_holding(p)) && !b::wait_alert_ready(w, s(40000), false);
    expect(kept, "F1-1 given at 12 s and kept: no paused_menu alert at 20 s or 21 s; passed at 22 s, and none after it");
    b::Waiting lw;
    b::wait_enter(lw, BatchWait::paused_menu, FailureKind::none, t);
    b::MenuProbe q;
    bool lost = b::menu_probe_step(q, false, s(0)) == A::ask && b::menu_probe_step(q, false, s(6000)) == A::give_back;
    lost = lost && b::menu_probe_step(q, false, s(12000)) == A::ask && b::menu_probe_step(q, true, s(12100)) == A::keep;
    lost = lost && b::menu_probe_step(q, true, s(15000)) == A::keep && b::probe_holding(q) &&
           !b::wait_alert_ready(lw, s(15000), b::probe_holding(q));
    lost = lost && b::menu_probe_step(q, false, s(16000)) == A::give_back && !b::probe_holding(q);
    lost = lost && b::menu_probe_step(q, false, s(19900)) == A::none && !b::wait_alert_ready(lw, s(19900), b::probe_holding(q));
    lost = lost && b::menu_probe_step(q, false, s(20000)) == A::none && b::wait_alert_ready(lw, s(20000), b::probe_holding(q)) &&
           b::wait_alert_ready(lw, s(21000), b::probe_holding(q));
    b::AlertGate gate;
    lost = lost && gate.due(lw.state, s(20000)) && !gate.due(lw.state, s(21000));
    expect(lost, "F1-1 taken back by MSFS at 16 s, before its 10 s: said at the first look past 20 s, once");
    b::Waiting nw;
    b::wait_enter(nw, BatchWait::paused_menu, FailureKind::none, t);
    b::MenuProbe r;
    bool never = b::menu_probe_step(r, false, s(0)) == A::ask && b::menu_probe_step(r, false, s(3000)) == A::keep &&
                 b::menu_probe_step(r, false, s(6000)) == A::give_back && b::menu_probe_step(r, false, s(12000)) == A::ask;
    never = never && b::menu_probe_step(r, false, s(19900)) == A::give_back && !b::probe_holding(r) &&
            !b::wait_alert_ready(nw, s(19900), b::probe_holding(r));
    never = never && b::menu_probe_step(r, false, s(20000)) == A::none && b::wait_alert_ready(nw, s(20000), b::probe_holding(r));
    expect(never, "F1-1 never given: said at 20 s, as in 0.3.14");
  }
  {
    // F1-2 the probe's 'MSFS gave its camera' line: once for each time it is given, also when two
    // passes share one millisecond (GetTickCount64 moves in steps: written twice on 12/19).
    using A = b::MenuProbeAction;
    b::MenuProbe p;
    bool once = b::menu_probe_step(p, false, 1000) == A::ask && !b::menu_probe_held_news(p);
    once = once && b::menu_probe_step(p, true, 1500) == A::keep && b::menu_probe_held_news(p);
    once = once && b::menu_probe_step(p, true, 1500) == A::keep && p.began_ms == 1500 && !b::menu_probe_held_news(p);
    once = once && b::menu_probe_step(p, true, 1516) == A::keep && !b::menu_probe_held_news(p);
    once = once && b::menu_probe_step(p, false, 2000) == A::give_back && !b::menu_probe_held_news(p);
    const std::uint64_t again = p.next_ms;
    once = once && b::menu_probe_step(p, false, again) == A::ask && !b::menu_probe_held_news(p);
    once = once && b::menu_probe_step(p, true, again + 100) == A::keep && b::menu_probe_held_news(p) && !b::menu_probe_held_news(p);
    expect(once, "F1-2 MSFS gave its camera: one log line each time, none again in the same millisecond or while it is kept");
  }
  {
    // F1-3 0.3.14f1: a message box of the window's own (on 12/19 the batch's summary box) and
    // start.flag. The heartbeat says dialog, not idle, so MIRAI's 重錄 and Python's retry write
    // no start.flag; start.flag waits for the box, never for the batch's end notice.
    using b::ViewerState;
    std::set<std::string> names;
    for (unsigned i = 0; i <= static_cast<unsigned>(ViewerState::dialog); ++i)
      names.insert(b::viewer_state_name(static_cast<ViewerState>(i)));
    bool states = std::string(b::viewer_state_name(ViewerState::dialog)) == "dialog" && names.size() == 12 &&
                  b::boxed_state(ViewerState::idle, true) == ViewerState::dialog &&
                  b::boxed_state(ViewerState::idle, false) == ViewerState::idle;
    for (const auto other : {ViewerState::starting, ViewerState::recording, ViewerState::cooldown, ViewerState::stopping,
                             ViewerState::standby, ViewerState::waiting_msfs, ViewerState::paused_minimized, ViewerState::paused_locked,
                             ViewerState::halted, ViewerState::paused_menu, ViewerState::dialog})
      states = states && b::boxed_state(other, true) == other && b::boxed_state(other, false) == other;
    expect(states,
           "F1-3 dialog is a state of its own; a box makes idle dialog and nothing else (cooldown's batch goes on under it, halted "
           "stays)");
    b::ModalBoxes boxes;
    bool nested = !boxes.any() && boxes.open() && boxes.any() && !boxes.open() && !boxes.close() && boxes.any();
    nested = nested && boxes.close() && !boxes.any() && !boxes.close() && !boxes.any() && boxes.open() && boxes.close();
    expect(nested, "F1-3 boxes counted: said again as the first opens and as the last closes; a nested one, or one more close, is nothing");
    // As the window does it: idle written after a batch, a box opens (dialog), the box closes (idle).
    const b::BatchDirs dirs = b::batch_dirs(root + L"\\dialog\\motion");
    b::ViewerHeartbeat beat;
    beat.pid = GetCurrentProcessId();
    beat.state = ViewerState::idle;
    beat.batch_id = L"batch-a";
    beat.updated_at = L"2026-12-19T12:30:40+08:00";
    std::wstring error;
    std::string json;
    b::ModalBoxes open;
    bool said = b::ensure_dirs(dirs) && b::write_heartbeat(dirs, beat, error);
    if (open.open())
      beat.state = b::boxed_state(ViewerState::idle, open.any());
    said = said && b::write_heartbeat(dirs, beat, error) && b::read_file(b::heartbeat_path(dirs), json, error) &&
           json.find("\"state\": \"dialog\",") != std::string::npos && json.find("\"failure_kind\": null,") != std::string::npos;
    if (open.close())
      beat.state = b::boxed_state(ViewerState::idle, open.any());
    said = said && b::write_heartbeat(dirs, beat, error) && b::read_file(b::heartbeat_path(dirs), json, error) &&
           json.find("\"state\": \"idle\",") != std::string::npos;
    expect(said, "F1-3 viewer.heartbeat.json says dialog while the box is open, idle again once it is closed");
    b::StartGate g;
    bool gate = b::start_may_begin(g);
    g.notice_open = true;
    gate = gate && b::start_may_begin(g);
    const auto held = [&g](bool b::StartGate::*field) {
      b::StartGate one = g;
      one.*field = true;
      return !b::start_may_begin(one);
    };
    gate = gate && held(&b::StartGate::box_open) && held(&b::StartGate::window_disabled) && held(&b::StartGate::summary_pending) &&
           held(&b::StartGate::batch_running) && held(&b::StartGate::take_running) && held(&b::StartGate::marking);
    expect(gate,
           "F1-3 start.flag waits for a box of the window's own, a disabled window, a summary not yet shown, a run, a take or 記下…; "
           "the batch's end notice holds nothing");
  }
  remove_tree(root);
}

// The framing panel (取景微調面板, motion_framing.hpp): a Cam camera's place
// written as a mark is the mark the simulator's camera standing there is,
// and a take from either is the same, picture for picture, for every path;
// 對準目標點 turns as a curve and an orbit look at their target; the steps, a
// marked point loaded into a Cam camera, the keys written over or added, the
// target's own places, and what writing a mark does to [motion] and says.
void verify_framing() {
  std::printf("-- the framing panel: a Cam camera's place as a mark, 對準目標點, the steps and the marks\n");
  const Convention c{};
  using Ini = std::map<std::wstring, std::wstring>;
  // [motion] as the window reads it: a key's text, or its default.
  const auto reader = [](const Ini& ini) {
    return [&ini](const wchar_t* key) -> std::wstring {
      if (const auto at = ini.find(key); at != ini.end())
        return at->second;
      for (const auto& entry : MotionKeyDefaults)
        if (std::wcscmp(entry.key, key) == 0)
          return entry.value;
      return {};
    };
  };
  const auto apply = [](Ini& ini, const std::vector<IniChange>& changes) {
    for (const auto& change : changes) {
      if (change.erase)
        ini.erase(change.key);
      else
        ini[change.key] = change.text;
    }
  };
  // A mark written as the window writes it (motion_mark_store): read from
  // MSFS (with where it was in the world), or from the panel (cam).
  const auto write = [&](Ini& ini, unsigned which, unsigned key_number, unsigned keys_now, const CameraData& d, const CameraData* world,
                         bool cam) {
    apply(ini, mark_changes(mark_key_name(which, key_number), d, world, cam));
    const auto value = reader(ini);
    CameraData other{};
    double other_world[3]{};
    bool other_ok = false;
    const bool other_end = (which == mark_start || which == mark_end) &&
                           read_mark(value, std::wstring(which == mark_start ? L"end" : L"start"), other, other_world, other_ok);
    const auto to = mark_switch(which, keys_now, value(L"path"), value(L"curve_look"), other_end);
    apply(ini, switch_changes(to));
    return to;
  };
  const std::array<double, 6> mounts[1]{{1, 2, -20, 0, 10, 0.9}};
  const auto take_of = [&](const Ini& ini, TakeSettings& take, Path& path, std::wstring& why) {
    TakeRead read;
    return read_take(reader(ini), mounts, 1, 0, ReadWords{L"", L""}, take, read, why) && plan_take(take, path, why);
  };
  // Every picture of a take as the bridge is given it (camera_data).
  const auto pictures = [&](const Path& path) {
    std::vector<CameraData> out;
    for (std::uint32_t k = 0; k < path_pictures(path); ++k) {
      double pose[PoseValues];
      std::uint32_t phase = 0;
      pose_at(path, k, pose, phase);
      out.push_back(camera_data(pose, c));
    }
    return out;
  };
  const auto same_pictures = [](const std::vector<CameraData>& a, const std::vector<CameraData>& b) {
    if (a.empty() || a.size() != b.size())
      return false;
    for (std::size_t i = 0; i < a.size(); ++i)
      if (std::memcmp(&a[i], &b[i], sizeof(CameraData)) != 0)
        return false;
    return true;
  };
  const auto near_camera = [](const CameraData& a, const CameraData& b, double metres, double degrees) {
    for (unsigned j = 0; j < 3; ++j)
      if (!(std::abs(a.position[j] - b.position[j]) <= metres) || !(std::abs(wrap180(double{a.pbh[j]} - double{b.pbh[j]})) <= degrees))
        return false;
    return std::abs(a.fov - b.fov) <= 1e-6;
  };
  const auto near_pictures = [&](const std::vector<CameraData>& a, const std::vector<CameraData>& b, double metres, double degrees) {
    if (a.empty() || a.size() != b.size())
      return false;
    for (std::size_t i = 0; i < a.size(); ++i)
      if (!near_camera(a[i], b[i], metres, degrees))
        return false;
    return true;
  };
  const auto mount_of = [](const double* p) {
    return Mount{p[pose_right], p[pose_up], p[pose_forward], p[pose_pitch], p[pose_yaw], p[pose_fov]};
  };
  const auto same_mark = [](const CameraData& a, const CameraData& b) {
    return a.position[0] == b.position[0] && a.position[1] == b.position[1] && a.position[2] == b.position[2] && a.pbh[0] == b.pbh[0] &&
           a.pbh[1] == b.pbh[1] && a.pbh[2] == b.pbh[2] && a.fov == b.fov && a.position_referential == b.position_referential &&
           a.rotation_referential == b.rotation_referential;
  };

  // --- a Cam camera and a mark, one way and back.
  {
    const double poses[4][PoseValues]{{2.0, 1.5, -15.0, -5.0, 20.0, 0, 0.9},
                                      {-1.3, 2.05, 12.5, 89.0, 180.0, 0, MaximumFov},
                                      {0.0, -1.55, 3.0, -89.0, -179.25, 0, MinimumFov},
                                      {150.0, -200.0, 199.5, 0.5, 90.0, 0, 1.0}};
    bool same = true, back = true;
    for (unsigned variant = 0; variant < 3; ++variant) {
      Convention v{};
      if (variant == 1)
        flip_yaw_fields(v);
      if (variant == 2) {
        v.sign_x = 1;
        v.sign_pitch = 1;
        v.sign_yaw = -1;
      }
      for (const auto& pose : poses) {
        const Mount m = mount_of(pose);
        const CameraData d = mark_of_mount(m, v);
        same = same && same_mark(d, mark_of(pose, v)) && same_mark(mark_of_pose(pose, v), mark_of(pose, v));
        Mount again{};
        double roll = 1;
        back = back && mount_of_mark(d, again, roll, v) && roll == 0;
        for (unsigned i = 0; i < 3; ++i)
          back = back && again[i] == m[i];
        back = back && close_to(wrap180(again[mount_pitch] - m[mount_pitch]), 0, 1e-5) &&
               close_to(wrap180(again[mount_yaw] - m[mount_yaw]), 0, 1e-5) && again[mount_fov] == m[mount_fov];
      }
    }
    expect(same, "F1 a Cam camera's place as a mark is the simulator's camera standing there as CameraGet tells it, for each convention");
    expect(back, "F1 and back: the same place, pitch, yaw (as floats) and fov, no roll (yaw at ±180, pitch at ±89, fov at its limits)");
    // As [motion] keeps it: the text 記下起點 writes, read back as read_mark reads it.
    const CameraData d = mark_of_mount(mount_of(poses[0]));
    const Ini ini{{L"start", mark_ini_text(d)}};
    CameraData read{};
    double world[3]{};
    bool world_ok = true;
    const bool got = read_mark(reader(ini), std::wstring(L"start"), read, world, world_ok);
    expect(got && !world_ok && same_mark(read, d) && mark_ini_text(d) == L"-2.000000,1.500000,-15.000000,5,20,0,0.900000000",
           "F1 a mark's text is 記下起點's (%.6f place, the floats' angles, %.9f fov) and reads back as it was");
    const double centre[PoseValues]{0, 2.25, 10.2, 0, 0, 0, 1.45};
    expect(mark_ini_text(mark_of_pose(centre)) == L"0.000000,2.250000,10.200000,0,0,0,1.450000000",
           "F1 a camera on the centre line, looking straight ahead: 0, never -0");
  }

  // --- the same views from the Cam and from MSFS: [motion]'s text, path= and every picture.
  const double start_pose[PoseValues]{2.0, 1.5, -15.0, -5.0, 20.0, 0, 0.9};
  const double end_pose[PoseValues]{-3.0, 2.5, -14.0, 4.0, 6.0, 0, 0.8};
  // MSFS's camera standing at the target (looking elsewhere: only its place is used).
  // No 0 among the numbers MSFS would give: its x and pitch come with their
  // signs turned, and a 0 turned is -0, which the panel writes as 0.
  const double target_view[PoseValues]{0.4, 1.5, 16.0, 10.0, 30.0, 0, 1.1};
  const double keys[4][PoseValues]{{1.0, 3.0, -10.0, -8.0, 170.0, 0, 1.0},
                                   {-2.0, 2.0, 5.0, 3.0, -175.0, 0, 0.7},
                                   {0.5, 4.0, 12.0, -12.0, -60.0, 0, 1.2},
                                   {6.0, 1.0, 22.0, 2.0, 179.5, 0, 0.6}};
  CameraData world{};
  world.position[0] = 25.0797;
  world.position[1] = 121.2342;
  world.position[2] = 33.5;
  world.position_referential = world.rotation_referential = ReferentialWorld;
  Ini cam_ini, sim_ini;
  bool same_text = true, same_switch = true;
  const auto both = [&](unsigned which, unsigned n, const double* pose) {
    const unsigned keys_now = which == mark_key ? n : 0;
    const auto a = write(cam_ini, which, n, keys_now, mark_of_mount(mount_of(pose)), nullptr, true);
    const auto b = write(sim_ini, which, n, keys_now, mark_of(pose, c), &world, false);
    const std::wstring key = mark_key_name(which, n);
    same_text = same_text && cam_ini.at(key) == sim_ini.at(key);
    same_switch = same_switch && a.path == b.path && a.target_mark == b.target_mark && a.both == b.both && a.now_orbit == b.now_orbit &&
                  a.still_curve == b.still_curve;
  };
  std::wstring why;
  {
    both(mark_start, 0, start_pose);
    both(mark_end, 0, end_pose);
    expect(same_text && same_switch && cam_ini[L"path"] == L"marks" && sim_ini[L"path"] == L"marks" && cam_ini.count(L"start_world") == 0 &&
               cam_ini.count(L"end_world") == 0 && !sim_ini[L"start_world"].empty(),
           "F2 start and end from the Cam: the same [motion] text and path=marks as MSFS's camera marked there; no _world from the Cam");
    TakeSettings cam_take, sim_take;
    Path cam_path, sim_path, direct_path;
    const bool cam_ok = take_of(cam_ini, cam_take, cam_path, why);
    say_why(cam_ok, why);
    const bool sim_ok = take_of(sim_ini, sim_take, sim_path, why);
    say_why(sim_ok, why);
    TakeSettings direct = sim_take;
    direct.from_data = mark_of(start_pose, c);
    direct.to_data = mark_of(end_pose, c);
    const bool direct_ok = plan_take(direct, direct_path, why);
    const auto cam_pictures = pictures(cam_path);
    expect(
        cam_ok && sim_ok && direct_ok && cam_take.marks && !cam_take.from_world_ok && sim_take.from_world_ok &&
            same_pictures(cam_pictures, pictures(sim_path)) && near_pictures(cam_pictures, pictures(direct_path), 1e-5, 1e-4) &&
            near_camera(cam_pictures.front(), camera_data(start_pose, c), 1e-6, 1e-5) &&
            near_camera(cam_pictures.back(), camera_data(end_pose, c), 1e-6, 1e-5),
        "F2 path=marks through read_take and the path: every picture (place, Pbh, fov) the same as from MSFS's marks, the ends the views");
  }
  Path center_path;
  {
    both(mark_target, 0, target_view);
    expect(same_text && same_switch && cam_ini[L"target"] == L"mark" && cam_ini[L"path"] == L"orbit" &&
               cam_ini.count(L"target_mark_world") == 0,
           "F3 the target from the Cam: target=mark, path=orbit, as 記下目標點");
    // The target from 目標點設定: its place alone, angles 0.
    Ini placed = cam_ini;
    const double place[3]{target_view[0], target_view[1], target_view[2]};
    write(placed, mark_target, 0, 0, target_mark_of(place), nullptr, true);
    bool all = true, from_place = true;
    for (const wchar_t* look : {L"frame", L"center", L"fixed"}) {
      cam_ini[L"orbit_look"] = sim_ini[L"orbit_look"] = placed[L"orbit_look"] = look;
      TakeSettings cam_take, sim_take, placed_take;
      Path cam_path, sim_path, placed_path, direct_path;
      const bool ok = take_of(cam_ini, cam_take, cam_path, why) && take_of(sim_ini, sim_take, sim_path, why) &&
                      take_of(placed, placed_take, placed_path, why);
      say_why(ok, why);
      TakeSettings direct = sim_take;
      direct.from_data = mark_of(start_pose, c);
      direct.target_data = mark_of(target_view, c);
      const bool direct_ok = ok && plan_take(direct, direct_path, why);
      const auto cam_pictures = pictures(cam_path);
      all = all && ok && direct_ok && cam_take.kind == path_orbit && cam_take.target_from == target_mark &&
            same_pictures(cam_pictures, pictures(sim_path)) && near_pictures(cam_pictures, pictures(direct_path), 1e-5, 1e-4);
      from_place = from_place && ok && same_pictures(pictures(placed_path), pictures(sim_path));
      if (std::wcscmp(look, L"center") == 0)
        center_path = cam_path;
    }
    expect(all, "F3 path=orbit (frame, center, fixed) from the Cam's start and target: every picture the same as from MSFS's marks");
    expect(from_place, "F3 a target from 目標點設定 (its place, angles 0, 0, 0) makes the very orbit MSFS's camera marked standing there does");
  }
  {
    for (unsigned n = 1; n <= 4; ++n)
      both(mark_key, n, keys[n - 1]);
    expect(same_text && same_switch && cam_ini[L"path"] == L"curve" && cam_ini.count(L"key4") == 1 && cam_ini.count(L"key3_world") == 0,
           "F4 four keys from the Cam: the same text as MSFS's, path=curve from the third");
    bool all = true, along = true, looked = true;
    for (const wchar_t* look : {L"keys", L"target", L"tangent"}) {
      cam_ini[L"curve_look"] = sim_ini[L"curve_look"] = look;
      TakeSettings cam_take, sim_take;
      Path cam_path, sim_path, direct_path;
      const bool ok = take_of(cam_ini, cam_take, cam_path, why) && take_of(sim_ini, sim_take, sim_path, why);
      say_why(ok, why);
      bool direct_ok = false;
      if (ok && sim_take.keys_data.size() == 4) {
        TakeSettings direct = sim_take;
        for (unsigned n = 0; n < 4; ++n)
          direct.keys_data[n] = mark_of(keys[n], c);
        direct.target_data = mark_of(target_view, c);
        direct_ok = plan_take(direct, direct_path, why);
      }
      all = all && ok && direct_ok && cam_take.kind == path_curve && cam_take.keys_data.size() == 4 &&
            same_pictures(pictures(cam_path), pictures(sim_path)) && near_pictures(pictures(cam_path), pictures(direct_path), 1e-5, 1e-4);
      if (!ok || std::wcscmp(look, L"keys") == 0)
        continue;
      // look_along is the arithmetic curve_pose had, bit for bit; 對準目標點 the same.
      const CurvePath& curve = cam_path.curve;
      for (unsigned k = 0; k <= 400; ++k) {
        const double e = k / 400.0;
        double out[PoseValues], toward[3];
        curve_pose(curve, e, out);
        if (curve.look == curve_target) {
          for (unsigned i = 0; i < 3; ++i)
            toward[i] = curve.target[i] - out[i];
        } else {
          std::size_t segment = 0;
          double u = 0, w = 0, q = 0;
          curve_locate(curve, e, segment, u, w, q);
          bezier_velocity(curve.segments[segment], u, toward);
        }
        const double yaw = std::atan2(toward[0], toward[2]) / PathRadians;
        const double pitch = std::atan2(toward[1], std::hypot(toward[0], toward[2])) / PathRadians;
        along = along && std::memcmp(&yaw, &out[pose_yaw], sizeof(yaw)) == 0 && std::memcmp(&pitch, &out[pose_pitch], sizeof(pitch)) == 0;
        if (curve.look == curve_target) {
          double y = 0, p = 0;
          std::wstring refused;
          looked = looked && look_at_target(out, curve.target, y, p, refused) && std::memcmp(&y, &out[pose_yaw], sizeof(y)) == 0 &&
                   std::memcmp(&p, &out[pose_pitch], sizeof(p)) == 0;
        }
      }
    }
    expect(all, "F4 path=curve (keys, target, tangent) from the Cam's keys and target: every picture the same as from MSFS's marks");
    expect(along, "F4 a curve that looks at its target or along its way turns as before look_along, bit for bit (401 places each)");
    expect(looked, "F5 對準目標點 from each place of a curve that looks at its target: that curve's yaw and pitch, bit for bit");
  }
  {
    // An orbit that centres its target looks where 對準目標點 does, from every picture.
    bool agree = true;
    unsigned compared = 0;
    for (std::uint32_t k = 0; k < path_pictures(center_path); ++k) {
      double pose[PoseValues], yaw = 0, pitch = 0;
      std::uint32_t phase = 0;
      pose_at(center_path, k, pose, phase);
      std::wstring refused;
      agree = agree && look_at_target(pose, center_path.orbit.target, yaw, pitch, refused) &&
              close_to(wrap180(yaw - pose[pose_yaw]), 0, 1e-9) && close_to(pitch, pose[pose_pitch], 1e-9);
      ++compared;
    }
    expect(agree && compared > 100, "F5 an orbit with orbit_look=center looks, picture by picture, where 對準目標點 turns (within 1e-9°)");
  }
  {
    // The four quarters, either side of behind, and up and down.
    const double at[3]{1, 2, 3};
    const auto look = [&](double r, double u, double f, double& yaw, double& pitch, std::wstring& said) {
      const double target[3]{at[0] + r, at[1] + u, at[2] + f};
      return look_at_target(at, target, yaw, pitch, said);
    };
    double yaw = 0, pitch = 0;
    std::wstring said;
    bool quarters = look(0, 0, 10, yaw, pitch, said) && close_to(yaw, 0) && close_to(pitch, 0);
    quarters = quarters && look(10, 0, 0, yaw, pitch, said) && close_to(yaw, 90) && close_to(pitch, 0);
    quarters = quarters && look(0, 0, -10, yaw, pitch, said) && close_to(std::abs(yaw), 180);
    quarters = quarters && look(-10, 0, 0, yaw, pitch, said) && close_to(yaw, -90);
    quarters = quarters && look(10, 10 * std::sqrt(2.0), 10, yaw, pitch, said) && close_to(yaw, 45) && close_to(pitch, 45);
    quarters = quarters && look(-10, -10 * std::sqrt(2.0), -10, yaw, pitch, said) && close_to(yaw, -135) && close_to(pitch, -45);
    double left = 0, right = 0;
    quarters = quarters && look(-0.5, 0, -10, left, pitch, said) && look(0.5, 0, -10, right, pitch, said) && left < -177 && right > 177 &&
               close_to(wrap180(right - left), -2 * std::atan2(0.5, 10) / Radians, 1e-9);
    expect(quarters, "F5 對準目標點: ahead 0°, right 90°, behind 180°, left -90°, up and down at 45°, either side of behind ±177°");
    Mount turned{};
    const Mount m{1, 2, 3, -20, 120, 1.2};
    const double target[3]{1, 2, 13};
    expect(look_at_mount(m, target, turned, said) && turned[0] == 1 && turned[1] == 2 && turned[2] == 3 &&
               close_to(turned[mount_pitch], 0) && close_to(turned[mount_yaw], 0) && turned[mount_fov] == 1.2 && valid_mount(turned.data()),
           "F5 a Cam camera turned to its target: place and fov kept, pitch and yaw towards it");
    std::wstring same_place, above, below, steep, steep_down;
    const bool refused = !look(0.001, 0, 0.001, yaw, pitch, same_place) && !look(0.1, 10, 0, yaw, pitch, above) &&
                         !look(0, -10, 0.1, yaw, pitch, below) && !look(0.3, 30, 0, yaw, pitch, steep) &&
                         !look(0, -30, 0.3, yaw, pitch, steep_down);
    expect(refused && has(same_place, L"同一個位置") && has(above, L"正上方") && has(above, L"0.25") && has(below, L"正下方") &&
               has(steep, L"抬頭 89.4°") && has(steep, L"±89°") && has(steep_down, L"低頭"),
           "F5 refused, in words: the target where the camera is, straight above, straight below, or beyond ±89° up or down");
    // [motion]'s target: numbers, a mark, or ahead: (no place without a start).
    const Ini numbers{{L"target", L"1,2,13"}}, ahead{{L"target", L"ahead:25"}}, unmarked{{L"target", L"mark"}};
    const Ini marked{{L"target", L"mark"}, {L"target_mark", mark_ini_text(target_mark_of(target))}};
    std::wstring ahead_said, unmarked_said;
    Mount from_numbers{}, from_mark{}, kept = m;
    expect(look_at_motion_target(reader(numbers), m, from_numbers, said) && look_at_motion_target(reader(marked), m, from_mark, said) &&
               close_to(from_numbers[mount_yaw], 0) && close_to(from_mark[mount_yaw], 0) &&
               !look_at_motion_target(reader(ahead), m, kept, ahead_said) && has(ahead_said, L"ahead:25") && has(ahead_said, L"起點") &&
               !look_at_motion_target(reader(unmarked), m, kept, unmarked_said) && has(unmarked_said, L"還沒記下") && kept == m,
           "F5 對準 [motion]'s target: r,u,f and target=mark; ahead: and an unmarked mark said, the camera left as it was");
  }

  // --- the steps.
  {
    const Mount m{1, 2, 3, 10, 178, 1.0};
    bool metres = true;
    for (unsigned field = mount_right; field <= mount_forward; ++field)
      for (const double step : MetreSteps) {
        const Mount moved = nudged(m, field, step);
        metres = metres && close_to(moved[field], m[field] + step) && valid_mount(moved.data());
        for (unsigned other = 0; other < 6; ++other)
          metres = metres && (other == field || moved[other] == m[other]);
      }
    const Mount edge{199.95, -199.5, 0, 0, 0, 1.0};
    metres = metres && nudged(edge, mount_right, 0.1)[0] == 200 && nudged(edge, mount_right, 1)[0] == 200 &&
             nudged(edge, mount_up, -1)[1] == -200;
    expect(metres && MetreSteps == std::array<double, 4>{-1, -0.1, 0.1, 1},
           "F6 left/right, up/down, fore/aft by -1, -0.1, +0.1, +1 m, nothing else moved, held within ±200 m");
    const Mount high{0, 0, 0, 86, 178, 1.0}, low{0, 0, 0, -88.5, -178, 1.0};
    const bool degrees = close_to(nudged(m, mount_pitch, 1)[mount_pitch], 11) && close_to(nudged(m, mount_pitch, -5)[mount_pitch], 5) &&
                         nudged(high, mount_pitch, 5)[mount_pitch] == MaximumPitch &&
                         nudged(low, mount_pitch, -1)[mount_pitch] == -MaximumPitch &&
                         close_to(nudged(high, mount_yaw, 5)[mount_yaw], -177) && close_to(nudged(low, mount_yaw, -5)[mount_yaw], 177) &&
                         close_to(nudged(high, mount_yaw, 2)[mount_yaw], 180) && close_to(nudged(m, mount_yaw, -1)[mount_yaw], 177) &&
                         DegreeSteps == std::array<double, 4>{-5, -1, 1, 5} && valid_mount(nudged(high, mount_yaw, 5).data());
    expect(degrees, "F6 pitch by ±1, ±5° held at ±89°; yaw by ±1, ±5° round through ±180° (178 + 5 = -177, -178 - 5 = 177)");
    const Mount wide{0, 0, 0, 0, 0, 1.54}, narrow{0, 0, 0, 0, 0, 0.06};
    const bool fov = close_to(nudged(m, mount_fov, 2)[mount_fov], 1.0 + 2 * Radians) &&
                     close_to(nudged(m, mount_fov, -2)[mount_fov], 1.0 - 2 * Radians) &&
                     nudged(wide, mount_fov, 2)[mount_fov] == MaximumFov && nudged(narrow, mount_fov, -2)[mount_fov] == MinimumFov &&
                     FovSteps == std::array<double, 2>{-2, 2};
    expect(fov, "F6 the view angle by ±2° (in radians), held within 0.05 and 1.55 rad");
  }

  // --- a marked point loaded into a Cam camera.
  {
    const double rolled[PoseValues]{2.0, 1.5, -15.0, -5.0, 20.0, 3.0, 0.9};
    const Mount current{9, 8, 7, -6, 45, 1.1};
    CameraData wide = mark_of(rolled, c);
    wide.fov = 1.6;  // beyond a Cam camera's
    Ini ini{{L"start", mark_ini_text(mark_of(rolled, c))}, {L"key1", mark_ini_text(wide)}, {L"target", L"1,2,3"}};
    const auto start = load_point(reader(ini), L"start", current);
    expect(start.ok && start.noted && close_to(start.mount[0], 2) && close_to(start.mount[1], 1.5) && close_to(start.mount[2], -15) &&
               close_to(start.mount[mount_pitch], -5, 1e-5) && close_to(start.mount[mount_yaw], 20, 1e-5) &&
               start.mount[mount_fov] == 0.9 && has(start.said, L"側傾") && has(start.said, L"roll=0") && has(start.said, L"3.0°"),
           "F7 a start with 3° of roll loaded: its place, pitch, yaw and fov, the roll said (a broadcast camera has none)");
    const auto end = load_point(reader(ini), L"end", current);
    expect(!end.ok && end.mount == current && has(end.said, L"還沒記下"), "F7 an end not marked is not loaded, and said");
    const auto numbers = load_point(reader(ini), L"target", current);
    expect(numbers.ok && numbers.noted && numbers.mount == Mount{1, 2, 3, -6, 45, 1.1} && has(numbers.said, L"只有位置"),
           "F7 target=1,2,3 loaded: the camera moved there, its angles and fov kept, and said");
    ini[L"target"] = L"ahead:25";
    const auto ahead = load_point(reader(ini), L"target", current);
    expect(!ahead.ok && ahead.mount == current && has(ahead.said, L"ahead:25") && has(ahead.said, L"起點"),
           "F7 target=ahead:25 has no place without a start: not loaded, the start suggested");
    ini[L"target"] = L"mark";
    const auto unmarked = load_point(reader(ini), L"target", current);
    ini[L"target_mark"] = mark_ini_text(mark_of(target_view, c));
    const auto marked = load_point(reader(ini), L"target", current);
    expect(!unmarked.ok && has(unmarked.said, L"還沒記下") && marked.ok && !marked.noted && close_to(marked.mount[0], target_view[0]) &&
               close_to(marked.mount[mount_yaw], target_view[pose_yaw], 1e-5),
           "F7 target=mark: its target_mark loaded as the mark it is; not marked yet, said");
    const auto beyond = load_point(reader(ini), L"key1", current);
    expect(beyond.ok && beyond.noted && beyond.mount == Mount{2, 1.5, -15, -6, 45, 1.1} && has(beyond.said, L"超出"),
           "F7 a mark whose fov is beyond a Cam camera's: its place alone, and said");
  }

  // --- a curve's keys added and written over: key1 .. keyN one after another.
  {
    Ini ini;
    std::wstring said;
    bool added = true;
    for (unsigned n = 1; n <= 3; ++n) {
      const unsigned count = marked_key_count(reader(ini)), number = key_to_write(count, 0, said);
      added = added && number == n;
      const auto to = write(ini, mark_key, number, std::max(count, number), mark_of_mount(mount_of(keys[n - 1])), nullptr, true);
      added = added && (n < 3 ? to.path.empty() : to.path == L"curve");
    }
    const std::wstring second = ini[L"key2"];
    const unsigned over = key_to_write(3, 2, said);
    const auto to = write(ini, mark_key, over, 3, mark_of_mount(mount_of(keys[3])), nullptr, true);
    TakeSettings take;
    Path path;
    const bool read = take_of(ini, take, path, said);
    say_why(read, said);
    expect(added && over == 2 && to.path.empty() && ini[L"key2"] != second &&
               ini[L"key2"] == mark_ini_text(mark_of_mount(mount_of(keys[3]))) && ini.count(L"key4") == 0 &&
               marked_key_count(reader(ini)) == 3 && read && take.keys_data.size() == 3,
           "F8 keys added after the last (path=curve at the third), key2 written over: still key1..key3, read as a three-key curve");
    std::wstring hole, none, full;
    expect(key_to_write(3, 5, hole) == 0 && has(hole, L"key5") && has(hole, L"key1–key3") && has(hole, L"第 4 點") &&
               key_to_write(0, 1, none) == 0 && has(none, L"第 1 點") && key_to_write(MaximumKeys, 0, full) == 0 && has(full, L"16") &&
               key_to_write(MaximumKeys, 16, full) == 16,
           "F8 never a gap: a key past the last is refused, a seventeenth too; one there may still be written over");
    const auto points = marked_points(reader(ini));
    expect(points.size() == 6 && points[0].key == L"start" && !points[0].marked && points[2].key == L"target" && points[2].marked &&
               points[3].key == L"key1" && points[5].label == L"第 3 個關鍵點 (key3)",
           "F8 載入已記的點 lists start, end, the target and key1..key3, and which are marked");
  }

  // --- the target's own places, written for one take and for a batch.
  {
    expect(TargetPresets.size() == 4 && std::wcscmp(TargetPresets[0].name, L"機身中段") == 0 && TargetPresets[0].place[0] == 0 &&
               TargetPresets[0].place[1] == 0 && TargetPresets[0].place[2] == 0 && std::wcscmp(TargetPresets[1].name, L"駕駛艙") == 0 &&
               TargetPresets[1].place[1] == 1.5 && TargetPresets[1].place[2] == 16 && std::wcscmp(TargetPresets[2].name, L"機頭") == 0 &&
               TargetPresets[2].place[1] == 0.2 && TargetPresets[2].place[2] == 20 && std::wcscmp(TargetPresets[3].name, L"尾翼（垂尾）") == 0 &&
               TargetPresets[3].place[1] == 6.0 && TargetPresets[3].place[2] == -18,
           "F9 目標點設定's places: 機身中段 0,0,0, 駕駛艙 0,1.5,16, 機頭 0,0.2,20, 尾翼 0,6,-18");
    Ini ini = cam_ini;
    ini[L"target_mark_world"] = L"25.1,121.2,40";
    ini[L"path"] = L"marks";
    const auto to = write(ini, mark_target, 0, 0, target_mark_of(TargetPresets[0].place), nullptr, true);
    expect(to.target_mark && ini[L"target"] == L"mark" && ini[L"target_mark"] == L"0.000000,0.000000,0.000000,0,0,0,1.000000000" &&
               ini.count(L"target_mark_world") == 0 && ini[L"path"] == L"orbit",
           "F9 機身中段 applied: target=mark and target_mark (angles 0, 0, 0, a fov), the old target_mark_world taken out, path=orbit");
    // The five takes smoke_batch.py makes from the marks, each read and planned as a batch job is.
    const std::vector<Ini> smoke{{{L"path", L"marks"}},
                                 {{L"path", L"orbit"}, {L"orbit_from", L"start"}, {L"target", L"mark"}, {L"orbit_look", L"frame"}},
                                 {{L"path", L"orbit"}, {L"orbit_from", L"start"}, {L"target", L"mark"}, {L"orbit_look", L"center"}},
                                 {{L"path", L"orbit"}, {L"orbit_from", L"start"}, {L"target", L"mark"}, {L"orbit_look", L"fixed"}},
                                 {{L"path", L"curve"}, {L"curve", L"catmull"}, {L"curve_look", L"keys"}}};
    bool five = true;
    unsigned orbits = 0;
    for (const auto& job : smoke) {
      Ini taken = ini;
      for (const auto& [key, text] : job)
        taken[key] = text;
      TakeSettings take;
      Path path;
      std::wstring said;
      const bool ok = take_of(taken, take, path, said);
      say_why(ok, said);
      five = five && ok;
      if (ok && take.kind == path_orbit) {
        five = five && path.orbit.target[0] == 0 && path.orbit.target[1] == 0 && path.orbit.target[2] == 0;
        ++orbits;
      }
    }
    expect(five && orbits == 3,
           "F9 smoke_batch.py's five takes (line, orbit frame/center/fixed, curve) read and planned, the orbits around 0,0,0");
    std::wstring told, kept;
    const CameraData zero = target_mark_of(TargetPresets[0].place);
    expect(!target_usable(zero, told) && has(told, L"全是 0") && target_usable(zero, kept, false) &&
               cam_mark_usable(zero, true, true, kept),
           "F9 a camera read from MSFS that says all 0 is still refused as a target; the panel's 機身中段 is not");
    std::wstring origin;
    const CameraData at_origin = mark_of_mount(Mount{0, 0, 0, 0, 0, 1.0});
    const CameraData ahead_of_it = mark_of_mount(Mount{0, 0, 0.1, 0, 0, 1.0});
    expect(!cam_mark_usable(at_origin, false, false, origin) && has(origin, L"原點") && !has(origin, L"MSFS 回報") &&
               cam_mark_usable(ahead_of_it, false, false, origin),
           "F9 a start at the reference point looking straight ahead is refused in the Cam's words (a take would take it for no answer)");
    // The panel's own choice (framing_store): only its place is used for the
    // target and a Bézier curve's keys, but only the target is kept at the
    // reference point; a start, an end or a key there, of a Catmull-Rom or a
    // Bézier curve, is refused in the Cam's words before it is written.
    bool refused = true;
    unsigned asked = 0;
    for (const bool bezier : {false, true})
      for (const unsigned which : {unsigned{mark_start}, unsigned{mark_end}, unsigned{mark_key}}) {
        const bool place_only = which == mark_key && bezier;
        std::wstring said;
        refused = refused && !cam_mark_usable(at_origin, place_only, which == mark_target, said) && has(said, L"原點") &&
                  !has(said, L"MSFS 回報") && cam_mark_usable(ahead_of_it, place_only, which == mark_target, said);
        ++asked;
      }
    std::wstring target_said;
    const bool target_kept = cam_mark_usable(at_origin, true, true, target_said) &&
                             cam_mark_usable(target_mark_of(TargetPresets[0].place), true, true, target_said);
    expect(refused && asked == 6 && target_kept,
           "F9 a curve's key at the reference point looking straight ahead (curve=bezier too: anchor or handle) is refused in the panel, "
           "as a start or an end is; 目標點設定's 機身中段 0,0,0 is still written");
    // What the panel refuses, a take refuses: a Bézier curve with its anchor
    // (key1) or a handle (key2) there is not recorded, said as MSFS's all 0;
    // the same key 0.1 m ahead, which the panel writes, is.
    Ini bezier{{L"path", L"curve"}, {L"curve", L"bezier"}, {L"curve_look", L"keys"}};
    for (unsigned n = 1; n <= 4; ++n)
      bezier[curve_key(n)] = mark_ini_text(mark_of_mount(mount_of(keys[n - 1])));
    bool agrees = true;
    for (const unsigned n : {1u, 2u}) {
      Ini there = bezier, ahead = bezier;
      there[curve_key(n)] = mark_ini_text(at_origin);
      ahead[curve_key(n)] = mark_ini_text(ahead_of_it);
      TakeSettings take;
      Path path;
      std::wstring why_there, why_ahead;
      const bool there_taken = take_of(there, take, path, why_there);
      const bool ahead_taken = take_of(ahead, take, path, why_ahead);
      say_why(ahead_taken, why_ahead);
      agrees = agrees && !there_taken && has(why_there, L"全是 0") && ahead_taken && take.kind == path_curve;
    }
    expect(agrees, "F9 and a take agrees: a Bézier curve with key1 or key2 at the reference point is refused, 0.1 m ahead of it taken");
  }

  // --- path= as 記下… has switched it.
  {
    const auto s1 = mark_switch(mark_start, 0, L"mount", L"keys", true), s2 = mark_switch(mark_start, 0, L"orbit", L"keys", true),
               s3 = mark_switch(mark_end, 0, L"orbit", L"keys", true), s4 = mark_switch(mark_start, 0, L"curve", L"keys", true),
               s5 = mark_switch(mark_target, 0, L"curve", L"target", false), s6 = mark_switch(mark_target, 0, L"marks", L"keys", false),
               s7 = mark_switch(mark_key, 2, L"mount", L"keys", false), s8 = mark_switch(mark_key, 3, L"mount", L"keys", false),
               s9 = mark_switch(mark_end, 0, L"mount", L"keys", false);
    const auto changes = switch_changes(s6);
    expect(s1.path == L"marks" && s1.both && s2.path.empty() && s2.now_orbit && s3.path == L"marks" && s4.path.empty() && s4.still_curve &&
               s5.target_mark && s5.path.empty() && s5.still_curve && s6.target_mark && s6.path == L"orbit" && s6.now_orbit &&
               s7.path.empty() && s8.path == L"curve" && s9.path.empty() && !s9.both && changes.size() == 2 &&
               changes[0].key == L"target" && changes[1].text == L"orbit",
           "F10 path= switched as 記下… switches it: the line with both ends, an orbit's start kept, a curve kept, a target's orbit, three "
           "keys a curve");
  }

  // --- what is said: 記下… in its own words, the panel in its.
  {
    const CameraData d = mark_of(end_pose, c);
    MarkReport msfs;
    msfs.which = mark_end;
    msfs.data = d;
    msfs.to = mark_switch(mark_end, 0, L"mount", L"keys", true);
    wchar_t numbers[512];
    std::swprintf(numbers, 512, L"MSFS 回報的鏡頭（相對飛機，MSFS 的原始數字）：\n位置 %.2f, %.2f, %.2f m\n角度 %.2f, %.2f, %.2f°　FOV %.1f°\n\n",
                  d.position[0], d.position[1], d.position[2], double{d.pbh[0]}, double{d.pbh[1]}, double{d.pbh[2]}, d.fov * 180 / Pi);
    expect(mark_words(msfs) == std::wstring(L"已記下終點（MSFS 現在的畫面）。\n\n") + numbers +
                                   L"起點和終點都有了：選「運動控制測試（錄一段運鏡）」就會在兩點之間跑。\n"
                                   L"終點記完之後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。",
           "F11 記下終點 with a start says, word for word, what 0.3.12 said");
    MarkReport key = msfs;
    key.which = mark_key;
    key.key_number = key.keys_now = 2;
    key.to = mark_switch(mark_key, 2, L"mount", L"keys", false);
    expect(mark_words(key) == L"已記下第 2 個關鍵點（MSFS 現在的畫面）。\n\n再記 1 個就能錄曲線（把 MSFS 的鏡頭移到下一個取景，再選「運動控制：加一個曲線關鍵點」）。"
                              L"\n記完最後一個關鍵點後不要再動 MSFS 的鏡頭，直接開始錄，Cam 會比對畫面有沒有重現。",
           "F11 a second key from MSFS: as before");
    MarkReport panel = msfs;
    panel.from_cam = true;
    panel.cam = 2;
    panel.which = mark_start;
    panel.to = mark_switch(mark_start, 0, L"mount", L"keys", false);
    const std::wstring started = mark_words(panel);
    MarkReport place;
    place.which = mark_target;
    place.from_cam = true;
    place.data = target_mark_of(TargetPresets[1].place);
    place.to = mark_switch(mark_target, 0, L"marks", L"keys", false);
    place.has_start = true;
    const std::wstring targeted = mark_words(place);
    MarkReport added = key;
    added.from_cam = true;
    added.cam = 1;
    const std::wstring keyed = mark_words(added);
    expect(has(started, L"已寫入起點（Cam 鏡頭 2 現在的畫面）") && has(started, L"右 -3.00、上 2.50、前 -14.00 m") && has(started, L"寫入為終點 (end)") &&
               has(started, L"取景重現") && !has(started, L"MSFS 回報") && has(targeted, L"已寫入目標點（目標點設定的位置）") &&
               has(targeted, L"右 0.00、上 1.50、前 16.00 m") && has(targeted, L"路徑是繞圈（path=orbit）") && has(keyed, L"再寫 1 個") &&
               has(keyed, L"寫入／新增曲線關鍵點"),
           "F11 the panel says it in its own words: the Cam camera's numbers, the button to press next, why 取景重現 will not compare");
    const std::wstring summary = marks_summary(reader(cam_ini));
    expect(has(summary, L"起點：已記　終點：已記") && has(summary, L"target=mark") && has(summary, L"曲線關鍵點：4 個（key1–key4）") &&
               has(summary, L"曲線（path=curve）") && has(point_words(reader(cam_ini), L"key1"), L"俯仰 -8.0°") &&
               has(point_words(reader(cam_ini), L"target"), L"target=mark（target_mark）：右 0.40、上 1.50、前 16.00 m"),
           "F11 what is marked, in the panel's lines");
  }
}

// --- the top-down map and the preview's figures (0.3.15) ------------------------------
// polaris_cam_motion_import.py's camera, written again from the script (not
// from camera_basis): camera_axes(heading, pitch, bank) in Blender's (x right,
// y forward, z up), a Blender camera looking down its -Z with +Y up, its
// sensor fit to the width and the focal length lens_mm gives.
double blender_horizontal_tan(double fov, unsigned axis, double width, double height) {
  const double t = std::tan(fov / 2);
  if (axis == fov_vertical)
    return t * width / height;
  if (axis == fov_diagonal)
    return t * width / std::hypot(width, height);
  return t;
}
// The picture's (x right, y up, -1 .. 1) of the aircraft's point `p`
// (right, up, forward) seen by a camera posed `pose`; false behind it.
bool blender_picture(const double* pose, const double* p, double width, double height, unsigned axis, double& x, double& y) {
  const double h = pose[pose_yaw] * Radians, pt = pose[pose_pitch] * Radians, b = pose[pose_roll] * Radians;
  const double forward[3]{std::sin(h) * std::cos(pt), std::cos(h) * std::cos(pt), std::sin(pt)};
  const double up0[3]{-std::sin(h) * std::sin(pt), -std::cos(h) * std::sin(pt), std::cos(pt)};
  const double right0[3]{std::cos(h), -std::sin(h), 0.0};
  double up[3], right[3];
  for (unsigned i = 0; i < 3; ++i) {
    up[i] = up0[i] * std::cos(b) + right0[i] * std::sin(b);
    right[i] = right0[i] * std::cos(b) - up0[i] * std::sin(b);
  }
  // The aircraft's (right, up, forward) is Blender's (x, z, y).
  const double d[3]{p[0] - pose[pose_right], p[2] - pose[pose_forward], p[1] - pose[pose_up]};
  // The camera's matrix has the columns right, up, -forward: its local axes.
  const auto dot = [&](const double* a) { return a[0] * d[0] + a[1] * d[1] + a[2] * d[2]; };
  const double local_x = dot(right), local_y = dot(up), local_z = -dot(forward);
  if (!(-local_z > 0))
    return false;
  constexpr double Sensor = 36.0;
  const double lens = (Sensor / 2) / blender_horizontal_tan(pose[pose_fov], axis, width, height);
  const double half_width = (Sensor / 2) / lens, half_height = half_width * height / width;  // sensor_fit HORIZONTAL
  x = (local_x / -local_z) / half_width;
  y = (local_y / -local_z) / half_height;
  return true;
}
void verify_overlay() {
  std::printf("-- the top-down map and the preview's figures: cast.json, the outline, what a camera sees\n");
  namespace ov = polaris_cam::motion::overlay;
  const auto finite_polygon = [](const ov::Polygon& p) {
    for (const auto& q : p)
      if (!std::isfinite(q[0]) || !std::isfinite(q[1]))
        return false;
    return true;
  };

  // O1: a cast file, its names in UTF-8 (as written, and as \u escapes).
  {
    const std::string text =
        "\xEF\xBB\xBF{\"format\": \"polaris-cam-cast\", \"format_version\": 1, \"units\": \"m\", \"characters\": ["
        "{\"name\": \"星野\", \"right\": 0, \"up\": -4.5, \"forward\": 41.25, \"facing\": 0, \"height\": 1.7, \"id\": \"a1\"},"
        "{\"name\": \"\\u6674\\u7f8e\", \"right\": -2.5, \"up\": -4.5, \"forward\": 40.5, \"facing\": 372.5},"
        "{\"name\": \"  月見草\\t\", \"right\": -1.2, \"up\": -4.5, \"forward\": 41.0, \"facing\": null, \"height\": null,"
        " \"extra\": {\"anything\": [1, 2]}}]}";
    const auto r = ov::parse_cast(text);
    bool ok = r.ok && r.why.empty() && r.note.empty() && r.members.size() == 3;
    if (ok) {
      const auto& a = r.members[0];
      const auto& b = r.members[1];
      const auto& c = r.members[2];
      ok = a.name == L"星野" && a.right == 0 && !std::signbit(a.right) && a.up == -4.5 && a.forward == 41.25 && a.has_facing &&
           a.facing == 0 && a.height == 1.7 && b.name == L"晴美" && close_to(b.facing, 12.5, 1e-9) && b.height == ov::DefaultFigureHeight &&
           c.name == L"月見草" && !c.has_facing && c.height == ov::DefaultFigureHeight;
    }
    expect(ok, "O1 a cast file: UTF-8 names (written and \\u escaped), places, facing wrapped, height 1.6 when not given, other fields left");
    const auto later = ov::parse_cast("{\"format_version\": 2, \"characters\": [], \"new\": true}");
    expect(later.ok && later.members.empty() && has(later.note, L"format_version 2") && has(later.note, L"沒有角色"),
           "O1 a later format_version (no format written) is read for what is known, an empty cast is said");
  }
  // O2: what refuses a cast file, the character named.
  {
    const auto refused = [](const std::string& text, const wchar_t* words) {
      const auto r = ov::parse_cast(text);
      return !r.ok && r.members.empty() && has(r.why, words);
    };
    const std::string head = "{\"format\": \"polaris-cam-cast\", \"format_version\": 1, \"characters\": [";
    const std::string one = "{\"name\": \"星野\", \"right\": 0, \"up\": 0, \"forward\": 1";
    bool ok = refused("", L"JSON") && refused("{\"format_version\": 1, \"characters\": [}", L"JSON") && refused("[1, 2]", L"物件") &&
              refused("{\"format\": \"polaris-cam-aircraft-outline\", \"format_version\": 1, \"polygons\": []}", L"選錯檔案") &&
              refused("{\"format\": \"polaris-cam-cast\", \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": 0, \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": \"1\", \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": 1.5, \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": 1.0, \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": true, \"characters\": []}", L"format_version") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": 1, \"characters\": {}}", L"characters") &&
              refused(head + "1]}", L"第 1 位角色") && refused(head + "{\"right\": 0, \"up\": 0, \"forward\": 0}]}", L"沒有名字") &&
              refused(head + "{\"name\": \" \\u3000 \", \"right\": 0, \"up\": 0, \"forward\": 0}]}", L"沒有名字") &&
              refused(head + "{\"name\": \"星野\", \"right\": \"0\", \"up\": 0, \"forward\": 0}]}", L"（星野）的 right") &&
              refused(head + "{\"name\": \"星野\", \"right\": 0, \"forward\": 0}]}", L"（星野）的 up") &&
              refused(head + "{\"name\": \"星野\", \"right\": 0, \"up\": 0, \"forward\": 1e6}]}", L"forward") &&
              refused(head + one + ", \"facing\": \"north\"}]}", L"facing") && refused(head + one + ", \"height\": 0}]}", L"height") &&
              refused(head + one + ", \"height\": 10.5}]}", L"height") && refused(head + one + ", \"height\": \"1.7\"}]}", L"height") &&
              refused(head + one + ", \"name\": \"x\"}]}", L"JSON") &&                    // a key twice
              refused(head + "{\"name\": \"\xE6\xB4\", \"right\": 0, \"up\": 0, \"forward\": 0}]}", L"JSON");  // not UTF-8
    std::string many = head;
    for (unsigned i = 0; i <= ov::MaximumCast; ++i)
      many += (i ? "," : "") + one + "}";
    ok = ok && refused(many + "]}", L"太多");
    expect(ok, "O2 a cast file that is not one, or with a wrong field, is refused with words naming the character");
    std::wstring long_name(60, L'星');
    const auto shown = ov::shown_name(L"\x3000 a\nb\x7F " + long_name);
    expect(shown.size() == ov::MaximumNameLength && shown.compare(0, 4, L"a b ") == 0 && shown.back() == L'…' &&
               ov::shown_name(L"\t \x3000").empty(),
           "O2 a name is shown on one line, trimmed, at most 40 characters");
  }
  // O3: the files themselves: missing, a folder, too big, a UTF-8 path.
  {
    wchar_t temp[MAX_PATH + 1]{};
    GetTempPathW(MAX_PATH, temp);
    const std::wstring folder = std::wstring(temp) + L"polaris-cam-overlay-" + std::to_wstring(GetCurrentProcessId());
    CreateDirectoryW(folder.c_str(), nullptr);
    const std::wstring cast_path = folder + L"\\角色 cast.json", outline_path = folder + L"\\輪廓.json";
    const bool written =
        write_bytes(cast_path, "{\"format\": \"polaris-cam-cast\", \"format_version\": 1, \"characters\": ["
                               "{\"name\": \"小夏\", \"right\": 1.2, \"up\": -4.5, \"forward\": 39.75, \"facing\": -6.5}]}") &&
        write_bytes(outline_path, "{\"format\": \"polaris-cam-aircraft-outline\", \"format_version\": 1, \"name\": \"test\","
                                  " \"polygons\": [[[0, 1], [-1, -1], [1, -1]]], \"nose_forward_m\": 1, \"ground_m\": 4.5}");
    const auto cast = ov::load_cast(cast_path);
    const auto outline = ov::load_outline(outline_path);
    const auto missing = ov::load_cast(folder + L"\\nothing.json");
    const auto in_folder = ov::load_cast(folder);
    std::string bytes;
    const auto big = ov::read_small_file(cast_path, bytes, 16);
    const auto none = ov::load_outline(L"");
    expect(written && cast.ok && cast.members.size() == 1 && cast.members[0].name == L"小夏" && outline.ok && outline.polygons.size() == 1 &&
               outline.name == L"test" && outline.has_nose && outline.nose_forward == 1 && outline.has_ground && outline.ground == 4.5 &&
               !missing.ok && missing.missing && has(missing.why, L"找不到") && !in_folder.ok && !in_folder.missing &&
               has(in_folder.why, L"讀不了") && big == ov::FileRead::too_big && bytes.empty() && !none.ok && none.missing,
           "O3 the files: read from a UTF-8 path; missing, a folder and too big said, never a crash");
    DeleteFileW(cast_path.c_str());
    DeleteFileW(outline_path.c_str());
    RemoveDirectoryW(folder.c_str());
  }
  // O4: the outline file, and the schematic drawn without one.
  {
    const auto refused = [](const std::string& text, const wchar_t* words) {
      const auto r = ov::parse_outline(text);
      return !r.ok && r.polygons.empty() && has(r.why, words);
    };
    const std::string head = "{\"format\": \"polaris-cam-aircraft-outline\", \"format_version\": 1, \"polygons\": ";
    const auto good = ov::parse_outline(head + "[[[0, 30], [-3, -30], [3, -30]], [[-30, 0], [-30, -5], [30, -5], [30, 0]]]}");
    bool ok = good.ok && good.polygons.size() == 2 && good.polygons[1][2][0] == 30 && !good.has_nose && !good.has_ground &&
              refused(head + "[]}", L"polygons") && refused(head + "[[[0, 1], [1, 1]]]}", L"至少 3 個點") &&
              refused(head + "[[[0, 1], [1, 1], [1, 2, 3]]]}", L"第 3 個點") &&
              refused(head + "[[[0, 1], [1, 1], [1, 2000]]]}", L"第 3 個點") &&
              refused("{\"format\": \"polaris-cam-cast\", \"format_version\": 1, \"characters\": []}", L"選錯檔案") &&
              refused("not json", L"JSON");
    expect(ok, "O4 an outline file is read (polygons of [right, forward] points) and a wrong one refused");
    const auto schematic = ov::schematic_outline();
    ov::Bounds b;
    bool ccw = schematic.ok && schematic.schematic && schematic.polygons.size() == 3;
    for (const auto& polygon : schematic.polygons) {
      ccw = ccw && polygon.size() >= 3 && ov::twice_area(polygon) > 0;
      for (const auto& p : polygon)
        b.add(p[0], p[1]);
    }
    expect(ccw && b.any && b.left == -b.right && b.right == 32 && b.front == 34 && b.back == -38.5 && has(schematic.name, L"示意"),
           "O4 without an outline: a schematic, three counter-clockwise polygons, symmetric, said to be one");
  }
  // O5: the picture of a point is Blender's (polaris_cam_motion_import.py), rolled or not, for each reading of fov.
  {
    const double poses[][PoseValues]{{1.5, -2, 30, -12, 25, 0, 0.9},
                                     {-3, 1, 10, 5, -140, 7, 0.6},
                                     {0, 3, -20, 60, 170, -30, 1.2},
                                     {4, -3, 41, 0, 0, 0, 0.35},
                                     {-8, 2.5, 55, -35, 155, 12, 1.0}};
    const double points[][3]{{0, -4.5, 41.25}, {2.5, -3.2, 40.5}, {-4, -4.5, 37.5}, {12, 4, -15}, {-20, 0, 60}, {1, 1, 1}};
    double worst = 0;
    unsigned compared = 0, agreed_behind = 0;
    bool ok = true;
    for (const unsigned axis : {fov_vertical, fov_horizontal, fov_diagonal})
      for (const auto& pose : poses) {
        const auto v = ov::view_camera(pose, 1920, 1078, axis);
        ok = ok && v.ok;
        for (const auto& p : points) {
          ov::Point2 ours{};
          double x = 0, y = 0;
          const bool front = ov::project(v, p, ours);
          const bool blender = blender_picture(pose, p, 1920, 1078, axis, x, y);
          if (front && blender) {
            worst = std::max({worst, std::abs(ours[0] - x), std::abs(ours[1] - y)});
            ++compared;
          } else if (!front && !blender) {
            ++agreed_behind;
          } else {
            const auto seen = ov::in_camera(v, p);
            ok = ok && seen.z < ov::NearPlane && seen.z > 0;  // only nearer than the near plane may differ
          }
        }
      }
    std::printf("      %u points compared, %u behind both, worst %.3g\n", compared, agreed_behind, worst);
    expect(ok && compared >= 30 && agreed_behind >= 3 && worst < 1e-9,
           "O5 a point's place in the picture is Blender's camera's (heading, pitch, bank, vertical/horizontal/diagonal fov)");
    // The picture's edges: fov vertical spans its height, horizontal its width.
    const double level[PoseValues]{0, 0, 0, 0, 0, 0, 0.9};
    const auto vertical = ov::view_camera(level, 1920, 1078, fov_vertical);
    const auto horizontal = ov::view_camera(level, 1920, 1078, fov_horizontal);
    const auto diagonal = ov::view_camera(level, 1920, 1078, fov_diagonal);
    const double t = std::tan(0.45);
    const double top_edge[3]{0, t * 10, 10}, side_edge[3]{t * 10, 0, 10};
    ov::Point2 a{}, b{};
    ok = ov::project(vertical, top_edge, a) && close_to(a[1], 1, 1e-12) && close_to(vertical.tan_h, t * 1920 / 1078, 1e-15) &&
         ov::project(horizontal, side_edge, b) && close_to(b[0], 1, 1e-12) && close_to(horizontal.tan_v, t * 1078 / 1920, 1e-15) &&
         close_to(std::hypot(diagonal.tan_h, diagonal.tan_v), t, 1e-15) && close_to(ov::horizontal_degrees(horizontal), 0.9 / Radians, 1e-9);
    // A camera looking right (yaw 90) sees the aircraft's right ahead; pitched up, what is above it.
    const double right_pose[PoseValues]{0, 0, 0, 0, 90, 0, 0.9}, up_pose[PoseValues]{0, 0, 0, 30, 0, 0, 0.9};
    const double to_right[3]{10, 0, 0}, above[3]{0, 10 * std::tan(30 * Radians), 10};
    ok = ok && ov::project(ov::view_camera(right_pose, 1920, 1078), to_right, a) && close_to(a[0], 0, 1e-12) && close_to(a[1], 0, 1e-12) &&
         ov::project(ov::view_camera(up_pose, 1920, 1078), above, b) && close_to(b[0], 0, 1e-12) && close_to(b[1], 0, 1e-12);
    // Rolled 90 (its up turned to its right): what is to the aircraft's right is at the picture's top.
    const double rolled[PoseValues]{0, 0, 0, 0, 0, 90, 0.9}, right_ahead[3]{1, 0, 10};
    ok = ok && ov::project(ov::view_camera(rolled, 1920, 1078), right_ahead, a) && close_to(a[0], 0, 1e-12) && a[1] > 0;
    ok = ok && !ov::view_camera(level, 0, 1078).ok && ov::view_camera(right_pose, 1920, 1078, 7).ok;  // an unknown axis reads as vertical
    expect(ok, "O5 fov read as vertical, horizontal or diagonal spans that side; yaw right, pitch up and roll as a take poses them");
  }
  // O6: a character in the picture: in it, partly, out of it, behind the camera, around it.
  {
    const double pose[PoseValues]{0, -3.2, 30, 0, 0, 0, 0.9};
    const auto v = ov::view_camera(pose, 1920, 1078);
    ov::CastMember star{L"星野", 0, -4.5, 41.25, true, 0, 1.7};
    const auto f = ov::figure_of(v, star);
    double low = 1e9, high = -1e9;
    for (const auto& p : f.body) {
      low = std::min(low, p[0]);
      high = std::max(high, p[0]);
    }
    const double z = 41.25 - 30;
    ov::Point2 crown{}, feet{};
    const double crown_at[3]{0, -4.5 + 1.7, 41.25}, feet_at[3]{0, -4.5, 41.25};
    bool ok = f.seen == ov::seen_inside && f.body.size() == std::size(ov::FigureBody) && f.head.size() == ov::HeadPoints &&
              close_to(high - low, 0.28 * 1.7 / (z * v.tan_h), 1e-12) && ov::project(v, crown_at, crown) && ov::project(v, feet_at, feet) &&
              close_to(f.top, crown[1], 1e-12) && close_to(f.bottom, feet[1], 1e-12) && close_to(f.label[0], crown[0], 1e-12) &&
              close_to(f.label[1], crown[1], 1e-12) && close_to(f.distance, std::hypot(1.3, z), 1e-12);
    ov::CastMember edge = star, away = star, behind = star;
    edge.right = z * v.tan_h;  // its middle on the picture's right side
    away.right = 30;
    behind.forward = 20;
    const auto fe = ov::figure_of(v, edge), fa = ov::figure_of(v, away), fb = ov::figure_of(v, behind);
    ok = ok && fe.seen == ov::seen_partly && fe.left < 1 && fe.right > 1 && fa.seen == ov::seen_outside && fb.seen == ov::seen_behind &&
         fb.body.empty() && fb.head.empty() && ov::in_picture(fe.seen) && !ov::in_picture(fa.seen) && !ov::in_picture(fb.seen);
    // A camera 0.3 m behind her at her chest, looking to the right: her outline passes through the
    // camera's own plane. Cut at the near plane: what is drawn is finite and never "inside".
    const double among[PoseValues]{0, -3.5, 40.95, 0, 90, 0, 0.9};
    const auto va = ov::view_camera(among, 1920, 1078);
    const auto fc = ov::figure_of(va, star);
    ok = ok && fc.seen != ov::seen_behind && fc.seen != ov::seen_inside && !fc.body.empty() && finite_polygon(fc.body) &&
         finite_polygon(fc.head) && std::isfinite(fc.left) && std::isfinite(fc.top);
    // Straight above her, looking down: her across is the camera's right, nothing is NaN.
    const double above[PoseValues]{0, 20, 41.25, -89, 0, 0, 0.9};
    const auto fd = ov::figure_of(ov::view_camera(above, 1920, 1078), star);
    ok = ok && fd.seen == ov::seen_inside && finite_polygon(fd.body) && finite_polygon(fd.head);
    expect(ok, "O6 a character: inside, partly, outside, behind; 0.28 of its height across the shoulders; cut at the near plane");
  }
  // O7: the camera seen from above: its angle across, and what of the ground it takes in.
  {
    const double level[PoseValues]{0, 2, 0, 0, 30, 0, 0.9};
    const auto v = ov::view_camera(level, 1920, 1078);
    const auto s = ov::view_sector(v);
    const double half = std::atan(v.tan_h) / Radians;
    bool ok = s.ok && close_to(s.heading, 30, 1e-9) && close_to(s.left, 30 - half, 1e-9) && close_to(s.right, 30 + half, 1e-9) &&
              close_to(s.right - s.left, ov::horizontal_degrees(v), 1e-9);
    const double pitched[PoseValues]{0, 2, 0, -20, 0, 0, 0.9};
    const auto vp = ov::view_camera(pitched, 1920, 1078);
    const auto sp = ov::view_sector(vp);
    const double wider = std::atan2(vp.tan_h, std::cos(-20 * Radians) + vp.tan_v * std::sin(-20 * Radians)) / Radians;
    ok = ok && sp.ok && close_to(sp.heading, 0, 1e-9) && close_to(sp.right, wider, 1e-9) && close_to(sp.left, -wider, 1e-9) && wider > half;
    const double down[PoseValues]{0, 20, 0, -85, 0, 0, 0.9};
    ok = ok && !ov::view_sector(ov::view_camera(down, 1920, 1078)).ok;
    // A level camera 2 m above the ground: the picture's bottom middle meets it 2 / tan_v ahead; its
    // top middle is reach away; under the ground there is none.
    const double low[PoseValues]{0, -2.5, 10, 0, 0, 0, 0.9};
    const auto vl = ov::view_camera(low, 1920, 1078);
    const auto ground = ov::view_footprint(vl, -4.5, 100, 12);
    ok = ok && ground.size() == 48 && close_to(ground[30][0], 0, 1e-9) && close_to(ground[30][1], 10 + 2 / vl.tan_v, 1e-9) &&
         close_to(ground[6][0], 0, 1e-9) && close_to(ground[6][1], 110, 1e-9) && ov::view_footprint(vl, -1, 100).empty() &&
         ov::view_footprint(ov::view_camera(down, 1920, 1078), -4.5, 100).size() == 48;
    expect(ok, "O7 seen from above: the horizontal angle level, wider pitched, none looking down; the ground it takes in");
  }
  // O8: the map's view: to the screen and back, zoomed about the pointer, dragged, fitted, its grid.
  {
    ov::MapView m{10, 20, 4};
    const auto middle = ov::map_to_screen(m, 800, 600, 10, 20);
    const auto back = ov::screen_to_map(m, 800, 600, 123, 456);
    const auto again = ov::map_to_screen(m, 800, 600, back[0], back[1]);
    const auto zoomed = ov::zoom_at(m, 800, 600, 100, 50, 2);
    const auto held = ov::screen_to_map(zoomed, 800, 600, 100, 50), was = ov::screen_to_map(m, 800, 600, 100, 50);
    const auto moved = ov::map_to_screen(ov::panned(m, 40, -20), 800, 600, 10, 20);
    bool ok = close_to(middle[0], 400) && close_to(middle[1], 300) && close_to(again[0], 123, 1e-9) && close_to(again[1], 456, 1e-9) &&
              zoomed.scale == 8 && close_to(held[0], was[0], 1e-9) && close_to(held[1], was[1], 1e-9) && close_to(moved[0], 440, 1e-9) &&
              close_to(moved[1], 280, 1e-9) && ov::zoom_at(m, 800, 600, 0, 0, 1e9).scale == ov::MaximumScale &&
              ov::zoom_at(m, 800, 600, 0, 0, 1e-9).scale == ov::MinimumScale;
    // +forward is up the screen, +right to the right.
    const auto ahead = ov::map_to_screen(m, 800, 600, 10, 21), right = ov::map_to_screen(m, 800, 600, 11, 20);
    ok = ok && ahead[1] < middle[1] && right[0] > middle[0];
    ov::Bounds b;
    b.add(-32, -41);
    b.add(32, 41);
    b.add(std::nan(""), 0);
    const auto fit = ov::fit_view(b, 800, 600, 20);
    for (const auto& corner : {ov::Point2{-32, -41}, ov::Point2{32, 41}}) {
      const auto at = ov::map_to_screen(fit, 800, 600, corner[0], corner[1]);
      ok = ok && at[0] >= 20 - 1e-9 && at[0] <= 780 + 1e-9 && at[1] >= 20 - 1e-9 && at[1] <= 580 + 1e-9;
    }
    ok = ok && close_to(fit.scale, 560.0 / 82, 1e-12) && ov::grid_step(5) == 10 && ov::grid_step(50) == 1 && ov::grid_step(20) == 5 &&
         ov::grid_step(10) == 5 && ov::grid_step(2) == 50 && ov::grid_step(400) == 0.2;
    expect(ok, "O8 the map: to the screen and back, zoomed about the pointer, dragged with it, fitted, grid steps 1-2-5");
  }
  // O9: [framing]'s keys: the files' paths and fov_axis.
  {
    SetEnvironmentVariableW(L"POLARIS_CAM_OVERLAY_TEST", L"D:\\shows");
    unsigned axis = 99;
    bool ok = ov::resolve_framing_path(L"  ", L"C:\\Base", L"C:\\Default\\cast.json") == L"C:\\Default\\cast.json" &&
              ov::resolve_framing_path(L" \"D:\\x y\\cast.json\" ", L"C:\\Base", L"f") == L"D:\\x y\\cast.json" &&
              ov::resolve_framing_path(L"sub/cast.json", L"C:\\Base", L"f") == L"C:\\Base\\sub\\cast.json" &&
              ov::resolve_framing_path(L"%POLARIS_CAM_OVERLAY_TEST%\\星野.json", L"C:\\Base", L"f") == L"D:\\shows\\星野.json" &&
              ov::resolve_framing_path(L"\\\\server\\share\\c.json", L"C:\\Base", L"f") == L"\\\\server\\share\\c.json" &&
              ov::file_part(L"C:\\a\\b\\cast.json") == L"cast.json";
    ok = ok && ov::parse_fov_axis(L"", axis) && axis == fov_vertical && ov::parse_fov_axis(L" Horizontal ", axis) && axis == fov_horizontal &&
         ov::parse_fov_axis(L"diagonal", axis) && axis == fov_diagonal && !ov::parse_fov_axis(L"sideways", axis) && axis == fov_diagonal;
    SetEnvironmentVariableW(L"POLARIS_CAM_OVERLAY_TEST", nullptr);
    expect(ok, "O9 [framing] cast=, outline= (default, quoted, relative, %VARIABLES%, UNC) and fov_axis=");
  }
  // O10: the marks and the path, as [motion] says them and a take would move.
  {
    using Ini = std::map<std::wstring, std::wstring>;
    const auto reader = [](const Ini& ini) {
      return [&ini](const wchar_t* key) -> std::wstring {
        if (const auto at = ini.find(key); at != ini.end())
          return at->second;
        for (const auto& entry : MotionKeyDefaults)
          if (std::wcscmp(entry.key, key) == 0)
            return entry.value;
        return {};
      };
    };
    const std::array<double, 6> mounts[2]{{1, 2, -20, 0, 10, 0.9}, {-5, 3, 0, -10, -30, 0.7}};
    const auto mark = [](double r, double u, double f, double pitch, double yaw) {
      const double pose[PoseValues]{r, u, f, pitch, yaw, 0, 0.8};
      return mark_ini_text(mark_of_pose(pose));
    };
    Ini line;
    const auto from_mount = ov::path_preview(reader(line), mounts, 2, 1);
    bool ok = from_mount.ok && from_mount.kind == path_line && from_mount.choice == path_choice_mount && from_mount.poses.size() == 121 &&
              from_mount.poses.front()[pose_right] == -5 && from_mount.poses.front()[pose_forward] == 0 &&
              close_to(from_mount.poses.back()[pose_forward], 3, 1e-12) && close_to(from_mount.poses[60][pose_forward], 1.5, 1e-12);
    if (!from_mount.ok)
      std::printf("      mount: %ls\n", from_mount.why.c_str());
    Ini orbit{{L"path", L"orbit"}, {L"orbit_from", L"mount"}, {L"target", L"1,2,-10"}, {L"camera", L"1"}};
    const auto around = ov::path_preview(reader(orbit), mounts, 2, 1);
    ok = ok && around.ok && around.kind == path_orbit && around.choice == path_choice_orbit;
    for (const auto& pose : around.poses)
      ok = ok && close_to(std::hypot(pose[pose_right] - 1, pose[pose_forward] + 10), 10, 1e-9) && close_to(pose[pose_up], 2, 1e-9);
    ok = ok && !around.poses.empty() && close_to(around.poses.back()[pose_right], -9, 1e-9) &&
         close_to(around.poses.back()[pose_forward], -10, 1e-9);
    if (!around.ok)
      std::printf("      orbit: %ls\n", around.why.c_str());
    Ini curve{{L"path", L"curve"},
              {L"key1", mark(0, 1, -10, 0, 0)},
              {L"key2", mark(6, 1.5, 0, -5, -30)},
              {L"key3", mark(0, 2, 12, -10, 30)}};
    const auto through = ov::path_preview(reader(curve), mounts, 2, 0);
    ok = ok && through.ok && through.kind == path_curve && close_to(through.poses.front()[pose_right], 0, 1e-6) &&
         close_to(through.poses.front()[pose_forward], -10, 1e-6) && close_to(through.poses.back()[pose_forward], 12, 1e-6) &&
         close_to(through.poses.back()[pose_up], 2, 1e-6);
    if (!through.ok)
      std::printf("      curve: %ls\n", through.why.c_str());
    // As a take would refuse it.
    Ini short_curve = curve;
    short_curve.erase(L"key3");
    const auto refused = ov::path_preview(reader(short_curve), mounts, 2, 0);
    Ini unknown{{L"path", L"spiral"}};
    const auto unknown_path = ov::path_preview(reader(unknown), mounts, 2, 0);
    ok = ok && !refused.ok && refused.poses.empty() && has(refused.why, L"至少 3 個") && !unknown_path.ok && has(unknown_path.why, L"spiral");
    expect(ok, "O10 the path previewed as a take moves: a line from the mount, an orbit's circle, a curve through its keys; refused as a take");
    Ini marked{{L"start", mark(1, 2, 3, 4, 5)}, {L"end", mark(-1, 2, -3, 0, -90)}, {L"target", L"0,1.5,16"},
               {L"key1", mark(0, 1, -10, 0, 0)}, {L"key2", mark(6, 1.5, 0, -5, -30)}, {L"key4", mark(9, 9, 9, 0, 0)}};
    const auto marks = ov::map_marks(reader(marked));
    ok = marks.size() == 5 && marks[0].label == L"起點" && marks[0].which == mark_start && close_to(marks[0].place[0], 1, 1e-9) &&
         close_to(marks[0].yaw, 5, 1e-6) && marks[1].label == L"終點" && close_to(marks[1].yaw, -90, 1e-6) && marks[2].label == L"目標點" &&
         !marks[2].has_look && marks[2].place[2] == 16 && marks[3].label == L"key1" && marks[4].label == L"key2" &&
         close_to(marks[4].place[0], 6, 1e-9);
    Ini ahead{{L"target", L"ahead:20"}};
    ok = ok && ov::map_marks(reader(ahead)).empty();
    expect(ok, "O10 the marks on the map: start, end, the target's place, key1 on up to the first missing (none for target=ahead)");
  }
}

// --- 定點錄影 (path=fixed, 0.3.15): the start held for [motion] seconds -------------------------
void verify_fixed() {
  std::printf("-- 定點錄影 (path=fixed)\n");
  namespace ov = polaris_cam::motion::overlay;
  using Ini = std::map<std::wstring, std::wstring>;
  const auto reader = [](const Ini& ini) {
    return [&ini](const wchar_t* key) -> std::wstring {
      if (const auto at = ini.find(key); at != ini.end())
        return at->second;
      for (const auto& entry : MotionKeyDefaults)
        if (std::wcscmp(entry.key, key) == 0)
          return entry.value;
      return {};
    };
  };
  const auto mark = [](double r, double u, double f, double pitch, double yaw, double fov = 0.8) {
    const double pose[PoseValues]{r, u, f, pitch, yaw, 0, fov};
    return mark_ini_text(mark_of_pose(pose));
  };
  const std::array<double, 6> mounts[2]{{1, 2, -20, 0, 10, 0.9}, {-5, 3, 0, -10, -30, 0.7}};
  {
    std::uint32_t choice = 99;
    expect(parse_path_choice(L"fixed", choice) && choice == path_choice_fixed && parse_path_choice(L" Fixed ", choice) &&
               choice == path_choice_fixed && !parse_path_choice(L"fix", choice) && !parse_path_choice(L"fixed-point", choice) &&
               std::wcscmp(path_choice_word(path_choice_fixed), L"fixed") == 0 && std::strcmp(path_kind_name(path_fixed), "fixed") == 0,
           "F1 path=fixed is read (case and spaces aside), a typo is not; written back as fixed");
  }
  // F2: as polaris-cam.ini or a batch job says it: the start alone.
  Ini only{{L"path", L"fixed"}, {L"start", mark(3, 2, -12, -4, 25)}, {L"seconds", L"10"}, {L"fps", L"30"}};
  TakeSettings take;
  TakeRead read;
  std::wstring why;
  bool got = read_take(reader(only), mounts, 2, 0, ReadWords{L"", L""}, take, read, why);
  say_why(got, why);
  expect(got && take.kind == path_fixed && read.choice == path_choice_fixed && !take.marks && take.seconds == 10 && take.fps == 30 &&
             close_to(take.from_data.position[2], -12, 1e-12),
         "F2 path=fixed needs only the start (no end, target or keys), with seconds and fps");
  // An end, a target=mark with no target_mark, an orbit's bad numbers and two
  // curve keys with a hole: none of them is read for a fixed take.
  Ini left = only;
  left[L"end"] = mark(-1, 2, 5, 0, -90);
  left[L"target"] = L"mark";
  left[L"orbit_sweep"] = L"lots";
  left[L"curve_look"] = L"target";
  left[L"key1"] = mark(0, 1, -10, 0, 0);
  left[L"key3"] = L"garbage";
  TakeSettings with_left;
  got = read_take(reader(left), mounts, 2, 0, ReadWords{L"", L""}, with_left, read, why);
  say_why(got, why);
  expect(got && with_left.kind == path_fixed && !with_left.marks && with_left.keys_data.empty() && with_left.target_from != target_mark,
         "F2 an end, target=mark without its mark, a bad orbit_sweep and broken keys left in the ini are not read");
  Ini no_start{{L"path", L"fixed"}, {L"end", mark(-1, 2, 5, 0, -90)}};
  got = read_take(reader(no_start), mounts, 2, 0, ReadWords{L"", L""}, with_left, read, why);
  expect(!got && has(why, L"path=fixed（定點錄影）") && has(why, L"定點（起點 start）還沒有記下") && !has(why, L"終點") &&
             !has(why, L"目標點") && !has(why, L"曲線"),
         "F2 no start: refused as 定點錄影's, never as a line's, an orbit's or a curve's");
  Ini bad_start = only;
  bad_start[L"start"] = L"1,2,3";
  got = read_take(reader(bad_start), mounts, 2, 0, ReadWords{L"", L""}, with_left, read, why);
  expect(!got && has(why, L"定點"), "F2 a start not read (three numbers) is refused the same way");
  // F3: planned. Every picture the start; no lead, no tail; seconds x fps pictures.
  {
    only[L"lead"] = L"2";
    only[L"tail"] = L"3";
    got = read_take(reader(only), mounts, 2, 0, ReadWords{L"", L""}, take, read, why);
    Path path;
    const bool planned = got && plan_take(take, path, why);
    say_why(planned, why);
    bool same = planned && path.kind == path_fixed && path.lead == 0 && path.tail == 0 && path.steps == 300 && path_pictures(path) == 300;
    double start[PoseValues];
    pose_of(take.from_data, Convention{}, start);
    double sampled[PoseValues];
    sample_pose(path, 0.37, sampled);
    same = same && std::memcmp(sampled, start, sizeof(sampled)) == 0 && std::memcmp(path.from, start, sizeof(start)) == 0 &&
           std::memcmp(path.from, path.to, sizeof(path.from)) == 0;
    start[pose_fov] = static_cast<double>(static_cast<float>(start[pose_fov]));  // as every picture's
    for (std::uint32_t n = 0; same && n < path_pictures(path); ++n) {
      double pose[PoseValues];
      std::uint32_t phase = phase_tail;
      pose_at(path, n, pose, phase);
      same = std::memcmp(pose, start, sizeof(pose)) == 0 && phase == phase_move;
    }
    expect(same, "F3 10 s at 30 fps: 300 pictures, lead and tail left out, every one the start bit for bit");
    TakeSettings odd = take;
    odd.seconds = 0.01;
    expect(plan_take(odd, path, why) && path.steps == 2 && path.lead == 0 && path.tail == 0, "F3 a very short take is still 2 pictures");
    odd.seconds = 60;
    odd.fps = 30;
    expect(plan_take(odd, path, why) && path_pictures(path) == 1800, "F3 60 s at 30 fps (1800 pictures) is the longest there is");
    odd.seconds = 60.1;
    expect(!plan_take(odd, path, why) && has(why, L"定點錄影太長") && has(why, L"60.1 秒"), "F3 longer is refused, in 定點's words");
    odd = take;
    const double steep[PoseValues]{3, 2, -12, 95, 25, 0, 0.8};
    odd.from_data = mark_of(steep, Convention{});
    expect(!plan_take(odd, path, why) && has(why, L"定點："), "F3 a start beyond what a camera can be (95° down) is refused, said as 定點's");
    // F4: the .json.
    plan_take(take, path, why);
    const std::string json = path_json(path, take);
    expect(json.find("\"kind\": \"fixed\"") != std::string::npos &&
               json.find("\"lead\": 0, \"steps\": 300, \"tail\": 0") != std::string::npos &&
               json.find("\"fixed\": {\"from\": \"start\", \"seconds\": 10.000000, \"pictures\": 300, \"pace\": \"real-time\"}") !=
                   std::string::npos &&
               json.find("\"orbit\"") == std::string::npos && json.find("\"curve\"") == std::string::npos,
           "F4 the .json's path: kind fixed, where it holds, how long, and no orbit or curve");
  }
  // F5: the words.
  {
    TakeSettings fixed = take;
    fixed.target_from = target_mark;  // left in the ini by an orbit: not this take's
    const std::wstring words = take_words(fixed, 2);
    expect(take_tag(fixed) == L"定點(10 秒)" && !uses_marked_target(fixed) && has(words, L"本次路徑：定點 fixed") && has(words, L"錄 10 秒") &&
               has(words, L"共 300 張") && !has(words, L"目標點：") && !has(words, L"舊目標點") && !has(words, L"使用已記下的目標點") &&
               !has(words, L"注意：只記了") && !has(words, L"曲線關鍵點"),
           "F5 the title says 定點(10 秒); the checklist, result and failure: 定點 and its seconds, never the old target or the curve's keys");
    fixed.seconds = 2.5;
    expect(take_tag(fixed) == L"定點(2.5 秒)", "F5 2.5 seconds as 定點(2.5 秒)");
  }
  // F6: the framing panel: switching to it, marking it, and its seconds.
  {
    const auto a = fixed_switch(L"orbit", true), b = fixed_switch(L"fixed", false), c = fixed_switch(L"nonsense", false);
    const auto d = mark_switch(mark_start, 0, L"fixed", L"keys", true), e = mark_switch(mark_end, 0, L"fixed", L"keys", true),
               f = mark_switch(mark_end, 0, L"fixed", L"keys", false), g = mark_switch(mark_target, 0, L"fixed", L"keys", false);
    expect(a.path == L"fixed" && a.now_fixed && !a.was_fixed && b.path.empty() && b.now_fixed && b.was_fixed && c.path == L"fixed" &&
               d.path.empty() && d.now_fixed && !d.target_mark && e.path == L"marks" && !e.now_fixed && f.path.empty() && f.now_fixed &&
               g.path == L"orbit" && g.target_mark && !g.now_fixed,
           "F6 記為定點 makes the path fixed; a start under path=fixed keeps it; an end with a start, or a target, leaves it as before");
    MarkReport r;
    r.which = mark_start;
    r.from_cam = true;
    r.cam = 2;
    const double pose[PoseValues]{3, 2, -12, -4, 25, 0, 0.8};
    r.data = mark_of_pose(pose);
    r.to = fixed_switch(L"mount", false);
    r.seconds = L"10 秒";
    const std::wstring said = mark_words(r);
    MarkReport msfs = r;
    msfs.from_cam = false;
    msfs.cam = 0;
    const std::wstring read_from_msfs = mark_words(msfs);
    expect(has(said, L"已寫入定點（Cam 鏡頭 2 現在的畫面）") && has(said, L"path=fixed") && has(said, L"錄 10 秒") &&
               has(said, L"這次不會用到") && !has(said, L"終點：") && has(read_from_msfs, L"已記下定點（MSFS 現在的畫面）") &&
               has(read_from_msfs, L"記完定點後不要再動 MSFS 的鏡頭"),
           "F6 what is said once it is marked: 定點, its seconds, and that the end, target and keys are not used");
    double seconds = 0;
    std::wstring ini, said_why;
    bool ok = parse_seconds_field(L"10", 30, seconds, ini, said_why) && seconds == 10 && ini == L"10" &&
              parse_seconds_field(L" 2.5 秒 ", 30, seconds, ini, said_why) && seconds == 2.5 && ini == L"2.5" &&
              parse_seconds_field(L"7s", 30, seconds, ini, said_why) && ini == L"7" &&
              parse_seconds_field(L"60", 30, seconds, ini, said_why);
    ok = ok && !parse_seconds_field(L"0", 30, seconds, ini, said_why) && has(said_why, L"大於 0") &&
         !parse_seconds_field(L"-3", 30, seconds, ini, said_why) && !parse_seconds_field(L"ten", 30, seconds, ini, said_why) &&
         !parse_seconds_field(L"", 30, seconds, ini, said_why) && !parse_seconds_field(L"61", 30, seconds, ini, said_why) &&
         has(said_why, L"最多 60 秒") && parse_seconds_field(L"90", 20, seconds, ini, said_why) &&
         !parse_seconds_field(L"31", 60, seconds, ini, said_why);
    expect(ok, "F6 錄影秒數: a number more than 0 (秒 or s after it let be), no more than 1800 pictures at the ini's fps");
    Ini panel{{L"path", L"fixed"}, {L"start", mark(3, 2, -12, -4, 25)}, {L"seconds", L"12.5"}};
    const std::wstring summary = marks_summary(reader(panel));
    Ini unreadable = panel;
    unreadable[L"seconds"] = L"soon";
    expect(has(summary, L"定點錄影：停在起點 12.5 秒（path=fixed）") && has(marks_summary(reader(unreadable)), L"seconds 讀不懂"),
           "F6 the panel's summary: 定點錄影, where it stays and how long");
  }
  // F7: the top-down map: the fixed point, nothing to the old end, the old target faint.
  {
    Ini map{{L"path", L"fixed"}, {L"start", mark(3, 2, -12, -4, 25)}, {L"end", mark(-1, 2, 5, 0, -90)}, {L"target", L"0,1.5,16"},
            {L"seconds", L"8"}};
    const auto preview = ov::path_preview(reader(map), mounts, 2, 0);
    bool ok = preview.ok && preview.kind == path_fixed && preview.choice == path_choice_fixed && preview.seconds == 8 &&
              preview.pictures == 240 && !preview.poses.empty() && ov::fixed_words(preview) == L"定點 8 秒";
    for (const auto& pose : preview.poses)
      ok = ok && pose == preview.poses.front();
    ok = ok && close_to(preview.poses.front()[pose_right], 3, 1e-9) && close_to(preview.poses.front()[pose_forward], -12, 1e-9);
    ok = ok && ov::mark_in_path(path_choice_fixed, mark_start) && !ov::mark_in_path(path_choice_fixed, mark_end) &&
         !ov::mark_in_path(path_choice_fixed, mark_target) && !ov::mark_in_path(path_choice_fixed, mark_key) &&
         ov::mark_in_path(path_choice_marks, mark_end) && ov::mark_in_path(path_choice_orbit, mark_target) &&
         std::wstring(ov::path_words(path_choice_fixed)) == L"定點（fixed）";
    Ini unmarked = map;
    unmarked.erase(L"start");
    const auto waiting = ov::path_preview(reader(unmarked), mounts, 2, 0);
    ok = ok && !waiting.ok && waiting.choice == path_choice_fixed && has(waiting.why, L"定點");
    expect(ok, "F7 the map: one place held 8 s (240 pictures), the end and the target not the path's; no start yet: still fixed, said why");
  }
}

int verify() {
  failures = 0;
  verify_path();
  verify_line_regression();
  verify_orbit();
  verify_curve();
  verify_pictures();
  verify_level();
  verify_session();
  verify_batch();
  verify_words();
  verify_level2();
  verify_level2_round2();
  verify_framing();
  verify_overlay();
  verify_fixed();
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
