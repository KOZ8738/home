// Polaris Cam: motion control, what the window reads from a take's pictures and poses.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// Pure arithmetic, for the take (motion_take.cpp) and the self-test:
// - a picture's look: its luma in blocks, and the mean of each column (and of
//   each row) over the middle of the picture;
// - how a run of pictures answers a new pose: after how many the picture
//   changes (the simulator's latency) and after how many it stands still
//   again (what DLSS or TAA still gathers from the frames before);
// - a turn's shift in pixels, against what each reading of MSFS's fov
//   (horizontal, vertical, diagonal) predicts;
// - a picture made smaller, each new pixel the mean of the area it covers,
//   in linear light;
// - a camera's pose in the level frame Blender gets: origin the aircraft's
//   reference point when the take starts, Z up (the ellipsoid's normal), Y
//   the aircraft's heading along the ground, X to its right.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>
#include "../shared/motion_link.hpp"

namespace polaris_cam::motion {
// --- a picture's look -------------------------------------------------------------
struct Look {
  // Luma summed over blocks of pixels, 64 samples of each.
  std::vector<std::uint32_t> thumb;
  unsigned thumb_width = 0, thumb_height = 0, samples = 1;
  std::vector<float> band;  // per column, the mean luma of rows [3h/8, 5h/8)
  std::vector<float> side;  // per row, the mean luma of columns [3w/8, 5w/8)
};
inline unsigned luma(const unsigned char* bgra) noexcept {
  return (bgra[0] * 29u + bgra[1] * 150u + bgra[2] * 77u) >> 8;
}
inline void look_at(const unsigned char* bgra, unsigned width, unsigned height, std::size_t stride, Look& out) {
  // About 240 blocks across, every `sub`th pixel of each, each way.
  const unsigned block = std::max(8u, width / 240 / 8 * 8), sub = block / 8;
  out.thumb_width = width / block;
  out.thumb_height = height / block;
  out.samples = 64;
  out.thumb.assign(std::size_t{out.thumb_width} * out.thumb_height, 0);
  for (unsigned ty = 0; ty < out.thumb_height; ++ty) {
    std::uint32_t* sums = out.thumb.data() + std::size_t{ty} * out.thumb_width;
    for (unsigned y = ty * block; y < (ty + 1) * block; y += sub) {
      const unsigned char* row = bgra + std::size_t{y} * stride;
      for (unsigned tx = 0; tx < out.thumb_width; ++tx)
        for (unsigned x = tx * block; x < (tx + 1) * block; x += sub)
          sums[tx] += luma(row + std::size_t{x} * 4);
    }
  }
  out.band.assign(width, 0.f);
  out.side.assign(height, 0.f);
  const unsigned top = height * 3 / 8, bottom = height * 5 / 8, left = width * 3 / 8, right = width * 5 / 8;
  if (bottom <= top || right <= left)
    return;
  std::vector<unsigned> columns(width, 0u);
  unsigned rows = 0;
  for (unsigned y = top; y < bottom; y += sub, ++rows) {
    const unsigned char* row = bgra + std::size_t{y} * stride;
    for (unsigned x = 0; x < width; ++x)
      columns[x] += luma(row + std::size_t{x} * 4);
  }
  for (unsigned x = 0; x < width; ++x)
    out.band[x] = static_cast<float>(columns[x]) / static_cast<float>(rows);
  for (unsigned y = 0; y < height; ++y) {
    const unsigned char* row = bgra + std::size_t{y} * stride;
    unsigned sum = 0, count = 0;
    for (unsigned x = left; x < right; x += sub, ++count)
      sum += luma(row + std::size_t{x} * 4);
    out.side[y] = static_cast<float>(sum) / static_cast<float>(count);
  }
}
// Mean absolute difference of two looks' blocks, in luma steps (0..255).
inline double difference(const Look& a, const Look& b) noexcept {
  if (a.thumb.size() != b.thumb.size() || a.thumb.empty() || a.samples != b.samples)
    return 255;
  std::uint64_t sum = 0;
  for (std::size_t i = 0; i < a.thumb.size(); ++i)
    sum += a.thumb[i] > b.thumb[i] ? a.thumb[i] - b.thumb[i] : b.thumb[i] - a.thumb[i];
  return static_cast<double>(sum) / static_cast<double>(a.thumb.size()) / a.samples;
}
inline double median(std::vector<double> values) noexcept {
  if (values.empty())
    return 0;
  std::nth_element(values.begin(), values.begin() + static_cast<std::ptrdiff_t>(values.size() / 2), values.end());
  return values[values.size() / 2];
}
// Sense of a roll in the picture: right-half luma centre-of-mass row minus the
// left half's, after − before. Positive roll (camera right side down) moves
// the right half down relative to the left → sense > 0 when the sign matches.
inline bool roll_sense(const Look& before, const Look& after, double& sense, double& quality) noexcept {
  sense = 0;
  quality = 0;
  if (before.thumb_width < 4 || before.thumb_height < 2 || before.thumb.size() != after.thumb.size() ||
      before.thumb_width != after.thumb_width || before.thumb_height != after.thumb_height || !before.samples)
    return false;
  const auto com_y = [](const Look& look, unsigned x0, unsigned x1) {
    double mass = 0, y_mass = 0;
    for (unsigned ty = 0; ty < look.thumb_height; ++ty) {
      const std::uint32_t* row = look.thumb.data() + std::size_t{ty} * look.thumb_width;
      for (unsigned tx = x0; tx < x1; ++tx) {
        const double m = row[tx];
        mass += m;
        y_mass += m * ty;
      }
    }
    return mass > 0 ? y_mass / mass : look.thumb_height * 0.5;
  };
  const unsigned mid = before.thumb_width / 2;
  const double d_left = com_y(after, 0, mid) - com_y(before, 0, mid);
  const double d_right = com_y(after, mid, before.thumb_width) - com_y(before, mid, before.thumb_width);
  sense = d_right - d_left;
  quality = std::min(1.0, std::abs(sense) / 2.0);
  return std::abs(sense) >= 0.12;
}

// --- how the pictures answer a new pose ---------------------------------------------
// The pictures that came after a pose was given, in order: each one's
// difference from the picture before the pose was given (from_before) and
// from the picture before itself (from_previous). noise: the difference of
// consecutive pictures while nothing was asked.
struct Response {
  bool changed = false;  // the picture did change
  bool settled = false;  // and stood still again before the pictures ran out
  unsigned first = 0;    // the first picture that shows a change (1: the very next)
  unsigned still = 0;    // the last picture that still differs from the one before it
  double plateau = 0;    // how different the picture is in the end
  double noise = 0;
};
inline Response judge_response(const std::vector<double>& from_before, const std::vector<double>& from_previous, double noise) noexcept {
  Response r;
  r.noise = noise;
  const std::size_t n = std::min(from_before.size(), from_previous.size());
  if (n < 4)
    return r;
  r.plateau = median(std::vector<double>(from_before.end() - static_cast<std::ptrdiff_t>(std::min<std::size_t>(n, 5)), from_before.end()));
  // A change has to stand well clear of what changes between still pictures.
  if (r.plateau < 4 * noise + 1.0)
    return r;
  const double shown = std::max(4 * noise + 0.5, r.plateau / 8), quiet = 2 * noise + 0.05;
  std::size_t first = n;
  for (std::size_t k = 0; k < n && first == n; ++k)
    if (from_before[k] > shown)
      first = k;
  if (first == n)
    return r;
  r.changed = true;
  r.first = static_cast<unsigned>(first + 1);
  // From the end back: the last picture that still differed from the one before it.
  std::size_t last_moving = first;
  for (std::size_t k = n; k-- > first;)
    if (from_previous[k] > quiet) {
      last_moving = k;
      break;
    }
  // Three still pictures at the end at least, or it never settled.
  r.settled = last_moving + 3 < n;
  r.still = static_cast<unsigned>(last_moving + 1);
  return r;
}

// --- a turn's shift ---------------------------------------------------------------
// The part a shift is measured over: the middle quarter, where a turn of a
// few degrees moves everything by nearly the same amount.
inline std::size_t shift_first(std::size_t length) noexcept {
  return length * 3 / 8;
}
inline std::size_t shift_last(std::size_t length) noexcept {
  return length * 5 / 8;
}
// How far the middle of `from` moved to reach `to`, in entries (+ towards the
// higher index): normalised cross-correlation over shift_first to shift_last,
// shifts of up to a quarter of the length, the peak refined by a parabola.
// quality: the peak's correlation (1 the same).
inline bool band_shift(const std::vector<float>& from, const std::vector<float>& to, double& shift, double& quality) {
  shift = quality = 0;
  const std::size_t width = from.size();
  if (width < 64 || to.size() != width)
    return false;
  const long first = static_cast<long>(shift_first(width)), last = static_cast<long>(shift_last(width)),
             reach = static_cast<long>(width / 4);
  const auto ncc = [&](long s) {
    double sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    const double count = static_cast<double>(last - first);
    for (long c = first; c < last; ++c) {
      const double a = from[static_cast<std::size_t>(c)], b = to[static_cast<std::size_t>(c + s)];
      sa += a;
      sb += b;
      saa += a * a;
      sbb += b * b;
      sab += a * b;
    }
    const double va = saa - sa * sa / count, vb = sbb - sb * sb / count;
    return va > 1e-6 && vb > 1e-6 ? (sab - sa * sb / count) / std::sqrt(va * vb) : 0.0;
  };
  std::vector<double> scores(static_cast<std::size_t>(2 * reach + 1));
  long best = 0;
  for (long s = -reach; s <= reach; ++s) {
    scores[static_cast<std::size_t>(s + reach)] = ncc(s);
    if (scores[static_cast<std::size_t>(s + reach)] > scores[static_cast<std::size_t>(best + reach)])
      best = s;
  }
  quality = scores[static_cast<std::size_t>(best + reach)];
  double refined = static_cast<double>(best);
  if (best > -reach && best < reach) {
    const double l = scores[static_cast<std::size_t>(best + reach - 1)], m = quality,
                 r = scores[static_cast<std::size_t>(best + reach + 1)];
    const double bend = l - 2 * m + r;
    if (bend < 0)
      refined += 0.5 * (l - r) / bend;
  }
  shift = refined;
  return quality > 0.5;
}

// --- MSFS's fov -------------------------------------------------------------------
// The view is the game window's client area, width x height square pixels.
enum FovAxis : unsigned { fov_horizontal, fov_vertical, fov_diagonal, fov_axes };
inline const char* fov_axis_name(unsigned axis) noexcept {
  return axis == fov_horizontal ? "horizontal" : axis == fov_vertical ? "vertical" : axis == fov_diagonal ? "diagonal" : "unknown";
}
// tan of half the horizontal angle the view takes in, for each reading of fov.
inline double horizontal_tan(double fov, unsigned axis, double width, double height) noexcept {
  const double t = std::tan(fov / 2);
  switch (axis) {
    case fov_vertical:
      return t * width / height;
    case fov_diagonal:
      return t * width / std::hypot(width, height);
    default:
      return t;
  }
}
// How far what band_shift measures moves from pose `from` to pose `to` (the
// same place, turned), on average: along the columns of the middle row
// (vertical false, + right) or the rows of the middle column (vertical true,
// + down), for a view of width x height whose horizontal half-angle has
// tangent tan_half.
inline double predicted_shift(const double* from, const double* to, double tan_half, double width, double height, bool vertical) noexcept {
  double r0[3], u0[3], f0[3], r1[3], u1[3], f1[3];
  camera_basis(from[pose_pitch], from[pose_yaw], from[pose_roll], r0, u0, f0);
  camera_basis(to[pose_pitch], to[pose_yaw], to[pose_roll], r1, u1, f1);
  const double length = vertical ? height : width;
  if (!(tan_half > 0) || width < 8 || height < 8)
    return 0;
  // Half the view along the measured direction, as a tangent.
  const double half = vertical ? tan_half * height / width : tan_half;
  const auto entries = static_cast<std::size_t>(length);
  double sum = 0;
  std::size_t count = 0;
  for (std::size_t c = shift_first(entries); c < shift_last(entries); ++c) {
    // + right, or + down.
    const double t = (static_cast<double>(c) + 0.5 - length / 2) / (length / 2) * half;
    double ray[3];
    for (unsigned i = 0; i < 3; ++i)
      ray[i] = f0[i] + t * (vertical ? -u0[i] : r0[i]);
    const double* along = vertical ? u1 : r1;
    const double x = (ray[0] * along[0] + ray[1] * along[1] + ray[2] * along[2]) * (vertical ? -1 : 1);
    const double z = ray[0] * f1[0] + ray[1] * f1[1] + ray[2] * f1[2];
    if (z <= 1e-6)
      return 0;
    sum += (x / z / half * (length / 2) + length / 2 - 0.5) - static_cast<double>(c);
    ++count;
  }
  return count ? sum / static_cast<double>(count) : 0;
}
struct FovVerdict {
  bool measured = false;
  unsigned axis = fov_axes;  // the reading whose prediction the shift matches, fov_axes none
  bool reversed = false;     // it matches with the other sign: the turn went the other way
  double shift = 0;          // measured
  double predicted[fov_axes]{};
  double error = 0;  // | |shift| / |predicted| - 1 | of that reading
};
// The reading the measured shift matches within 6 %, the others at least
// three times as far off; none otherwise. Its size alone is compared: the
// sign says which way the camera turned. fov spans the whole view (view_width
// x view_height); the shift was measured in the crop_width x crop_height
// pixels at its middle, at the view's own scale.
inline FovVerdict judge_fov(double shift,
                            const double* from,
                            const double* to,
                            double fov,
                            double view_width,
                            double view_height,
                            double crop_width,
                            double crop_height,
                            bool vertical) noexcept {
  FovVerdict verdict;
  verdict.measured = true;
  verdict.shift = shift;
  double errors[fov_axes];
  unsigned best = 0;
  for (unsigned axis = 0; axis < fov_axes; ++axis) {
    const double tan_half = horizontal_tan(fov, axis, view_width, view_height) * crop_width / view_width;
    verdict.predicted[axis] = predicted_shift(from, to, tan_half, crop_width, crop_height, vertical);
    errors[axis] = std::abs(verdict.predicted[axis]) > 1 ? std::abs(std::abs(shift / verdict.predicted[axis]) - 1) : 1e9;
    if (errors[axis] < errors[best])
      best = axis;
  }
  verdict.error = errors[best];
  bool clear = errors[best] <= 0.06;
  for (unsigned axis = 0; axis < fov_axes; ++axis)
    if (axis != best && errors[axis] < 3 * errors[best])
      clear = false;
  verdict.axis = clear ? best : fov_axes;
  verdict.reversed = clear && shift * verdict.predicted[best] < 0;
  return verdict;
}

// --- a picture made smaller ---------------------------------------------------------
// width x height BGRA rows to out_width x out_height: each new pixel is the
// mean of the area of the old picture it covers (a box, with the parts of
// pixels at its edges), taken in linear light, as a camera's sensor would
// have gathered it. The same size is a copy.
class Resampler {
 public:
  Resampler() {
    for (unsigned i = 0; i < 256; ++i) {
      const double c = i / 255.0;
      to_linear_[i] = static_cast<float>(c <= 0.04045 ? c / 12.92 : std::pow((c + 0.055) / 1.055, 2.4));
    }
    from_linear_.resize(Steps);
    for (unsigned i = 0; i < Steps; ++i) {
      const double l = (i + 0.5) / Steps, c = l <= 0.0031308 ? l * 12.92 : 1.055 * std::pow(l, 1 / 2.4) - 0.055;
      from_linear_[i] = static_cast<std::uint8_t>(std::clamp(std::lround(c * 255.0), 0L, 255L));
    }
  }
  void resize(const unsigned char* bgra,
              unsigned width,
              unsigned height,
              std::size_t stride,
              unsigned out_width,
              unsigned out_height,
              std::vector<unsigned char>& out) {
    out.resize(std::size_t{out_width} * out_height * 4);
    if (width == out_width && height == out_height) {
      for (unsigned y = 0; y < height; ++y)
        std::memcpy(out.data() + std::size_t{y} * width * 4, bgra + std::size_t{y} * stride, std::size_t{width} * 4);
      return;
    }
    plan(width, out_width, columns_);
    plan(height, out_height, rows_);
    row_.assign(std::size_t{out_width} * 3, 0.f);
    sum_.assign(std::size_t{out_width} * 3, 0.f);
    unsigned cached = ~0u;
    for (unsigned oy = 0; oy < out_height; ++oy) {
      std::fill(sum_.begin(), sum_.end(), 0.f);
      const Span& span = rows_[oy];
      for (unsigned sy = span.first; sy <= span.last; ++sy) {
        if (sy != cached) {
          across(bgra + std::size_t{sy} * stride, out_width);
          cached = sy;
        }
        const float weight = sy == span.first ? span.first_weight : sy == span.last ? span.last_weight : span.weight;
        for (std::size_t i = 0; i < sum_.size(); ++i)
          sum_[i] += row_[i] * weight;
      }
      unsigned char* to = out.data() + std::size_t{oy} * out_width * 4;
      for (unsigned ox = 0; ox < out_width; ++ox) {
        for (unsigned c = 0; c < 3; ++c) {
          const float l = sum_[std::size_t{ox} * 3 + c];
          to[ox * 4 + c] = from_linear_[static_cast<unsigned>(std::clamp(l, 0.f, 1.f) * (Steps - 1))];
        }
        to[ox * 4 + 3] = 255;
      }
    }
  }

