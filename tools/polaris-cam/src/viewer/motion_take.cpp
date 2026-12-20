// Polaris Cam: motion control, one take of the feasibility test (motion_take.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include "motion_take.hpp"
#include <d3d11.h>
#include <timeapi.h>
#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <map>
#include <vector>
#include "camera_addons.hpp"
#include "h264_encoder.hpp"
#include "motion_analysis.hpp"
#include "motion_batch.hpp"
#include "motion_words.hpp"
#include "mp4_muxer.hpp"
#include "window_capture.hpp"

namespace polaris_cam::motion {
namespace {
std::string format(const char* pattern, ...) {
  char text[1536];
  va_list arguments;
  va_start(arguments, pattern);
  std::vsnprintf(text, sizeof(text), pattern, arguments);
  va_end(arguments);
  return text;
}
std::wstring wformat(const wchar_t* pattern, ...) {
  wchar_t text[1536];
  va_list arguments;
  va_start(arguments, pattern);
  std::vswprintf(text, 1536, pattern, arguments);
  va_end(arguments);
  return text;
}
std::string narrow(const std::wstring& text) {
  std::string out;
  for (wchar_t c : text)
    out += c < 128 ? static_cast<char>(c) : '?';
  return out;
}
std::wstring widen(const std::string& text) {
  return std::wstring(text.begin(), text.end());
}
std::string utf8(const std::wstring& text) {
  if (text.empty())
    return {};
  const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  std::string out(static_cast<std::size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size, nullptr, nullptr);
  return out;
}
std::string escape(const std::string& text) {
  std::string out;
  for (const char c : text) {
    if (c == '"' || c == '\\')
      out += '\\';
    if (static_cast<unsigned char>(c) < 0x20)
      out += format("\\u%04x", static_cast<unsigned>(c));
    else
      out += c;
  }
  return out;
}
// A number for the .json: null when there is none.
std::string number(double value, int digits) {
  return std::isfinite(value) ? format("%.*f", digits, value) : std::string("null");
}
const char* truth(bool value) {
  return value ? "true" : "false";
}
// The take stops here, with this to say, and why as a stable word (motion_failure.hpp).
struct Stop {
  std::wstring why;
  FailureKind kind = FailureKind::unknown;
};
// The most pictures a new pose is watched for.
constexpr unsigned MostWatched = 120;
// And when the picture is not expected to change (the same pose given again).
constexpr unsigned QuietWatched = 45;
}  // namespace

// What one turn (or step) of the camera and its way back showed.
struct Slate {
  const char* name = "";
  bool planned = false, done = false;
  double amount = 0;
  Response there, back;
  double there_ms = 0, back_ms = 0;  // from the pose given to the first changed picture
  // The picture's shift between rest and the slate, there and back averaged
  // (+ right, or + down for the pitch).
  bool shift_ok = false;
  double shift = 0, quality = 0;
  FovVerdict fov;
};

struct Row {
  std::uint32_t index = 0, phase = 0, step = 0, retries = 0;  // grab retries of this picture
  double pose[PoseValues]{};
  unsigned waited = 0;           // pictures since the pose was given, this one with them
  std::uint64_t sim_frames = 0;  // the simulator's frames since then (0: not counted)
  double still = -1;             // this picture's difference from the one before it
  std::int64_t set_us = 0, picture_us = 0;
  bool confirmed = false;  // the simulator's camera, read back, had the pose
  // A fixed take's picture after the first, taken with the camera held where
  // it was given (MotionTake::Work::hold): `waited` then counts the pictures
  // since the one before, and `still` is the scene's own change between them.
  bool held = false;
  bool aircraft_ok = false, world_ok = false;
  Aircraft aircraft{};
  CameraData world{};
};

struct MotionTake::Work {
  MotionTake& take;
  Block* block;
  const TakeSettings& settings;
  Path path;  // the take's; its ends named again when they were read from the simulator (repath)

  WindowCapture capture;
  ID3D11Texture2D* staging = nullptr;
  HWND window = nullptr;
  unsigned view_width = 0, view_height = 0;  // the game window's client area
  Crop crop;                                 // the part recorded, in it
  unsigned out_width = 0, out_height = 0;    // the .mp4's
  Resampler resampler;
  remote::H264Encoder encoder;
  bool border_removed = false, cursor_removed = false, every_picture = false;

  std::uint32_t session = 0, step = 0;
  bool looking = false;  // the session asked for only reads the camera
  bool holding = false;  // the simulator gave its camera: losing it ends the take
  double pose[PoseValues]{};
  Convention convention;
  CameraData sent{};
  std::uint64_t sent_ms = 0, beat_ms = 0, picture_ms = 0, window_checked_ms = 0;
  struct Given {
    bool acked = false, confirmed = false;
    std::int64_t set_us = 0, confirm_us = 0;
    std::uint64_t set_frames = 0;
  } given;
  unsigned confirm_retries = 0;  // extra sends while waiting for a read-back
  unsigned grab_retries = 0;     // extra grabs when the picture is not still
  Status status{};
  bool confirm = false;  // the read-back camera is waited for
  std::wstring stage = L"open";
  std::uint32_t record_n = 0, record_total = 0;
  AddonWatch addons;  // every scan of this take (camera_addons.hpp)
  CameraData last_read{};
  std::uint32_t last_read_step = 0;
  // Set only after the file is on disk. stem is take-<date>-<time>, not a path.
  std::wstring written_stem, written_json, failed_path;

  Look rest;  // the picture while nothing is asked
  double noise = 0, noise_most = 0;
  unsigned settle = 0;

  // What was found before recording.
  Response arrival;
  Slate slates[4];  // yaw, pitch, a step to the right, roll
  bool yaw_field_tried = false, yaw_field_changed = false, yaw_reversed = false, pitch_reversed = false, x_reversed = false,
       roll_reversed = false;
  bool yaw_verified = false, pitch_verified = false, x_verified = false, roll_verified = false;
  const char* x_by = "none";
  double x_step = 0;  // metres to the right the simulator said the camera went for 1 m asked
  unsigned fov_axis = fov_axes;
  unsigned heading_field = 0;  // which Pbh field of the world's read-back is the heading; 0 unknown
  bool confirm_tried = false;
  CameraData confirm_given{}, confirm_read{};
  unsigned latency_least = 0, latency_most = 0, still_most = 0;
  bool response_measured = false, response_settled = false;
  double latency_ms = 0;
  double captured_fps = 0, simulator_fps = 0, event_fps = 0;
  bool frames_counted = false;
  std::uint32_t acquired = NoValue, game_controlled = 0, status_packets = 0;

  // A path between two of the user's own views (settings.marks): where the
  // view stood just before the take, and what it showed.
  enum ViewBefore : unsigned { view_unknown, view_elsewhere, view_at_start, view_at_end };
  unsigned view_before = view_unknown;
  bool user_view_ok = false;
  Look user_view, first_look, last_look;
  CameraData view_read{};

  std::vector<Row> rows;
  // A fixed take (path_fixed): the pictures after the first, held. `held_from`
  // is the picture the pace counts from (the first, or one taken again after
  // the camera was moved) and when it was composed; `held_last` the picture
  // before, its look and the read-backs counted when it was taken.
  struct Held {
    std::uint32_t from_n = 0;
    std::int64_t from_us = 0, last_us = 0;
    std::uint64_t reads = 0;
    Look last;
    unsigned again = 0;  // pictures taken again (sent and settled) after the camera was found moved
  } held;
  struct Encoded {
    std::vector<unsigned char> data;
    bool key = false;
    std::size_t row = 0;
  };
  std::vector<Encoded> encoded;
  std::map<std::uint64_t, std::size_t> by_time;
  std::wstring encoder_name, encoder_error;
  std::uint64_t encode_failures = 0;

  Work(MotionTake& owner) : take(owner), block(owner.block_), settings(owner.settings_), path(owner.path_) {}
  ~Work() {
    if (staging)
      staging->Release();
  }

  // --- the bridge ------------------------------------------------------------------
  void write(bool live) {
    write_request(*block, [&](Request& request) {
      request.session = live ? session : 0;
      request.step = live ? step : 0;
      request.look = live && looking ? 1 : 0;
      request.reserved = 0;
      request.convention = convention;
      std::memcpy(request.pose, pose, sizeof(pose));
      request.heartbeat_ms = live ? GetTickCount64() : 0;
    });
    beat_ms = GetTickCount64();
  }
  void nap() const { Sleep(1); }
  CameraAddonHit rescan_addons() {
    const CameraAddonHit hit = scan_camera_addons(settings.simulator_settings_path);
    addons.take(hit);
    return hit;
  }
  // Who may have taken the camera. Said first. Rescans every time it is asked.
  std::wstring addon_first() {
    const CameraAddonHit hit = rescan_addons();
    if (!hit.found() && settings.camera_addons.empty())
      return {};
    // settings.camera_addons is only ever what found() said before the take.
    if (!hit.found()) {
      addons.found = true;
      addons.summary = settings.camera_addons;
    }
    const std::wstring who = hit.found() ? hit.summary() : settings.camera_addons;
    return L"偵測到 " + who + L"。\n" + ChasePlaneHelp + L"\n\n";
  }
  void refuse_if_addons() {
    const CameraAddonHit hit = rescan_addons();
    if (hit.found())
      throw Stop{L"偵測到 " + hit.summary() + L"。\n\n" + ChasePlaneHelp, FailureKind::addon_blocked};
  }
  // The camera was lost or moved by something else: addon_blocked when
  // ChasePlane is found now (addon_first says it first), else `otherwise`.
  Stop lost(FailureKind otherwise, const std::wstring& words) {
    const std::wstring first = addon_first();
    return Stop{first + words, first.empty() ? otherwise : FailureKind::addon_blocked};
  }
  // The window could not be recorded from. While capturing: window_minimized
  // when it is minimised, cloaked, 0 in size or gone. Before a window was
  // found: window_minimized when the process's window is hidden so. Else
  // `otherwise` (the pictures, the capture). Read only (window_capture.hpp).
  FailureKind window_kind(FailureKind otherwise) const {
    if (!window)
      return game_window_state(settings.process).hidden() ? FailureKind::window_minimized : otherwise;
    const GameWindowState state = window_state(window);
    return !state.found || state.hidden() ? FailureKind::window_minimized : otherwise;
  }
  // A file or a folder that could not be written: disk_low when the output
  // disk is below the minimum, else `otherwise`.
  FailureKind disk_or(FailureKind otherwise) const {
    std::uint64_t free = 0;
    return batch::free_disk_bytes(settings.folder, free) && batch::disk_low(free) ? FailureKind::disk_low : otherwise;
  }
  // The path again with the convention as it is known now: a line's ends, an
  // orbit's start and target, when they were read from the simulator's own
  // camera, are what those cameras are called now. The cameras given stay the
  // ones read (motion_link.hpp, pose_of; motion_plan.hpp, build_path).
  void repath() {
    std::wstring why;
    if (!build_path(settings, convention, path, why))
      throw Stop{why, FailureKind::bad_job};
  }
  // The path's first pose, after the convention changed.
  void restart(double* start) {
    repath();
    std::uint32_t phase = 0;
    pose_at(path, 0, start, phase);
  }
  static bool near_camera(const CameraData& a, const CameraData& b) noexcept {
    for (unsigned i = 0; i < 3; ++i)
      if (!(std::abs(a.position[i] - b.position[i]) <= 0.01) || !(std::abs(wrap180(double{a.pbh[i]} - double{b.pbh[i]})) <= 0.05))
        return false;
    return std::abs(a.fov - b.fov) <= 5e-4;
  }
  // Before the camera is taken, for a path between two of the user's views:
  // where the view is now, and what it shows. When it still stands on one of
  // the ends (the end, when the take is started right after the end was
  // marked), that picture is what the end looked like to the user, to hold
  // the take's own picture of it against.
  void look_first() {
    take.say(L"運動控制：看 MSFS 現在的鏡頭");
    session = (static_cast<std::uint32_t>(GetTickCount64()) & 0x7fffffffu) | 1u;
    step = 0;
    looking = true;
    write(true);
    picture_ms = GetTickCount64();
    const auto began = GetTickCount64();
    bool read = false;
    while (GetTickCount64() - began < 1500) {
      follow();
      CapturedPicture p;
      if (picture(p)) {
        see(p, user_view, nullptr);
        user_view_ok = true;
        // A picture taken after the camera was read: both are of one moment.
        if (read)
          break;
      } else {
        nap();
      }
      if (!read && status.session == session && status.state == bridge_open && status.on_aircraft.count >= 2) {
        read = true;
        view_read = status.on_aircraft.data;
        const CameraData* first = start_mark(settings);
        const CameraData* last = end_mark(settings);
        view_before = last && near_camera(view_read, *last)     ? view_at_end
                      : first && near_camera(view_read, *first) ? view_at_start
                                                                : view_elsewhere;
      }
    }
    looking = false;
  }
  // A pose for the simulator's camera.
  void send(const double* next) {
    std::copy(next, next + PoseValues, pose);
    ++step;
    sent = camera_data(pose, convention);
    given = {};
    confirm_retries = 0;
    write(true);
    sent_ms = GetTickCount64();
  }
  // One look at the bridge: the heartbeat, and what became of the pose sent.
  void follow() {
    if (take.cancel_.load())
      throw Stop{L"停下來了，沒有寫檔。", FailureKind::cancelled};
    if (!session)
      return;
    const auto now = GetTickCount64();
    if (now - beat_ms >= 100)
      write(true);
    if (!fresh_heartbeat(block->bridge_heartbeat_ms, now, 4000))
      throw Stop{L"MSFS 裡的 Polaris Cam 不見了（MSFS 關了？）。", FailureKind::bridge_gone};
    Status s;
    if (!read_status(*block, s) || s.session != session)
      return;
    status = s;
    if (s.on_aircraft.count) {
      last_read = s.on_aircraft.data;
      last_read_step = s.on_aircraft.step;
    }
    if (s.state == bridge_failed)
      throw Stop{bridge_failure_words(widen(s.error)), bridge_failure_kind(s.error)};
    // The camera was ours and is not any more: the pictures from here on are
    // somebody else's view, so the take ends here and says who took it.
    if (holding && s.status_packets) {
      if (s.game_controlled)
        throw Stop{L"錄到一半，MSFS 自己把鏡頭拿回去了（選單、暫停、過場動畫，或切換了視角）。這一段沒有寫檔；回到飛行畫面後重錄。",
                   FailureKind::game_controlled};
      if (s.acquired == camera_acquired_by_other)
        throw Stop{addon_first() + L"錄到一半，鏡頭被另一個外掛拿走了。這一段沒有寫檔。", FailureKind::addon_blocked};
      if (s.acquired == camera_user_disabled)
        throw Stop{L"錄到一半，MSFS 把外掛鏡頭關掉了（鏡頭面板裡的 add-on camera 被關掉）。這一段沒有寫檔。", FailureKind::game_controlled};
      if (s.acquired != camera_acquired)
        throw lost(FailureKind::game_controlled, wformat(L"錄到一半，MSFS 把鏡頭收回去了（狀態 %u）。這一段沒有寫檔。", s.acquired));
    }
    if (!step)
      return;
    if (!given.acked && s.applied_step == step) {
      if (FAILED(s.applied_result))
        throw Stop{wformat(L"SimConnect_CameraSet 失敗（0x%08lX）。", static_cast<unsigned long>(s.applied_result)), FailureKind::unknown};
      given.acked = true;
      given.set_us = s.applied_qpc_us;
      given.set_frames = s.applied_frames;
    }
    if (given.acked && !given.confirmed && s.on_aircraft.step == step &&
        same_camera(sent, s.on_aircraft.data, convention, settings.confirm_match)) {
      given.confirmed = true;
      given.confirm_us = s.on_aircraft.qpc_us;
    }
    if (!given.acked && now - sent_ms > 3000)
      throw Stop{L"MSFS 裡的 Polaris Cam 沒有回應（3 秒）。", FailureKind::bridge_gone};
    // The simulator did not take the pose: it is given again, a few times.
    const std::int64_t wait_us = static_cast<std::int64_t>(settings.confirm_wait_ms) * 1000;
    if (given.acked && confirm && !given.confirmed && qpc_us() - given.set_us > wait_us) {
      if (confirm_retries + 1 >= settings.confirm_tries)
        throw lost(FailureKind::game_controlled,
                   wformat(L"MSFS 的鏡頭沒有到指定的位置（送了 %u 次）：有別的東西在動鏡頭。MSFS 是不是在選單、暫停，或鏡頭被別的外掛拿走了？",
                           settings.confirm_tries));
      const unsigned again = confirm_retries + 1;
      double same[PoseValues];
      std::copy(pose, pose + PoseValues, same);
      send(same);
      confirm_retries = again;
    }
  }
  // The next picture of the game window, when one waits.
  bool picture(CapturedPicture& out) {
    const auto now = GetTickCount64();
    if (capture.next(out)) {
      picture_ms = now;
      return true;
    }
    // No picture for a while: is the window still there to record? Read only,
    // a few times a second, so a minimised or hidden window ends the take at
    // once instead of after 5 s of the camera held.
    if (window && now - picture_ms > 300 && now - window_checked_ms >= 250) {
      window_checked_ms = now;
      const GameWindowState state = window_state(window);
      if (!state.found || state.hidden())
        throw Stop{(state.found ? game_window_words(state) : std::wstring(L"MSFS 的視窗不見了。")) + L"錄影停下，鏡頭還給 MSFS，這一段沒有寫檔。",
                   FailureKind::window_minimized};
    }
    if (now - picture_ms > 5000)
      throw Stop{IsIconic(window) ? L"MSFS 的視窗被最小化了，沒有畫面可以擷取。"
                                  : L"MSFS 的視窗 5 秒沒有新畫面（MSFS 停住了，或視窗不見了）。",
                 window_kind(FailureKind::no_frames)};
    return false;
  }

