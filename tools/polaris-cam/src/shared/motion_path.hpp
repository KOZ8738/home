// Polaris Cam: motion control, the shapes a take's path can have (docs/motion-curves-spec.md).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built into.
//
// Pure arithmetic, nothing of Windows: the pose's values, the short way round
// an angle, a path around a target (orbit) and a curve through marked views
// (curve). motion_link.hpp keeps the
// path itself (Path, pose_at) and says which of these a take's path is.
#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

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
// path=marks, as before), around a target (path=orbit), a smooth curve
// through marked views (path=curve), or one marked view held (path=fixed,
// 0.3.15: 定點錄影, every picture the start's pose).
enum PathKind : std::uint32_t { path_line = 0, path_orbit = 1, path_curve = 2, path_fixed = 3 };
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

// The yaw and pitch (degrees) of a camera that looks along `toward` (right,
// up, forward): yaw 0 straight ahead and + to the right, pitch + up. What a
// curve's camera that looks at its target or along its way turns to
// (curve_pose), and the window's 對準目標點 (motion_framing.hpp). Straight up
// or down it has no yaw to keep: the callers keep away from there.
inline void look_along(const double* toward, double& yaw, double& pitch) noexcept {
  yaw = std::atan2(toward[0], toward[2]) / PathRadians;
  pitch = std::atan2(toward[1], std::hypot(toward[0], toward[2])) / PathRadians;
}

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

// --- a curve through marked views (path=curve) --------------------------------------
// Through every key (centripetal Catmull-Rom, alpha 0.5: no cusp and no loop
// within a segment however unevenly the keys are spaced), or a cubic Bézier
// curve whose keys are anchor, handle, handle, anchor ... (3k + 1 of them;
// a handle's place only is used). Either is a row of cubic Bézier segments,
// timed by their length (so that the camera goes at one speed however far
// apart the keys are) or, where the view turns much and moves little, by the
// turn. Its yaw, pitch, roll and fov go through each anchor's, by a monotone
// cubic (Fritsch-Carlson), which never overshoots: a pitch or fov between
// two anchors' stays between them.
enum CurveKind : std::uint32_t { curve_catmull_rom = 0, curve_bezier = 1 };
// Where the camera looks: as the keys say (keys), at the target (target), or
// along the way it goes (tangent).
enum CurveLook : std::uint32_t { curve_keys = 0, curve_target = 1, curve_tangent = 2 };
inline const char* curve_kind_name(std::uint32_t kind) noexcept {
  return kind == curve_bezier ? "bezier" : "catmull-rom";
}
inline const char* curve_look_name(std::uint32_t look) noexcept {
  return look == curve_target ? "target" : look == curve_tangent ? "tangent" : "keys";
}
inline constexpr unsigned MinimumKeys = 3, MaximumKeys = 16;
inline constexpr double MinimumKeyGap = 0.01;      // metres between neighbouring keys (anchors, for a Bézier curve)
inline constexpr double CentripetalAlpha = 0.5;
inline constexpr unsigned ArcSamples = 256;        // chords per segment, for its length
inline constexpr double KAngle = 0.05;             // metres of travel a degree of turn is timed as
inline constexpr double MinimumTangent = 1e-6;     // metres per unit of u: below it a segment has no direction

