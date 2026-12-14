// Polaris Cam: motion control, the bridge's hand on the simulator's main camera.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built into.
//
// While a window asks for a session (motion_link.hpp, Request; one that only
// looks reads the camera and neither takes nor moves it), a connection
// of its own to the simulator's SimConnect (not Taxi Cam's telemetry one,
// which never touches the camera) acquires the add-on camera and gives it
// each pose the window asks for, with SimConnect_CameraSet in the aircraft's
// referential. It also tells the window what it needs to check a take:
// - the simulator's frames ("Frame" system event), counted;
// - the camera read back on every frame (SimConnect_CameraGet), on the
//   aircraft and in the world: where the simulator says its camera is;
// - the aircraft's place and attitude, and its height above the ground;
// - the camera's status (acquired, or the simulator's own for a menu).
// When the window lets go, or stops writing for MotionStaleMs, the camera is
// released (SimConnect_CameraRelease: the view the user had comes back) and
// the connection closed.
//
// The SDK's pages, as read 2026-12-14 (the API is marked beta):
// https://docs.flightsimulator.com/msfs2024/retail/programming-apis/simconnect/api-reference/camera/camera-api/
// https://docs.flightsimulator.com/msfs2024/retail/programming-apis/simconnect/api-reference/camera/simconnect_cameraset/
// https://docs.flightsimulator.com/msfs2024/retail/programming-apis/simconnect/api-reference/structures-and-enumerations/simconnect_data_camera/
// https://docs.flightsimulator.com/msfs2024/retail/programming-apis/simconnect/api-reference/structures-and-enumerations/simconnect_camera_data_mask/
// They give no numbers for the packets' ids or the status's values, so the
// packets are told apart by their size as well, and what came is passed on
// as it is for the window's log.
//
// Everything here runs on one thread of its own (motion_camera_thread), or,
// in the self-test, on the caller's with a stand-in for SimConnect (Api).
#pragma once
#include <windows.h>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <iterator>
#include "../shared/motion_link.hpp"