  // The next picture, when one waits and it was composed after the pose now
  // given was given. Pictures are taken as they come, wanted or not: Windows
  // keeps the old ones and drops the new while nobody takes them.
  bool after(CapturedPicture& out) {
    if (!picture(out))
      return false;
    if (!given.acked)
      follow();
    return given.acked && out.time_us > given.set_us;
  }

  // --- a picture's pixels ----------------------------------------------------------
  // The recorded part of a picture: its look, and (when asked) the .mp4's pixels.
  // The WGC frame is released as soon as the GPU copy is queued so the pool
  // can take new presents while Map / encode run.
  void see(CapturedPicture& p, Look& look, std::vector<unsigned char>* pixels) {
    D3D11_BOX box{};
    if (!capture.client(p.width, p.height, box))
      throw Stop{L"MSFS 的視窗不見了、被最小化了，或被系統隱藏（cloak）了。", window_kind(FailureKind::no_frames)};
    if (box.right - box.left != view_width || box.bottom - box.top != view_height)
      throw Stop{L"MSFS 的視窗大小在錄影中變了（或標題列／邊框和擷取對不上），這份沒有寫檔。請固定視窗大小後重錄。", FailureKind::no_frames};
    box.left += crop.x;
    box.top += crop.y;
    box.right = box.left + crop.width;
    box.bottom = box.top + crop.height;
    capture.context()->CopySubresourceRegion(staging, 0, 0, 0, 0, p.texture, 0, &box);
    capture.release();
    p.texture = nullptr;
    D3D11_MAPPED_SUBRESOURCE mapped{};
    const HRESULT hr = capture.context()->Map(staging, 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr))
      throw Stop{wformat(L"畫面讀不回來（0x%08lX）。顯示記憶體不夠或裝置重設了？", static_cast<unsigned long>(hr)), FailureKind::no_frames};
    const auto* data = static_cast<const unsigned char*>(mapped.pData);
    look_at(data, crop.width, crop.height, mapped.RowPitch, look);
    if (pixels)
      resampler.resize(data, crop.width, crop.height, mapped.RowPitch, out_width, out_height, *pixels);
    capture.context()->Unmap(staging, 0);
  }
  // Pictures while nothing is asked: what changes between them by itself.
  void stand(unsigned count) {
    std::vector<double> steps;
    Look previous;
    bool have = false;
    while (steps.size() < count) {
      follow();
      CapturedPicture p;
      if (!picture(p)) {
        nap();
        continue;
      }
      Look look;
      see(p, look, nullptr);
      if (have)
        steps.push_back(difference(look, previous));
      previous = std::move(look);
      have = true;
    }
    noise = median(steps);
    noise_most = *std::max_element(steps.begin(), steps.end());
    rest = std::move(previous);
  }
  // A pose given, and the pictures after it watched until they stand still.
  struct Watched {
    Response response;
    double first_ms = 0;
    Look last;
  };
  Watched watch(const double* next, unsigned most) {
    const Look before = rest;
    send(next);
    Watched w;
    std::vector<double> from_before, from_previous;
    std::vector<std::int64_t> times;
    Look previous = before;
    std::uint32_t at = step;
    while (from_before.size() < most) {
      follow();
      if (step != at) {  // given again
        at = step;
        from_before.clear();
        from_previous.clear();
        times.clear();
        previous = before;
      }
      CapturedPicture p;
      if (!after(p)) {
        nap();
        continue;
      }
      Look look;
      see(p, look, nullptr);
      from_before.push_back(difference(look, before));
      from_previous.push_back(difference(look, previous));
      times.push_back(p.time_us - given.set_us);
      previous = std::move(look);
      const Response r = judge_response(from_before, from_previous, noise);
      if (r.changed && from_before.size() >= r.still + 12 && (!confirm || given.confirmed))
        break;
    }
    w.response = judge_response(from_before, from_previous, noise);
    if (w.response.changed)
      w.first_ms = times[w.response.first - 1] / 1000.0;
    w.last = previous;
    rest = std::move(previous);
    return w;
  }
  // The camera turned (or moved) by `amount` of pose value `which` and back.
  void slate(Slate& s, const double* start, unsigned which, double amount, bool vertical) {
    s.planned = true;
    s.amount = amount;
    double turned[PoseValues];
    std::copy(start, start + PoseValues, turned);
    turned[which] += amount;
    if (which == pose_yaw)
      turned[which] = wrap180(turned[which]);
    if (!valid_pose(turned)) {
      turned[which] = start[which] - amount;
      s.amount = -amount;
      if (which == pose_yaw)
        turned[which] = wrap180(turned[which]);
    }
    const Look before = rest;
    const Watched there = watch(turned, MostWatched);
    const Look shown = there.last;
    const Watched back = watch(start, MostWatched);
    s.there = there.response;
    s.back = back.response;
    s.there_ms = there.first_ms;
    s.back_ms = back.first_ms;
    s.done = true;
    if (!s.there.changed)
      return;
    double one = 0, one_quality = 0, two = 0, two_quality = 0;
    const bool a = band_shift(vertical ? before.side : before.band, vertical ? shown.side : shown.band, one, one_quality);
    const bool b = band_shift(vertical ? back.last.side : back.last.band, vertical ? shown.side : shown.band, two, two_quality);
    if (a || b) {
      s.shift_ok = true;
      s.shift = a && b ? (one + two) / 2 : a ? one : two;
      s.quality = a && b ? std::min(one_quality, two_quality) : a ? one_quality : two_quality;
      if (which != pose_right) {
        double from[PoseValues], to[PoseValues];
        std::copy(start, start + PoseValues, from);
        std::copy(turned, turned + PoseValues, to);
        s.fov = judge_fov(s.shift, from, to, start[pose_fov], view_width, view_height, crop.width, crop.height, vertical);
      }
    }
  }