 private:
  static constexpr unsigned Steps = 16384;
  // The old pixels a new one covers: first..last, the inner ones each with
  // `weight`, the two at the edges with their part of it.
  struct Span {
    unsigned first = 0, last = 0;
    float weight = 0, first_weight = 0, last_weight = 0;
  };
  static void plan(unsigned from, unsigned to, std::vector<Span>& spans) {
    spans.resize(to);
    const double scale = static_cast<double>(from) / to;
    for (unsigned i = 0; i < to; ++i) {
      const double begin = i * scale, end = (i + 1) * scale;
      Span& s = spans[i];
      s.first = std::min(static_cast<unsigned>(begin + 1e-9), from - 1);
      s.last = std::min(static_cast<unsigned>(std::ceil(end - 1e-9)) - 1, from - 1);
      s.last = std::max(s.last, s.first);
      s.weight = static_cast<float>(1 / scale);
      if (s.first == s.last) {
        s.first_weight = s.last_weight = 1;
      } else {
        s.first_weight = static_cast<float>((s.first + 1 - begin) / scale);
        s.last_weight = static_cast<float>((end - s.last) / scale);
      }
    }
  }
  void across(const unsigned char* row, unsigned out_width) {
    for (unsigned ox = 0; ox < out_width; ++ox) {
      const Span& span = columns_[ox];
      float b = 0, g = 0, r = 0;
      for (unsigned sx = span.first; sx <= span.last; ++sx) {
        const float weight = sx == span.first ? span.first_weight : sx == span.last ? span.last_weight : span.weight;
        const unsigned char* p = row + std::size_t{sx} * 4;
        b += to_linear_[p[0]] * weight;
        g += to_linear_[p[1]] * weight;
        r += to_linear_[p[2]] * weight;
      }
      row_[std::size_t{ox} * 3] = b;
      row_[std::size_t{ox} * 3 + 1] = g;
      row_[std::size_t{ox} * 3 + 2] = r;
    }
  }
  float to_linear_[256];
  std::vector<std::uint8_t> from_linear_;
  std::vector<Span> columns_, rows_;
  std::vector<float> row_, sum_;
};

// The part of a width x height client area a take records: the largest area
// in its middle that is exactly aspect_w : aspect_h (16k x 9k pixels), so
// that the .mp4 has the picture's own shape to the pixel.
struct Crop {
  unsigned x = 0, y = 0, width = 0, height = 0;
};
inline Crop centred_crop(unsigned width, unsigned height, unsigned aspect_w, unsigned aspect_h) noexcept {
  Crop crop;
  if (!width || !height || !aspect_w || !aspect_h)
    return crop;
  const unsigned k = std::min(width / aspect_w, height / aspect_h);
  crop.width = aspect_w * k;
  crop.height = aspect_h * k;
  crop.x = (width - crop.width) / 2;
  crop.y = (height - crop.height) / 2;
  return crop;
}
// The .mp4's size for a 16:9 crop and the height asked for: never larger
// than the crop, exactly 16:9, both sides even (32k x 18k).
inline void output_size(const Crop& crop, unsigned asked_height, unsigned& width, unsigned& height) noexcept {
  height = std::min(asked_height, crop.height) / 18 * 18;
  width = height / 9 * 16;
}

// --- the level frame --------------------------------------------------------------
namespace level_detail {
inline double dot(const double* a, const double* b) noexcept {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
constexpr double pi = 3.14159265358979323846, degrees = 180.0 / pi, radians = pi / 180.0;
constexpr double a = 6378137.0, e2 = 6.6943799901413165e-3;
}  // namespace level_detail
// Earth-centred metres of a latitude, longitude (degrees) and height (metres).
inline void earth_centred(double latitude, double longitude, double height, double* out) noexcept {
  using namespace level_detail;
  const double lat = latitude * radians, lon = longitude * radians;
  const double s = std::sin(lat), c = std::cos(lat), n = a / std::sqrt(1 - e2 * s * s);
  out[0] = (n + height) * c * std::cos(lon);
  out[1] = (n + height) * c * std::sin(lon);
  out[2] = (n * (1 - e2) + height) * s;
}
// A body's place and axes, earth-centred, from the angles SimConnect gives
// (degrees; pitch + nose down, bank + left side down, heading true), as
// Taxi Cam's body_pose_math.hpp has them for the aircraft.
struct Body {
  double origin[3]{}, right[3]{}, up[3]{}, forward[3]{};
};
inline Body body_of(double latitude, double longitude, double altitude, double pitch, double bank, double heading) noexcept {
  using namespace level_detail;
  Body out;
  earth_centred(latitude, longitude, altitude, out.origin);
  const double lat = latitude * radians, lon = longitude * radians, h = heading * radians, p = pitch * radians, b = bank * radians;
  const double east[3]{-std::sin(lon), std::cos(lon), 0};
  const double north[3]{-std::sin(lat) * std::cos(lon), -std::sin(lat) * std::sin(lon), std::cos(lat)};
  const double vertical[3]{std::cos(lat) * std::cos(lon), std::cos(lat) * std::sin(lon), std::sin(lat)};
  for (unsigned i = 0; i < 3; ++i) {
    const double f = north[i] * std::cos(h) + east[i] * std::sin(h);
    const double r = east[i] * std::cos(h) - north[i] * std::sin(h);
    const double u = vertical[i] * std::cos(p) + f * std::sin(p);
    out.forward[i] = f * std::cos(p) - vertical[i] * std::sin(p);
    out.right[i] = r * std::cos(b) + u * std::sin(b);
    out.up[i] = u * std::cos(b) - r * std::sin(b);
  }
  return out;
}
inline Body body_of(const Aircraft& aircraft) noexcept {
  return body_of(aircraft.latitude, aircraft.longitude, aircraft.altitude, aircraft.pitch, aircraft.bank, aircraft.heading);
}
inline bool plausible(const Aircraft& p) noexcept {
  const double values[]{p.latitude, p.longitude, p.altitude, p.pitch, p.bank, p.heading};
  for (double x : values)
    if (!std::isfinite(x))
      return false;
  return std::abs(p.latitude) <= 90 && std::abs(p.longitude) <= 180 && p.altitude >= -1000 && p.altitude <= 100000 &&
         std::abs(p.pitch) <= 180 && std::abs(p.bank) <= 180 && std::abs(p.heading) <= 720 &&
         (p.latitude != 0 || p.longitude != 0 || p.altitude != 0);
}
struct Level {
  double origin[3]{};  // earth-centred metres
  double x[3]{}, y[3]{}, z[3]{};
  double latitude = 0, longitude = 0, height = 0;                      // degrees, metres
  double aircraft_heading = 0, aircraft_pitch = 0, aircraft_bank = 0;  // degrees: true, nose up +, right side down +
};
// The level frame of an aircraft standing there.
inline Level level_frame(const Aircraft& aircraft) noexcept {
  using namespace level_detail;
  const Body body = body_of(aircraft);
  const double lat = aircraft.latitude * radians, lon = aircraft.longitude * radians, h = aircraft.heading * radians;
  const double east[3]{-std::sin(lon), std::cos(lon), 0};
  const double north[3]{-std::sin(lat) * std::cos(lon), -std::sin(lat) * std::sin(lon), std::cos(lat)};
  const double vertical[3]{std::cos(lat) * std::cos(lon), std::cos(lat) * std::sin(lon), std::sin(lat)};
  Level level;
  for (unsigned i = 0; i < 3; ++i) {
    level.origin[i] = body.origin[i];
    level.y[i] = north[i] * std::cos(h) + east[i] * std::sin(h);
    level.x[i] = east[i] * std::cos(h) - north[i] * std::sin(h);
    level.z[i] = vertical[i];
  }
  level.latitude = aircraft.latitude;
  level.longitude = aircraft.longitude;
  level.height = aircraft.altitude;
  level.aircraft_heading = std::fmod(std::fmod(aircraft.heading, 360.0) + 360.0, 360.0);
  level.aircraft_pitch = -aircraft.pitch;
  level.aircraft_bank = -aircraft.bank;
  return level;
}
struct LevelCamera {
  double position[3]{};                     // metres: X right, Y forward, Z up
  double heading = 0, pitch = 0, bank = 0;  // degrees: right of Y +, up +, clockwise as seen from behind +
};
namespace level_detail {
// A camera's place and axes (earth-centred) in the level frame.
inline void into_level(const Level& level, const double* place, const double* up, const double* forward, LevelCamera& out) noexcept {
  const double* axes[3]{level.x, level.y, level.z};
  const double offset[3]{place[0] - level.origin[0], place[1] - level.origin[1], place[2] - level.origin[2]};
  double u[3], f[3];
  for (unsigned i = 0; i < 3; ++i) {
    out.position[i] = dot(offset, axes[i]);
    u[i] = dot(up, axes[i]);
    f[i] = dot(forward, axes[i]);
  }
  const double heading = std::atan2(f[0], f[1]), pitch = std::asin(std::clamp(f[2], -1.0, 1.0));
  const double sh = std::sin(heading), ch = std::cos(heading), sp = std::sin(pitch), cp = std::cos(pitch);
  const double up0[3]{-sh * sp, -ch * sp, cp}, right0[3]{ch, -sh, 0};
  out.heading = heading * degrees;
  out.pitch = pitch * degrees;
  out.bank = std::atan2(dot(u, right0), dot(u, up0)) * degrees;
}
}  // namespace level_detail
// A pose on an aircraft (its body then) in the level frame.
inline LevelCamera level_camera(const Level& level, const Body& body, const double* pose) noexcept {
  double cr[3], cu[3], cf[3];
  camera_basis(pose[pose_pitch], pose[pose_yaw], pose[pose_roll], cr, cu, cf);
  double place[3], up[3], forward[3];
  for (unsigned i = 0; i < 3; ++i) {
    place[i] = body.origin[i] + body.right[i] * pose[pose_right] + body.up[i] * pose[pose_up] + body.forward[i] * pose[pose_forward];
    up[i] = body.right[i] * cu[0] + body.up[i] * cu[1] + body.forward[i] * cu[2];
    forward[i] = body.right[i] * cf[0] + body.up[i] * cf[1] + body.forward[i] * cf[2];
  }
  LevelCamera camera;
  level_detail::into_level(level, place, up, forward, camera);
  return camera;
}
// The simulator's camera as read back in the world's referential (latitude,
// longitude, altitude; Pbh as an aircraft's attitude, its true heading in
// field heading_field, 1 or 2, and its bank in the other) in the level frame.
inline bool level_readback(const Level& level, const CameraData& readback, unsigned heading_field, LevelCamera& out) noexcept {
  const double values[]{readback.position[0], readback.position[1], readback.position[2],
                        readback.pbh[0],      readback.pbh[1],      readback.pbh[2]};
  for (double v : values)
    if (!std::isfinite(v))
      return false;
  if (readback.position_referential != ReferentialWorld || std::abs(readback.position[0]) > 90 || std::abs(readback.position[1]) > 180 ||
      std::abs(readback.position[2]) > 100000)
    return false;
  const unsigned heading = heading_field == 1 ? 1 : 2;
  const Body body = body_of(readback.position[0], readback.position[1], readback.position[2], readback.pbh[0], readback.pbh[3 - heading],
                            readback.pbh[heading]);
  level_detail::into_level(level, body.origin, body.up, body.forward, out);
  return true;
}
// How far an aircraft is from where the level frame was made: metres, and
// the most one of its angles changed (degrees).
inline void aircraft_moved(const Level& level, const Aircraft& first, const Aircraft& now, double& metres, double& degrees) noexcept {
  const Body body = body_of(now);
  double d[3];
  for (unsigned i = 0; i < 3; ++i)
    d[i] = body.origin[i] - level.origin[i];
  metres = std::sqrt(level_detail::dot(d, d));
  degrees = std::max({std::abs(wrap180(now.heading - first.heading)), std::abs(now.pitch - first.pitch), std::abs(now.bank - first.bank)});
}
}  // namespace polaris_cam::motion