namespace polaris_cam::motion {
// Set once the bridge has mapped the block (bridge_main.cpp); never unmapped.
inline std::atomic<Block*> bridge_block{nullptr};
inline void bridge_heartbeat(std::uint64_t now_ms) noexcept {
  if (auto* block = bridge_block.load(std::memory_order_acquire))
    block->bridge_heartbeat_ms = now_ms;
}
// A window that stopped writing has let the camera go.
// The window's heartbeat: long enough for one heavy encode (4K read-back +
// H.264) without the bridge releasing the camera mid-picture. The take also
// refreshes the heartbeat around each encode.
inline constexpr std::uint64_t MotionStaleMs = 8000;

// SimConnect's client, as the simulator ships it (SimConnect_internal.dll).
struct Api {
  HRESULT(WINAPI* open)(HANDLE*, const char*, HWND, DWORD, HANDLE, DWORD) = nullptr;
  HRESULT(WINAPI* close)(HANDLE) = nullptr;
  HRESULT(WINAPI* dispatch)(HANDLE, void**, DWORD*) = nullptr;  // SimConnect_GetNextDispatch
  HRESULT(WINAPI* define)(HANDLE, DWORD, const char*, const char*, DWORD, float, DWORD) = nullptr;
  HRESULT(WINAPI* request)(HANDLE, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD) = nullptr;
  HRESULT(WINAPI* subscribe)(HANDLE, DWORD, const char*) = nullptr;  // SimConnect_SubscribeToSystemEvent
  HRESULT(WINAPI* last_packet)(HANDLE, DWORD*) = nullptr;            // optional
  HRESULT(WINAPI* camera_acquire)(HANDLE, const char*) = nullptr;
  HRESULT(WINAPI* camera_release)(HANDLE, const char*) = nullptr;
  // The structure goes by value: 84 bytes, so by the address of a copy.
  HRESULT(WINAPI* camera_set)(HANDLE, CameraData, DWORD) = nullptr;
  HRESULT(WINAPI* camera_get)(HANDLE, DWORD) = nullptr;
  HRESULT(WINAPI* camera_get_status)(HANDLE) = nullptr;        // optional
  HRESULT(WINAPI* camera_subscribe_status)(HANDLE) = nullptr;  // optional
  HRESULT(WINAPI* camera_enable_flag)(HANDLE, DWORD) = nullptr;   // optional
  HRESULT(WINAPI* camera_disable_flag)(HANDLE, DWORD) = nullptr;  // optional
};
// SIMCONNECT_CAMERA_FLAG: leave both off so MSFS does not lift the camera
// above the ground/buildings or enable click interactions while we drive it.
inline constexpr DWORD CameraFlagInteraction = 0x01, CameraFlagAboveGround = 0x02;
// The simulator's own client: already in the process (Taxi Cam's telemetry
// loaded it), or from beside the simulator's image.
inline bool load_simconnect(Api& api) noexcept {
  HMODULE dll = GetModuleHandleW(L"SimConnect_internal.dll");
  if (!dll) {
    wchar_t path[32768]{};
    const DWORD length = GetModuleFileNameW(nullptr, path, 32768);
    wchar_t* slash = length && length < 32768 ? std::wcsrchr(path, L'\\') : nullptr;
    if (!slash || static_cast<std::size_t>(slash - path) + 25 >= 32768)
      return false;
    std::wcscpy(slash + 1, L"SimConnect_internal.dll");
    dll = LoadLibraryExW(path, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
  }
  if (!dll)
    return false;
  const auto find = [&](const char* name) { return GetProcAddress(dll, name); };
  api.open = reinterpret_cast<decltype(api.open)>(reinterpret_cast<void*>(find("SimConnect_Open")));
  api.close = reinterpret_cast<decltype(api.close)>(reinterpret_cast<void*>(find("SimConnect_Close")));
  api.dispatch = reinterpret_cast<decltype(api.dispatch)>(reinterpret_cast<void*>(find("SimConnect_GetNextDispatch")));
  api.define = reinterpret_cast<decltype(api.define)>(reinterpret_cast<void*>(find("SimConnect_AddToDataDefinition")));
  api.request = reinterpret_cast<decltype(api.request)>(reinterpret_cast<void*>(find("SimConnect_RequestDataOnSimObject")));
  api.subscribe = reinterpret_cast<decltype(api.subscribe)>(reinterpret_cast<void*>(find("SimConnect_SubscribeToSystemEvent")));
  api.last_packet = reinterpret_cast<decltype(api.last_packet)>(reinterpret_cast<void*>(find("SimConnect_GetLastSentPacketID")));
  api.camera_acquire = reinterpret_cast<decltype(api.camera_acquire)>(reinterpret_cast<void*>(find("SimConnect_CameraAcquire")));
  api.camera_release = reinterpret_cast<decltype(api.camera_release)>(reinterpret_cast<void*>(find("SimConnect_CameraRelease")));
  api.camera_set = reinterpret_cast<decltype(api.camera_set)>(reinterpret_cast<void*>(find("SimConnect_CameraSet")));
  api.camera_get = reinterpret_cast<decltype(api.camera_get)>(reinterpret_cast<void*>(find("SimConnect_CameraGet")));
  api.camera_get_status = reinterpret_cast<decltype(api.camera_get_status)>(reinterpret_cast<void*>(find("SimConnect_CameraGetStatus")));
  api.camera_subscribe_status =
      reinterpret_cast<decltype(api.camera_subscribe_status)>(reinterpret_cast<void*>(find("SimConnect_SubscribeToCameraStatusUpdate")));
  api.camera_enable_flag = reinterpret_cast<decltype(api.camera_enable_flag)>(reinterpret_cast<void*>(find("SimConnect_CameraEnableFlag")));
  api.camera_disable_flag = reinterpret_cast<decltype(api.camera_disable_flag)>(reinterpret_cast<void*>(find("SimConnect_CameraDisableFlag")));
  return api.open && api.close && api.dispatch && api.define && api.request && api.subscribe && api.camera_acquire && api.camera_release &&
         api.camera_set && api.camera_get;
}

// SimConnect's numbers used here: SIMCONNECT_RECV_ID (exception 1, quit 3,
// frame event 7, data of an object 8), SIMCONNECT_DATATYPE_FLOAT64 4,
// SIMCONNECT_PERIOD (once 1, each second 4).
namespace camera_detail {
inline constexpr DWORD RecvException = 1, RecvQuit = 3, RecvEventFrame = 7, RecvObjectData = 8;
inline constexpr DWORD Float64 = 4, PeriodOnce = 1, PeriodSecond = 4;
inline constexpr DWORD FrameEvent = 0x504D, AircraftDefinition = 0x504D, AircraftEachSecond = 0x504D, AircraftNow = 0x504E;
// The camera's packets came as 40 and 41 in the builds seen; a later build
// may count on.
inline bool camera_id(DWORD id) noexcept {
  return id >= 40 && id <= 47;
}
}  // namespace camera_detail

class CameraSession {
 public:
  using Loader = bool (*)(Api&) noexcept;
  explicit CameraSession(Loader loader = load_simconnect) noexcept : loader_(loader) {}
  CameraSession(const CameraSession&) = delete;
  CameraSession& operator=(const CameraSession&) = delete;
  // SimConnect sets it when a packet waits (null before the first session).
  HANDLE wake() const noexcept { return event_; }
  bool busy() const noexcept { return wanted_ != 0; }

  // One pass: what the window asks, what the simulator sent, the next step.
  void service(Block& block, std::uint64_t now_ms) noexcept {
    Request request;
    if (read_request(block, request))
      request_ = request;
    const bool live = request_.session != 0 && fresh_heartbeat(request_.heartbeat_ms, now_ms, MotionStaleMs);
    if (!live) {
      if (wanted_) {
        end(true);
        wanted_ = 0;
        s_ = {};
        s_.version = MotionVersion;
        s_.acquired = NoValue;
        publish(block);
      }
      if (s_.version != MotionVersion) {
        s_.version = MotionVersion;
        s_.acquired = NoValue;
        publish(block);
      }
      return;
    }
    if (request_.session != wanted_) {
      end(true);
      wanted_ = request_.session;
      look_ = request_.look != 0;
      s_ = {};
      s_.version = MotionVersion;
      s_.session = wanted_;
      s_.acquired = NoValue;
      begin(block);
      publish(block);
    }
    if (s_.state != bridge_open)
      return;
    bool changed = receive(now_ms);
    if (s_.state == bridge_open && !look_ && request_.step && request_.step != s_.applied_step) {
      give(request_);
      changed = true;
    }
    if (s_.state == bridge_open && !look_ && s_.acquired == camera_not_acquired && now_ms - acquire_ms_ >= 1000) {
      // Free, and not ours: asked for again (a menu or another add-on had it).
      acquire_ms_ = now_ms;
      camera_call(api_.camera_acquire(session_, "Polaris Cam"));
      if (api_.camera_get_status)
        camera_call(api_.camera_get_status(session_));
    }
    // Without frame events the camera is still read back, a few times a second.
    if (s_.state == bridge_open && !s_.frames && now_ms - readback_ms_ >= 50) {
      readback_ms_ = now_ms;
      ask_readbacks(now_ms);
    }
    if (changed)
      publish(block);
  }
  // The window is gone or the bridge is: the camera back, the connection closed.
  void stop(Block* block) noexcept {
    end(true);
    wanted_ = 0;
    s_ = {};
    s_.version = MotionVersion;
    s_.acquired = NoValue;
    if (block)
      publish(*block);
  }

 private:
  void publish(Block& block) const noexcept {
    write_status(block, [&](Status& out) {
      const std::size_t skip = offsetof(Status, version);
      std::memcpy(reinterpret_cast<unsigned char*>(&out) + skip, reinterpret_cast<const unsigned char*>(&s_) + skip, sizeof(Status) - skip);
    });
  }
  void fail(const char* why, HRESULT hr = S_OK) noexcept {
    if (FAILED(hr))
      std::snprintf(s_.error, sizeof(s_.error), "%s (0x%08lx)", why, static_cast<unsigned long>(hr));
    else
      std::snprintf(s_.error, sizeof(s_.error), "%s", why);
    end(true);
    s_.state = bridge_failed;
  }
  // A camera call's packet, so that an exception can be told to be about it
  // (0: this client does not say).
  DWORD camera_call(HRESULT) noexcept {
    DWORD id = 0;
    if (api_.last_packet && SUCCEEDED(api_.last_packet(session_, &id)) && id)
      camera_packets_[camera_packet_cursor_++ % std::size(camera_packets_)] = id;
    return id;
  }
  void begin(Block& block) noexcept {
    s_.state = bridge_opening;
    publish(block);
    if (!loaded_) {
      loaded_ = loader_ && loader_(api_);
      if (!loaded_) {
        fail("SimConnect_internal.dll or its camera functions were not found");
        return;
      }
    }
    if (!event_)
      event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    HRESULT hr = api_.open(&session_, "Polaris Cam motion control", nullptr, 0, event_, 0);
    if (FAILED(hr) || !session_) {
      session_ = nullptr;
      fail("SimConnect_Open failed", FAILED(hr) ? hr : E_FAIL);
      return;
    }
    using namespace camera_detail;
    // "Frame": every visual frame. Refused, the frames stay 0 and the window
    // counts its own pictures alone.
    api_.subscribe(session_, FrameEvent, "Frame");
    frame_packet_ = 0;
    if (api_.last_packet)
      api_.last_packet(session_, &frame_packet_);
    static constexpr struct {
      const char* name;
      const char* unit;
    } values[]{{"PLANE LATITUDE", "degrees"},        {"PLANE LONGITUDE", "degrees"},           {"PLANE ALTITUDE", "meters"},
               {"PLANE PITCH DEGREES", "degrees"},   {"PLANE BANK DEGREES", "degrees"},        {"PLANE HEADING DEGREES TRUE", "degrees"},
               {"PLANE ALT ABOVE GROUND", "meters"}, {"GROUND VELOCITY", "meters per second"}, {"SIM ON GROUND", "bool"}};
    static_assert(sizeof(Aircraft) == std::size(values) * sizeof(double));
    for (const auto& value : values)
      if (SUCCEEDED(hr))
        hr = api_.define(session_, AircraftDefinition, value.name, value.unit, Float64, 0, 0xffffffffu);
    if (SUCCEEDED(hr))
      hr = api_.request(session_, AircraftEachSecond, AircraftDefinition, 0, PeriodSecond, 0, 0, 0, 0);
    if (FAILED(hr)) {
      fail("the aircraft's place could not be asked for", hr);
      return;
    }
    if (api_.camera_subscribe_status)
      camera_call(api_.camera_subscribe_status(session_));
    // A session that only looks leaves the camera with whoever has it.
    if (!look_) {
      hr = api_.camera_acquire(session_, "Polaris Cam");
      camera_call(hr);
      if (FAILED(hr)) {
        fail("SimConnect_CameraAcquire failed", hr);
        return;
      }
      asked_ = true;
      // Default flags can lift the camera above the ground near terrain, or
      // let the sim steal the view for interactions: turn both off while we
      // hold the camera (SimConnect_CameraDisableFlag, after acquire).
      if (api_.camera_disable_flag)
        camera_call(api_.camera_disable_flag(session_, CameraFlagInteraction | CameraFlagAboveGround));
    }
    if (api_.camera_get_status)
      camera_call(api_.camera_get_status(session_));
    acquire_ms_ = GetTickCount64();
    readback_ms_ = 0;
    asks_[0] = asks_[1] = {};
    s_.state = bridge_open;
  }
  void end(bool release) noexcept {
    if (!session_)
      return;
    if (release && asked_)
      api_.camera_release(session_, "");
    asked_ = false;
    api_.close(session_);
    session_ = nullptr;
  }
  void give(const Request& request) noexcept {
    s_.applied_step = request.step;
    if (!valid_pose(request.pose)) {
      s_.applied_result = E_INVALIDARG;
      return;
    }
    const HRESULT hr = api_.camera_set(session_, camera_data(request.pose, request.convention), CameraMaskAllRotation);
    s_.applied_qpc_us = qpc_us();
    camera_call(hr);
    s_.applied_result = hr;
    s_.applied_frames = s_.frames;
    ++s_.sets;
    api_.request(session_, camera_detail::AircraftNow, camera_detail::AircraftDefinition, 0, camera_detail::PeriodOnce, 0, 0, 0, 0);
    if (!s_.frames)
      ask_readbacks(GetTickCount64());
  }
  // The camera in both referentials. Each referential's answers come in the
  // order asked, and say which referential they are of; an answer the
  // simulator refused (an exception about its packet) is not waited for, and
  // a queue nothing came back for in half a second starts again.
  void ask_readbacks(std::uint64_t now_ms) noexcept {
    for (const std::uint32_t referential : {ReferentialAircraft, ReferentialWorld}) {
      Asks& asks = asks_[referential == ReferentialWorld];
      asks.skip_refused();
      if (asks.asked - asks.answered >= std::size(asks.queue)) {
        if (now_ms - asks.answered_ms < 500)
          continue;
        asks.asked = asks.answered = 0;
      }
      if (asks.asked == asks.answered)
        asks.answered_ms = now_ms;
      const HRESULT hr = api_.camera_get(session_, referential);
      const DWORD packet = camera_call(hr);
      if (SUCCEEDED(hr))
        asks.queue[asks.asked++ % std::size(asks.queue)] = {s_.applied_step, packet, false};
    }
  }
  bool receive(std::uint64_t now_ms) noexcept {
    using namespace camera_detail;
    bool changed = false;
    for (unsigned count = 0; count < 256 && session_; ++count) {
      void* raw = nullptr;
      DWORD bytes = 0;
      if (FAILED(api_.dispatch(session_, &raw, &bytes)) || !raw || bytes < 12)
        break;
      DWORD head[6]{};
      std::memcpy(head, raw, bytes < sizeof(head) ? bytes : sizeof(head));
      const DWORD id = head[2];
      const auto* body = static_cast<const unsigned char*>(raw);
      if (!id)
        break;  // SIMCONNECT_RECV_ID_NULL: nothing waits
      changed = true;
      if (id == RecvException && bytes >= 20) {
        ++s_.exceptions;
        s_.last_exception = head[3];
        s_.last_exception_packet = head[4];
        if (head[4] && head[4] == frame_packet_)
          frame_packet_ = 0;  // no frame events from this simulator
        else
          for (const auto sent : camera_packets_)
            if (sent && sent == head[4]) {
              ++s_.camera_exceptions;
              break;
            }
        if (head[4])
          for (Asks& asks : asks_)
            for (std::uint64_t i = asks.answered; i < asks.asked; ++i)
              if (asks.queue[i % std::size(asks.queue)].packet == head[4])
                asks.queue[i % std::size(asks.queue)].refused = true;
      } else if (id == RecvQuit) {
        fail("the simulator closed the connection");
      } else if (id == RecvEventFrame && bytes >= 32 && head[4] == FrameEvent) {
        ++s_.frames;
        s_.frame_qpc_us = qpc_us();
        std::memcpy(&s_.frame_rate, body + 24, 4);
        std::memcpy(&s_.sim_speed, body + 28, 4);
        ask_readbacks(now_ms);
      } else if (id == RecvObjectData && bytes >= 40 + sizeof(Aircraft) && head[5] == AircraftDefinition) {
        std::memcpy(&s_.aircraft, body + 40, sizeof(Aircraft));
        ++s_.aircraft_samples;
      } else if (camera_id(id) && bytes == 12 + sizeof(CameraData)) {
        CameraData data;
        std::memcpy(&data, body + 12, sizeof(CameraData));
        const bool world = data.position_referential == ReferentialWorld;
        Asks& asks = asks_[world];
        asks.skip_refused();
        Readback& to = world ? s_.in_world : s_.on_aircraft;
        to.data = data;
        // Asked for when that step was the last given (so given before it, or
        // on the same pass); not asked for at all: no step.
        to.step = asks.answered < asks.asked ? asks.queue[asks.answered++ % std::size(asks.queue)].step : 0;
        asks.answered_ms = now_ms;
        to.frames = s_.frames;
        to.qpc_us = qpc_us();
        to.id = id;
        ++to.count;
      } else if (camera_id(id) && bytes >= 16 && bytes <= 24) {
        // SIMCONNECT_RECV_CAMERA_STATUS: dwSize/version/id (12) + acquiredState
        // (DWORD) + bGameControlled. MSVC BOOL is 4 bytes (total 20); a packed
        // bool is 1 byte (total 17). Accept both so status is not ignored.
        s_.acquired = head[3];
        if (bytes >= 20)
          s_.game_controlled = head[4] ? 1u : 0u;
        else if (bytes >= 17)
          s_.game_controlled = body[16] ? 1u : 0u;
        else
          s_.game_controlled = 0;
        s_.status_id = id;
        ++s_.status_packets;
      } else if (id > RecvObjectData || id == 5 || id == 6) {
        ++s_.unknown_packets;
        s_.last_unknown_id = id;
        s_.last_unknown_size = bytes;
      }
    }
    return changed;
  }

  Loader loader_ = nullptr;
  Api api_{};
  bool loaded_ = false;
  HANDLE event_ = nullptr;
  HANDLE session_ = nullptr;
  Request request_{};
  std::uint32_t wanted_ = 0;
  bool look_ = false;   // the session asked for only reads the camera
  bool asked_ = false;  // the camera was asked for (and is given back)
  Status s_{};
  std::uint64_t acquire_ms_ = 0, readback_ms_ = 0;
  DWORD frame_packet_ = 0;
  DWORD camera_packets_[32]{};
  unsigned camera_packet_cursor_ = 0;
  struct Asks {
    struct One {
      std::uint32_t step = 0;
      DWORD packet = 0;
      bool refused = false;
    } queue[16]{};
    std::uint64_t asked = 0, answered = 0, answered_ms = 0;
    void skip_refused() noexcept {
      while (answered < asked && queue[answered % std::size(queue)].refused)
        ++answered;
    }
  };
  Asks asks_[2]{};  // on the aircraft, in the world

 public:
  // For the self-test: a stand-in for SimConnect instead of the loaded one.
  void use(const Api& api) noexcept {
    api_ = api;
    loaded_ = true;
  }
};

// The bridge's thread for it, for as long as the simulator runs: asleep
// until a window asks for a session.
inline DWORD WINAPI motion_camera_thread(void*) noexcept {
  static CameraSession session;
  for (;;) {
    auto* block = bridge_block.load(std::memory_order_acquire);
    if (!block) {
      Sleep(250);
      continue;
    }
    session.service(*block, GetTickCount64());
    if (!session.busy())
      Sleep(50);
    else if (session.wake())
      WaitForSingleObject(session.wake(), 1);
    else
      Sleep(1);
  }
}
inline std::atomic<bool> motion_camera_started{};
inline void start_motion_camera() noexcept {
  if (motion_camera_started.exchange(true))
    return;
  if (HANDLE thread = CreateThread(nullptr, 0, motion_camera_thread, nullptr, 0, nullptr))
    CloseHandle(thread);
  else
    motion_camera_started = false;
}
}  // namespace polaris_cam::motion