  // --- the take ----------------------------------------------------------------------
  void open() {
    take.say(L"運動控制：找 MSFS 的視窗");
    stage = L"open";
    refuse_if_addons();
    window = main_window_of(settings.process);
    if (!window) {
      // main_window_of is null for a minimised or hidden game window: say which.
      const GameWindowState state = game_window_state(settings.process);
      throw Stop{state.hidden() ? game_window_words(state) + L"還原 MSFS 的視窗後再錄。" : std::wstring(L"找不到 MSFS 的視窗。"),
                 state.hidden() ? FailureKind::window_minimized : FailureKind::no_frames};
    }
    std::wstring why;
    if (!capture.open(window, settings.has_adapter, settings.adapter, why))
      throw Stop{why, window_kind(FailureKind::no_frames)};
    picture_ms = GetTickCount64();
    border_removed = capture.border_removed();
    cursor_removed = capture.cursor_removed();
    every_picture = capture.every_picture();
    // The first picture says how large the window is.
    CapturedPicture first;
    for (;;) {
      follow();
      if (picture(first))
        break;
      nap();
    }
    D3D11_BOX box{};
    if (!capture.client(first.width, first.height, box))
      throw Stop{L"MSFS 的視窗不見了或被最小化了。", window_kind(FailureKind::no_frames)};
    view_width = box.right - box.left;
    view_height = box.bottom - box.top;
    crop = centred_crop(view_width, view_height, 16, 9);
    if (crop.height < 360)
      throw Stop{wformat(L"MSFS 的視窗太小（%u×%u），至少要能放進 640×360。", view_width, view_height), FailureKind::unknown};
    output_size(crop, settings.height, out_width, out_height);
    D3D11_TEXTURE2D_DESC description{};
    description.Width = crop.width;
    description.Height = crop.height;
    description.MipLevels = description.ArraySize = 1;
    description.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    description.SampleDesc.Count = 1;
    description.Usage = D3D11_USAGE_STAGING;
    description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    D3D11_TEXTURE2D_DESC source{};
    first.texture->GetDesc(&source);
    description.Format = source.Format;
    if (FAILED(capture.device()->CreateTexture2D(&description, nullptr, &staging)))
      throw Stop{L"擷取用的貼圖建不起來（顯示記憶體不夠？）。", FailureKind::no_frames};
    capture.release();
    // The encoder before the camera is asked for: opening it takes its time,
    // and the bridge lets the camera go when the window is silent for long.
    remote::EncoderSettings es;
    es.in_width = es.out_width = out_width;
    es.in_height = es.out_height = out_height;
    es.fps = settings.fps;
    // About 40 Mbit/s at 1920 x 1080, by area.
    es.bitrate = static_cast<unsigned>(std::clamp(40e6 * out_width * out_height / (1920.0 * 1080.0), 8e6, 120e6));
    es.gop = settings.fps;
    es.has_adapter = settings.has_adapter;
    es.adapter = settings.adapter;
    if (!encoder.open(es))
      throw Stop{L"H.264 編碼器開不起來：" + encoder.last_error(), FailureKind::encoder};
    encoder_name = encoder.description();
    if (start_mark(settings) || end_mark(settings))
      look_first();
    // The bridge and the simulator's camera.
    take.say(L"運動控制：向 MSFS 要主畫面鏡頭");
    session = ((session ? session + 2 : static_cast<std::uint32_t>(GetTickCount64())) & 0x7fffffffu) | 1u;
    step = 0;
    write(true);
    picture_ms = GetTickCount64();
    const auto began = GetTickCount64();
    for (;;) {
      follow();
      CapturedPicture p;
      picture(p);
      const auto waited = GetTickCount64() - began;
      const bool ours = status.session == session && status.state == bridge_open;
      if (ours && status.status_packets && status.acquired == camera_acquired && !status.game_controlled)
        break;
      // (Not at once: the status may be one from before the camera was asked for.)
      if (ours && status.acquired == camera_user_disabled && waited > 3000)
        throw Stop{L"MSFS 把外掛鏡頭關掉了：在 MSFS 的鏡頭面板（Camera）裡把 add-on camera 打開，再試一次。", FailureKind::game_controlled};
      // No status at all from this simulator: go on, the pictures will tell.
      if (ours && !status.status_packets && waited > 3000)
        break;
      if (waited > 15000) {
        if (status.session != session || status.state != bridge_open)
          throw Stop{L"MSFS 裡的 Polaris Cam 沒有接上主畫面鏡頭（MSFS 要重開一次，讓新版的 bridge 載入）。", FailureKind::bridge_gone};
        if (status.game_controlled)
          throw Stop{L"MSFS 自己拿著鏡頭不放（選單、暫停或過場動畫）。回到飛行畫面再試一次。", FailureKind::game_controlled};
        if (status.acquired == camera_acquired_by_other)
          throw Stop{addon_first() + L"另一個外掛拿著 MSFS 的鏡頭不放（ChasePlane 之類）。先把它的鏡頭關掉再試。", FailureKind::addon_blocked};
        throw Stop{wformat(
            L"MSFS 沒有把主畫面鏡頭交出來（狀態 %u，SimConnect 拒絕了 %u 次，最後一次代碼 %u）。在第一人稱／下機走動的視角拿不到鏡頭，"
            L"請切到駕駛艙或機外視角再試。",
            status.acquired, status.exceptions, status.last_exception),
                   FailureKind::acquire_timeout};
      }
      nap();
    }
    acquired = status.acquired;
    game_controlled = status.game_controlled;
    status_packets = status.status_packets;
    holding = true;
    stage = L"acquired";
    refuse_if_addons();
  }

  void wait_confirm(unsigned wait_ms) {
    const auto asked = GetTickCount64();
    while (!given.confirmed && GetTickCount64() - asked < wait_ms) {
      follow();
      CapturedPicture p;
      picture(p);
      nap();
    }
  }

  void measure() {
    take.say(L"運動控制：鏡頭到起點");
    stage = L"measure";
    confirm_retries = 0;
    grab_retries = 0;
    double start[PoseValues];
    restart(start);
    stand(8);
    arrival = watch(start, MostWatched).response;
    // Does the simulator's camera, read back, say what it was given?
    wait_confirm(settings.confirm_wait_ms);
    confirm_tried = status.on_aircraft.count != 0;
    // MSFS 2024 Get may order Bank/Heading differently from Set. If the
    // read-back only matches with the other read field, keep that layout and
    // rename the path's ends (marks stay the raw Get data).
    if (!given.confirmed && confirm_tried && status.on_aircraft.step == step) {
      Convention alt = convention;
      alt.read_yaw_field = 3 - pbh_yaw_index(convention.read_yaw_field);
      if (same_camera(sent, status.on_aircraft.data, alt, settings.confirm_match)) {
        convention.read_yaw_field = alt.read_yaw_field;
        restart(start);
        send(start);
        wait_confirm(settings.confirm_wait_ms);
      }
    }
    confirm = given.confirmed;
    confirm_given = sent;
    confirm_read = status.on_aircraft.data;
    // A second for the scenery around the new place, then the counts: the
    // window's pictures against the simulator's frames.
    take.say(L"運動控制：量 MSFS 的畫面");
    {
      const auto from_ms = qpc_us();
      const auto from_frames = status.frames;
      const auto from_pictures = capture.pictures();
      while (qpc_us() - from_ms < 1500000) {
        follow();
        CapturedPicture p;
        if (!picture(p))
          nap();
      }
      const double seconds = (qpc_us() - from_ms) / 1e6;
      captured_fps = (capture.pictures() - from_pictures) / seconds;
      frames_counted = status.frames > from_frames;
      simulator_fps = frames_counted ? (status.frames - from_frames) / seconds : 0;
      event_fps = status.frame_rate;
    }
    stand(16);
    // The turns and the step.
    take.say(L"運動控制：校正（拍板）");
    Slate& yaw = slates[0];
    Slate& pitch = slates[1];
    Slate& right = slates[2];
    Slate& roll = slates[3];
    yaw.name = "yaw";
    pitch.name = "pitch";
    right.name = "right";
    roll.name = "roll";
    if (settings.slate_yaw != 0) {
      stage = L"slate:yaw";
      slate(yaw, start, pose_yaw, settings.slate_yaw, false);
      // The picture did not go sideways as a turn would: the yaw may be in the
      // other of the two fields (see Convention). Confirm is paused: the
      // read-back mapping is not known until the fields are flipped together.
      if (!yaw.shift_ok || yaw.fov.axis == fov_axes) {
        const Slate first = yaw;
        const Convention before = convention;
        const bool confirm_was = confirm;
        confirm = false;
        yaw_field_tried = true;
        flip_yaw_fields(convention);
        restart(start);
        watch(start, QuietWatched);
        yaw = {};
        yaw.name = "yaw";
        slate(yaw, start, pose_yaw, settings.slate_yaw, false);
        const bool picture_ok = yaw.shift_ok && yaw.fov.axis != fov_axes;
        bool readback_ok = true;
        if (picture_ok && confirm_was && confirm_tried) {
          send(start);
          wait_confirm(settings.confirm_wait_ms);
          readback_ok = given.confirmed;
        }
        if (keep_yaw_flip(picture_ok, confirm_was, confirm_tried, readback_ok)) {
          yaw_field_changed = true;
        } else {
          convention = before;
          restart(start);
          watch(start, QuietWatched);
          yaw = first;
        }
        if (confirm_was) {
          send(start);
          wait_confirm(settings.confirm_wait_ms);
          if (confirm_tried && !given.confirmed)
            throw Stop{L"校正拍板之後，MSFS 讀回的鏡頭和送出的對不上。這一段沒有寫檔。", FailureKind::game_controlled};
          confirm = true;
        } else {
          confirm = false;
        }
      }
      if (yaw.shift_ok && yaw.fov.axis != fov_axes) {
        yaw_verified = true;
        fov_axis = yaw.fov.axis;
        if (yaw.fov.reversed) {
          yaw_reversed = true;
          convention.sign_yaw = -convention.sign_yaw;
          restart(start);
          watch(start, QuietWatched);
        }
      }
    }
    if (settings.slate_pitch != 0) {
      stage = L"slate:pitch";
      slate(pitch, start, pose_pitch, settings.slate_pitch, true);
      if (pitch.shift_ok && pitch.fov.axis != fov_axes) {
        pitch_verified = true;
        if (fov_axis == fov_axes)
          fov_axis = pitch.fov.axis;
        else if (fov_axis != pitch.fov.axis)
          fov_axis = fov_axes;  // the two turns disagree
        if (pitch.fov.reversed) {
          pitch_reversed = true;
          convention.sign_pitch = -convention.sign_pitch;
          restart(start);
          watch(start, QuietWatched);
        }
      }
    }
    if (settings.slate_yaw != 0 || settings.slate_pitch != 0) {
      stage = L"slate:right";
      // One metre to the right: where the simulator says the camera went, and
      // which way the picture did.
      const bool had_world = status.in_world.count != 0 && plausible(status.aircraft);
      const Level level = level_frame(status.aircraft);
      LevelCamera before_camera, after_camera;
      const bool before_ok = had_world && level_readback(level, status.in_world.data, 2, before_camera);
      double turned[PoseValues];
      std::copy(start, start + PoseValues, turned);
      turned[pose_right] += turned[pose_right] + 1 <= MaximumOffset ? 1 : -1;
      const double asked_step = turned[pose_right] - start[pose_right];
      right.planned = true;
      right.amount = asked_step;
      const Look before = rest;
      const Watched there = watch(turned, MostWatched);
      // The world's read-back of this pose, asked for after it was given.
      const auto until = GetTickCount64() + 1000;
      while (had_world && status.in_world.step != step && GetTickCount64() < until) {
        follow();
        CapturedPicture p;
        picture(p);
        nap();
      }
      const bool after_ok = had_world && status.in_world.step == step && level_readback(level, status.in_world.data, 2, after_camera);
      const Watched back = watch(start, MostWatched);
      right.there = there.response;
      right.back = back.response;
      right.there_ms = there.first_ms;
      right.back_ms = back.first_ms;
      right.done = true;
      double shift = 0, quality = 0;
      right.shift_ok = there.response.changed && band_shift(before.band, there.last.band, shift, quality);
      right.shift = shift;
      right.quality = quality;
      if (before_ok && after_ok) {
        // Along the aircraft's own right, level: the frame's X turned by nothing (the frame is the aircraft's heading).
        x_step = (after_camera.position[0] - before_camera.position[0]) / asked_step;
        if (std::abs(x_step) > 0.5) {
          x_verified = true;
          x_by = "readback";
          x_reversed = x_step < 0;
        }
      }
      if (!x_verified && right.shift_ok && std::abs(right.shift) >= 1.5) {
        // A step to aircraft-right: looking forward (yaw ≈ 0) the picture moves
        // left; looking aft (yaw ≈ ±180) it moves right. Without that, a take
        // that starts facing backwards flips sign_x the wrong way.
        x_verified = true;
        x_by = "picture";
        const double facing = std::cos(start[pose_yaw] * 3.14159265358979323846 / 180.0);
        const double expect = facing >= 0 ? -1.0 : 1.0;  // screen shift / asked_step when sign_x is right
        x_reversed = right.shift * asked_step * expect < 0;
      }
      if (x_reversed) {
        convention.sign_x = -convention.sign_x;
        restart(start);
        watch(start, QuietWatched);
      }
      // Which field of the world's read-back is the true heading.
      if (status.in_world.count && plausible(status.aircraft)) {
        const double expected = status.aircraft.heading + start[pose_yaw];
        const double one = std::abs(wrap180(status.in_world.data.pbh[1] - expected)),
                     two = std::abs(wrap180(status.in_world.data.pbh[2] - expected));
        heading_field = std::min(one, two) > 3 ? 0 : one < two ? 1 : 2;
      }
    }
    if (settings.slate_roll != 0) {
      stage = L"slate:roll";
      // Positive roll = camera right side down. Verify sign_roll from the
      // picture (on-aircraft Pbh Get can reorder Bank/Heading vs Set, and a
      // flipped sign_roll still round-trips through camera_data/pose_of, so
      // only the picture's sense of which way is down decides the sign).
      roll.planned = true;
      roll.amount = settings.slate_roll;
      double turned[PoseValues];
      std::copy(start, start + PoseValues, turned);
      turned[pose_roll] = wrap180(turned[pose_roll] + roll.amount);
      if (!valid_pose(turned)) {
        turned[pose_roll] = wrap180(start[pose_roll] - roll.amount);
        roll.amount = -roll.amount;
      }
      const Look before = rest;
      const Watched there = watch(turned, MostWatched);
      const Watched back = watch(start, MostWatched);
      roll.there = there.response;
      roll.back = back.response;
      roll.there_ms = there.first_ms;
      roll.back_ms = back.first_ms;
      roll.done = true;
      double sense = 0, quality = 0;
      if (there.response.changed && roll_sense(before, there.last, sense, quality)) {
        roll.shift_ok = true;
        roll.shift = sense;
        roll.quality = quality;
        roll_verified = true;
        // Correct sign_roll: sense and amount share a sign (right goes down).
        if (sense * roll.amount < 0) {
          roll_reversed = true;
          convention.sign_roll = -convention.sign_roll;
          restart(start);
          watch(start, QuietWatched);
        }
      }
      (void)back;
    }
    // The latency and the settling, from every turn that showed.
    std::vector<unsigned> firsts, stills;
    std::vector<double> times;
    for (const Slate& s : slates) {
      if (!s.done)
        continue;
      const Response* responses[2]{&s.there, &s.back};
      const double ms[2]{s.there_ms, s.back_ms};
      for (unsigned i = 0; i < 2; ++i) {
        if (!responses[i]->changed)
          continue;
        firsts.push_back(responses[i]->first);
        times.push_back(ms[i]);
        if (responses[i]->settled)
          stills.push_back(responses[i]->still);
      }
    }
    if ((settings.slate_yaw != 0 || settings.slate_pitch != 0) && firsts.empty())
      throw Stop{wformat(
          L"MSFS 的畫面沒有跟著指令動：鏡頭送了位置，視窗裡的畫面沒有變（鏡頭狀態 %u、MSFS 自己控制 %u、SimConnect 拒絕 %u 次、最後代碼 "
          L"%u、讀回確認 %ls）。MSFS 是不是在選單或暫停？",
          status.acquired, status.game_controlled, status.exceptions, status.last_exception, confirm ? L"有" : L"沒有"),
                 FailureKind::game_controlled};
    if (!firsts.empty()) {
      response_measured = true;
      latency_least = *std::min_element(firsts.begin(), firsts.end());
      latency_most = *std::max_element(firsts.begin(), firsts.end());
      latency_ms = *std::max_element(times.begin(), times.end());
      response_settled = !stills.empty() && stills.size() == firsts.size();
      still_most = stills.empty() ? 0 : *std::max_element(stills.begin(), stills.end());
    }
    // The picture after the last one that still moved, and one more.
    const unsigned measured = response_measured ? (response_settled ? still_most + 2 : latency_most + 8) : 10;
    settle = std::clamp(settings.settle ? settings.settle : measured, 2u, MaximumSettle);
    watch(start, QuietWatched);
    confirm_retries = 0;
    grab_retries = 0;
  }