struct CurvePath {
  std::uint32_t kind = curve_catmull_rom, look = curve_keys;
  unsigned count = 0;                             // keys
  std::vector<double> keys;                       // count * PoseValues, named as the take knows the convention now
  std::vector<std::array<double, 12>> segments;   // B0..B3, each (right, up, forward)
  std::vector<double> arc;                        // per segment ArcSamples + 1 lengths from its start
  std::vector<double> length;                     // per segment
  std::vector<double> weight;                     // anchors: the time each is reached at, cumulative (0 .. weight.back())
  // The anchors' yaw and roll unwrapped (each the short way from the one
  // before), pitch, ln(tan(fov / 2)); and their slopes against weight.
  std::vector<double> yaw, pitch, roll, zoom, yaw_slope, pitch_slope, roll_slope, zoom_slope;
  bool same_fov = false;  // every anchor's fov the same: given as it is
  double target[3]{};     // look == curve_target
  std::vector<std::uint32_t> key_frames;  // the picture (lead counted) nearest each anchor
  double speed_spread = 0;                // the most a linear take's step differs from the mean step, as a part of it
};
inline void bezier_point(const std::array<double, 12>& b, double u, double* out) noexcept {
  const double v = 1 - u, b0 = v * v * v, b1 = 3 * v * v * u, b2 = 3 * v * u * u, b3 = u * u * u;
  for (unsigned i = 0; i < 3; ++i)
    out[i] = b0 * b[i] + b1 * b[3 + i] + b2 * b[6 + i] + b3 * b[9 + i];
}
// B'(u), metres per unit of u.
inline void bezier_velocity(const std::array<double, 12>& b, double u, double* out) noexcept {
  const double v = 1 - u;
  for (unsigned i = 0; i < 3; ++i)
    out[i] = 3 * (v * v * (b[3 + i] - b[i]) + 2 * u * v * (b[6 + i] - b[3 + i]) + u * u * (b[9 + i] - b[6 + i]));
}
inline double distance3(const double* a, const double* b) noexcept {
  return std::sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]));
}
// The centripetal Catmull-Rom segment from b to c (a before, d after) as a
// cubic Bézier: the tangents at b and c of the curve through a, b, c, d with
// knots |Δp|^alpha apart, scaled to the segment's span (Barry-Goldman).
inline std::array<double, 12> catmull_rom_bezier(const double* a, const double* b, const double* c, const double* d) noexcept {
  const double t1 = std::pow(distance3(a, b), CentripetalAlpha), t2 = t1 + std::pow(distance3(b, c), CentripetalAlpha),
               t3 = t2 + std::pow(distance3(c, d), CentripetalAlpha);
  const double span = t2 - t1;
  std::array<double, 12> out{};
  for (unsigned i = 0; i < 3; ++i) {
    const double m1 = (b[i] - a[i]) / t1 - (c[i] - a[i]) / t2 + (c[i] - b[i]) / span;
    const double m2 = (c[i] - b[i]) / span - (d[i] - b[i]) / (t3 - t1) + (d[i] - c[i]) / (t3 - t2);
    out[i] = b[i];
    out[3 + i] = b[i] + m1 * span / 3;
    out[6 + i] = c[i] - m2 * span / 3;
    out[9 + i] = c[i];
  }
  return out;
}
// Monotone cubic slopes (Fritsch-Carlson, as PCHIP): 0 where the values turn
// back, a weighted harmonic mean of the two sides elsewhere; the ends take
// their side's.
inline std::vector<double> monotone_slopes(const std::vector<double>& x, const std::vector<double>& y) {
  const std::size_t n = y.size();
  std::vector<double> d(n, 0.0);
  if (n < 2)
    return d;
  std::vector<double> h(n - 1), delta(n - 1);
  for (std::size_t k = 0; k + 1 < n; ++k) {
    h[k] = x[k + 1] - x[k];
    delta[k] = (y[k + 1] - y[k]) / h[k];
  }
  d[0] = delta[0];
  d[n - 1] = delta[n - 2];
  for (std::size_t k = 1; k + 1 < n; ++k) {
    if (delta[k - 1] * delta[k] <= 0)
      continue;
    const double w1 = 2 * h[k] + h[k - 1], w2 = h[k] + 2 * h[k - 1];
    d[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k]);
  }
  return d;
}
inline double hermite(const std::vector<double>& y, const std::vector<double>& d, const std::vector<double>& x, std::size_t i,
                      double t) noexcept {
  const double h = x[i + 1] - x[i], t2 = t * t, t3 = t2 * t;
  // From y[i] by the difference, so two equal keys (pitch 89 and 89) give
  // exactly theirs; a monotone piece stays between its keys, which the
  // clamp keeps through rounding.
  const double v = y[i] + (-2 * t3 + 3 * t2) * (y[i + 1] - y[i]) + (t3 - 2 * t2 + t) * h * d[i] + (t3 - t2) * h * d[i + 1];
  return std::clamp(v, std::min(y[i], y[i + 1]), std::max(y[i], y[i + 1]));
}
// The curve's shape from its keys' poses (count * PoseValues), which
// build_path (motion_plan.hpp) has checked: their number, their gaps and
// their poses. The anchors are every key (Catmull-Rom) or every third.
inline void shape_curve(const double* keys, unsigned count, std::uint32_t kind, CurvePath& c) {
  c.kind = kind;
  c.count = count;
  c.keys.assign(keys, keys + count * PoseValues);
  c.segments.clear();
  const auto key = [&](int i) { return keys + static_cast<std::size_t>(i) * PoseValues; };
  std::vector<unsigned> anchors;
  if (kind == curve_bezier) {
    for (unsigned i = 0; i + 3 < count; i += 3) {
      std::array<double, 12> b{};
      for (unsigned j = 0; j < 4; ++j)
        for (unsigned a = 0; a < 3; ++a)
          b[3 * j + a] = key(static_cast<int>(i + j))[a];
      c.segments.push_back(b);
      anchors.push_back(i);
    }
    anchors.push_back(count - 1);
  } else {
    // The ends' neighbours mirrored: 2 P0 - P1 and 2 Pn-1 - Pn-2.
    double before[3], after[3];
    for (unsigned a = 0; a < 3; ++a) {
      before[a] = 2 * key(0)[a] - key(1)[a];
      after[a] = 2 * key(static_cast<int>(count) - 1)[a] - key(static_cast<int>(count) - 2)[a];
    }
    for (unsigned i = 0; i + 1 < count; ++i) {
      const double* a = i == 0 ? before : key(static_cast<int>(i) - 1);
      const double* d = i + 2 < count ? key(static_cast<int>(i) + 2) : after;
      c.segments.push_back(catmull_rom_bezier(a, key(static_cast<int>(i)), key(static_cast<int>(i) + 1), d));
      anchors.push_back(i);
    }
    anchors.push_back(count - 1);
  }
  const std::size_t m = c.segments.size();
  c.arc.assign(m * (ArcSamples + 1), 0.0);
  c.length.assign(m, 0.0);
  for (std::size_t i = 0; i < m; ++i) {
    double was[3], now[3];
    bezier_point(c.segments[i], 0, was);
    for (unsigned j = 1; j <= ArcSamples; ++j) {
      bezier_point(c.segments[i], static_cast<double>(j) / ArcSamples, now);
      c.arc[i * (ArcSamples + 1) + j] = c.arc[i * (ArcSamples + 1) + j - 1] + distance3(was, now);
      std::copy(now, now + 3, was);
    }
    c.length[i] = c.arc[i * (ArcSamples + 1) + ArcSamples];
  }
  // The anchors' channels, unwrapped, and each segment's time.
  c.yaw.clear();
  c.pitch.clear();
  c.roll.clear();
  c.zoom.clear();
  c.same_fov = true;
  for (std::size_t k = 0; k < anchors.size(); ++k) {
    const double* p = key(static_cast<int>(anchors[k]));
    c.yaw.push_back(k == 0 ? p[pose_yaw] : c.yaw.back() + wrap180(p[pose_yaw] - key(static_cast<int>(anchors[k - 1]))[pose_yaw]));
    c.roll.push_back(k == 0 ? p[pose_roll] : c.roll.back() + wrap180(p[pose_roll] - key(static_cast<int>(anchors[k - 1]))[pose_roll]));
    c.pitch.push_back(p[pose_pitch]);
    c.zoom.push_back(zoom_space(p[pose_fov]));
    c.same_fov = c.same_fov && p[pose_fov] == key(0)[pose_fov];
  }
  c.weight.assign(anchors.size(), 0.0);
  for (std::size_t i = 0; i < m; ++i) {
    const double turn = std::max({std::abs(c.yaw[i + 1] - c.yaw[i]), std::abs(c.pitch[i + 1] - c.pitch[i]), std::abs(c.roll[i + 1] - c.roll[i]),
                                  std::abs(key(static_cast<int>(anchors[i + 1]))[pose_fov] - key(static_cast<int>(anchors[i]))[pose_fov]) /
                                      PathRadians});
    c.weight[i + 1] = c.weight[i] + std::max(c.length[i], KAngle * turn);
  }
  c.yaw_slope = monotone_slopes(c.weight, c.yaw);
  c.pitch_slope = monotone_slopes(c.weight, c.pitch);
  c.roll_slope = monotone_slopes(c.weight, c.roll);
  c.zoom_slope = monotone_slopes(c.weight, c.zoom);
}
// Where on the curve eased progress e is: the segment, u along it, the time
// (weight) and the part q of the segment's time.
inline void curve_locate(const CurvePath& c, double e, std::size_t& segment, double& u, double& w, double& q) noexcept {
  const std::size_t m = c.segments.size();
  w = std::clamp(e, 0.0, 1.0) * c.weight.back();
  segment = 0;
  while (segment + 1 < m && w > c.weight[segment + 1])
    ++segment;
  const double span = c.weight[segment + 1] - c.weight[segment];
  q = span > 0 ? std::clamp((w - c.weight[segment]) / span, 0.0, 1.0) : 1.0;
  // The length q of the segment's along it, from its table of chords.
  const double* arc = c.arc.data() + segment * (ArcSamples + 1);
  const double s = q * c.length[segment];
  const double* at = std::upper_bound(arc, arc + ArcSamples + 1, s);
  std::size_t j = at == arc ? 0 : static_cast<std::size_t>(at - arc) - 1;
  if (j >= ArcSamples)
    j = ArcSamples - 1;
  const double chord = arc[j + 1] - arc[j];
  const double part = chord > 0 ? std::clamp((s - arc[j]) / chord, 0.0, 1.0) : 0.0;
  u = (static_cast<double>(j) + part) / ArcSamples;
}
inline void curve_pose(const CurvePath& c, double e, double* out) noexcept {
  // The keys themselves at the ends, as they were marked.
  if (c.look == curve_keys && (e <= 0 || e >= 1)) {
    const std::size_t at = e <= 0 ? 0 : static_cast<std::size_t>(c.count - 1) * PoseValues;
    for (unsigned i = 0; i < PoseValues; ++i)
      out[i] = c.keys[at + i];
    return;
  }
  std::size_t segment = 0;
  double u = 0, w = 0, q = 0;
  curve_locate(c, e, segment, u, w, q);
  bezier_point(c.segments[segment], u, out);
  out[pose_pitch] = hermite(c.pitch, c.pitch_slope, c.weight, segment, q);
  out[pose_yaw] = wrap180(hermite(c.yaw, c.yaw_slope, c.weight, segment, q));
  out[pose_roll] = wrap180(hermite(c.roll, c.roll_slope, c.weight, segment, q));
  out[pose_fov] = c.same_fov ? c.keys[pose_fov] : 2 * std::atan(std::exp(hermite(c.zoom, c.zoom_slope, c.weight, segment, q)));
  double toward[3]{};
  if (c.look == curve_target) {
    for (unsigned i = 0; i < 3; ++i)
      toward[i] = c.target[i] - out[i];
  } else if (c.look == curve_tangent) {
    bezier_velocity(c.segments[segment], u, toward);
  } else {
    return;
  }
  look_along(toward, out[pose_yaw], out[pose_pitch]);
}
}  // namespace polaris_cam::motion
