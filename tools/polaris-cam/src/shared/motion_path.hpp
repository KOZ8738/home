// Polaris Cam: motion control, the shapes a take's path can have (docs/motion-curves-spec.md).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built into.
//
// Pure arithmetic, nothing of Windows: the pose's values, the short way round
// an angle, and a path around a target (orbit). motion_link.hpp keeps the
// path itself (Path, pose_at) and says which of these a take's path is.
#pragma once
#include <cmath>
#include <cstdint>

namespace polaris_cam::motion {
// right, up, forward in metres from the aircraft's reference point; pitch
// (up +), yaw (right +) and roll (clockwise as seen from behind the camera,
// its right side down, +) in degrees, all against the aircraft; fov in
// radians, as MSFS takes it.
inline constexpr unsigned PoseValues = 7;
enum PoseIndex : unsigned { pose_right, pose_up, pose_forward, pose_pitch, pose_yaw, pose_roll, pose_fov };

inline double wrap180(double degrees) noexcept {
  if (!std::isfinite(degrees))
    return degrees;
  degrees = std::fmod(degrees, 360.0);
  if (degrees > 180)
    degrees -= 360;
  else if (degrees <= -180)
    degrees += 360;
  return degrees;
}

// What a take's path is: a straight line between two poses (path=mount and
// path=marks, as before), or around a target (path=orbit).
enum PathKind : std::uint32_t { path_line = 0, path_orbit = 1 };
// Where an orbit's camera looks: keeps the start's framing of the target
// (frame), the target in the middle (center), or does not turn (fixed).
enum OrbitLook : std::uint32_t { orbit_frame = 0, orbit_center = 1, orbit_fixed = 2 };
inline const char* orbit_look_name(std::uint32_t look) noexcept {
  return look == orbit_center ? "center" : look == orbit_fixed ? "fixed" : "frame";
}

// Closer than this, horizontally, the direction to a target has no yaw that
// holds still from one picture to the next: a camera that looks at the target
// keeps at least this far from it. One that does not look needs only an
// azimuth to start from.
inline constexpr double MinimumHorizontal = 0.25, MinimumAzimuthRadius = 0.001;
inline constexpr double MaximumSweep = 360;
// The most an orbit turns (yaw, pitch or roll) between two pictures.
inline constexpr double MaximumTurnPerPicture = 45;
inline constexpr double PathRadians = 3.14159265358979323846 / 180.0;

// The fov in a space where equal steps zoom by equal factors: ln(tan(fov / 2)).
inline double zoom_space(double fov) noexcept {
  return std::log(std::tan(fov / 2));
}
inline double blend_fov(double from, double to, double e) noexcept {
  if (from == to)
    return from;
  const double a = zoom_space(from), b = zoom_space(to);
  return 2 * std::atan(std::exp(a + (b - a) * e));
}
// The camera's forward in the aircraft's (right, up, forward), as camera_basis.
inline void forward_of(double pitch_degrees, double yaw_degrees, double* forward) noexcept {
  const double cp = std::cos(pitch_degrees * PathRadians), sp = std::sin(pitch_degrees * PathRadians);
  const double cy = std::cos(yaw_degrees * PathRadians), sy = std::sin(yaw_degrees * PathRadians);
  forward[0] = sy * cp;
  forward[1] = sp;
  forward[2] = cy * cp;
}

// A path around a target, as build_path (motion_plan.hpp) worked it out from
// the take's settings and its start. The camera stands at the azimuth
// azimuth0 + sweep * e from the target (degrees: 0 in front of it, 90 to its
// right, so a positive sweep is clockwise seen from above), radius0 + widen * e
// from it horizontally and height0 + rise * e above it, e the eased progress.
struct OrbitPath {
  double target[3]{};
  double radius0 = 0, widen = 0, height0 = 0, rise = 0;
  double azimuth0 = 0, sweep = 0;  // degrees, not wrapped
  std::uint32_t look = orbit_frame;
  // frame: the start's yaw and pitch less those towards the target; fixed:
  // the start's yaw and pitch themselves; center: 0.
  double aim_yaw = 0, aim_pitch = 0;
  double roll0 = 0, roll_span = 0;  // roll = roll0 + roll_span * e
  double fov0 = 0, fov1 = 0;        // blended in zoom_space
  double start[PoseValues]{};       // the start's pose, given as it is at e = 0 (frame, fixed)
};
inline void orbit_pose(const OrbitPath& o, double e, double* out) noexcept {
  if (e <= 0 && o.look != orbit_center) {
    for (unsigned i = 0; i < PoseValues; ++i)
      out[i] = o.start[i];
    return;
  }
  const double azimuth = o.azimuth0 + o.sweep * e;
  const double radius = o.radius0 + o.widen * e, height = o.height0 + o.rise * e;
  out[pose_right] = o.target[0] + radius * std::sin(azimuth * PathRadians);
  out[pose_up] = o.target[1] + height;
  out[pose_forward] = o.target[2] + radius * std::cos(azimuth * PathRadians);
  if (o.look == orbit_fixed) {
    out[pose_yaw] = o.aim_yaw;
    out[pose_pitch] = o.aim_pitch;
  } else {
    // Towards the target: the azimuth turned round, and down by the height.
    out[pose_yaw] = wrap180(azimuth + 180 + o.aim_yaw);
    out[pose_pitch] = std::atan2(-height, radius) / PathRadians + o.aim_pitch;
  }
  out[pose_roll] = wrap180(o.roll0 + o.roll_span * e);
  out[pose_fov] = blend_fov(o.fov0, o.fov1, e);
}
}  // namespace polaris_cam::motion