  // A fixed take's picture `n` after the first. The camera is not given its
  // pose again: it has not moved, and a pose given again would cost settle
  // pictures each, while the scene's own time (clouds, lights, people) ran on
  // and came out many times too fast in the .mp4. So the picture is the
  // first the game window composed at or after n / fps from held.from_us (a
  // quarter of a picture early is on time: the window's pictures come with
  // some jitter): the .mp4 then plays the scene at the speed it went, as long
  // as the window draws at least fps pictures a second. follow() looks at
  // the session for it, as for every picture (a cancel, the bridge gone, the
  // camera lost to a menu or an add-on, the window hidden). With confirm on,
  // every read-back of the camera since the picture before still has to say
  // the pose given, and one of them has to have come (within confirm_wait
  // of the picture). False: the camera was moved by something else, or was
  // not read back; the picture is then taken again as the first was (given,
  // settled, still), and the pace counts from it.
  bool hold(std::uint32_t n, Row& row, Look& look, std::vector<unsigned char>& pixels, unsigned& count) {
    if (!(held.from_us > 0) || n <= held.from_n)
      return false;
    const double period_us = 1e6 / settings.fps;
    const std::int64_t due = held.from_us + static_cast<std::int64_t>(std::llround((n - held.from_n - 0.25) * period_us));
    const std::int64_t wait_us = static_cast<std::int64_t>(settings.confirm_wait_ms) * 1000;
    const std::uint32_t at = step;
    std::uint64_t checked = held.reads;
    bool read_since = false, have = false;
    std::int64_t taken_us = 0;
    count = 0;
    for (;;) {
      follow();
      if (step != at)
        return false;
      // Every read-back since the picture before: the pose given, or the camera was moved.
      const Readback& r = status.on_aircraft;
      if (r.count > checked) {
        checked = r.count;
        if (r.step == step) {
          if (!same_camera(sent, r.data, convention, settings.confirm_match))
            return false;
          read_since = true;
        }
      }
      if (!have) {
        CapturedPicture p;
        if (!picture(p)) {
          nap();
          continue;
        }
        ++count;
        if (p.time_us < due)
          continue;
        see(p, look, &pixels);
        row.picture_us = p.time_us;
        have = true;
        taken_us = qpc_us();
      } else {
        // Waiting for the read-back, the picture already copied: the next ones
        // stay in the capture's pool (five) for the pictures after this one.
        nap();
      }
      if (have && (read_since || !confirm)) {
        row.confirmed = read_since;
        row.still = difference(look, held.last);
        return true;
      }
      if (have && qpc_us() - taken_us > wait_us)
        return false;
    }
  }

  void collect_encoded(std::vector<remote::EncodedFrame>& out) {
    for (auto& frame : out) {
      const auto found = by_time.find(frame.time_ms);
      if (found == by_time.end())
        continue;
      encoded.push_back({std::move(frame.data), frame.key, found->second});
      by_time.erase(found);  // each pose maps to one bitstream picture
    }
  }
  void record() {
    const std::uint32_t pictures = path_pictures(path);
    std::vector<unsigned char> pixels;
    rows.reserve(pictures);
    // Quiet like judge_response: a few consecutive still pictures after settle.
    const double quiet = 2 * noise + 0.05;
    constexpr unsigned StillNeed = 3;
    constexpr unsigned ExtraMost = 90;
    constexpr unsigned GrabRetries = 2;
    record_total = pictures;
    stage = L"record";
    refuse_if_addons();
    // A fixed take: its first picture as every take's, the rest held (hold()).
    const bool fixed = path.kind == path_fixed;
    held = {};
    for (std::uint32_t n = 0; n < pictures; ++n) {
      record_n = n + 1;
      stage = wformat(L"record %u/%u", n + 1, pictures);
      take.say(wformat(L"運動控制：錄影中 %u / %u", n + 1, pictures));
      Row row;
      row.index = n;
      pose_at(path, n, row.pose, row.phase);
      confirm_retries = 0;
      grab_retries = 0;
      unsigned grab = 0;
      Look look;
      unsigned count = 0;
      bool accepted = false;
      if (fixed && n > 0) {
        accepted = row.held = hold(n, row, look, pixels, count);
        if (!accepted) {
          ++held.again;
          take.say(wformat(L"運動控制：第 %u 張前 MSFS 的鏡頭被動過（或沒有讀回），送回定點重新等靜止", n + 1));
        }
      }
      for (; !accepted; ++grab) {
        if (grab > GrabRetries)
          throw Stop{wformat(
              L"第 %u 張：等了多輪畫面仍不靜止（DLSS／TAA／雲／畫格生成，或鏡頭被別的外掛搶畫面）。這份沒有寫檔。", n + 1),
                     FailureKind::unknown};
        if (grab)
          take.say(wformat(L"運動控制：第 %u 張畫面不靜止，重抓（%u）", n + 1, grab));
        send(row.pose);
        std::uint32_t at = step;
        count = 0;
        unsigned still_run = 0;
        Look previous;
        bool have_previous = false;
        for (;;) {
          follow();
          if (step != at) {
            at = step;
            count = 0;
            still_run = 0;
            have_previous = false;
          }
          CapturedPicture p;
          if (!after(p)) {
            nap();
            continue;
          }
          ++count;
          const bool there = !confirm || (given.confirmed && p.time_us > given.confirm_us);
          if (!there) {
            nap();
            continue;
          }
          if (count < settle) {
            if (count + 1 >= settle) {
              see(p, previous, nullptr);
              have_previous = true;
              still_run = 0;
            }
            continue;
          }
          // Past settle: always take pixels so a quiet run can be encoded as-is.
          see(p, look, &pixels);
          row.picture_us = p.time_us;
          if (have_previous) {
            const double delta = difference(look, previous);
            row.still = delta;
            still_run = delta <= quiet ? still_run + 1 : 0;
          } else {
            row.still = -1;
            still_run = 0;
          }
          previous = look;
          have_previous = true;
          if (still_run >= StillNeed) {
            accepted = true;
            break;
          }
          if (count >= settle + ExtraMost)
            break;
        }
        if (!accepted)
          ++grab_retries;
      }
      if (n == 0)
        first_look = look;
      if (n + 1 == pictures)
        last_look = look;
      if (fixed) {
        // The pace counts from a picture taken as the first was.
        if (!row.held) {
          held.from_n = n;
          held.from_us = row.picture_us;
        }
        held.last_us = row.picture_us;
        held.last = look;
        held.reads = status.on_aircraft.count;
      }
      row.step = step;
      row.retries = grab_retries;
      row.waited = count;
      row.set_us = given.set_us;
      if (!row.held)
        row.confirmed = given.confirmed;
      row.sim_frames = status.frames > given.set_frames ? status.frames - given.set_frames : 0;
      row.aircraft = status.aircraft;
      row.aircraft_ok = status.aircraft_samples != 0 && plausible(status.aircraft);
      row.world = status.in_world.data;
      row.world_ok = status.in_world.count != 0 && status.in_world.step == step;
      const std::size_t index = rows.size();
      rows.push_back(row);
      const auto time_ms = static_cast<std::uint64_t>(std::llround(n * 1000.0 / settings.fps));
      by_time[time_ms] = index;
      write(true);  // do not let MotionStaleMs drop the camera during encode
      std::vector<remote::EncodedFrame> out;
      if (!encoder.encode_bgra(pixels.data(), out_width, out_height, std::size_t{out_width} * 4, time_ms, out)) {
        ++encode_failures;
        encoder_error = encoder.last_error();
        throw Stop{L"H.264 編碼器壞了：" + encoder_error, FailureKind::encoder};
      }
      collect_encoded(out);
      write(true);
    }
    std::vector<remote::EncodedFrame> tail;
    if (!encoder.drain(tail)) {
      encoder_error = encoder.last_error();
      throw Stop{L"H.264 編碼器收尾失敗：" + encoder_error, FailureKind::encoder};
    }
    collect_encoded(tail);
    encoder.close();
    if (encoded.size() != rows.size())
      throw Stop{wformat(L"編碼張數（%zu）和記錄列（%zu）對不上：有畫面沒編進去或編碼器掉張。這份沒有寫檔。", encoded.size(),
                         rows.size()),
                 FailureKind::encoder};
    for (std::size_t i = 0; i < encoded.size(); ++i)
      if (encoded[i].row != i)
        throw Stop{wformat(L"編碼順序錯了（第 %zu 張對到記錄列 %zu）。這份沒有寫檔。", i, encoded[i].row), FailureKind::encoder};
  }

  std::wstring diagnose();
  bool write_failed(const std::wstring& why, FailureKind kind);
  std::wstring write_files();
};

std::wstring MotionTake::Work::diagnose() {
  rescan_addons();
  const bool same_step = last_read_step == step && step != 0;
  double pos_m = 0, angle_deg = 0;
  if (same_step)
    camera_delta(sent, last_read, convention, pos_m, angle_deg);
  std::wstring phase = stage;
  if (record_total)
    phase = wformat(L"錄影中 %u / %u", record_n, record_total);
  else if (stage.rfind(L"slate", 0) == 0)
    phase = L"校正拍板";
  std::wstring text = wformat(
      L"\n\n診斷：階段 %ls\n"
      L"送出 step %u 位置 %.4f, %.4f, %.4f　pbh %.4f, %.4f, %.4f　fov %.5f\n"
      L"讀回 step %u 位置 %.4f, %.4f, %.4f　pbh %.4f, %.4f, %.4f　fov %.5f\n",
      phase.c_str(), step, sent.position[0], sent.position[1], sent.position[2], double{sent.pbh[0]}, double{sent.pbh[1]},
      double{sent.pbh[2]}, sent.fov, last_read_step, last_read.position[0], last_read.position[1], last_read.position[2],
      double{last_read.pbh[0]}, double{last_read.pbh[1]}, double{last_read.pbh[2]}, last_read.fov);
  if (same_step)
    text += wformat(L"差 %.4f m、%.4f°\n", pos_m, angle_deg);
  else
    text += L"差：讀回不是這一張（step 不同），不把這個差當成這一張的誤差。\n";
  text += wformat(
      L"acquired %u　game_controlled %u　applied_result 0x%08lX　exceptions %u　last_exception %u%ls\n"
      L"confirm %ls　confirm_retries %u　grab_retries %u　yaw_field %u　read_yaw_field %u",
      status.acquired, status.game_controlled, static_cast<unsigned long>(status.applied_result), status.exceptions, status.last_exception,
      addon_diagnosis(addons).c_str(), confirm ? L"開" : L"關", confirm_retries, grab_retries, convention.yaw_field,
      convention.read_yaw_field);
  return text;
}

