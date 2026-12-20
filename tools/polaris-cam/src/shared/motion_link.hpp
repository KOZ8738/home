// Polaris Cam: motion control, the feasibility test (運動控制測試).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built into.
//
// The simulator's own main view moves along a path, one step per picture, and
// the window records its game window into an .mp4 with, line for line, the
// pose each picture was drawn from, for Blender to draw its own scene from
// the same camera. The main view, not a camera view of Polaris Cam's: it has
// the user's whole picture (DLSS, clouds, post-processing), and while a take
// is recorded nobody flies with it.
//
// Who does what. The simulator's public camera interface (SimConnect's Camera
// API: SimConnect_CameraAcquire, SimConnect_CameraSet) is called from inside
// the simulator, by the bridge (motion_camera.hpp): the SimConnect client the
// simulator ships opens no connection from another process. The window says
// which pose it wants next (Request, one step at a time) and the bridge says
// when it gave it (Status). The window then waits until the game window has
// drawn that pose, takes that one picture (Windows Graphics Capture,
// window_capture.hpp) and asks for the next. So the path advances one step
// per recorded picture, whatever the simulator's frame time, and how many
// frames the simulator takes to show a new pose only makes a take slower.
#pragma once
#include <windows.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include "broadcast_link.hpp"
#include "motion_path.hpp"