bool MotionTake::Work::write_failed(const std::wstring& why, FailureKind kind) {
  if (settings.folder.empty() || !replay::make_directories(settings.folder))
    return false;
  SYSTEMTIME time{};
  GetLocalTime(&time);
  const std::wstring path =
      settings.folder + wformat(L"\\failed-%04u%02u%02u-%02u%02u%02u.json", time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute,
                                time.wSecond);
  rescan_addons();
  const bool same_step = last_read_step == step && step != 0;
  double pos_m = 0, angle_deg = 0;
  if (same_step)
    camera_delta(sent, last_read, convention, pos_m, angle_deg);
  std::string json = "{\n";
  json += "  \"format\": \"polaris-cam-motion-failed\",\n  \"ok\": false,\n";
  json += "  \"failure_kind\": " + failure_kind_json(false, kind) + ",\n";
  json += format("  \"polaris_cam\": \"%s\",\n", settings.version.c_str());
  json += "  \"why\": \"" + escape(utf8(why)) + "\",\n";
  json += "  \"stage\": \"" + escape(utf8(record_total ? wformat(L"record %u/%u", record_n, record_total) : stage)) + "\",\n";
  json += format("  \"record\": {\"n\": %u, \"total\": %u},\n", record_n, record_total);
  json += format("  \"sent_step\": %u,\n  \"read_step\": %u,\n  \"same_step\": %s,\n", step, last_read_step, truth(same_step));
  json += format(
      "  \"sent\": {\"position\": [%.6f, %.6f, %.6f], \"pbh\": [%.5f, %.5f, %.5f], \"fov\": %.9f},\n"
      "  \"read\": {\"position\": [%.6f, %.6f, %.6f], \"pbh\": [%.5f, %.5f, %.5f], \"fov\": %.9f},\n",
      sent.position[0], sent.position[1], sent.position[2], double{sent.pbh[0]}, double{sent.pbh[1]}, double{sent.pbh[2]}, sent.fov,
      last_read.position[0], last_read.position[1], last_read.position[2], double{last_read.pbh[0]}, double{last_read.pbh[1]},
      double{last_read.pbh[2]}, last_read.fov);
  if (same_step)
    json += format("  \"delta\": {\"position_m\": %.6f, \"angle_deg\": %.5f},\n", pos_m, angle_deg);
  else
    json += "  \"delta\": null,\n";
  json += format(
      "  \"acquired\": %u,\n  \"game_controlled\": %u,\n  \"applied_result\": %d,\n  \"exceptions\": %u,\n  \"last_exception\": %u,\n",
      status.acquired, status.game_controlled, status.applied_result, status.exceptions, status.last_exception);
  json += addon_json_fields(addons);
  json += format("  \"confirm\": %s,\n  \"confirm_retries\": %u,\n  \"grab_retries\": %u,\n", truth(confirm), confirm_retries,
                 grab_retries);
  json += format("  \"convention\": {\"yaw_field\": %u, \"read_yaw_field\": %u}\n}\n", convention.yaw_field, convention.read_yaw_field);
  if (!replay::write_file_atomic(path, json.data(), json.size()))
    return false;
  failed_path = path;
  return true;
}

std::wstring MotionTake::Work::write_files() {
  take.say(L"運動控制：寫檔");
  if (encoded.empty())
    throw Stop{L"沒有錄到任何畫面。", FailureKind::no_frames};
  std::sort(encoded.begin(), encoded.end(), [](const Encoded& a, const Encoded& b) { return a.row < b.row; });
  if (!encoded.front().key)
    throw Stop{L"編碼器的第一張不是關鍵畫面，MP4 做不出來。", FailureKind::encoder};
  // The level frame: the aircraft when the first picture was taken.
  const Row* reference = nullptr;
  for (const Row& row : rows)
    if (row.aircraft_ok) {
      reference = &row;
      break;
    }
  if (!reference)
    throw Stop{L"讀不到飛機的位置，記錄檔做不出來。", FailureKind::unknown};
  const Level level = level_frame(reference->aircraft);
  double moved_m = 0, moved_deg = 0;
  for (const Row& row : rows)
    if (row.aircraft_ok) {
      double m = 0, d = 0;
      aircraft_moved(level, reference->aircraft, row.aircraft, m, d);
      moved_m = std::max(moved_m, m);
      moved_deg = std::max(moved_deg, d);
    }

  SYSTEMTIME time{};
  GetLocalTime(&time);
  const std::wstring base =
      wformat(L"take-%04u%02u%02u-%02u%02u%02u", time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond);
  if (!replay::make_directories(settings.folder))
    throw Stop{L"資料夾建不起來：" + settings.folder, disk_or(FailureKind::unknown)};
  const std::wstring stem = settings.folder + L"\\" + base;

  // The .mp4: every picture encoded, one frame each, at exactly fps.
  std::vector<replay::MuxFrame> frames;
  frames.reserve(encoded.size());
  for (std::size_t n = 0; n < encoded.size(); ++n) {
    const auto begin = static_cast<std::uint64_t>(std::llround(n * 1e6 / settings.fps));
    const auto end = static_cast<std::uint64_t>(std::llround((n + 1) * 1e6 / settings.fps));
    frames.push_back({encoded[n].data.data(), encoded[n].data.size(), encoded[n].key, end - begin});
  }
  std::vector<unsigned char> mp4;
  replay::MuxResult muxed;
  std::string mux_error;
  if (!replay::mux_mp4(frames, mp4, &muxed, &mux_error))
    throw Stop{L"MP4 做不出來：" + widen(mux_error), FailureKind::encoder};
  if (muxed.samples != encoded.size())
    throw Stop{wformat(L"MP4 樣品數（%zu）和編碼張數（%zu）對不上。這份沒有寫檔。", muxed.samples, encoded.size()), FailureKind::encoder};
  const std::size_t count = encoded.size();
  // .mp4 stays in memory until .csv and .json are ready: one commit of three files.

  // Each line's camera: as given, and as the simulator read it back in the
  // world (its heading in Pbh's field `field`).
  struct Line {
    LevelCamera given, read;
    bool read_ok = false;
  };
  struct Compared {
    std::vector<Line> lines;
    std::size_t read_count = 0;
    double offset[3]{}, residual = 0, heading_off = 0, pitch_off = 0, bank_off = 0, fov_off = 0;
  };
  const auto compare = [&](unsigned field) {
    Compared c;
    c.lines.resize(count);
    for (std::size_t n = 0; n < count; ++n) {
      const Row& row = rows[encoded[n].row];
      c.lines[n].given = level_camera(level, body_of(row.aircraft_ok ? row.aircraft : reference->aircraft), row.pose);
      c.lines[n].read_ok = row.world_ok && level_readback(level, row.world, field, c.lines[n].read);
      if (c.lines[n].read_ok) {
        ++c.read_count;
        for (unsigned i = 0; i < 3; ++i)
          c.offset[i] += c.lines[n].read.position[i] - c.lines[n].given.position[i];
      }
    }
    for (double& value : c.offset)
      value = c.read_count ? value / static_cast<double>(c.read_count) : 0;
    for (std::size_t n = 0; n < count; ++n) {
      if (!c.lines[n].read_ok)
        continue;
      double d[3];
      for (unsigned i = 0; i < 3; ++i)
        d[i] = c.lines[n].read.position[i] - c.lines[n].given.position[i] - c.offset[i];
      c.residual = std::max(c.residual, std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]));
      c.heading_off = std::max(c.heading_off, std::abs(wrap180(c.lines[n].read.heading - c.lines[n].given.heading)));
      c.pitch_off = std::max(c.pitch_off, std::abs(c.lines[n].read.pitch - c.lines[n].given.pitch));
      c.bank_off = std::max(c.bank_off, std::abs(wrap180(c.lines[n].read.bank - c.lines[n].given.bank)));
      c.fov_off = std::max(c.fov_off, std::abs(rows[encoded[n].row].world.fov - rows[encoded[n].row].pose[pose_fov]));
    }
    return c;
  };
  // The field its heading is in: as found before the take, or, not found
  // then, the one that fits the angles given better.
  unsigned world_heading = heading_field ? heading_field : 2;
  Compared compared = compare(world_heading);
  if (!heading_field && compared.read_count) {
    Compared other = compare(1);
    if (other.heading_off + other.bank_off < compared.heading_off + compared.bank_off) {
      compared = std::move(other);
      world_heading = 1;
    }
  }
  const std::vector<Line>& lines = compared.lines;
  const std::size_t read_count = compared.read_count;
  const double* offset = compared.offset;
  const double residual = compared.residual, heading_off = compared.heading_off, pitch_off = compared.pitch_off,
               bank_off = compared.bank_off, fov_off = compared.fov_off;
  const bool read_enough = read_count * 10 >= count * 9 && read_count > 0;
  // The place does not depend on how the simulator tells its angles in the
  // world, which the SDK does not say; the turns before the take checked the
  // angles themselves against the pictures.
  const bool place_agrees = read_enough && residual <= 0.03;
  const bool angles_agree = read_enough && heading_off <= 0.15 && pitch_off <= 0.15 && bank_off <= 0.15;
  const bool agrees = place_agrees && angles_agree;
  const double offset_length = std::sqrt(offset[0] * offset[0] + offset[1] * offset[1] + offset[2] * offset[2]);
  // Where the places agree, the log is the path as given, moved by what the
  // simulator says its reference point is off by.
  const bool shifted = place_agrees && offset_length <= 20;
  const double ground = std::isfinite(settings.ground) ? settings.ground : reference->aircraft.above_ground;
  const bool ground_known = std::isfinite(ground) && (std::isfinite(settings.ground) || (ground > 0.01 && ground < 100));

  // A path between two of the user's views: is each end, as the take's
  // camera showed it, the view that was marked? By the picture, when the
  // user's view still stood on an end just before the take; and by where the
  // simulator said the camera was in the world, then and now.
  struct Reproduced {
    bool tried = false, measured = false, ok = false;
    double difference = 0, dx = 0, dy = 0, qx = 0, qy = 0;
  };
  const auto reproduce = [&](const Look& of_take) {
    Reproduced r;
    if (!user_view_ok || of_take.thumb.empty())
      return r;
    r.tried = true;
    r.difference = difference(user_view, of_take);
    const bool across = band_shift(user_view.band, of_take.band, r.dx, r.qx);
    const bool down = band_shift(user_view.side, of_take.side, r.dy, r.qy);
    r.measured = across && down;
    r.ok = r.measured && std::abs(r.dx) <= 2 && std::abs(r.dy) <= 2 && r.qx >= 0.8 && r.qy >= 0.8;
    return r;
  };
  Reproduced same_start, same_end;
  double world_start = -1, world_end = -1;  // metres between the camera marked and the take's; -1: not known
  const CameraData* first_mark = start_mark(settings);
  const CameraData* last_mark = end_mark(settings);
  if (first_mark || last_mark) {
    if (first_mark && view_before != view_at_end)
      same_start = reproduce(first_look);
    if (last_mark && view_before != view_at_start)
      same_end = reproduce(last_look);
    const auto world_off = [&](bool ok, const double* marked, std::size_t line) {
      CameraData at{};
      at.position[0] = marked[0];
      at.position[1] = marked[1];
      at.position[2] = marked[2];
      at.position_referential = at.rotation_referential = ReferentialWorld;
      LevelCamera was;
      if (!ok || line >= count || !lines[line].read_ok || !level_readback(level, at, 2, was))
        return -1.0;
      const double* now = lines[line].read.position;
      return std::sqrt((now[0] - was.position[0]) * (now[0] - was.position[0]) + (now[1] - was.position[1]) * (now[1] - was.position[1]) +
                       (now[2] - was.position[2]) * (now[2] - was.position[2]));
    };
    // A curve's ends are its first and last keys, with their own world's places.
    const bool keyed = settings.kind == path_curve && !settings.keys_data.empty() &&
                       settings.keys_world.size() == settings.keys_data.size() &&
                       settings.keys_world_ok.size() == settings.keys_data.size();
    if (first_mark)
      world_start = keyed ? world_off(settings.keys_world_ok.front() != 0, settings.keys_world.front().data(), 0)
                          : world_off(settings.from_world_ok, settings.from_world, 0);
    if (last_mark)
      world_end = keyed ? world_off(settings.keys_world_ok.back() != 0, settings.keys_world.back().data(), count ? count - 1 : 0)
                        : world_off(settings.to_world_ok, settings.to_world, count ? count - 1 : 0);
  }

  // The log: line N is picture N of the .mp4.
  std::string csv =
      "frame,phase,x_m,y_m,z_m,heading_deg,pitch_deg,bank_deg,fov_rad,right_m,up_m,forward_m,mount_pitch_deg,mount_yaw_deg,mount_roll_deg,"
      "step,waited_pictures,sim_frames,still,confirmed,retries,set_us,picture_us,rb_x_m,rb_y_m,rb_z_m,rb_heading_deg,rb_pitch_deg,rb_bank_"
      "deg,"
      "rb_fov_rad\n";
  std::vector<double> stills;
  unsigned unconfirmed = 0, retried = 0, waited_most = 0, held_n = 0;
  for (std::size_t n = 0; n < count; ++n) {
    const Row& row = rows[encoded[n].row];
    const LevelCamera& c = lines[n].given;
    const double x = c.position[0] + (shifted ? offset[0] : 0), y = c.position[1] + (shifted ? offset[1] : 0),
                 z = c.position[2] + (shifted ? offset[2] : 0);
    csv += format("%zu,%s,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.9f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%u,%u,%llu,%.4f,%d,%u,%lld,%lld", n,
                  phase_name(row.phase), x, y, z, c.heading, c.pitch, c.bank, row.pose[pose_fov], row.pose[pose_right], row.pose[pose_up],
                  row.pose[pose_forward], row.pose[pose_pitch], row.pose[pose_yaw], row.pose[pose_roll], row.step, row.waited,
                  static_cast<unsigned long long>(row.sim_frames), row.still, row.confirmed ? 1 : 0, row.retries,
                  static_cast<long long>(row.set_us), static_cast<long long>(row.picture_us));
    if (lines[n].read_ok) {
      const LevelCamera& r = lines[n].read;
      csv += format(",%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.9f\n", r.position[0], r.position[1], r.position[2], r.heading, r.pitch, r.bank,
                    row.world.fov);
    } else {
      csv += ",,,,,,,\n";
    }
    // A held picture's still is the scene's own change since the picture
    // before, not how still a pose had become: not counted with them.
    if (row.still >= 0 && !row.held)
      stills.push_back(row.still);
    unconfirmed += row.confirmed ? 0 : 1;
    retried += row.retries ? 1 : 0;
    if (!row.held)
      waited_most = std::max(waited_most, row.waited);
    held_n += row.held ? 1 : 0;
  }
  const double still_median = median(stills), still_most_seen = stills.empty() ? 0 : *std::max_element(stills.begin(), stills.end());
  // A fixed take: how long its pictures took in the game window's own time,
  // first to last and one more picture (the .mp4's length when it plays at
  // the speed the scene went).
  const bool fixed = path.kind == path_fixed;
  const double window_seconds =
      fixed && count > 1 ? (rows[encoded[count - 1].row].picture_us - rows[encoded[0].row].picture_us) / 1e6 + 1.0 / settings.fps : 0;

  // The take, for Blender and for a report.
  const double ratio = frames_counted && simulator_fps > 1 ? captured_fps / simulator_fps : 0;
  const bool generated_measured = ratio > 1.25, generated_set = frame_generation_on(settings.simulator);
  const auto response_json = [](const Response& r, double ms) {
    return format(
        "{\"changed\": %s, \"first_picture\": %u, \"first_ms\": %.1f, \"settled\": %s, \"last_moving_picture\": %u, \"plateau\": %.3f}",
        truth(r.changed), r.first, ms, truth(r.settled), r.still, r.plateau);
  };
  const auto slate_json = [&](const Slate& s) {
    if (!s.planned)
      return std::string("null");
    std::string out = format("{\"amount\": %.3f, \"there\": %s, \"back\": %s", s.amount, response_json(s.there, s.there_ms).c_str(),
                             response_json(s.back, s.back_ms).c_str());
    if (s.shift_ok)
      out += format(", \"shift_px\": %.2f, \"match\": %.3f", s.shift, s.quality);
    if (s.fov.measured)
      out += format(
          ", \"predicted_px\": {\"horizontal\": %.2f, \"vertical\": %.2f, \"diagonal\": %.2f}, \"fov_axis\": \"%s\", \"reversed\": %s",
          s.fov.predicted[fov_horizontal], s.fov.predicted[fov_vertical], s.fov.predicted[fov_diagonal], fov_axis_name(s.fov.axis),
          truth(s.fov.reversed));
    return out + "}";
  };
  const auto camera_json = [](const CameraData& d) {
    return format("{\"position\": [%.6f, %.6f, %.6f], \"pbh\": [%.5f, %.5f, %.5f], \"fov\": %.9f, \"referential\": [%u, %u]}",
                  d.position[0], d.position[1], d.position[2], d.pbh[0], d.pbh[1], d.pbh[2], d.fov, d.position_referential,
                  d.rotation_referential);
  };
  std::string json = "{\n";
  json += "  \"format\": \"polaris-cam-motion\",\n  \"format_version\": 2,\n  \"source\": \"msfs-main-window\",\n";
  json += format("  \"polaris_cam\": \"%s\",\n", settings.version.c_str());
  json += format("  \"fps\": %u,\n  \"width\": %u,\n  \"height\": %u,\n", settings.fps, out_width, out_height);
  json += format("  \"frames\": %zu,\n  \"mp4\": \"%s.mp4\",\n  \"csv\": \"%s.csv\",\n", count, narrow(base).c_str(), narrow(base).c_str());
  json += format(
      "  \"view\": {\"width\": %u, \"height\": %u, \"crop\": [%u, %u, %u, %u], \"scale\": %.6f, \"note\": \"the game window's client area "
      "MSFS's fov spans, and the part of it in the .mp4 (x, y, width, height)\"},\n",
      view_width, view_height, crop.x, crop.y, crop.width, crop.height, static_cast<double>(crop.height) / out_height);
  json += path_json(path, settings);
  json += format(
      "  \"response\": {\"measured\": %s, \"latency_pictures\": [%u, %u], \"latency_ms\": %.1f, \"settled\": %s, \"last_moving_picture\": "
      "%u, "
      "\"settle_used\": %u, \"settle_asked\": %u, \"noise\": %.4f, \"noise_most\": %.4f,\n",
      truth(response_measured), latency_least, latency_most, latency_ms, truth(response_settled), still_most, settle, settings.settle,
      noise, noise_most);
  json += "    \"arrival\": " + response_json(arrival, 0) + ",\n";
  json += "    \"yaw\": " + slate_json(slates[0]) + ",\n    \"pitch\": " + slate_json(slates[1]) +
          ",\n    \"right\": " + slate_json(slates[2]) + ",\n    \"roll\": " + slate_json(slates[3]) + "},\n";
  json += format(
      "  \"recorded\": {\"still_median\": %.4f, \"still_most\": %.4f, \"waited_pictures_most\": %u, \"unconfirmed\": %u, \"given_again\": "
      "%u, "
      "\"encoder_failures\": %llu%s},\n",
      still_median, still_most_seen, waited_most, unconfirmed, retried, static_cast<unsigned long long>(encode_failures),
      fixed ? format(", \"held_pictures\": %u, \"held_again\": %u, \"window_seconds\": %.4f", held_n, held.again, window_seconds).c_str()
            : "");
  json += format(
      "  \"fov\": {\"axis\": \"%s\", \"note\": \"the angle MSFS's fov (radians, per line) spans across view; unknown: not measured\"},\n",
      fov_axis_name(fov_axis));
  json += format(
      "  \"convention\": {\"sign_x\": %d, \"sign_pitch\": %d, \"sign_yaw\": %d, \"sign_roll\": %d, \"yaw_field\": %u, \"read_yaw_field\": "
      "%u, \"yaw_verified\": "
      "%s, "
      "\"yaw_field_changed\": %s, \"yaw_reversed\": %s, \"pitch_verified\": %s, \"pitch_reversed\": %s, \"x_verified\": %s, \"x_by\": "
      "\"%s\", "
      "\"x_reversed\": %s, \"x_step\": %.4f, \"roll_verified\": %s, \"roll_reversed\": %s, \"world_heading_field\": %u},\n",
      convention.sign_x, convention.sign_pitch, convention.sign_yaw, convention.sign_roll, convention.yaw_field, convention.read_yaw_field,
      truth(yaw_verified), truth(yaw_field_changed), truth(yaw_reversed), truth(pitch_verified), truth(pitch_reversed), truth(x_verified),
      x_by, truth(x_reversed), x_step, truth(roll_verified), truth(roll_reversed), heading_field);
  json += format(
      "  \"camera\": {\"acquired\": %u, \"game_controlled\": %u, \"status_packets\": %u, \"exceptions\": %u, \"camera_exceptions\": %u, "
      "\"last_exception\": %u, \"sets\": %llu, \"confirm\": %s, \"confirm_tried\": %s,\n    \"given\": %s,\n    \"read\": %s},\n",
      acquired, game_controlled, status_packets, status.exceptions, status.camera_exceptions, status.last_exception,
      static_cast<unsigned long long>(status.sets), truth(confirm), truth(confirm_tried), camera_json(confirm_given).c_str(),
      camera_json(confirm_read).c_str());
  // The cameras read from the simulator for this path: a line's ends, an
  // orbit's start and target.
  const bool orbit_marked = settings.kind == path_orbit && (settings.orbit_from_mark || settings.target_from == target_mark);
  const bool curve_marked = settings.kind == path_curve && !settings.keys_data.empty();
  if (settings.marks || orbit_marked || curve_marked || fixed) {
    const auto reproduced_json = [](const Reproduced& r) {
      return r.tried ? format("{\"measured\": %s, \"same\": %s, \"difference\": %.3f, \"shift_px\": [%.2f, %.2f], \"match\": [%.3f, %.3f]}",
                              truth(r.measured), truth(r.ok), r.difference, r.dx, r.dy, r.qx, r.qy)
                     : std::string("null");
    };
    const bool from_marked = settings.marks || (settings.kind == path_orbit && settings.orbit_from_mark) || fixed;
    const CameraData& from_camera = curve_marked ? settings.keys_data.front() : settings.from_data;
    const CameraData& to_camera = curve_marked ? settings.keys_data.back() : settings.to_data;
    json += format(
        "  \"marks\": {\"from\": %s,\n    \"to\": %s,\n    \"view_before\": \"%s\", \"view_read\": %s,\n    \"start_picture\": %s, "
        "\"end_picture\": %s, \"start_world_off_m\": %s, \"end_world_off_m\": %s,\n",
        from_marked || curve_marked ? camera_json(from_camera).c_str() : "null",
        settings.marks || curve_marked ? camera_json(to_camera).c_str() : "null",
        view_before == view_at_end      ? "end"
        : view_before == view_at_start  ? "start"
        : view_before == view_elsewhere ? "elsewhere"
                                        : "unknown",
        view_before == view_unknown ? "null" : camera_json(view_read).c_str(), reproduced_json(same_start).c_str(),
        reproduced_json(same_end).c_str(), world_start >= 0 ? number(world_start, 4).c_str() : "null",
        world_end >= 0 ? number(world_end, 4).c_str() : "null");
    const bool target_marked = (settings.kind == path_orbit || (curve_marked && settings.curve_look == curve_target)) &&
                               settings.target_from == target_mark;
    json += format("    \"target\": %s, \"start_comparable\": %s, \"end_comparable\": %s, \"keys\": ",
                   target_marked ? camera_json(settings.target_data).c_str() : "null", truth(first_mark != nullptr),
                   truth(last_mark != nullptr));
    if (curve_marked) {
      json += "[";
      for (std::size_t i = 0; i < settings.keys_data.size(); ++i)
        json += (i ? ",\n      " : "\n      ") + camera_json(settings.keys_data[i]);
      json += "]";
    } else {
      json += "null";
    }
    json += "},\n";
  }
  json += format("  \"camera_addons\": \"%s\",\n", escape(utf8(settings.camera_addons)).c_str());
  json += format(
      "  \"readback\": {\"lines\": %zu, \"agrees\": %s, \"position_agrees\": %s, \"angles_agree\": %s, \"heading_field\": %u, "
      "\"position_offset_m\": [%.4f, %.4f, %.4f], \"position_residual_m\": %.4f, "
      "\"heading_off_deg\": %.4f, \"pitch_off_deg\": %.4f, \"bank_off_deg\": %.4f, \"fov_off_rad\": %.6f, \"offset_applied\": %s},\n",
      read_count, truth(agrees), truth(place_agrees), truth(angles_agree), world_heading, offset[0], offset[1], offset[2], residual,
      heading_off, pitch_off, bank_off, fov_off, truth(shifted));
  json += format(
      "  \"frame_generation\": {\"setting\": \"%s\", \"captured_fps\": %.2f, \"simulator_fps\": %s, \"event_fps\": %.2f, \"ratio\": %s, "
      "\"on\": %s},\n",
      escape(settings.simulator.frame_generation).c_str(), captured_fps, frames_counted ? number(simulator_fps, 2).c_str() : "null",
      event_fps, ratio > 0 ? number(ratio, 3).c_str() : "null", truth(generated_measured || (generated_set && ratio == 0)));
  json += format(
      "  \"simulator\": {\"settings_found\": %s, \"anti_aliasing\": \"%s\", \"dlss_mode\": \"%s\", \"hdr10\": \"%s\", \"windowed\": "
      "\"%s\", "
      "\"resolution\": \"%s\"},\n",
      truth(settings.simulator.found), escape(settings.simulator.anti_aliasing).c_str(), escape(settings.simulator.dlss_mode).c_str(),
      escape(settings.simulator.hdr).c_str(), escape(settings.simulator.windowed).c_str(), escape(settings.simulator.resolution).c_str());
  json += format("  \"capture\": {\"border_removed\": %s, \"cursor_removed\": %s, \"every_picture\": %s},\n", truth(border_removed),
                 truth(cursor_removed), truth(every_picture));
  json += format(
      "  \"level_frame\": {\"latitude\": %.8f, \"longitude\": %.8f, \"height_m\": %.3f, \"aircraft_heading_deg\": %.4f, "
      "\"aircraft_pitch_deg\": %.4f, \"aircraft_bank_deg\": %.4f},\n",
      level.latitude, level.longitude, level.height, level.aircraft_heading, level.aircraft_pitch, level.aircraft_bank);
  json += format("  \"ground_m\": %s,\n  \"ground_from\": \"%s\",\n", ground_known ? number(ground, 3).c_str() : "null",
                 std::isfinite(settings.ground) ? "polaris-cam.ini" : "PLANE ALT ABOVE GROUND");
  json += format("  \"aircraft_moved\": {\"max_m\": %.4f, \"max_deg\": %.4f, \"on_ground\": %s},\n", moved_m, moved_deg,
                 truth(reference->aircraft.on_ground != 0));
  json += "  \"encoder\": \"" + escape(utf8(encoder_name)) + "\"\n}\n";
  // All three names together: if any write fails, remove what landed so a
  // half take is never left beside a complete one.
  const auto forget = [&] {
    DeleteFileW((stem + L".mp4").c_str());
    DeleteFileW((stem + L".csv").c_str());
    DeleteFileW((stem + L".json").c_str());
  };
  if (!replay::write_file_atomic(stem + L".mp4", mp4.data(), mp4.size()) || !replay::write_file_atomic(stem + L".csv", csv.data(), csv.size()) ||
      !replay::write_file_atomic(stem + L".json", json.data(), json.size())) {
    forget();
    throw Stop{L"檔案寫不完全（磁碟滿了？），.mp4／.csv／.json 都沒有留下半成品。", disk_or(FailureKind::encoder)};
  }
  written_stem = base;
  written_json = stem + L".json";

  // What the window says.
  std::wstring text =
      wformat(L"錄好了：%zu 張（%.2f 秒），%u×%u，檔名 %ls.mp4 / .csv / .json\n擷取 MSFS 視窗 %u×%u 的中間 %u×%u，縮成 %u×%u。\n\n", count,
              count / static_cast<double>(settings.fps), out_width, out_height, base.c_str(), view_width, view_height, crop.width,
              crop.height, out_width, out_height);
  const bool curve_ends = path.kind == path_curve && first_mark;
  if (settings.marks || curve_ends) {
    // A line between marks; or a curve whose first and last keys are views
    // its first and last pictures are, held against them as a line's ends.
    const std::wstring start_name = curve_ends ? L"第 1 個關鍵點" : L"起點";
    const std::wstring end_name = curve_ends ? wformat(L"第 %u 個關鍵點", path.curve.count) : L"終點";
    if (curve_ends) {
      double total = 0;
      for (double l : path.curve.length)
        total += l;
      text += wformat(L"路徑：沿 %u 個關鍵點的平滑曲線（%ls），全長 %.1f m，鏡頭方向照關鍵點。\n", path.curve.count,
                      path.curve.kind == curve_bezier ? L"Bézier" : L"Catmull-Rom", total);
    } else {
      text += L"路徑：從記下的起點到記下的終點（MSFS 自己的鏡頭取的景）。\n";
    }
    // The end the user's view still stood on, or, not known which, the one
    // whose picture fits.
    const bool at_end = view_before == view_at_end, at_start = view_before == view_at_start;
    const Reproduced& r = at_end ? same_end : at_start ? same_start : same_end.ok || !same_start.ok ? same_end : same_start;
    const wchar_t* which = &r == &same_end ? end_name.c_str() : start_name.c_str();
    if ((at_end || at_start) && r.tried && r.ok)
      text += wformat(L"取景重現：錄影前 MSFS 的畫面還停在%ls的取景上，Cam 跑到%ls時畫面和它一致（差 %.1f、%.1f px）。\n", which, which,
                      r.dx, r.dy);
    else if ((at_end || at_start) && r.tried)
      text += wformat(
          L"注意：錄影前 MSFS 的畫面還停在%ls的取景上，但 Cam 跑到%ls時畫面和它不一樣（%ls）。取景沒有重現，這份先不要拿去合成，把 .json "
          L"傳回來看。\n",
          which, which, r.measured ? wformat(L"差 %.1f、%.1f px，相似度 %.2f、%.2f", r.dx, r.dy, r.qx, r.qy).c_str() : L"兩張對不起來");
    else if (r.tried && r.ok)
      text += wformat(L"取景重現：錄影前 MSFS 的畫面和 Cam 跑到%ls時一致（差 %.1f、%.1f px）；讀不到錄影前的鏡頭位置，只比了畫面。\n",
                      which, r.dx, r.dy);
    else
      text += curve_ends ? (view_before == view_elsewhere
                                ? L"取景重現：沒有驗（錄影前 MSFS 的畫面不在第一個或最後一個關鍵點的取景上）。記下最後一個關鍵點後不要動鏡頭、"
                                  L"直接開始錄，Cam 就會比對。\n"
                                : L"取景重現：沒有驗到（讀不到錄影前的鏡頭位置，畫面也對不上第一個或最後一個關鍵點）。記下最後一個關鍵點後不要動"
                                  L"鏡頭、直接開始錄，再看一次。\n")
            : view_before == view_elsewhere
                ? L"取景重現：沒有驗（錄影前 MSFS 的畫面不在起點或終點的取景上）。記下終點後不要動鏡頭、直接開始錄，Cam 就會比對。\n"
                : L"取景重現：沒有驗到（讀不到錄影前的鏡頭位置，畫面也對不上起點或終點）。記下終點後不要動鏡頭、直接開始錄，再看一次。\n";
    if (world_start >= 0 || world_end >= 0) {
      const double worst = std::max(world_start, world_end);
      text += wformat(L"MSFS 回報的鏡頭位置（世界座標）和記下時比：%ls差 %ls、%ls差 %ls%ls。\n", start_name.c_str(),
                      world_start >= 0 ? wformat(L"%.1f cm", world_start * 100).c_str() : L"（沒有）",
                      end_name.c_str(), world_end >= 0 ? wformat(L"%.1f cm", world_end * 100).c_str() : L"（沒有）",
                      worst > 0.05 ? L"。注意：差超過 5 cm，飛機在記下之後動過，或取景沒有重現" : L"");
    }
  } else if (path.kind == path_orbit) {
    const OrbitPath& o = path.orbit;
    text += wformat(L"路徑：繞目標點（右 %.1f、上 %.1f、前 %.1f m）%ls %g°，半徑 %.1f m，盯住方式 %hs。\n", o.target[0], o.target[1],
                    o.target[2], o.sweep > 0 ? L"順時針" : L"逆時針", std::abs(o.sweep), o.radius0, orbit_look_name(o.look));
    // Only the start can be held against a marked view: the orbit's end is worked out.
    if (first_mark) {
      const Reproduced& r = same_start;
      const bool at_start = view_before == view_at_start;
      if (at_start && r.tried && r.ok)
        text += wformat(L"取景重現：錄影前 MSFS 的畫面還停在起點的取景上，Cam 跑到起點時畫面和它一致（差 %.1f、%.1f px）。\n", r.dx, r.dy);
      else if (at_start && r.tried)
        text += wformat(
            L"注意：錄影前 MSFS 的畫面還停在起點的取景上，但 Cam 跑到起點時畫面和它不一樣（%ls）。取景沒有重現，這份先不要拿去合成，把 "
            L".json 傳回來看。\n",
            r.measured ? wformat(L"差 %.1f、%.1f px，相似度 %.2f、%.2f", r.dx, r.dy, r.qx, r.qy).c_str() : L"兩張對不起來");
      else if (r.tried && r.ok)
        text += wformat(L"取景重現：錄影前 MSFS 的畫面和 Cam 跑到起點時一致（差 %.1f、%.1f px）；讀不到錄影前的鏡頭位置，只比了畫面。\n",
                        r.dx, r.dy);
      else
        text += view_before == view_elsewhere
                    ? L"取景重現：起點沒有驗（錄影前 MSFS 的畫面不在起點的取景上）。先記目標點、最後記起點，記完不要動鏡頭、直接開始錄，Cam "
                      L"就會比對。\n"
                    : L"取景重現：起點沒有驗到（讀不到錄影前的鏡頭位置，畫面也對不上起點）。記下起點後不要動鏡頭、直接開始錄，再看一次。\n";
      text += orbit_comes_back(settings) ? L"繞圈的終點是算出來的，不比對；這一圈的終點與起點是同一個取景，未另比。\n"
                                         : L"繞圈的終點是算出來的，不比對。\n";
      if (world_start >= 0)
        text += wformat(L"MSFS 回報的鏡頭位置（世界座標）和記下時比：起點差 %.1f cm%ls。\n", world_start * 100,
                        world_start > 0.05 ? L"。注意：差超過 5 cm，飛機在記下之後動過，或取景沒有重現" : L"");
    } else {
      text += settings.orbit_from_mark
                  ? L"取景重現：這段繞圈的第一張不是記下的取景（盯住方式 center 會先把目標轉到正中央），不比對。\n"
                  : L"取景重現：這段繞圈從 Cam 鏡頭的位置出發，沒有記下的取景可比，不比對。\n";
    }
  } else if (fixed) {
    // 定點錄影: every picture is the marked start, held against the view the
    // user had before the take as an orbit's start is.
    text += wformat(L"路徑：定點（記下的定點，path=fixed），鏡頭停著不動，錄 %zu 張（%.2f 秒）。\n", count,
                    count / static_cast<double>(settings.fps));
    const Reproduced& r = same_start;
    const bool at_start = view_before == view_at_start;
    if (at_start && r.tried && r.ok)
      text += wformat(L"取景重現：錄影前 MSFS 的畫面還停在定點的取景上，Cam 錄的第一張和它一致（差 %.1f、%.1f px）。\n", r.dx, r.dy);
    else if (at_start && r.tried)
      text += wformat(
          L"注意：錄影前 MSFS 的畫面還停在定點的取景上，但 Cam 錄的第一張和它不一樣（%ls）。取景沒有重現，這份先不要拿去合成，把 .json "
          L"傳回來看。\n",
          r.measured ? wformat(L"差 %.1f、%.1f px，相似度 %.2f、%.2f", r.dx, r.dy, r.qx, r.qy).c_str() : L"兩張對不起來");
    else if (r.tried && r.ok)
      text += wformat(L"取景重現：錄影前 MSFS 的畫面和 Cam 錄的第一張一致（差 %.1f、%.1f px）；讀不到錄影前的鏡頭位置，只比了畫面。\n", r.dx,
                      r.dy);
    else
      text += view_before == view_elsewhere
                  ? L"取景重現：沒有驗（錄影前 MSFS 的畫面不在定點的取景上）。記下定點後不要動鏡頭、直接開始錄，Cam 就會比對。\n"
                  : L"取景重現：沒有驗到（讀不到錄影前的鏡頭位置，畫面也對不上定點）。記下定點後不要動鏡頭、直接開始錄，再看一次。\n";
    if (world_start >= 0)
      text += wformat(L"MSFS 回報的鏡頭位置（世界座標）和記下時比：定點差 %.1f cm%ls。\n", world_start * 100,
                      world_start > 0.05 ? L"。注意：差超過 5 cm，飛機在記下之後動過，或取景沒有重現" : L"");
  } else if (path.kind == path_curve) {
    // A curve that looks at the target or along its way: its first and last
    // pictures are not the keys' views.
    double total = 0;
    for (double l : path.curve.length)
      total += l;
    text += wformat(L"路徑：沿 %u 個關鍵點的平滑曲線（%ls），全長 %.1f m，鏡頭方向 %hs。\n", path.curve.count,
                    path.curve.kind == curve_bezier ? L"Bézier" : L"Catmull-Rom", total, curve_look_name(path.curve.look));
    text += path.curve.look == curve_target ? L"取景重現：鏡頭一路盯著目標點，第一張和最後一張不是記下的取景，不比對。\n"
                                            : L"取景重現：鏡頭沿行進方向看，第一張和最後一張不是記下的取景，不比對。\n";
  }
  if (response_measured) {
    text += wformat(L"延遲：送出新位置後第 %u", latency_least);
    if (latency_most != latency_least)
      text += wformat(L"～%u", latency_most);
    text += wformat(L" 張畫面才看得到（最久 %.0f ms）。", latency_ms);
    if (response_settled)
      text += wformat(L"畫面到第 %u 張之後才完全不再變（DLSS／TAA 的累積）。", still_most);
    else
      text += L"畫面一直在變，量不出什麼時候靜止（雲、動畫，或底片顆粒）。";
    if (!fixed)
      text += wformat(
          L"\n每個位置至少等 %u 張，並確認連續幾張畫面已靜止才擷取%ls；不靜止會延長或重抓，始終不靜止則中止。影片第 N 張和記錄檔第 N "
          L"行是同一個位置。\n",
          settle, settings.settle ? L"（[motion] settle 指定下限）" : L"");
    else
      text += L"\n";
  } else if (fixed) {
    text += L"延遲：沒有量（拍板都關了）。\n";
  } else {
    text += wformat(L"延遲：沒有量（拍板都關了）。每個位置至少等 %u 張，並確認畫面靜止才擷取。\n", settle);
  }
  if (fixed) {
    // The first picture as every take's; the rest in the game window's own time.
    text += wformat(
        L"定點：第 1 張至少等 %u 張並確認畫面靜止才擷取%ls；之後鏡頭不動、不再送位置，照每秒 %u 張的時間直接取 MSFS 畫的下一張"
        L"（雲、燈光照實際速度動），每一張都確認讀回的鏡頭還在定點。影片第 N 張和記錄檔第 N 行是同一個位置。\n",
        settle, settings.settle ? L"（[motion] settle 指定下限）" : L"", settings.fps);
    const double video_seconds = count / static_cast<double>(settings.fps);
    if (window_seconds > 0) {
      const double speed = window_seconds / video_seconds;
      text += wformat(L"定點的節奏：%zu 張是 MSFS 畫面上的 %.2f 秒，影片 %.2f 秒，%ls。\n", count, window_seconds, video_seconds,
                      speed <= 1.1 ? L"和實際時間一樣快"
                                   : wformat(L"播放時是實際的 %.2f 倍速（MSFS 每秒畫不到 %u 張，或擷取跟不上）", speed, settings.fps).c_str());
    }
    if (held.again)
      text += wformat(
          L"注意：錄影中有 %u 次發現 MSFS 的鏡頭被動過（或讀回中斷），已送回定點、等靜止後再錄；那幾處的時間會跳一下。\n", held.again);
  }
  if (confirm)
    text += unconfirmed || retried ? wformat(L"讀回確認：%u 張沒有確認到位、%u 張重送過。\n", unconfirmed, retried)
                                   : std::wstring(L"讀回確認：每一張都確認 MSFS 的鏡頭到位才擷取。\n");
  else
    text += confirm_tried ? L"讀回確認：MSFS 讀回的鏡頭和送出的對不上，這次只靠等張數（.json 的 camera 有兩邊的數字）。\n"
                          : L"讀回確認：MSFS 沒有回報鏡頭位置，這次只靠等張數。\n";
  if (fov_axis != fov_axes) {
    const Slate& s = slates[0].fov.axis != fov_axes ? slates[0] : slates[1];
    text += wformat(L"FOV：MSFS 的 FOV 是%ls角（轉 %.1f°，畫面移了 %.1f px；預測：水平角 %.1f、垂直角 %.1f、對角線 %.1f）。\n",
                    fov_axis == fov_horizontal ? L"水平"
                    : fov_axis == fov_vertical ? L"垂直"
                                               : L"對角線",
                    s.amount, s.shift, s.fov.predicted[fov_horizontal], s.fov.predicted[fov_vertical], s.fov.predicted[fov_diagonal]);
  } else {
    text += L"FOV：是水平還是垂直角沒有量出來（畫面太平、拍板關了，或兩個拍板不一致）。Blender 匯入時要自己指定。\n";
  }
  std::wstring fixes;
  if (yaw_field_changed)
    fixes += L"航向改放在另一個欄位；";
  if (yaw_reversed)
    fixes += L"航向正負號反過來；";
  if (pitch_reversed)
    fixes += L"俯仰正負號反過來；";
  if (x_reversed)
    fixes += L"左右位置正負號反過來；";
  if (roll_reversed)
    fixes += L"側傾正負號反過來；";
  std::wstring unverified;
  if (settings.slate_yaw == 0 || !yaw_verified)
    unverified += L"航向 ";
  if (settings.slate_pitch == 0 || !pitch_verified)
    unverified += L"俯仰 ";
  if (!x_verified)
    unverified += L"左右位置 ";
  text += L"方向校正：" + (fixes.empty() ? std::wstring(L"和預設一致；") : L"這個 MSFS 和預設不同，已自動改用：" + fixes);
  text += unverified.empty() ? L"航向、俯仰、左右都驗過。\n" : L"沒有驗到：" + unverified + L"（這些方向的移動先不要信）。\n";
  if (read_enough && place_agrees) {
    text += wformat(L"MSFS 讀回的鏡頭位置和記錄檔一致（最大差 %.1f cm）%ls。\n", residual * 100,
                    offset_length > 0.01 ? wformat(L"；MSFS 的基準點和飛機位置差 %.2f m，已算進記錄檔", offset_length).c_str() : L"");
    if (!angles_agree)
      text += wformat(
          L"MSFS 讀回的角度和記錄檔的寫法不同（航向差 %.2f°、俯仰 %.2f°、側傾 %.2f°）：SDK 沒有寫世界座標的角度怎麼表示，"
          L"角度以錄影前的校正為準；把 .json 傳回來可以對出來。\n",
          heading_off, pitch_off, bank_off);
  } else if (read_enough) {
    text += wformat(
        L"注意：MSFS 讀回的鏡頭位置和記錄檔對不上（扣掉固定偏移後還差 %.2f m；航向 %.2f°、俯仰 %.2f°、側傾 %.2f°）。這份不要拿去合成，把 "
        L".json 傳回來看。\n",
        residual, heading_off, pitch_off, bank_off);
  } else
    text += L"MSFS 沒有讀回世界座標的鏡頭位置，記錄檔照送出的位置寫（沒有第二份可以對）。\n";
  if (generated_set)
    text += L"注意：MSFS 的設定檔寫著畫格生成是開的（FrameGeneration " + widen(settings.simulator.frame_generation) +
            L"）。請關掉再錄；開著時畫面與記錄容易對不齊。\n";
  else if (generated_measured)
    text += wformat(L"注意：畫格生成看起來是開的（視窗每秒 %.0f 張、MSFS 每秒只畫 %.0f 張）。關掉 Frame Generation 再錄。\n", captured_fps,
                    simulator_fps);
  else if (ratio > 0 && every_picture)
    text += wformat(L"畫格生成：關著（視窗每秒 %.0f 張、MSFS 每秒畫 %.0f 張；每張 present 都有擷取）。\n", captured_fps, simulator_fps);
  else if (ratio > 0 && !every_picture)
    text += wformat(
        L"畫格生成：比值看起來正常（視窗每秒 %.0f、MSFS 每秒 %.0f），但此 Windows 擷取有約 60 fps 上限，無法單靠比值排除畫格生成；請以設定檔為準"
        L"。\n",
        captured_fps, simulator_fps);
  else
    text += L"畫格生成：量不到（MSFS 沒有回報幀數，或擷取被 VSync／60 fps 上限限制），請自己確認是關的。\n";
  if (settings.simulator.hdr == "1")
    text += L"注意：MSFS 的 HDR10 是開的，擷取到的顏色會不對。關掉 HDR 再錄。\n";
  if (stills.size() > 2 && still_most_seen > std::max(4 * noise + 0.3, 3 * still_median + 0.3))
    text += wformat(L"注意：有幾張擷取時畫面還在變（最大 %.2f，平常 %.2f）：可能還有拖影，把 [motion] settle 調大再錄。\n", still_most_seen,
                    still_median);
  if (moved_m > 0.01 || moved_deg > 0.02)
    text += wformat(L"注意：錄影中飛機移動了 %.3f m／%.3f°，記錄檔已照每一張的飛機位置算。\n", moved_m, moved_deg);
  if (!ground_known)
    text += L"地面高度：MSFS 沒有給，Blender 裡要自己對地面（或在 polaris-cam.ini 的 [motion] ground 填）。\n";
  else
    text += wformat(L"地面：在飛機基準點下方 %.2f m（%ls）。\n", ground,
                    std::isfinite(settings.ground) ? L"polaris-cam.ini" : L"MSFS 回報的離地高度");
  text += L"\n要打開資料夾嗎？";
  return text;
}