namespace polaris_cam::motion {
// A block of its own, beside Link.4: the window and the broadcast keep their
// layout, and a window that finds no motion block (or one no bridge writes)
// knows the bridge in the simulator is one without motion control.
inline constexpr wchar_t MotionLinkName[] = L"Local\\PolarisCam.Motion.3";
inline constexpr std::uint32_t MotionMagic = 0x544F4D50;  // "PMOT"
inline constexpr std::uint32_t MotionVersion = 3;
// A pose: PoseValues numbers in the order of PoseIndex (motion_path.hpp).
inline constexpr double MaximumRoll = 180, MaximumOffset = 200;
enum Ease : std::uint32_t { ease_linear = 0, ease_in_out = 1 };
enum Phase : std::uint32_t {
  phase_lead,  // held at the start
  phase_move,
  phase_tail,  // held at the end
};
inline const char* phase_name(std::uint32_t phase) noexcept {
  return phase == phase_lead ? "lead" : phase == phase_move ? "move" : "tail";
}

// How a pose is told to SimConnect (SIMCONNECT_DATA_CAMERA, the aircraft's
// referential): Position x = right * sign_x, y = up, z = forward (metres);
// Pbh in degrees: its first field pitch * sign_pitch; yaw * sign_yaw and
// roll * sign_roll share the other two fields, but CameraSet and CameraGet
// need not use the same order.
//
// `yaw_field` is CameraSet (write): 1 = the SDK's Bank slot, 2 = Heading.
// `read_yaw_field` is CameraGet (read) on the aircraft, same numbering.
// MSFS 2024 is asymmetric: CameraSet takes [Pitch, Bank, Heading] (yaw in
// field 2), CameraGet returns [Pitch, Heading, Bank] (yaw in field 1). Live
// evidence (iniBuilds A350 cabin, take-20261215-200816): a write of
// pbh=[P, yaw, 0] came back as pbh=[P, 0, yaw]. A later build may make them
// match; each take can still flip `yaw_field` from the slate, and confirm
// can flip `read_yaw_field` when the read-back only matches the other layout
// (motion_take.cpp). Signs: x to the left, positive pitch down, as measured.
// (Asobo also noted Set's Bank/Heading naming:
// https://devsupport.flightsimulator.com/t/heading-and-bank-in-simconnect-data-pbh-seems-invert-when-call-cameraset/18468 ).
struct Convention {
  std::int32_t sign_x = -1, sign_pitch = -1, sign_yaw = 1, sign_roll = 1;
  std::uint32_t yaw_field = 2;       // CameraSet: MSFS 2024 [P, B, H]
  std::uint32_t read_yaw_field = 1;  // CameraGet: MSFS 2024 [P, H, B]
};
inline unsigned pbh_yaw_index(std::uint32_t field) noexcept {
  return field == 2 ? 2u : 1u;
}
inline void flip_yaw_fields(Convention& c) noexcept {
  c.yaw_field = c.yaw_field == 2 ? 1u : 2u;
  c.read_yaw_field = c.read_yaw_field == 2 ? 1u : 2u;
}
// After a yaw-field probe: keep the flipped pair only when the picture turned
// and, if confirm was on, the read-back still matches. Never keep a half flip.
inline bool keep_yaw_flip(bool picture_ok, bool confirm_was, bool confirm_tried, bool readback_ok) noexcept {
  if (!picture_ok)
    return false;
  if (confirm_was && confirm_tried && !readback_ok)
    return false;
  return true;
}

// The window's.
struct Request {
  // Odd while the window writes; the bridge reads until it sees the same even
  // value before and after (as Control).
  LONG serial;
  std::uint32_t session;  // 0: none. While one is asked for, the bridge holds the simulator's camera
  std::uint32_t step;     // 0: none yet. Each new number: give `pose`
  // 1: this session only reads the simulator's camera (where the user's own
  // view is, for a path's start and end); the camera is not asked for and no
  // pose is given.
  std::uint32_t look;
  std::uint32_t reserved;
  Convention convention;
  double pose[PoseValues];
  std::uint64_t heartbeat_ms;  // the window's GetTickCount64; older than ControlStaleMs lets the camera go
};

enum BridgeState : std::uint32_t {
  bridge_idle,     // no session asked for
  bridge_opening,  // connecting to the simulator (SimConnect_Open)
  bridge_open,     // connected, the camera asked for
  bridge_failed,   // `error` says why; the window has to ask for another session
};
// SIMCONNECT_RECV_CAMERA_STATUS's acquiredState, in the order the SDK lists
// its values (it gives no numbers; the bridge passes on what it reads).
enum Acquired : std::uint32_t { camera_not_acquired = 0, camera_acquired = 1, camera_acquired_by_other = 2, camera_user_disabled = 3 };
inline constexpr std::uint32_t NoValue = 0xFFFFFFFFu;

// SIMCONNECT_DATA_CAMERA: packed, as SimConnect sends it (84 bytes).
#pragma pack(push, 1)
struct CameraData {
  double position[3];
  std::uint32_t position_referential, position_object;
  double target[3];
  float pbh[3];  // pitch, bank, heading in degrees
  std::uint32_t rotation_referential, rotation_object;
  double fov;  // radians
};
#pragma pack(pop)
static_assert(sizeof(CameraData) == 84);
// SIMCONNECT_POSITION_REFERENTIAL: an offset from the object's own position
// (SIMOBJECT, called AIRCRAFT before Sim Update 5's release), or latitude,
// longitude and altitude.
inline constexpr std::uint32_t ReferentialAircraft = 1, ReferentialWorld = 2;
// SIMCONNECT_CAMERA_DATA_MASK_ALL_ROTATION: position, rotation (Pbh) and fov.
// (The SDK's page still lists a fifth bit, REFERENTIAL 0x10, that the header
// lost when the structure got its two referentials.)
inline constexpr std::uint32_t CameraMaskAllRotation = 0x01 | 0x02 | 0x08;

// The aircraft as SimConnect tells it: degrees, metres; pitch + nose down,
// bank + left wing down (PLANE PITCH DEGREES, PLANE BANK DEGREES).
struct Aircraft {
  double latitude, longitude, altitude, pitch, bank, heading;
  double above_ground;  // PLANE ALT ABOVE GROUND, metres
  double ground_speed;  // metres per second
  double on_ground;     // SIM ON GROUND
};

struct Readback {
  std::uint64_t count;   // how many came
  std::uint32_t step;    // applied_step when it was asked for
  std::uint32_t id;      // the packet's dwID
  std::uint64_t frames;  // `frames` when it came
  std::int64_t qpc_us;   // and the time
  CameraData data;
  std::uint32_t reserved;
};
// The bridge's, written by its motion thread alone, between two steps of
// `serial` (odd while it writes).
struct Status {
  LONG serial;
  std::uint32_t version;  // MotionVersion of the bridge
  std::uint32_t state;    // BridgeState
  std::uint32_t session;  // the session these numbers are of
  char error[96];         // bridge_failed: why, in a few plain words
  // The simulator's camera: SIMCONNECT_RECV_CAMERA_STATUS as last received.
  std::uint32_t status_packets;   // how many came
  std::uint32_t acquired;         // Acquired, or NoValue before the first
  std::uint32_t game_controlled;  // 1: the simulator has the camera for itself (a menu, a pause)
  std::uint32_t status_id;        // the packet's dwID, for the log
  // The simulator's frames: SimConnect's "Frame" system event.
  std::uint64_t frames;  // how many came since the session opened; 0: none (yet)
  std::int64_t frame_qpc_us;
  float frame_rate, sim_speed;  // as the event gives them
  // The step last given (SimConnect_CameraSet).
  std::uint32_t applied_step;
  std::int32_t applied_result;   // its HRESULT
  std::int64_t applied_qpc_us;   // QueryPerformanceCounter in microseconds, just after the call
  std::uint64_t applied_frames;  // `frames` then
  std::uint64_t sets;
  // What SimConnect refused (SIMCONNECT_RECV_EXCEPTION).
  std::uint32_t exceptions, last_exception, last_exception_packet, camera_exceptions;
  // The aircraft, asked for with every step and once a second.
  std::uint64_t aircraft_samples;
  Aircraft aircraft;
  // The camera read back (SimConnect_CameraGet), asked for on every frame in
  // both referentials: on the aircraft, as it was given (what the simulator
  // says it has taken), and in the world (latitude, longitude in degrees,
  // altitude in metres).
  Readback on_aircraft, in_world;
  std::uint32_t unknown_packets, last_unknown_id, last_unknown_size, reserved;
};
struct Block {
  std::uint32_t magic, version;
  Request request;
  // The bridge worker's GetTickCount64, every pass: a bridge is there.
  std::uint64_t bridge_heartbeat_ms;
  Status status;
};

// --- the path -------------------------------------------------------------------
// 0..1 to 0..1. In and out: the quintic smootherstep, which starts and ends
// with neither speed nor acceleration, as a dolly that is pushed off and
// stopped by hand.
inline double ease(double t, std::uint32_t kind) noexcept {
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  if (kind != ease_in_out)
    return t;
  return t * t * t * (t * (t * 6 - 15) + 10);
}
inline bool valid_pose(const double* p) noexcept {
  for (unsigned i = 0; i < PoseValues; ++i)
    if (!std::isfinite(p[i]))
      return false;
  return std::abs(p[pose_right]) <= MaximumOffset && std::abs(p[pose_up]) <= MaximumOffset && std::abs(p[pose_forward]) <= MaximumOffset &&
         std::abs(p[pose_pitch]) <= MaximumPitch && std::abs(p[pose_yaw]) <= 180 && std::abs(p[pose_roll]) <= MaximumRoll &&
         p[pose_fov] >= MinimumFov && p[pose_fov] <= MaximumFov;
}
// A take's path: held at its first pose for lead pictures, moved in steps
// pictures, held at its last for tail pictures. A line (kind path_line) goes
// from `from` to `to`; an orbit (path_orbit) around `orbit`'s target, a curve
// (path_curve) along `curve`; `from` and `to` then their first and last poses
// (for the .json). A fixed path (path_fixed) is `from` in every picture
// (`to` the same), its steps the take's whole length.
struct Path {
  std::uint32_t lead = 0, steps = 0, tail = 0;
  std::uint32_t ease = ease_in_out;
  double from[PoseValues]{}, to[PoseValues]{};
  std::uint32_t kind = path_line;
  OrbitPath orbit;
  CurvePath curve;
};
inline std::uint32_t path_pictures(const Path& p) noexcept {
  return p.lead + p.steps + p.tail;
}
// The path's pose at `progress` through its move (0 its start, 1 its end;
// before the ease, which is applied here). The fov as worked out, not yet the
// float pose_at gives.
inline void sample_pose(const Path& p, double progress, double* out) noexcept {
  if (p.kind == path_fixed) {
    std::memcpy(out, p.from, sizeof(p.from));
    return;
  }
  const double t = ease(progress, p.ease);
  if (p.kind == path_orbit) {
    orbit_pose(p.orbit, t, out);
    return;
  }
  if (p.kind == path_curve) {
    curve_pose(p.curve, t, out);
    return;
  }
  // A line: the yaw and the roll go the short way round.
  for (unsigned i = 0; i < PoseValues; ++i)
    out[i] = p.from[i] + (p.to[i] - p.from[i]) * t;
  out[pose_yaw] = wrap180(p.from[pose_yaw] + wrap180(p.to[pose_yaw] - p.from[pose_yaw]) * t);
  out[pose_roll] = wrap180(p.from[pose_roll] + wrap180(p.to[pose_roll] - p.from[pose_roll]) * t);
}
// The pose of the take's picture `index` (0 the first); the fov is the float
// MSFS's views are given. A line holds `from` and `to` themselves.
inline void pose_at(const Path& p, std::uint32_t index, double* out, std::uint32_t& phase) noexcept {
  const std::uint32_t move_end = p.lead + p.steps;
  if (index < p.lead) {
    if (p.kind == path_line)
      std::memcpy(out, p.from, sizeof(p.from));
    else
      sample_pose(p, 0, out);
    phase = phase_lead;
  } else if (index < move_end) {
    sample_pose(p, p.steps > 1 ? static_cast<double>(index - p.lead) / (p.steps - 1) : 1.0, out);
    phase = phase_move;
  } else {
    if (p.kind == path_line)
      std::memcpy(out, p.to, sizeof(p.to));
    else
      sample_pose(p, 1, out);
    phase = phase_tail;
  }
  out[pose_fov] = static_cast<double>(static_cast<float>(out[pose_fov]));
}

// The camera's axes in the aircraft's (right, up, forward), as Taxi Cam aims a
// mount (aircraft_mounts.hpp, make_mounted_pose), and rolled: positive roll
// turns the camera's up towards its right.
inline void camera_basis(double pitch_degrees,
                         double yaw_degrees,
                         double roll_degrees,
                         double* right,
                         double* up,
                         double* forward) noexcept {
  constexpr double radians = 3.14159265358979323846 / 180.0;
  const double cp = std::cos(pitch_degrees * radians), sp = std::sin(pitch_degrees * radians);
  const double cy = std::cos(yaw_degrees * radians), sy = std::sin(yaw_degrees * radians);
  const double cr = std::cos(roll_degrees * radians), sr = std::sin(roll_degrees * radians);
  const double f[3]{sy * cp, sp, cy * cp};
  const double u0[3]{-sy * sp, cp, -cy * sp};
  const double r0[3]{cy, 0, -sy};
  for (unsigned i = 0; i < 3; ++i) {
    forward[i] = f[i];
    up[i] = u0[i] * cr + r0[i] * sr;
    right[i] = r0[i] * cr - u0[i] * sr;
  }
}

// A pose as SimConnect_CameraSet takes it, on the user's aircraft (object 0).
inline CameraData camera_data(const double* pose, const Convention& c) noexcept {
  CameraData data{};
  data.position[0] = pose[pose_right] * c.sign_x;
  data.position[1] = pose[pose_up];
  data.position[2] = pose[pose_forward];
  data.position_referential = data.rotation_referential = ReferentialAircraft;
  const unsigned yaw = pbh_yaw_index(c.yaw_field);
  data.pbh[0] = static_cast<float>(pose[pose_pitch] * c.sign_pitch);
  data.pbh[yaw] = static_cast<float>(pose[pose_yaw] * c.sign_yaw);
  data.pbh[3 - yaw] = static_cast<float>(pose[pose_roll] * c.sign_roll);
  data.fov = pose[pose_fov];
  return data;
}
// And back: the pose a camera read on the aircraft (SimConnect_CameraGet in
// the aircraft's referential) is. Uses `read_yaw_field`, which may differ from
// `yaw_field`. same_camera(camera_data(pose_of(d, c), c), d, c) holds: a
// camera read and given back with the write layout stands where it stood, even
// when Get and Set order the Bank/Heading slots differently. What a take finds
// out about c only changes what the log calls that place.
inline void pose_of(const CameraData& data, const Convention& c, double* pose) noexcept {
  const unsigned yaw = pbh_yaw_index(c.read_yaw_field);
  pose[pose_right] = data.position[0] * c.sign_x;
  pose[pose_up] = data.position[1];
  pose[pose_forward] = data.position[2];
  pose[pose_pitch] = double{data.pbh[0]} * c.sign_pitch;
  pose[pose_yaw] = wrap180(double{data.pbh[yaw]} * c.sign_yaw);
  pose[pose_roll] = wrap180(double{data.pbh[3 - yaw]} * c.sign_roll);
  pose[pose_fov] = data.fov;
}
// How close a read-back has to be to count as the pose that was given.
// The take's defaults are a little looser than 0.3.8's 2 mm / 0.01°.
struct ConfirmMatch {
  double position_m = 0.002;
  double angle_deg = 0.01;
  double fov = 1e-4;
};
// Whether two CameraData values match field-for-field (same layout: two Gets,
// or two Sets).
inline bool same_camera(const CameraData& a, const CameraData& b, const ConfirmMatch& match = {}) noexcept {
  for (unsigned i = 0; i < 3; ++i)
    if (!(std::abs(a.position[i] - b.position[i]) <= match.position_m) ||
        !(std::abs(wrap180(double{a.pbh[i]} - double{b.pbh[i]})) <= match.angle_deg))
      return false;
  return std::abs(a.fov - b.fov) <= match.fov;
}
// Whether the simulator's camera, read back on the aircraft (Get layout), is
// the one given (Set layout), mapping yaw/roll through the convention's write
// and read field indexes.
inline bool same_camera(const CameraData& given, const CameraData& read, const Convention& c, const ConfirmMatch& match = {}) noexcept {
  for (unsigned i = 0; i < 3; ++i)
    if (!(std::abs(given.position[i] - read.position[i]) <= match.position_m))
      return false;
  if (!(std::abs(wrap180(double{given.pbh[0]} - double{read.pbh[0]})) <= match.angle_deg))
    return false;
  const unsigned write_yaw = pbh_yaw_index(c.yaw_field), read_yaw = pbh_yaw_index(c.read_yaw_field);
  if (!(std::abs(wrap180(double{given.pbh[write_yaw]} - double{read.pbh[read_yaw]})) <= match.angle_deg) ||
      !(std::abs(wrap180(double{given.pbh[3 - write_yaw]} - double{read.pbh[3 - read_yaw]})) <= match.angle_deg))
    return false;
  return std::abs(given.fov - read.fov) <= match.fov;
}
inline void camera_delta(const CameraData& given, const CameraData& read, const Convention& c, double& pos_m, double& angle_deg) noexcept {
  pos_m = 0;
  angle_deg = 0;
  for (unsigned i = 0; i < 3; ++i)
    pos_m = std::max(pos_m, std::abs(given.position[i] - read.position[i]));
  angle_deg = std::max(angle_deg, std::abs(wrap180(double{given.pbh[0]} - double{read.pbh[0]})));
  const unsigned write_yaw = pbh_yaw_index(c.yaw_field), read_yaw = pbh_yaw_index(c.read_yaw_field);
  angle_deg = std::max(angle_deg, std::abs(wrap180(double{given.pbh[write_yaw]} - double{read.pbh[read_yaw]})));
  angle_deg = std::max(angle_deg, std::abs(wrap180(double{given.pbh[3 - write_yaw]} - double{read.pbh[3 - read_yaw]})));
}

// --- both sides -------------------------------------------------------------------
// False when the window is in the middle of a write (try again).
inline bool read_request(const Block& block, Request& out) noexcept {
  auto* serial = const_cast<LONG volatile*>(&block.request.serial);
  const LONG before = InterlockedCompareExchange(serial, 0, 0);
  if (before & 1)
    return false;
  Request copy;
  std::memcpy(&copy, &block.request, sizeof(copy));
  if (InterlockedCompareExchange(serial, 0, 0) != before)
    return false;
  out = copy;
  return true;
}
template <typename Write>
inline void write_request(Block& block, Write&& write) noexcept {
  InterlockedIncrement(&block.request.serial);
  write(block.request);
  InterlockedIncrement(&block.request.serial);
}
// The bridge's status, whole: false after a few tries in the middle of writes.
inline bool read_status(const Block& block, Status& out) noexcept {
  auto* serial = const_cast<LONG volatile*>(&block.status.serial);
  for (unsigned attempt = 0; attempt < 8; ++attempt) {
    const LONG before = InterlockedCompareExchange(serial, 0, 0);
    if (!(before & 1)) {
      Status copy;
      std::memcpy(&copy, &block.status, sizeof(copy));
      if (InterlockedCompareExchange(serial, 0, 0) == before) {
        out = copy;
        return true;
      }
    }
    YieldProcessor();
  }
  return false;
}
template <typename Write>
inline void write_status(Block& block, Write&& write) noexcept {
  InterlockedIncrement(&block.status.serial);
  write(block.status);
  InterlockedIncrement(&block.status.serial);
}
inline std::int64_t qpc_us() noexcept {
  static const std::int64_t frequency = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return f.QuadPart;
  }();
  LARGE_INTEGER now;
  QueryPerformanceCounter(&now);
  return now.QuadPart / frequency * 1000000 + now.QuadPart % frequency * 1000000 / frequency;
}

// Either side opens the block; the first one creates it, zeroed.
class MotionMapping {
 public:
  MotionMapping() = default;
  MotionMapping(const MotionMapping&) = delete;
  MotionMapping& operator=(const MotionMapping&) = delete;
  ~MotionMapping() { close(); }
  bool open() noexcept {
    if (block_)
      return true;
    mapping_ = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, sizeof(Block), MotionLinkName);
    if (!mapping_)
      return false;
    block_ = static_cast<Block*>(MapViewOfFile(mapping_, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, sizeof(Block)));
    if (!block_) {
      close();
      return false;
    }
    if (block_->magic != MotionMagic || block_->version != MotionVersion) {
      block_->magic = MotionMagic;
      block_->version = MotionVersion;
    }
    return true;
  }
  void close() noexcept {
    if (block_)
      UnmapViewOfFile(block_);
    if (mapping_)
      CloseHandle(mapping_);
    block_ = nullptr;
    mapping_ = nullptr;
  }
  Block* get() const noexcept { return block_; }

 private:
  HANDLE mapping_ = nullptr;
  Block* block_ = nullptr;
};
}  // namespace polaris_cam::motion