MotionTake::MotionTake() = default;
MotionTake::~MotionTake() {
  cancel_ = true;
  if (thread_.joinable())
    thread_.join();
}
bool MotionTake::active() const noexcept {
  return state_.load() == TakeState::running;
}
void MotionTake::cancel() noexcept {
  cancel_ = true;
}
void MotionTake::pause() noexcept {
  paused_ = true;
  cancel_ = true;
}
void MotionTake::set_session_locked(bool locked) noexcept {
  session_locked_ = locked;
}
void MotionTake::say(const std::wstring& text) {
  const std::lock_guard lock(mutex_);
  progress_ = text;
}
std::wstring MotionTake::progress() const {
  if (state_.load() != TakeState::running)
    return {};
  const std::lock_guard lock(mutex_);
  static const std::wstring head = L"運動控制：";
  if (!tag_.empty() && progress_.compare(0, head.size(), head) == 0)
    return L"運動控制 " + tag_ + L"：" + progress_.substr(head.size());
  return progress_;
}
std::wstring MotionTake::tag() const {
  if (state_.load() != TakeState::running)
    return {};
  const std::lock_guard lock(mutex_);
  return tag_;
}
bool MotionTake::result_waiting() const {
  const auto state = state_.load();
  if (state != TakeState::done && state != TakeState::failed)
    return false;
  const std::lock_guard lock(mutex_);
  return !reported_;
}
bool MotionTake::take_result(TakeOutput& out) {
  const auto state = state_.load();
  if (state != TakeState::done && state != TakeState::failed)
    return false;
  const std::lock_guard lock(mutex_);
  if (reported_)
    return false;
  reported_ = true;
  out = {};
  out.ok = state == TakeState::done;
  out.cancelled = cancelled_;
  out.paused = paused_out_;
  out.summary = summary_;
  out.folder = settings_.folder;
  out.take_stem = take_stem_;
  out.take_json = take_json_;
  out.failed_json = failed_json_;
  out.chaseplane_blocked = chaseplane_blocked_;
  out.failure_kind = out.ok ? FailureKind::none : failure_kind_;
  return true;
}
bool MotionTake::take_result(std::wstring& summary, bool& ok, std::wstring& folder) {
  TakeOutput out;
  if (!take_result(out))
    return false;
  summary = std::move(out.summary);
  ok = out.ok;
  folder = std::move(out.folder);
  return true;
}

bool MotionTake::start(Block* block, const TakeSettings& settings, std::wstring& why, FailureKind* refused) {
  const auto refuse = [&](FailureKind kind) {
    if (refused)
      *refused = kind;
    return false;
  };
  if (active()) {
    why = L"上一段還在錄。";
    return refuse(FailureKind::unknown);
  }
  if (!block) {
    why = L"和 MSFS 之間的運動控制連結開不起來。";
    return refuse(FailureKind::bridge_gone);
  }
  if (!fresh_heartbeat(block->bridge_heartbeat_ms, GetTickCount64(), 4000) || block->status.version != MotionVersion) {
    why = L"MSFS 裡的 Polaris Cam 沒有運動控制（要用這一版的安裝檔，並且把 MSFS 整個關掉重開）。";
    return refuse(FailureKind::bridge_gone);
  }
  Path path;
  if (!plan_take(settings, path, why))
    return refuse(FailureKind::bad_job);
  if (refused)
    *refused = FailureKind::none;
  if (thread_.joinable())
    thread_.join();
  block_ = block;
  settings_ = settings;
  path_ = path;
  cancel_ = false;
  paused_ = false;
  {
    const std::lock_guard lock(mutex_);
    progress_ = L"運動控制：開始";
    tag_ = take_tag(settings);
    summary_.clear();
    take_stem_.clear();
    take_json_.clear();
    failed_json_.clear();
    cancelled_ = false;
    paused_out_ = false;
    chaseplane_blocked_ = false;
    failure_kind_ = FailureKind::none;
    reported_ = false;
  }
  state_ = TakeState::running;
  thread_ = std::thread([this] { run(); });
  return true;
}

void MotionTake::run() {
  const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  timeBeginPeriod(1);
  std::wstring text;
  bool ok = false;
  std::wstring stem, json, failed;
  bool cancelled = false, chaseplane = false, paused = false;
  FailureKind kind = FailureKind::none;
  {
    Work work(*this);
    // Why, as a word: a cancel is a cancel whatever stopped the take, and a
    // window or pictures lost while Windows is locked are the lock's.
    const auto settle_kind = [&](FailureKind thrown) {
      cancelled = cancel_.load();
      paused = cancelled && paused_.load();
      kind = cancelled ? FailureKind::cancelled : with_session_lock(thrown, session_locked_.load());
    };
    try {
      work.refuse_if_addons();
      work.open();
      work.measure();
      work.record();
      // The camera back to the simulator before the files take their time.
      work.holding = false;
      work.write(false);
      work.capture.close();
      text = work.write_files();
      ok = true;
      stem = work.written_stem;
      json = work.written_json;
    } catch (const Stop& stop) {
      settle_kind(stop.kind);
      text = stop.why;
      try {
        text += work.diagnose();
        if (!paused && !work.write_failed(text, kind))
          text += L"\n\n失敗診斷檔沒有寫成（資料夾建不起來或磁碟滿了）。";
      } catch (...) {
      }
    } catch (const std::exception& error) {
      settle_kind(FailureKind::unknown);
      text = L"運動控制出錯：" + widen(error.what());
      try {
        text += work.diagnose();
        if (!paused && !work.write_failed(text, kind))
          text += L"\n\n失敗診斷檔沒有寫成（資料夾建不起來或磁碟滿了）。";
      } catch (...) {
      }
    }
    work.write(false);
    if (!ok) {
      failed = work.failed_path;
      chaseplane = work.addons.found;
    }
  }
  timeEndPeriod(1);
  if (SUCCEEDED(com))
    CoUninitialize();
  const std::lock_guard lock(mutex_);
  summary_ = text;
  if (ok) {
    take_stem_ = stem;
    take_json_ = json;
    failed_json_.clear();
    cancelled_ = false;
    paused_out_ = false;
    chaseplane_blocked_ = false;
    failure_kind_ = FailureKind::none;
  } else {
    take_stem_.clear();
    take_json_.clear();
    failed_json_ = failed;
    cancelled_ = cancelled;
    paused_out_ = paused;
    chaseplane_blocked_ = chaseplane;
    failure_kind_ = kind == FailureKind::none ? FailureKind::unknown : kind;
  }
  state_ = ok ? TakeState::done : TakeState::failed;
}
}  // namespace polaris_cam::motion
