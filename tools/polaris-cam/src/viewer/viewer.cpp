// Polaris Cam: the window that shows and controls the broadcast cameras.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The bridge inside MSFS (Taxi Cam's, with src/graphics/broadcast_output.cpp)
// renders up to four camera views at the broadcast size and writes each into
// GPU textures shared by name. This window asks for them (size, pictures per
// second, which cameras, where they are mounted) through the shared block in
// src/shared/broadcast_link.hpp, shows them in a 2 x 2 preview, and opens one
// window per camera at exactly the picture's size for OBS to capture
// (Window Capture, method "Windows 10 (1903 and up)").
//
// Pictures are only ever copied GPU to GPU: opened here with Direct3D 11 and
// copied into each window's swap chain. Nothing is compiled here; only a
// preview cell's own copy has the cast's figures drawn over it (預覽人形框,
// Direct2D, 0.3.15): the cameras' textures, the output windows OBS captures,
// the back office's pictures, the replay and a take's recording never are.
#include <windows.h>
#include <windowsx.h>
#include <objidl.h>
#include <algorithm>
// GDI+ draws the window's antialiased shapes; its headers use the min/max macros.
namespace Gdiplus {
using std::max;
using std::min;
}  // namespace Gdiplus
#include <gdiplus.h>
#include <commctrl.h>
#include <commdlg.h>
#include <dwmapi.h>
#include <uxtheme.h>
#include <d3d11_1.h>
#include <d2d1_1.h>
#include <dwrite.h>
#include <dxgi1_2.h>
#include <shellapi.h>
#include <shlobj.h>
#include <tlhelp32.h>
#include <versionhelpers.h>
#include <wincrypt.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cwchar>
#include <optional>
#include <string>
#include <vector>
#include "../shared/broadcast_link.hpp"
#include "../shared/motion_link.hpp"
#include "../shared/version.hpp"
#include "camera_addons.hpp"
#include "motion_batch.hpp"
#include "motion_framing.hpp"
#include "motion_overlay.hpp"
#include "motion_settings.hpp"
#include "motion_take.hpp"
#include "motion_words.hpp"
#include "preview_pace.hpp"
#include "remote_stream.hpp"
#include "replay_buffer.hpp"
#include "replay_choice.hpp"
#include "replay_server.hpp"
#include "waiting_status.hpp"
#include "window_capture.hpp"
// MSVC's rpcndr.h defines `small` as char. This window uses that word as a name.
#ifdef small
#undef small
#endif

namespace {
using namespace polaris_cam;
namespace overlay = polaris_cam::motion::overlay;

constexpr wchar_t MainClass[] = L"PolarisCamMain";
constexpr wchar_t CellClass[] = L"PolarisCamCell";
constexpr wchar_t OutputClass[] = L"PolarisCamOutput";
constexpr wchar_t AppTitle[] = L"Polaris Cam";
constexpr double Pi = 3.14159265358979323846;

// Starting positions, roughly right for an A320-family cockpit and airframe
// (the Fenix A320's door camera in Taxi Cam is 9.4 m forward and 2.84 m up).
// Every aircraft model has its own reference point: they are places to start
// from and are meant to be nudged into place.
struct Preset {
  const wchar_t* name;
  Mount mount;
};
constexpr std::array<Preset, 6> Presets{{
    {L"二排中（駕駛艙後方正中）", {0.0, 2.25, 10.2, -10.0, 0.0, 1.45}},
    {L"機長側（左前往內看）", {-1.30, 2.05, 12.5, -5.0, 120.0, 1.30}},
    {L"副駕側（右前往內看）", {1.30, 2.05, 12.5, -5.0, -120.0, 1.30}},
    {L"機腹（往前看起落架）", {0.0, -1.55, 3.0, -6.0, 0.0, 1.40}},
    {L"尾翼（垂尾頂往前看）", {0.0, 8.3, -18.0, -16.0, 0.0, 0.95}},
    {L"客艙（艙門後往後看）", {0.0, 2.6, 9.0, -12.0, 180.0, 1.35}},
}};
constexpr int CustomPreset = static_cast<int>(Presets.size());
constexpr std::array<int, Feeds> DefaultPresets{0, 1, 3, 4};
constexpr std::array<unsigned, 10> FpsChoices{5, 10, 15, 20, 24, 25, 30, 40, 50, 60};
// The back office's H.264 size choices, in lines (remote_stream.hpp, set_quality).
constexpr std::array<std::uint32_t, 3> RemoteQualities{540, 720, 1080};
// The cameras' draw distance in metres; 0 as far as the main view.
struct DrawDistance {
  std::uint32_t metres;
  const wchar_t* name;
};
constexpr std::array<DrawDistance, 6> DrawDistances{{
    {0, L"同主畫面（最遠）"},
    {50000, L"50 公里"},
    {20000, L"20 公里"},
    {10000, L"10 公里"},
    {5000, L"5 公里"},
    {2000, L"2 公里"},
}};

enum ControlId : int {
  IdEnable = 100,
  IdSize1080,
  IdSize720,
  IdFps,
  IdSelect,
  IdWindows,
  IdStatus,
  IdHint,
  IdReset,
  IdMountTitle,
  IdRemote,
  IdRemoteUrl,
  IdRemoteStatus,
  IdGuard,
  IdDistance,
  IdSavePreset,
  IdAntialias,
  IdRemoteQuality,
  IdReplayCamera,
  IdReplayNote,
  IdFraming,  // 取景…: the framing panel (framing_open)
  IdCamera = 200,  // + feed
  IdPreset = 210,  // + feed
  IdField = 220,   // + 0..5
  IdSaveAs = 300,  // + preset: the menu of "存為預設"
  IdRestore = 320,  // + preset
};
// Every id is one control's or one menu item's alone: the ranges never meet.
static_assert(IdFraming < IdCamera && IdCamera + static_cast<int>(Feeds) <= IdPreset && IdPreset + static_cast<int>(Feeds) <= IdField &&
                  IdField + 6 <= IdSaveAs && IdSaveAs + CustomPreset <= IdRestore,
              "control ids overlap");

struct Settings {
  bool enabled = false;
  std::uint32_t height = 1080;
  std::uint32_t fps = DefaultFps;
  std::uint32_t mask = 1;
  bool windows = false;
  bool memory_guard = true;  // the cameras pause while graphics memory runs out
  std::uint32_t draw_distance = 0;  // one of DrawDistances
  bool antialias = true;  // FXAA over the pictures
  std::array<Mount, Feeds> mounts{};
  std::array<int, Feeds> presets = DefaultPresets;
  // The back office (remote_stream.hpp): sent there or not, and the link it gave.
  bool remote = false;
  std::wstring remote_url;
  // The back office's H.264 size: 540, 720 or 1080 lines (remote::set_quality).
  std::uint32_t remote_quality = remote::DefaultQuality;
  // The instant replay (replay_buffer.hpp, replay_server.hpp), in the ini's
  // [replay]: on, which cameras (bit 0 the first; the window's 落地重播 sets
  // one; only ticked ones, else the first ticked: replay_cameras; while the
  // broadcast is on), how long and how much memory, the port Polaris Navdata
  // asks on, and how many clips are kept.
  bool replay = true;
  std::uint32_t replay_mask = 1;
  std::uint32_t replay_seconds = 60;
  std::uint32_t replay_memory_mb = 128;
  std::uint32_t replay_port = replay::DefaultPort;
  std::uint32_t replay_keep = 20;
  std::uint32_t width() const noexcept { return height == 720 ? 1280u : 1920u; }
};

// Why a camera that should show a picture cannot (update_failure).
enum class FeedFailure {
  none,
  start,     // the bridge could not start it
  textures,  // its textures did not open in this window
};

struct Feed {
  std::uint32_t generation = 0;
  UINT width = 0, height = 0;
  std::array<ID3D11Texture2D*, Slots> textures{};
  std::uint64_t frames = 0;  // the picture on show
  unsigned shown_slot = NoSlot;  // and the texture it came from
  std::uint64_t shown_ms = 0;
  std::uint64_t counted = 0;  // pictures at the last rate sample
  double fps = 0;
  HWND cell = nullptr;
  IDXGISwapChain1* cell_chain = nullptr;
  HWND output = nullptr;
  IDXGISwapChain1* output_chain = nullptr;
  // Ends after this window's last copies from the slot named as being read
  // (end_copies): another slot is named only once the GPU has finished them,
  // as the bridge may write into a slot as soon as it is no longer named.
  ID3D11Query* copied = nullptr;
  // A picture is on show. It stays when the camera pauses (the simulator's
  // menu, a loading screen): a broadcast keeps its last picture.
  bool live = false;
  std::uint32_t refused = 0;  // the texture set whose failure to open is already in the log
  // While it has one, its cell says so and it shows no picture.
  FeedFailure failure = FeedFailure::none;
};

struct App {
  HINSTANCE instance = nullptr;
  HWND main = nullptr;
  HFONT font = nullptr, bold = nullptr, title = nullptr;
  UINT dpi = 96;
  LinkMapping link;
  HANDLE frame_event = nullptr;
  Settings settings;
  std::wstring aircraft;  // the key the mounts and the user's presets are saved under
  // The user's own position for each preset on this aircraft (load_presets);
  // none: the built-in one.
  std::array<std::optional<Mount>, Presets.size()> own_presets{};
  // The bridge's aircraft path and message, the last complete copy
  // read_status_text gave: a read during a write keeps these.
  char link_aircraft[sizeof(Status::aircraft)]{};
  char link_message[sizeof(Status::message)]{};
  std::array<Feed, Feeds> feeds;
  unsigned selected = 0;
  // Direct3D 11 on the simulator's GPU.
  IDXGIFactory2* factory = nullptr;
  ID3D11Device1* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  LUID adapter{};
  std::uint64_t gpu_retry_ms = 0;
  std::wstring gpu_error;
  std::uint32_t bridge_pid = 0;
  std::uint32_t bridge_guard = guard_off;  // the guard state last noted in the log
  std::uint64_t heartbeat_ms = 0, labels_ms = 0, rate_ms = 0;
  std::wstring status_text;
  // The colour of the dot by the status: 0 not connected, 1 connected, 2 live, 3 needs a look.
  int status_tone = 0;
  // The panel's surfaces as brushes, for the controls that paint their own background.
  HBRUSH panel_brush = nullptr, card_brush = nullptr, input_brush = nullptr, list_brush = nullptr;
  HFONT small = nullptr;
  bool filling = false;  // controls are being set from code
  bool ticking = false;  // tick() is running
  // The help line shows the keys (a click on it opens and closes them).
  bool hint_open = false;
  // The preview shown alone, large (a double click); Feeds: all four.
  unsigned enlarged = Feeds;
  // A mouse drag on a preview: which button, and where the cursor was.
  int drag = 0;  // 0 none, 1 turn (left button), 2 move (right button)
  POINT drag_at{};
  bool dragged = false;
  std::uint64_t keys_ms = 0;        // last pass of the held-key movement
  std::uint64_t mounts_dirty_ms = 0;  // unsaved mount changes since then; 0 none
  std::uint64_t remote_dirty_ms = 0;  // the link typed in since then and not used yet; 0 none
  std::wstring remote_status;
  std::wstring replay_note;  // what 落地重播's note says now (remote_cams), "!" after it in orange
} app;
// The last minute of each replay camera's H.264 (defined before remote_stream,
// which keeps its pictures there, so it goes after it).
replay::ReplayBuffer replay_buffer;
// The cameras sent to the back office, off the window's thread.
remote::RemoteStream remote_stream;
// Polaris Navdata's door to the replay, on 127.0.0.1.
replay::ReplayServer replay_server{replay_buffer};
// Motion control's feasibility test (motion_take.hpp): the block shared with
// the bridge, and the take, started from the window's system menu.
motion::MotionMapping motion_link;
motion::MotionTake motion_take;
// The single take's path, look and target (motion_words.hpp), as the checklist
// said them: its result and failure say them again.
std::wstring motion_take_words;
constexpr UINT IdMotionTake = 0x1230;       // a system-menu command: the low four bits are Windows'
constexpr UINT MotionResult = WM_APP + 21;  // a take has ended: its summary is shown
// The path's ends from the simulator's own view, and back to a camera's mount.
constexpr UINT IdMotionStart = 0x1240, IdMotionEnd = 0x1250, IdMotionMount = 0x1260;
// An orbit's target, and the submenu of where its camera looks ([motion] orbit_look).
constexpr UINT IdMotionTarget = 0x1270, IdMotionOrbitFrame = 0x1280, IdMotionOrbitCenter = 0x1290, IdMotionOrbitFixed = 0x12A0;
HMENU motion_orbit_look_menu = nullptr;
// A curve's keys, and the submenu of where its camera looks ([motion] curve_look).
constexpr UINT IdMotionKey = 0x12B0, IdMotionKeysClear = 0x12C0, IdMotionCurveKeys = 0x12D0, IdMotionCurveTarget = 0x12E0,
               IdMotionCurveTangent = 0x12F0;
HMENU motion_curve_look_menu = nullptr;
// A batch of takes from batch\queue (motion_batch.hpp). 0x1300: after the curve's 0x1230..0x12F0, the low four
// bits Windows', below SC_SIZE (0xF000).
constexpr UINT IdMotionBatch = 0x1300;
constexpr UINT IdMotionWatch = 0x1310;      // 常駐等待批次佇列（Watch）, checked while it runs
constexpr UINT IdMotionFraming = 0x1320;    // 運動控制：打開取景微調面板 (framing_open)
constexpr UINT IdMotionMap = 0x1330;        // 運動控制：打開取景俯視圖 (map_open, 0.3.15)
// 定點錄影 (path=fixed, 0.3.15): the start read from MSFS's view with the path made fixed, and the
// submenu of [motion] path= (運動控制：路徑, ticked as the ini says each time it opens).
constexpr UINT IdMotionFixed = 0x1340, IdMotionPathMount = 0x1350, IdMotionPathMarks = 0x1360, IdMotionPathOrbit = 0x1370,
               IdMotionPathCurve = 0x1380, IdMotionPathFixed = 0x1390;
HMENU motion_path_menu = nullptr;
constexpr UINT MotionMarked = WM_APP + 22;  // the simulator's camera has been read (or could not be)
constexpr UINT MotionBatchDone = WM_APP + 23;  // a batch has ended: one summary is shown
void motion_tick(std::uint64_t now);
// The framing panel (取景微調面板): shown again with the selected camera's
// mount (framing_fill), and with [motion]'s marks (framing_marks_refresh).
void framing_fill();
void framing_marks_refresh();
void framing_open();
// The top-down framing map (取景俯視圖, 0.3.15): opened from the framing panel
// or the system menu, redrawn when what it shows has changed (map_tick).
void map_open();
void map_tick(std::uint64_t now);
HWND map_window();

template <typename T>
void drop(T*& object) noexcept {
  if (object)
    object->Release();
  object = nullptr;
}
// What happened, for a report: polaris-cam.log beside the settings (ini_path).
// Each run is added to the end under a line with its date, so the run before a
// restart is still there; past 1 MB the file becomes polaris-cam.previous.log
// before a run starts a new one. Events only, never a line per picture.
FILE* log_file = nullptr;
void note(const wchar_t* format, ...) {
  if (!log_file)
    return;
  SYSTEMTIME time{};
  GetLocalTime(&time);
  std::fwprintf(log_file, L"%02u:%02u:%02u.%03u  ", time.wHour, time.wMinute, time.wSecond, time.wMilliseconds);
  va_list arguments;
  va_start(arguments, format);
  std::vfwprintf(log_file, format, arguments);
  va_end(arguments);
  std::fputwc(L'\n', log_file);
  std::fflush(log_file);
}
int px(int value) noexcept {
  return MulDiv(value, static_cast<int>(app.dpi), 96);
}

// --- saved settings -------------------------------------------------------
// %APPDATA%\Polaris Cam\polaris-cam.ini, or the folder POLARIS_CAM_SETTINGS
// names: the build's window test sets it, so that it never touches the
// settings of the person who runs it.
std::wstring ini_path() {
  if (const DWORD length = GetEnvironmentVariableW(L"POLARIS_CAM_SETTINGS", nullptr, 0); length > 1) {
    std::wstring path(length, L'\0');
    path.resize(GetEnvironmentVariableW(L"POLARIS_CAM_SETTINGS", path.data(), length));
    while (!path.empty() && (path.back() == L'\\' || path.back() == L'/'))
      path.pop_back();
    if (!path.empty()) {
      CreateDirectoryW(path.c_str(), nullptr);
      return path + L"\\polaris-cam.ini";
    }
  }
  wchar_t folder[MAX_PATH]{};
  if (FAILED(SHGetFolderPathW(nullptr, CSIDL_APPDATA | CSIDL_FLAG_CREATE, nullptr, SHGFP_TYPE_CURRENT, folder)))
    return L"polaris-cam.ini";
  std::wstring path = std::wstring(folder) + L"\\Polaris Cam";
  CreateDirectoryW(path.c_str(), nullptr);
  return path + L"\\polaris-cam.ini";
}
// "SimObjects\Airplanes\FNX_32X\presets\..." -> "fnx_32x"; "default" without one.
std::wstring aircraft_key(const char* path) {
  std::string text(path, strnlen(path, 259));
  for (auto& c : text)
    c = c == '\\' ? '/' : c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c;
  const auto at = text.find("airplanes/");
  if (at == std::string::npos)
    return L"default";
  auto name = text.substr(at + 10);
  name = name.substr(0, name.find('/'));
  std::wstring key;
  for (const char c : name)
    key += (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' ? static_cast<wchar_t>(c) : L'_';
  return key.empty() ? L"default" : key;
}
// --- presets -------------------------------------------------------------
// Each preset can be replaced by a position of the user's own, for the
// aircraft that is loaded (every model has its own reference point):
// [presets:<aircraft>] preset1..preset6, as right,up,forward,pitch,yaw,fov.
std::wstring presets_section() {
  return L"presets:" + (app.aircraft.empty() ? std::wstring(L"default") : app.aircraft);
}
void load_presets() {
  const auto path = ini_path();
  const auto section = presets_section();
  for (std::size_t i = 0; i < Presets.size(); ++i) {
    wchar_t name[16], text[160]{};
    std::swprintf(name, 16, L"preset%u", static_cast<unsigned>(i + 1));
    GetPrivateProfileStringW(section.c_str(), name, L"", text, 160, path.c_str());
    Mount mount{};
    app.own_presets[i].reset();
    if (std::swscanf(text, L"%lf,%lf,%lf,%lf,%lf,%lf", &mount[0], &mount[1], &mount[2], &mount[3], &mount[4], &mount[5]) == 6 &&
        valid_mount(mount.data()))
      app.own_presets[i] = mount;
  }
}
void save_preset(std::size_t i) {
  wchar_t name[16], text[160];
  std::swprintf(name, 16, L"preset%u", static_cast<unsigned>(i + 1));
  const auto section = presets_section();
  if (const auto& own = app.own_presets[i]) {
    const auto& m = *own;
    std::swprintf(text, 160, L"%.3f,%.3f,%.3f,%.2f,%.2f,%.4f", m[0], m[1], m[2], m[3], m[4], m[5]);
    WritePrivateProfileStringW(section.c_str(), name, text, ini_path().c_str());
  } else {
    WritePrivateProfileStringW(section.c_str(), name, nullptr, ini_path().c_str());  // back to the built-in one
  }
}
// Where a preset puts a camera on this aircraft.
Mount preset_mount(int preset) {
  const auto i = static_cast<std::size_t>(preset);
  return app.own_presets[i] ? *app.own_presets[i] : Presets[i].mount;
}
// "二排中", without the built-in description.
std::wstring preset_short(std::size_t i) {
  const std::wstring name = Presets[i].name;
  return name.substr(0, name.find(L'（'));
}
// What the lists show: the built-in description, or that it is the user's own.
std::wstring preset_label(std::size_t i) {
  return app.own_presets[i] ? preset_short(i) + L"（自己調的）" : std::wstring(Presets[i].name);
}

void load_mounts(const std::wstring& key) {
  const auto path = ini_path();
  const auto section = L"mounts:" + key;
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t name[16], text[160]{};
    std::swprintf(name, 16, L"camera%u", feed + 1);
    GetPrivateProfileStringW(section.c_str(), name, L"", text, 160, path.c_str());
    Mount mount{};
    int preset = CustomPreset;
    if (std::swscanf(text, L"%d,%lf,%lf,%lf,%lf,%lf,%lf", &preset, &mount[0], &mount[1], &mount[2], &mount[3], &mount[4], &mount[5]) == 7 &&
        valid_mount(mount.data())) {
      app.settings.mounts[feed] = mount;
      app.settings.presets[feed] = preset >= 0 && preset <= CustomPreset ? preset : CustomPreset;
    } else {
      app.settings.presets[feed] = DefaultPresets[feed];
      app.settings.mounts[feed] = preset_mount(DefaultPresets[feed]);
    }
  }
}
void save_mounts() {
  const auto path = ini_path();
  const auto section = L"mounts:" + (app.aircraft.empty() ? std::wstring(L"default") : app.aircraft);
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t name[16], text[160];
    const auto& m = app.settings.mounts[feed];
    std::swprintf(name, 16, L"camera%u", feed + 1);
    std::swprintf(text, 160, L"%d,%.3f,%.3f,%.3f,%.2f,%.2f,%.4f", app.settings.presets[feed], m[0], m[1], m[2], m[3], m[4], m[5]);
    WritePrivateProfileStringW(section.c_str(), name, text, path.c_str());
  }
}
// --- the back-office link ------------------------------------------------------
// The link is the cameras' key: whoever holds it can publish to that channel.
// It is kept apart from polaris-cam.ini (in %APPDATA%, which travels with
// profile sync and backups), encrypted for this Windows user (DPAPI,
// CurrentUser) in %LOCALAPPDATA%\Polaris Cam\remote-link.bin, or beside the
// ini in the folder POLARIS_CAM_SETTINGS names. Without DPAPI it is kept for
// this run only, never in plain text.
constexpr wchar_t LinkEntropy[] = L"Polaris Cam back-office link";
std::wstring link_path() {
  if (const DWORD length = GetEnvironmentVariableW(L"POLARIS_CAM_SETTINGS", nullptr, 0); length > 1) {
    const auto ini = ini_path();
    return ini.substr(0, ini.find_last_of(L'\\') + 1) + L"remote-link.bin";
  }
  wchar_t folder[MAX_PATH]{};
  if (FAILED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA | CSIDL_FLAG_CREATE, nullptr, SHGFP_TYPE_CURRENT, folder)))
    return {};
  std::wstring path = std::wstring(folder) + L"\\Polaris Cam";
  CreateDirectoryW(path.c_str(), nullptr);
  return path + L"\\remote-link.bin";
}
DATA_BLOB link_entropy() {
  return {static_cast<DWORD>(sizeof(LinkEntropy)), reinterpret_cast<BYTE*>(const_cast<wchar_t*>(LinkEntropy))};
}
// The link as last stored (or read), so that an unchanged link is not written again.
std::wstring stored_link;
bool stored_link_known = false;
std::wstring load_remote_link() {
  const auto path = link_path();
  if (path.empty())
    return {};
  const HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return {};
  std::string blob(64 * 1024, '\0');
  DWORD read = 0;
  const bool ok = ReadFile(file, blob.data(), static_cast<DWORD>(blob.size()), &read, nullptr) && read > 0 && read < blob.size();
  CloseHandle(file);
  if (!ok)
    return {};
  DATA_BLOB in{read, reinterpret_cast<BYTE*>(blob.data())}, entropy = link_entropy(), plain{};
  if (!CryptUnprotectData(&in, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
    note(L"remote link: could not be decrypted (0x%08lx); it has to be pasted again", GetLastError());
    return {};
  }
  std::wstring url;
  if (plain.cbData % sizeof(wchar_t) == 0 && plain.cbData <= 8192 * sizeof(wchar_t))
    url.assign(reinterpret_cast<const wchar_t*>(plain.pbData), plain.cbData / sizeof(wchar_t));
  SecureZeroMemory(plain.pbData, plain.cbData);
  LocalFree(plain.pbData);
  return url;
}
// Stores the link (an empty one removes the file). False when it could not be
// encrypted or written: it is then kept for this run only.
bool save_remote_link(const std::wstring& url) {
  if (stored_link_known && url == stored_link)
    return true;
  const auto path = link_path();
  if (path.empty())
    return false;
  if (url.empty()) {
    if (!DeleteFileW(path.c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND)
      return false;
  } else {
    DATA_BLOB in{static_cast<DWORD>(url.size() * sizeof(wchar_t)), reinterpret_cast<BYTE*>(const_cast<wchar_t*>(url.data()))},
        entropy = link_entropy(), sealed{};
    if (!CryptProtectData(&in, L"Polaris Cam", &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &sealed)) {
      note(L"remote link: DPAPI refused it (0x%08lx); kept for this run only", GetLastError());
      return false;
    }
    // Written beside it first, then put in its place: never half a file.
    const auto temporary = path + L".new";
    const HANDLE file = CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    DWORD written = 0;
    const bool ok = file != INVALID_HANDLE_VALUE && WriteFile(file, sealed.pbData, sealed.cbData, &written, nullptr) && written == sealed.cbData;
    if (file != INVALID_HANDLE_VALUE)
      CloseHandle(file);
    LocalFree(sealed.pbData);
    if (!ok || !MoveFileExW(temporary.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      DeleteFileW(temporary.c_str());
      note(L"remote link: could not be written; kept for this run only");
      return false;
    }
  }
  stored_link = url;
  stored_link_known = true;
  return true;
}

void load_settings() {
  const auto path = ini_path();
  auto& s = app.settings;
  s.enabled = GetPrivateProfileIntW(L"general", L"enabled", 0, path.c_str()) == 1;
  s.height = GetPrivateProfileIntW(L"general", L"height", 1080, path.c_str()) == 720 ? 720u : 1080u;
  s.fps = std::clamp<std::uint32_t>(GetPrivateProfileIntW(L"general", L"fps", DefaultFps, path.c_str()), MinimumFps, MaximumFps);
  s.mask = GetPrivateProfileIntW(L"general", L"cameras", 1, path.c_str()) & ((1u << Feeds) - 1);
  if (!s.mask)
    s.mask = 1;
  s.windows = GetPrivateProfileIntW(L"general", L"windows", 0, path.c_str()) == 1;
  s.remote = GetPrivateProfileIntW(L"remote", L"enabled", 0, path.c_str()) == 1;
  s.remote_quality = remote::valid_quality(
      static_cast<unsigned>(GetPrivateProfileIntW(L"remote", L"quality", remote::DefaultQuality, path.c_str())));
  {
    // Before 0.3.1 the link was in the ini in plain text: moved to the
    // encrypted file, then taken out of the ini.
    wchar_t url[2048]{};
    GetPrivateProfileStringW(L"remote", L"url", L"", url, 2048, path.c_str());
    if (url[0]) {
      s.remote_url = url;
      if (save_remote_link(s.remote_url))
        WritePrivateProfileStringW(L"remote", L"url", nullptr, path.c_str());
    } else {
      s.remote_url = load_remote_link();
      stored_link = s.remote_url;
      stored_link_known = true;
    }
    SecureZeroMemory(url, sizeof(url));
  }
  s.replay = GetPrivateProfileIntW(L"replay", L"enabled", 1, path.c_str()) != 0;
  s.replay_mask = static_cast<std::uint32_t>(GetPrivateProfileIntW(L"replay", L"cameras", 1, path.c_str())) & ((1u << Feeds) - 1);
  if (!s.replay_mask)
    s.replay_mask = 1;  // (enabled=0 turns it off)
  s.replay_seconds = std::clamp<std::uint32_t>(GetPrivateProfileIntW(L"replay", L"seconds", 60, path.c_str()), 10, 300);
  s.replay_memory_mb = std::clamp<std::uint32_t>(GetPrivateProfileIntW(L"replay", L"memory_mb", 128, path.c_str()), 16, 1024);
  {
    const auto port = static_cast<std::uint32_t>(GetPrivateProfileIntW(L"replay", L"port", replay::DefaultPort, path.c_str()));
    s.replay_port = port >= 1024 && port <= 65535 ? port : replay::DefaultPort;
  }
  s.replay_keep = std::clamp<std::uint32_t>(GetPrivateProfileIntW(L"replay", L"keep", 20, path.c_str()), 1, 200);
  s.memory_guard = GetPrivateProfileIntW(L"general", L"memory_guard", 1, path.c_str()) != 0;
  s.antialias = GetPrivateProfileIntW(L"general", L"antialias", 1, path.c_str()) != 0;
  const auto distance = static_cast<std::uint32_t>(GetPrivateProfileIntW(L"general", L"draw_distance", 0, path.c_str()));
  s.draw_distance = 0;
  for (const auto& choice : DrawDistances)
    if (choice.metres == distance)
      s.draw_distance = distance;
  app.aircraft = L"default";
  load_presets();
  load_mounts(app.aircraft);
}
void save_settings() {
  const auto path = ini_path();
  const auto& s = app.settings;
  const auto put = [&](const wchar_t* name, unsigned value) {
    wchar_t text[16];
    std::swprintf(text, 16, L"%u", value);
    WritePrivateProfileStringW(L"general", name, text, path.c_str());
  };
  put(L"enabled", s.enabled ? 1 : 0);
  put(L"height", s.height);
  put(L"fps", s.fps);
  put(L"cameras", s.mask);
  put(L"windows", s.windows ? 1 : 0);
  put(L"memory_guard", s.memory_guard ? 1 : 0);
  put(L"draw_distance", s.draw_distance);
  put(L"antialias", s.antialias ? 1 : 0);
  WritePrivateProfileStringW(L"remote", L"enabled", s.remote ? L"1" : L"0", path.c_str());
  {
    wchar_t quality[8];
    std::swprintf(quality, 8, L"%u", s.remote_quality);
    WritePrivateProfileStringW(L"remote", L"quality", quality, path.c_str());
  }
  save_remote_link(s.remote_url);  // not in the ini (load_remote_link)
  {
    // Written as they are, so they can be found and changed in the ini.
    const auto replay_put = [&](const wchar_t* name, unsigned value) {
      wchar_t text[16];
      std::swprintf(text, 16, L"%u", value);
      WritePrivateProfileStringW(L"replay", name, text, path.c_str());
    };
    replay_put(L"enabled", s.replay ? 1 : 0);
    replay_put(L"cameras", s.replay_mask);
    replay_put(L"seconds", s.replay_seconds);
    replay_put(L"memory_mb", s.replay_memory_mb);
    replay_put(L"port", s.replay_port);
    replay_put(L"keep", s.replay_keep);
  }
  save_mounts();
}

// --- the link ------------------------------------------------------------
void write_link() {
  auto* link = app.link.get();
  if (!link)
    return;
  const auto& s = app.settings;
  app.heartbeat_ms = GetTickCount64();
  write_control(*link, [&](Control& c) {
    c.enabled = s.enabled ? 1 : 0;
    c.width = s.width();
    c.height = s.height;
    c.fps = s.fps;
    c.feed_mask = s.mask;
    c.use_mounts = 1;
    c.memory_guard = s.memory_guard ? 1 : 0;
    c.draw_distance_m = s.draw_distance;
    c.antialias = s.antialias ? 1 : 0;
    c.heartbeat_ms = app.heartbeat_ms;
    for (unsigned feed = 0; feed < Feeds; ++feed)
      for (unsigned i = 0; i < 6; ++i)
        c.mounts[feed][i] = s.mounts[feed][i];
  });
}
bool bridge_present(std::uint64_t now) {
  const auto* link = app.link.get();
  return link && link->status.pid && fresh_heartbeat(link->status.heartbeat_ms, now, StatusStaleMs);
}

// --- the cast and the aircraft's outline (0.3.15) -------------------------------------
// The two files the top-down map (取景俯視圖) and the previews' figures
// (預覽人形框) are drawn from (motion_overlay.hpp): read when the window
// starts and again on 重新載入 or a file chosen in the map, and kept here, so
// that a preview's picture is drawn over without a file being read. The ini's
// [framing] says where they are (cast=, outline=: empty is cast.json and
// aircraft_outline.json in %LOCALAPPDATA%\Polaris Cam), whether the previews
// draw figures (figures=: 1 unless 0) and which angle MSFS's fov is
// (fov_axis=: vertical, as the takes have measured, unless horizontal or
// diagonal). They are read with GetPrivateProfileStringW and never written
// for being read: only a file chosen in the map or its tick box writes its
// key, and not while a batch runs (polaris-cam.ini is the batch's to read).
struct Scene {
  std::wstring cast_path, outline_path;
  // Chosen while a batch ran: not written, used until the window closes.
  std::wstring cast_chosen, outline_chosen;
  bool figures_held = false;
  overlay::CastRead cast;
  overlay::OutlineRead outline;  // the file's; when it is not read the map draws the schematic
  overlay::OutlineRead schematic = overlay::schematic_outline();
  bool figures = true;
  unsigned fov_axis = motion::fov_vertical;
  std::wstring axis_said;  // fov_axis= not understood
  std::uint64_t generation = 0;  // one more on every load
} scene;
std::wstring framing_key(const wchar_t* key) {
  wchar_t text[1024]{};
  GetPrivateProfileStringW(L"framing", key, L"", text, 1024, ini_path().c_str());
  return text;
}
// %LOCALAPPDATA%\Polaris Cam (not made: only read from here).
std::wstring local_folder() {
  wchar_t folder[MAX_PATH]{};
  if (FAILED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, folder)))
    return {};
  return std::wstring(folder) + L"\\Polaris Cam";
}
const overlay::OutlineRead& scene_outline() {
  return scene.outline.ok ? scene.outline : scene.schematic;
}
void scene_load(const wchar_t* why) {
  const auto ini = ini_path();
  const auto base = ini.substr(0, ini.find_last_of(L'\\'));
  const auto folder = local_folder();
  scene.cast_path = !scene.cast_chosen.empty() ? scene.cast_chosen
                                               : overlay::resolve_framing_path(framing_key(L"cast"), base, folder + L"\\" + overlay::CastFileName);
  scene.outline_path = !scene.outline_chosen.empty()
                           ? scene.outline_chosen
                           : overlay::resolve_framing_path(framing_key(L"outline"), base, folder + L"\\" + overlay::OutlineFileName);
  scene.cast = overlay::load_cast(scene.cast_path);
  scene.outline = overlay::load_outline(scene.outline_path);
  if (!scene.figures_held) {
    const auto figures = framing_key(L"figures");
    scene.figures = !(figures == L"0" || figures == L"off" || figures == L"false" || figures == L"no");
  }
  unsigned axis = motion::fov_vertical;
  const auto axis_text = framing_key(L"fov_axis");
  scene.axis_said.clear();
  if (!overlay::parse_fov_axis(axis_text, axis)) {
    axis = motion::fov_vertical;
    scene.axis_said = L"[framing] fov_axis=" + axis_text + L" 讀不懂（vertical、horizontal 或 diagonal），用 vertical。";
  }
  scene.fov_axis = axis;
  ++scene.generation;
  note(L"framing scene (%ls): cast %ls: %ls; outline %ls: %ls; figures %d, fov %hs", why, scene.cast_path.c_str(),
       scene.cast.ok ? (std::to_wstring(scene.cast.members.size()) + L" characters").c_str() : scene.cast.why.c_str(), scene.outline_path.c_str(),
       scene.outline.ok ? (std::to_wstring(scene.outline.polygons.size()) + L" polygons").c_str() : scene.outline.why.c_str(),
       scene.figures ? 1 : 0, motion::fov_axis_name(scene.fov_axis));
}
std::wstring scene_cast_words() {
  const auto file = overlay::file_part(scene.cast_path);
  if (scene.cast.ok)
    return L"角色：" + file + L"，" + std::to_wstring(scene.cast.members.size()) + L" 位" +
           (scene.cast.note.empty() ? L"" : L"（" + scene.cast.note + L"）");
  if (scene.cast.missing)
    return L"角色：沒有 " + file + L"（用 polaris_cam_cast_export.py 匯出，或按「選擇角色檔…」）";
  return L"角色檔 " + file + L" 沒有讀進來：" + scene.cast.why;
}
std::wstring scene_outline_words() {
  const auto file = overlay::file_part(scene.outline_path);
  if (scene.outline.ok)
    return L"輪廓：" + file + (scene.outline.name.empty() ? L"" : L"（" + scene.outline.name + L"）");
  if (scene.outline.missing)
    return L"輪廓：沒有 " + file + L"，畫通用示意圖";
  return L"輪廓檔 " + file + L" 沒有讀進來（" + scene.outline.why + L"），畫通用示意圖";
}
// The ground under the aircraft, metres up from its reference point: the
// outline's (flight_model.cfg's static_cg_height), else where the cast stands.
bool scene_ground(double& up) {
  if (scene.outline.ok && scene.outline.has_ground) {
    up = -scene.outline.ground;
    return true;
  }
  if (!scene.cast.ok || scene.cast.members.empty())
    return false;
  std::vector<double> feet;
  for (const auto& member : scene.cast.members)
    feet.push_back(member.up);
  std::nth_element(feet.begin(), feet.begin() + static_cast<std::ptrdiff_t>(feet.size() / 2), feet.end());
  up = feet[feet.size() / 2];
  return true;
}

// --- the previews' figures (預覽人形框, 0.3.15) -----------------------------------------------
// Direct2D on the window's own Direct3D 11 device (made with BGRA support),
// drawing into a preview cell's back buffer after the picture is copied
// there: what each Cam camera has of the cast in its picture, as a figure
// standing at each one's feet, green in the picture, orange at its edge, with
// its name. Never into a camera's texture: the output windows, the back
// office, the replay and a take go on with the picture as it was sent.
struct FigureLayer {
  ID2D1Factory1* factory = nullptr;
  IDWriteFactory* write = nullptr;
  ID2D1Device* device = nullptr;
  ID2D1DeviceContext* context = nullptr;
  ID2D1SolidColorBrush* brush = nullptr;
  IDWriteTextFormat* text = nullptr;
  float text_size = 0;
  bool broken = false;  // not made on this device (said once): no figures until the device is opened again
} figure_layer;
// What is made on the device goes with it (close_gpu); the factories stay.
void figure_layer_release() {
  auto& f = figure_layer;
  drop(f.text);
  f.text_size = 0;
  drop(f.brush);
  drop(f.context);
  drop(f.device);
  f.broken = false;
}

// --- Direct3D 11 ---------------------------------------------------------
void close_chain(IDXGISwapChain1*& chain) {
  drop(chain);
}
void close_textures(Feed& feed) {
  for (auto& texture : feed.textures)
    drop(texture);
  feed.generation = 0;
  feed.frames = 0;
  feed.shown_slot = NoSlot;
}
void close_gpu() {
  figure_layer_release();       // the figures' Direct2D is on this device
  remote_stream.release_gpu();  // its copies are on this device
  for (auto& feed : app.feeds) {
    drop(feed.copied);
    close_textures(feed);
    close_chain(feed.cell_chain);
    close_chain(feed.output_chain);
    feed.live = false;
  }
  if (app.context)
    app.context->ClearState();
  drop(app.context);
  drop(app.device);
  drop(app.factory);
  app.adapter = {};
}
// The device has to be on the adapter the simulator renders on: its textures
// cannot be opened from another one.
bool open_gpu(LUID luid) {
  if (app.device && app.adapter.LowPart == luid.LowPart && app.adapter.HighPart == luid.HighPart)
    return true;
  close_gpu();
  IDXGIFactory2* factory = nullptr;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) {
    app.gpu_error = L"無法建立 DXGI。";
    return false;
  }
  IDXGIAdapter1* adapter = nullptr;
  for (UINT index = 0; factory->EnumAdapters1(index, &adapter) != DXGI_ERROR_NOT_FOUND; ++index) {
    DXGI_ADAPTER_DESC1 desc{};
    if (SUCCEEDED(adapter->GetDesc1(&desc)) && desc.AdapterLuid.LowPart == luid.LowPart && desc.AdapterLuid.HighPart == luid.HighPart)
      break;
    drop(adapter);
  }
  // The build's self-test runs on the software adapter, which a second
  // process may see under another number.
  wchar_t software[4]{};
  const bool software_allowed = GetEnvironmentVariableW(L"POLARIS_CAM_WARP", software, 4) > 0;
  if (!adapter && !software_allowed) {
    drop(factory);
    app.gpu_error = L"找不到模擬器使用的顯示卡。";
    note(L"gpu: no adapter %08lx:%08lx", static_cast<unsigned long>(luid.HighPart), static_cast<unsigned long>(luid.LowPart));
    return false;
  }
  if (adapter) {
    DXGI_ADAPTER_DESC1 desc{};
    adapter->GetDesc1(&desc);
    note(L"gpu: %ls", desc.Description);
  } else {
    note(L"gpu: software adapter (POLARIS_CAM_WARP)");
  }
  const D3D_FEATURE_LEVEL levels[]{D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
  const auto driver = adapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_WARP;
  ID3D11Device* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  HRESULT status =
      D3D11CreateDevice(adapter, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 2, D3D11_SDK_VERSION, &device, nullptr, &context);
  if (status == E_INVALIDARG)  // a system that does not know 11.1
    status = D3D11CreateDevice(adapter, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels + 1, 1, D3D11_SDK_VERSION, &device, nullptr,
                               &context);
  drop(adapter);
  ID3D11Device1* device1 = nullptr;
  if (SUCCEEDED(status))
    status = device->QueryInterface(IID_PPV_ARGS(&device1));
  drop(device);
  if (FAILED(status) || !device1) {
    drop(context);
    drop(factory);
    wchar_t text[96];
    std::swprintf(text, 96, L"無法在模擬器的顯示卡上建立 Direct3D 11（0x%08lX）。", static_cast<unsigned long>(status));
    app.gpu_error = text;
    note(L"gpu: Direct3D 11 device failed 0x%08lx", static_cast<unsigned long>(status));
    return false;
  }
  app.factory = factory;
  app.device = device1;
  app.context = context;
  app.adapter = luid;
  app.gpu_error.clear();
  remote_stream.set_adapter(luid);  // the back office's H.264 encoders open on this card too
  return true;
}
// A swap chain of the picture's own size. In a preview cell the picture is
// stretched to the cell; an output window has exactly the picture's size.
IDXGISwapChain1* create_chain(HWND window, UINT width, UINT height, bool flip) {
  if (!app.device || !app.factory || !window)
    return nullptr;
  DXGI_SWAP_CHAIN_DESC1 desc{};
  desc.Width = width;
  desc.Height = height;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  desc.BufferCount = flip ? 2 : 1;
  desc.Scaling = DXGI_SCALING_STRETCH;
  desc.SwapEffect = flip ? DXGI_SWAP_EFFECT_FLIP_DISCARD : DXGI_SWAP_EFFECT_DISCARD;
  desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
  IDXGISwapChain1* chain = nullptr;
  HRESULT status = app.factory->CreateSwapChainForHwnd(app.device, window, &desc, nullptr, nullptr, &chain);
  if (FAILED(status) && flip) {
    // Windows before 10: the older presentation model shows the same picture.
    desc.BufferCount = 1;
    desc.SwapEffect = DXGI_SWAP_EFFECT_DISCARD;
    status = app.factory->CreateSwapChainForHwnd(app.device, window, &desc, nullptr, nullptr, &chain);
  }
  if (FAILED(status)) {
    note(L"swap chain %ux%u failed 0x%08lx", width, height, static_cast<unsigned long>(status));
    return nullptr;
  }
  app.factory->MakeWindowAssociation(window, DXGI_MWA_NO_ALT_ENTER | DXGI_MWA_NO_WINDOW_CHANGES);
  return chain;
}
bool present(IDXGISwapChain1* chain, ID3D11Texture2D* picture) {
  ID3D11Texture2D* back = nullptr;
  if (!chain || FAILED(chain->GetBuffer(0, IID_PPV_ARGS(&back))))
    return false;
  app.context->CopyResource(back, picture);
  back->Release();
  const HRESULT status = chain->Present(0, 0);
  return SUCCEEDED(status) || status == DXGI_STATUS_OCCLUDED;
}
// A camera's view as its picture shows it: its mount (no roll), the
// picture's own width and the rows the view is rendered at (pane_height: the
// first and last row are repeated), its fov read as [framing] fov_axis says.
overlay::ViewCamera camera_view(unsigned feed) {
  const auto& f = app.feeds[feed];
  const double width = f.generation ? f.width : app.settings.width();
  const double height = f.generation ? f.height : app.settings.height;
  double pose[motion::PoseValues];
  motion::pose_of_mount(app.settings.mounts[feed], pose);
  return overlay::view_camera(pose, width, height > PaneTrim ? height - PaneTrim : height, scene.fov_axis);
}
bool figure_layer_ready() {
  auto& f = figure_layer;
  if (f.context)
    return true;
  if (f.broken || !app.device)
    return false;
  HRESULT status = S_OK;
  if (!f.factory) {
    D2D1_FACTORY_OPTIONS options{};
    status = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory1), &options, reinterpret_cast<void**>(&f.factory));
  }
  if (SUCCEEDED(status) && !f.write)
    status = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), reinterpret_cast<IUnknown**>(&f.write));
  IDXGIDevice* dxgi = nullptr;
  if (SUCCEEDED(status))
    status = app.device->QueryInterface(IID_PPV_ARGS(&dxgi));
  if (SUCCEEDED(status))
    status = f.factory->CreateDevice(dxgi, &f.device);
  drop(dxgi);
  if (SUCCEEDED(status))
    status = f.device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &f.context);
  if (SUCCEEDED(status))
    status = f.context->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1, 1), &f.brush);
  if (FAILED(status)) {
    note(L"figures: Direct2D was not made on this device (0x%08lx): the previews show no figures", static_cast<unsigned long>(status));
    figure_layer_release();
    f.broken = true;
    return false;
  }
  return true;
}
// One polygon of the picture's (-1 .. 1, y up) as a figure in a path; false
// when it is not one (out of all reason far off).
bool add_shape(ID2D1GeometrySink* sink, const overlay::Polygon& polygon, double width, double top, double rows) {
  if (polygon.size() < 3)
    return false;
  std::vector<D2D1_POINT_2F> points;
  for (const auto& p : polygon) {
    if (!(std::abs(p[0]) < 1e5 && std::abs(p[1]) < 1e5))
      return false;
    points.push_back(D2D1::Point2F(static_cast<float>((p[0] + 1) / 2 * width), static_cast<float>(top + (1 - p[1]) / 2 * rows)));
  }
  sink->BeginFigure(points[0], D2D1_FIGURE_BEGIN_FILLED);
  sink->AddLines(points.data() + 1, static_cast<UINT32>(points.size() - 1));
  sink->EndFigure(D2D1_FIGURE_END_CLOSED);
  return true;
}
void figures_draw(unsigned index, ID3D11Texture2D* back) {
  if (!scene.figures || !scene.cast.ok || scene.cast.members.empty())
    return;
  auto& feed = app.feeds[index];
  RECT cell{};
  if (!GetClientRect(feed.cell, &cell) || cell.right < 8 || !feed.width || !feed.height)
    return;
  const auto view = camera_view(index);
  if (!view.ok)
    return;
  struct Shown {
    overlay::Figure figure;
    const overlay::CastMember* member;
    bool drawn = false;
  };
  std::vector<Shown> shown;
  for (const auto& member : scene.cast.members) {
    auto figure = overlay::figure_of(view, member);
    if (overlay::in_picture(figure.seen))
      shown.push_back({std::move(figure), &member, false});
  }
  if (shown.empty() || !figure_layer_ready())
    return;
  // The farthest first: a nearer one is drawn over it.
  std::sort(shown.begin(), shown.end(), [](const Shown& a, const Shown& b) { return a.figure.distance > b.figure.distance; });
  auto& f = figure_layer;
  static bool target_said = false, draw_said = false;
  IDXGISurface* surface = nullptr;
  if (FAILED(back->QueryInterface(IID_PPV_ARGS(&surface))))
    return;
  const auto properties = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                                                  D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE), 96, 96);
  ID2D1Bitmap1* target = nullptr;
  const HRESULT made = f.context->CreateBitmapFromDxgiSurface(surface, &properties, &target);
  drop(surface);
  if (FAILED(made)) {
    if (!target_said)
      note(L"figures: a preview's picture cannot be drawn on (0x%08lx): no figures", static_cast<unsigned long>(made));
    target_said = true;
    figure_layer_release();
    f.broken = true;  // not tried again until the device is made again (close_gpu)
    return;
  }
  // The picture is stretched to the cell: what is a pixel there is k of the picture's.
  const double width = feed.width, height = feed.height;
  const double rows = height > PaneTrim ? height - PaneTrim : height, top = (height - rows) / 2;
  const float k = static_cast<float>(width / cell.right);
  const float size = static_cast<float>(px(12)) * k;
  if (!f.text || std::abs(size - f.text_size) > 0.25f) {
    drop(f.text);
    if (FAILED(f.write->CreateTextFormat(L"Microsoft JhengHei UI", nullptr, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_FONT_STYLE_NORMAL,
                                         DWRITE_FONT_STRETCH_NORMAL, size, L"zh-tw", &f.text)))
      f.text = nullptr;
    f.text_size = size;
  }
  f.context->SetTarget(target);
  f.context->BeginDraw();
  f.context->SetTransform(D2D1::Matrix3x2F::Identity());
  f.context->SetAntialiasMode(D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
  for (auto& s : shown) {
    const bool whole = s.figure.seen == overlay::seen_inside;
    const D2D1_COLOR_F colour = whole ? D2D1::ColorF(72 / 255.f, 212 / 255.f, 148 / 255.f) : D2D1::ColorF(1.f, 178 / 255.f, 74 / 255.f);
    ID2D1PathGeometry* geometry = nullptr;
    ID2D1GeometrySink* sink = nullptr;
    bool drawn = false;
    if (SUCCEEDED(f.factory->CreatePathGeometry(&geometry)) && SUCCEEDED(geometry->Open(&sink))) {
      sink->SetFillMode(D2D1_FILL_MODE_WINDING);
      drawn = add_shape(sink, s.figure.body, width, top, rows);
      drawn = add_shape(sink, s.figure.head, width, top, rows) || drawn;
      drawn = SUCCEEDED(sink->Close()) && drawn;
    }
    drop(sink);
    if (drawn) {
      f.brush->SetColor(D2D1::ColorF(0, 0, 0, 0.55f));
      f.context->DrawGeometry(geometry, f.brush, 3.5f * k);
      f.brush->SetColor(D2D1::ColorF(colour.r, colour.g, colour.b, 0.24f));
      f.context->FillGeometry(geometry, f.brush);
      f.brush->SetColor(D2D1::ColorF(colour.r, colour.g, colour.b, 0.95f));
      f.context->DrawGeometry(geometry, f.brush, 1.6f * k);
    }
    drop(geometry);
    s.drawn = drawn;
  }
  // The names over the heads, on dark plates kept in the picture: the
  // nearest first where it belongs, each other one moved up (then down) off
  // the plates placed before it, with a line back to its head.
  if (f.text) {
    const float pad_x = 5 * k, pad_y = 2 * k, gap = 2 * k;
    const float right_end = static_cast<float>(width), bottom_end = static_cast<float>(height);
    std::vector<D2D1_RECT_F> placed;
    for (auto s = shown.rbegin(); s != shown.rend(); ++s) {
      if (!s->drawn)
        continue;
      wchar_t distance[32];
      std::swprintf(distance, 32, L"  %.1f m", s->figure.distance);
      const std::wstring words = s->member->name + distance;
      IDWriteTextLayout* layout = nullptr;
      if (FAILED(f.write->CreateTextLayout(words.c_str(), static_cast<UINT32>(words.size()), f.text, right_end, size * 3, &layout)))
        continue;
      DWRITE_TEXT_METRICS metrics{};
      layout->GetMetrics(&metrics);
      const float plate_w = metrics.widthIncludingTrailingWhitespace + 2 * pad_x, plate_h = metrics.height + 2 * pad_y;
      const float x = static_cast<float>((s->figure.label[0] + 1) / 2 * width), y = static_cast<float>(top + (1 - s->figure.label[1]) / 2 * rows);
      const float left = std::clamp(x - plate_w / 2, 2 * k, std::max(2 * k, right_end - plate_w - 2 * k));
      const auto plate_at = [&](float wanted) {
        const float at = std::clamp(wanted, 2 * k, std::max(2 * k, bottom_end - plate_h - 2 * k));
        return D2D1::RectF(left, at, left + plate_w, at + plate_h);
      };
      const float natural = y - plate_h - 4 * k;
      D2D1_RECT_F box = plate_at(natural);
      for (int n = 1; n <= 24; ++n) {
        const bool clear = std::none_of(placed.begin(), placed.end(), [&](const D2D1_RECT_F& o) {
          return box.left < o.right + gap && o.left < box.right + gap && box.top < o.bottom + gap && o.top < box.bottom + gap;
        });
        if (clear)
          break;
        // 1, 2, 3 ... plates up, and once the picture's top is reached, down.
        const float up = natural - n * (plate_h + gap);
        box = up >= 2 * k ? plate_at(up) : plate_at(natural + (n - static_cast<int>((natural - 2 * k) / (plate_h + gap))) * (plate_h + gap));
      }
      placed.push_back(box);
      const bool whole = s->figure.seen == overlay::seen_inside;
      const D2D1_COLOR_F colour = whole ? D2D1::ColorF(72 / 255.f, 212 / 255.f, 148 / 255.f) : D2D1::ColorF(1.f, 178 / 255.f, 74 / 255.f);
      if (box.bottom < y - 6 * k || box.top > y + 2 * k) {
        // moved off its head: a line from the head to the plate's nearer edge
        const float to_y = box.bottom < y ? box.bottom : box.top;
        f.brush->SetColor(D2D1::ColorF(0, 0, 0, 0.5f));
        f.context->DrawLine(D2D1::Point2F(x, y), D2D1::Point2F(std::clamp(x, box.left + 3 * k, box.right - 3 * k), to_y), f.brush, 3 * k);
        f.brush->SetColor(D2D1::ColorF(colour.r, colour.g, colour.b, 0.8f));
        f.context->DrawLine(D2D1::Point2F(x, y), D2D1::Point2F(std::clamp(x, box.left + 3 * k, box.right - 3 * k), to_y), f.brush, 1.2f * k);
      }
      const D2D1_ROUNDED_RECT plate{box, 3 * k, 3 * k};
      f.brush->SetColor(D2D1::ColorF(0.03f, 0.035f, 0.045f, 0.78f));
      f.context->FillRoundedRectangle(plate, f.brush);
      f.brush->SetColor(D2D1::ColorF(colour.r, colour.g, colour.b, 0.9f));
      f.context->DrawRoundedRectangle(plate, f.brush, 1 * k);
      f.brush->SetColor(D2D1::ColorF(0.93f, 0.94f, 0.95f, 1));
      f.context->DrawTextLayout(D2D1::Point2F(box.left + pad_x, box.top + pad_y), layout, f.brush);
      drop(layout);
    }
  }
  const HRESULT status = f.context->EndDraw();
  f.context->SetTarget(nullptr);
  drop(target);
  if (status == static_cast<HRESULT>(D2DERR_RECREATE_TARGET)) {
    figure_layer_release();  // made again for the next picture
  } else if (FAILED(status) && !draw_said) {
    note(L"figures: drawing over camera %u's preview failed (0x%08lx)", index + 1, static_cast<unsigned long>(status));
    draw_said = true;
  }
}
// A preview cell's picture: the camera's newest copied into the cell's own
// back buffer, the figures drawn over that copy, presented.
bool present_cell(unsigned index, ID3D11Texture2D* picture) {
  auto& feed = app.feeds[index];
  ID3D11Texture2D* back = nullptr;
  if (!feed.cell_chain || FAILED(feed.cell_chain->GetBuffer(0, IID_PPV_ARGS(&back))))
    return false;
  app.context->CopyResource(back, picture);
  figures_draw(index, back);
  back->Release();
  const HRESULT status = feed.cell_chain->Present(0, 0);
  return SUCCEEDED(status) || status == DXGI_STATUS_OCCLUDED;
}
// After the copies from a camera's texture on show: an event the next slot
// change waits for (copies_done). Without one (it could not be made), slots
// change as before.
void end_copies(Feed& feed) {
  if (!app.device || !app.context)
    return;
  if (!feed.copied) {
    D3D11_QUERY_DESC desc{};
    desc.Query = D3D11_QUERY_EVENT;
    if (FAILED(app.device->CreateQuery(&desc, &feed.copied))) {
      feed.copied = nullptr;
      return;
    }
  }
  app.context->End(feed.copied);
}
// Read without D3D11_ASYNC_GETDATA_DONOTFLUSH, which held previews still for a second at a time
// (preview_pace.hpp).
bool copies_done(Feed& feed) {
  return polaris_cam::preview::copies_done(app.context, feed.copied);
}
bool open_textures(Feed& feed, unsigned index, std::uint32_t pid, std::uint32_t generation) {
  for (unsigned slot = 0; slot < Slots; ++slot) {
    wchar_t name[96]{};
    texture_name(name, 96, pid, generation, index, slot);
    const HRESULT status = app.device->OpenSharedResourceByName(name, DXGI_SHARED_RESOURCE_READ, IID_PPV_ARGS(&feed.textures[slot]));
    if (FAILED(status)) {
      if (feed.refused != generation)
        note(L"camera %u: opening %ls failed 0x%08lx", index + 1, name, static_cast<unsigned long>(status));
      feed.refused = generation;
      close_textures(feed);
      return false;
    }
  }
  D3D11_TEXTURE2D_DESC desc{};
  feed.textures[0]->GetDesc(&desc);
  if (!valid_size(desc.Width, desc.Height) || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
    if (feed.refused != generation)
      note(L"camera %u: unexpected texture %ux%u format %u", index + 1, desc.Width, desc.Height, static_cast<unsigned>(desc.Format));
    feed.refused = generation;
    close_textures(feed);
    return false;
  }
  feed.width = desc.Width;
  feed.height = desc.Height;
  feed.generation = generation;
  note(L"camera %u: textures %u opened, %ux%u bind 0x%x misc 0x%x", index + 1, generation, desc.Width, desc.Height, desc.BindFlags,
       desc.MiscFlags);
  return true;
}

// --- windows per camera ---------------------------------------------------
void output_title(wchar_t* text, std::size_t count, unsigned index) {
  std::swprintf(text, count, L"Polaris Cam %u", index + 1);
}
// Where a camera's output window was last dragged to: its top-left corner,
// in [output] of the same ini. None while that point is on no screen now.
bool load_output_place(unsigned index, POINT& at) {
  wchar_t name[16], text[64]{};
  std::swprintf(name, 16, L"camera%u", index + 1);
  GetPrivateProfileStringW(L"output", name, L"", text, 64, ini_path().c_str());
  int x = 0, y = 0;
  if (std::swscanf(text, L"%d,%d", &x, &y) != 2)
    return false;
  const POINT saved{x, y};
  if (!MonitorFromPoint(saved, MONITOR_DEFAULTTONULL))
    return false;
  at = saved;
  return true;
}
void save_output_place(unsigned index, HWND window) {
  RECT rect{};
  if (!GetWindowRect(window, &rect))
    return;
  wchar_t name[16], text[64];
  std::swprintf(name, 16, L"camera%u", index + 1);
  std::swprintf(text, 64, L"%ld,%ld", rect.left, rect.top);
  WritePrivateProfileStringW(L"output", name, text, ini_path().c_str());
}
void close_output(Feed& feed) {
  close_chain(feed.output_chain);
  if (feed.output)
    DestroyWindow(feed.output);
  feed.output = nullptr;
}
// A swap chain of this size on the window: kept, resized, or made.
void fit_chain(IDXGISwapChain1*& chain, HWND window, UINT width, UINT height, bool flip) {
  if (chain) {
    DXGI_SWAP_CHAIN_DESC1 desc{};
    if (SUCCEEDED(chain->GetDesc1(&desc)) && desc.Width == width && desc.Height == height)
      return;
    // No picture of the old size is held anywhere: the buffers can go.
    if (SUCCEEDED(chain->ResizeBuffers(0, width, height, DXGI_FORMAT_UNKNOWN, 0)))
      return;
    close_chain(chain);
    app.context->ClearState();
    app.context->Flush();
  }
  chain = create_chain(window, width, height, flip);
}
// A window that has shown pictures through its swap chain no longer shows
// what is painted on it, so "no picture" is a dark picture.
void blank(IDXGISwapChain1* chain) {
  ID3D11Texture2D* back = nullptr;
  ID3D11RenderTargetView* view = nullptr;
  if (!chain || !app.device || FAILED(chain->GetBuffer(0, IID_PPV_ARGS(&back))))
    return;
  if (SUCCEEDED(app.device->CreateRenderTargetView(back, nullptr, &view))) {
    const float dark[4]{24 / 255.f, 28 / 255.f, 36 / 255.f, 1};
    app.context->ClearRenderTargetView(view, dark);
    view->Release();
  }
  back->Release();
  chain->Present(0, 0);
}
// An output window exists for every ticked camera while "output windows" is
// on, with or without a picture, so that OBS keeps finding it and it stays
// where it was put. Its client area is the picture, pixel for pixel.
void sync_output(unsigned index) {
  auto& feed = app.feeds[index];
  if (!app.settings.windows || !((app.settings.mask >> index) & 1u)) {
    close_output(feed);
    return;
  }
  const UINT width = feed.generation ? feed.width : app.settings.width(), height = feed.generation ? feed.height : app.settings.height;
  if (!feed.output) {
    wchar_t title[32];
    output_title(title, 32, index);
    const int offset = px(48) * static_cast<int>(index + 1);
    POINT at{offset, offset};  // kept when there is no saved place on a screen
    load_output_place(index, at);
    feed.output = CreateWindowExW(0, OutputClass, title, WS_POPUP, at.x, at.y, static_cast<int>(width), static_cast<int>(height), nullptr,
                                  nullptr, app.instance, reinterpret_cast<void*>(static_cast<UINT_PTR>(index)));
    if (!feed.output)
      return;
    ShowWindow(feed.output, SW_SHOWNOACTIVATE);
  }
  RECT client{};
  if (GetClientRect(feed.output, &client) && (client.right != static_cast<LONG>(width) || client.bottom != static_cast<LONG>(height)))
    SetWindowPos(feed.output, nullptr, 0, 0, static_cast<int>(width), static_cast<int>(height), SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
  if (app.device && (feed.generation || feed.output_chain)) {
    fit_chain(feed.output_chain, feed.output, width, height, true);
    if (!feed.live)
      blank(feed.output_chain);
  }
}
void sync_cell(unsigned index) {
  auto& feed = app.feeds[index];
  // A failed camera's cell shows its failure in text, which a swap chain would cover.
  if (!feed.generation || !app.device || feed.failure != FeedFailure::none) {
    close_chain(feed.cell_chain);
    return;
  }
  fit_chain(feed.cell_chain, feed.cell, feed.width, feed.height, false);
}

// --- one pass --------------------------------------------------------------
// Shows a camera's newest picture, if there is one it has not shown yet.
void show_newest(unsigned index, std::uint64_t now) {
  auto& feed = app.feeds[index];
  auto& announced = app.link.get()->status.feeds[index];
  const auto pid = app.link.get()->status.pid;
  const auto generation = static_cast<std::uint32_t>(load(announced.generation));
  if (generation != feed.generation) {
    // New textures (another size), or none any more. Textures that do not
    // open yet are tried again on the next pass.
    const bool had = feed.generation != 0 || feed.live;
    close_textures(feed);
    feed.live = false;
    if (generation)
      open_textures(feed, index, pid, generation);
    if (had || feed.generation) {
      sync_cell(index);
      sync_output(index);
      InvalidateRect(feed.cell, nullptr, TRUE);
      if (feed.output)
        InvalidateRect(feed.output, nullptr, TRUE);
    }
  }
  if (!feed.generation || feed.failure != FeedFailure::none)
    return;
  auto published = load(announced.published);
  if (!published_frames(static_cast<std::uint64_t>(published)) || published_frames(static_cast<std::uint64_t>(published)) == feed.frames)
    return;
  // The last picture's copies are still on the GPU: its slot stays named, and
  // this picture waits for a later pass.
  if (!copies_done(feed))
    return;
  // Say which texture is being copied, then make sure it is still the newest:
  // the bridge writes neither the newest nor the one named here.
  for (int round = 0; round < 4; ++round) {
    const auto slot = published_slot(static_cast<std::uint64_t>(published));
    if (slot >= Slots)
      return;
    store(announced.reading, static_cast<LONG>(slot));
    const auto again = load(announced.published);
    if (again == published)
      break;
    published = again;
  }
  const auto slot = published_slot(static_cast<std::uint64_t>(published));
  if (slot >= Slots || !feed.textures[slot])
    return;
  if (!feed.cell_chain)
    sync_cell(index);
  bool ok = !feed.cell_chain || present_cell(index, feed.textures[slot]);
  if (feed.output_chain)
    ok = present(feed.output_chain, feed.textures[slot]) && ok;
  app.context->Flush();
  if (!ok && FAILED(app.device->GetDeviceRemovedReason())) {
    close_gpu();
    return;
  }
  // The back office's copy, when its turn has come (never waits for the GPU).
  remote_stream.maybe_capture(index, app.device, app.context, feed.textures[slot], feed.width, feed.height, now);
  end_copies(feed);
  app.context->Flush();
  feed.frames = published_frames(static_cast<std::uint64_t>(published));
  feed.shown_slot = slot;
  feed.shown_ms = now;
  if (!feed.live) {
    feed.live = true;
    ValidateRect(feed.cell, nullptr);
    note(L"camera %u: live, picture %llu", index + 1, static_cast<unsigned long long>(feed.frames));
  }
}

const wchar_t* reason_text(std::uint32_t reason) {
  switch (reason) {
    case reason_not_connected:
      return L"Taxi Cam 還沒連上模擬器：在這份 Taxi Cam 的視窗按 Connect。";
    case reason_loading:
      return L"航班還在載入。";
    case reason_aircraft:
      return L"這架飛機還沒在 Taxi Cam 設定好（Aircraft → 設定顯示器）。";
    case reason_stalled:
      return L"模擬器剛才卡住，鏡頭已暫停，畫面恢復後會自動繼續；一直沒繼續的話，取消再勾選「直播模式」。";
    case reason_starting:
      return L"正在建立鏡頭…";
    case reason_resizing:
      return L"正在把鏡頭換成直播尺寸…";
    case reason_failed:
      return L"鏡頭無法啟動。";
    default:
      return L"";
  }
}
std::wstring widen(const char* text, std::size_t limit) {
  std::wstring out;
  for (std::size_t i = 0; i < limit && text[i]; ++i)
    out += static_cast<wchar_t>(static_cast<unsigned char>(text[i]) < 0x80 ? text[i] : '?');
  return out;
}
double gigabytes(std::uint32_t mb) {
  return mb / 1024.0;
}
RECT status_dot_rect();
void update_status(std::uint64_t now) {
  std::wstring text;
  const auto* link = app.link.get();
  wchar_t line[256];
  int tone = 3;
  if (!link) {
    text = L"無法建立與模擬器之間的共享區。";
  } else if (!bridge_present(now)) {
    tone = older_bridge(now) ? 3 : 0;
    // The bridge stays loaded in MSFS until MSFS exits: files replaced while
    // it ran change nothing until then.
    if (older_bridge(now))
      text = L"MSFS 裡還是換檔案前載入的舊版 Polaris Cam。\r\n請完全關閉 MSFS 再開，再執行 taxi-cam.exe 並按 Connect。";
    else
      text = L"尚未連上模擬器";
  } else if (link->status.protocol != LinkVersion) {
    text = L"模擬器裡的 bridge 版本和這個視窗不同：請關閉 MSFS，兩個程式都用同一份下載檔重新開啟。";
  } else {
    const auto& s = link->status;
    switch (s.state) {
      case link_idle:
        text = L"已連上模擬器";
        tone = 1;
        break;
      case link_live: {
        tone = 2;
        // The size the bridge sends (sent_size), not this window's setting;
        // none while its cameras send different sizes.
        std::uint32_t width = 0, height = 0;
        if (sent_size(s, width, height))
          std::swprintf(line, 256, L"直播中：%u×%u，每顆鏡頭 %u fps。", width, height, s.fps);
        else
          std::swprintf(line, 256, L"直播中：每顆鏡頭 %u fps。", s.fps);
        text = line;
        break;
      }
      default: {
        // On the way (an aircraft loading, cameras starting) unless something stopped it.
        tone = s.reason == reason_failed || s.reason == reason_aircraft || s.reason == reason_memory ? 3 : 1;
        if (s.reason == reason_memory) {
          std::swprintf(line, 256, L"顯示記憶體快滿了，鏡頭先暫停、畫面停在最後一張；剩餘回到 %.1f GB 以上 %u 秒後自動繼續。",
                        gigabytes(MemoryGuard::ResumeFreeMb), static_cast<unsigned>(MemoryGuard::ResumeHoldMs / 1000));
          text = line;
          break;
        }
        // The ticked cameras and those of them that failed (update_failure).
        const std::uint32_t ticked = app.settings.mask & ((1u << Feeds) - 1);
        std::uint32_t failed = 0;
        for (unsigned index = 0; index < Feeds; ++index)
          if (app.feeds[index].failure != FeedFailure::none)
            failed |= 1u << index;
        if (ticked_cameras_all_failed(s.state, s.reason, ticked, failed)) {
          tone = 3;
          text = L"勾選的鏡頭都無法啟動。關掉再開直播模式可再試。";
          break;
        }
        text = reason_text(s.reason);
        if (s.reason == reason_failed || s.reason == reason_aircraft)
          text += L"\r\n" + widen(app.link_message, sizeof(app.link_message));
        break;
      }
    }
    if (s.sim_fps > 0) {
      if (s.view_ms > 0 && s.state == link_live)
        std::swprintf(line, 256, L"\r\n模擬器 %.0f fps｜每張鏡頭畫面約佔 %.1f ms", static_cast<double>(s.sim_fps), static_cast<double>(s.view_ms));
      else
        std::swprintf(line, 256, L"\r\n模擬器 %.0f fps", static_cast<double>(s.sim_fps));
      text += line;
    }
    if (s.memory_budget_mb) {
      const std::uint32_t free_mb = s.memory_mb < s.memory_budget_mb ? s.memory_budget_mb - s.memory_mb : 0;
      std::swprintf(line, 256, L"\r\n顯示記憶體 %.1f / %.1f GB，剩 %.1f GB", gigabytes(s.memory_mb), gigabytes(s.memory_budget_mb),
                    gigabytes(free_mb));
      text += line;
    }
    if (std::strncmp(s.version, POLARIS_CAM_VERSION, sizeof(s.version)) != 0) {
      // Same link version, so they work together; the bridge changes only when MSFS restarts.
      std::swprintf(line, 256, L"\r\nMSFS 裡的 bridge 是 %ls，重開 MSFS 後換成 " POLARIS_CAM_VERSION_WIDE L"。",
                    widen(s.version, sizeof(s.version)).c_str());
      text += line;
    }
    if (!app.gpu_error.empty())
      text += L"\r\n" + app.gpu_error;
  }
  if (text != app.status_text || tone != app.status_tone) {
    app.status_text = text;
    app.status_tone = tone;
    SetDlgItemTextW(app.main, IdStatus, text.c_str());
    const RECT dot = status_dot_rect();
    InvalidateRect(app.main, &dot, TRUE);
  }
}
void fill_mount_fields();
void apply_remote();
void update_remote(std::uint64_t now);
void fill_preset_lists();
bool adjusting(HWND focus);
void held_keys(std::uint64_t now);
void apply_mount(Mount mount);
void save_mounts();
RECT cell_rect(unsigned index);
RECT label_rect(unsigned index);

// A camera that should show a picture and cannot: the bridge could not start
// it, or this window could not open its textures (show_newest has just tried).
// Its cell then says so, instead of "waiting" or its last picture; its output
// window stays dark, since OBS sends what that shows. announced is nullptr
// while there is no bridge to read.
void update_failure(unsigned index, const FeedStatus* announced) {
  auto& feed = app.feeds[index];
  auto failure = FeedFailure::none;
  if (announced) {
    const auto generation = static_cast<std::uint32_t>(load(announced->generation));
    if (announced->state == feed_failed)
      failure = FeedFailure::start;
    else if (app.device && generation && !feed.generation && feed.refused == generation)
      failure = FeedFailure::textures;
  }
  if (failure == feed.failure)
    return;
  feed.failure = failure;
  note(L"camera %u: %ls", index + 1,
       failure == FeedFailure::start      ? L"failed, the bridge could not start it"
       : failure == FeedFailure::textures ? L"failed, its textures did not open"
                                          : L"no longer failed");
  if (failure != FeedFailure::none)
    feed.live = false;  // its last picture is not kept on show
  sync_cell(index);
  sync_output(index);
  InvalidateRect(feed.cell, nullptr, TRUE);
  if (feed.output)
    InvalidateRect(feed.output, nullptr, TRUE);
  const RECT label = label_rect(index);
  InvalidateRect(app.main, &label, TRUE);
}
// Whether the cell and its label show the camera's failure: only while it is
// ticked and the broadcast is on, as they say so otherwise.
bool shows_failure(unsigned index) {
  return app.feeds[index].failure != FeedFailure::none && ((app.settings.mask >> index) & 1u) && app.settings.enabled;
}
const wchar_t* failure_text(FeedFailure failure) {
  return failure == FeedFailure::textures ? L"無法開啟這顆鏡頭的畫面" : L"這顆鏡頭無法啟動";
}

// One pass: the heartbeat, the bridge's state, every camera's newest picture.
// Run after each wait in the main loop and from a timer, which also fires
// while Windows runs a loop of its own (a window being dragged, a menu), so
// the pictures and the heartbeat do not stop then.
void tick() {
  if (app.ticking)
    return;
  app.ticking = true;
  struct Done {
    ~Done() { app.ticking = false; }
  } done;
  const auto now = GetTickCount64();
  auto* link = app.link.get();
  held_keys(now);
  if (app.mounts_dirty_ms && now - app.mounts_dirty_ms >= 1000) {
    app.mounts_dirty_ms = 0;
    save_mounts();
  }
  if (now - app.heartbeat_ms >= 500)
    write_link();
  if (app.remote_dirty_ms && now - app.remote_dirty_ms >= 800)
    apply_remote();
  motion_tick(now);
  const bool present_bridge = bridge_present(now);
  if (link && present_bridge) {
    // The aircraft path and message, read whole. A read during the bridge's
    // write (or from a bridge of another layout) keeps the last complete
    // copy: the aircraft stays, nothing is saved, the message stays.
    bool text_read = false;
    if (link->status.protocol == LinkVersion) {
      char aircraft[sizeof(Status::aircraft)], message[sizeof(Status::message)];
      if (read_status_text(*link, aircraft, message)) {
        std::memcpy(app.link_aircraft, aircraft, sizeof(app.link_aircraft));
        std::memcpy(app.link_message, message, sizeof(app.link_message));
        text_read = true;
      }
    }
    // The mounts belong to the aircraft that is loaded.
    const auto key = text_read ? aircraft_key(app.link_aircraft) : app.aircraft;
    if (key != app.aircraft && key != L"default") {
      save_mounts();
      app.aircraft = key;
      load_presets();
      load_mounts(key);
      fill_preset_lists();
      fill_mount_fields();
      write_link();
    }
    const auto luid = link->status.adapter;
    if (app.bridge_pid != link->status.pid) {
      app.bridge_pid = link->status.pid;
      note(L"bridge: pid %lu link version %u Polaris Cam %ls aircraft %hs", static_cast<unsigned long>(link->status.pid), link->status.protocol,
           widen(link->status.version, sizeof(link->status.version)).c_str(), app.link_aircraft);
    }
    if (app.bridge_guard != link->status.guard) {
      app.bridge_guard = link->status.guard;
      note(L"memory guard: %ls, %u of %u MB", app.bridge_guard == guard_paused ? L"cameras paused" : app.bridge_guard == guard_watching ? L"watching" : L"off",
           link->status.memory_mb, link->status.memory_budget_mb);
    }
    if ((luid.LowPart || luid.HighPart) && link->status.protocol == LinkVersion) {
      if (!app.device && now >= app.gpu_retry_ms && !open_gpu(luid))
        app.gpu_retry_ms = now + 2000;
      else if (app.device && (app.adapter.LowPart != luid.LowPart || app.adapter.HighPart != luid.HighPart))
        close_gpu();
    }
    if (app.device)
      for (unsigned index = 0; index < Feeds && app.device; ++index)
        show_newest(index, now);
    if (app.device)
      remote_stream.poll(app.device, app.context);
  } else if (app.device) {
    note(L"bridge: gone");
    app.bridge_pid = 0;
    close_gpu();  // The simulator went away: its textures go with it.
    for (auto& feed : app.feeds) {
      InvalidateRect(feed.cell, nullptr, TRUE);
      if (feed.output)
        InvalidateRect(feed.output, nullptr, TRUE);
    }
  }
  // A bridge of another version may not lay the status out the same way.
  const bool readable = link && present_bridge && link->status.protocol == LinkVersion;
  for (unsigned index = 0; index < Feeds; ++index)
    update_failure(index, readable ? &link->status.feeds[index] : nullptr);
  if (now - app.rate_ms >= 1000) {
    const std::uint64_t elapsed = app.rate_ms ? now - app.rate_ms : 0;
    for (unsigned index = 0; index < Feeds; ++index) {
      auto& feed = app.feeds[index];
      feed.fps = polaris_cam::preview::label_rate(feed.frames, feed.counted, elapsed);
      feed.counted = feed.frames;
    }
    app.rate_ms = now;
  }
  map_tick(now);
  if (now - app.labels_ms >= 500) {
    app.labels_ms = now;
    update_status(now);
    update_remote(now);
    for (unsigned index = 0; index < Feeds; ++index) {
      const RECT label = label_rect(index);
      InvalidateRect(app.main, &label, TRUE);
    }
  }
}

// --- the look -----------------------------------------------------------------
// A dark window of its own, whatever the system's colours: the page behind the
// previews, the panel, its cards, the raised fill of a button, hairlines, and
// the text, state and accent colours.
namespace look {
constexpr COLORREF Page = RGB(12, 14, 17), Panel = RGB(19, 21, 25), Card = RGB(27, 30, 36), Raised = RGB(42, 47, 56),
                   RaisedHot = RGB(54, 60, 71), RaisedDown = RGB(33, 37, 44), Border = RGB(40, 45, 53), BorderStrong = RGB(66, 73, 86),
                   Input = RGB(15, 17, 21), Well = RGB(8, 9, 11), Text = RGB(236, 238, 242), Muted = RGB(162, 170, 183),
                   Faint = RGB(110, 118, 131), Accent = RGB(70, 148, 255), AccentHot = RGB(108, 172, 255), Ok = RGB(72, 212, 148),
                   Warn = RGB(255, 178, 74), Bad = RGB(255, 112, 104), White = RGB(255, 255, 255), None = CLR_INVALID;
}  // namespace look
// Antialiased shapes, in device pixels. GDI+ starts on first use and stays
// for the life of the process.
bool shapes_ready() {
  static const bool ready = [] {
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token{};
    return Gdiplus::GdiplusStartup(&token, &input, nullptr) == Gdiplus::Ok;
  }();
  return ready;
}
Gdiplus::Color shape_color(COLORREF color) {
  return Gdiplus::Color(255, GetRValue(color), GetGValue(color), GetBValue(color));
}
void round_path(Gdiplus::GraphicsPath& path, float left, float top, float right, float bottom, float radius) {
  const float d = std::max(0.f, std::min({radius * 2, right - left, bottom - top}));
  if (d <= 0) {
    path.AddRectangle(Gdiplus::RectF(left, top, right - left, bottom - top));
    return;
  }
  path.AddArc(left, top, d, d, 180, 90);
  path.AddArc(right - d, top, d, d, 270, 90);
  path.AddArc(right - d, bottom - d, d, d, 0, 90);
  path.AddArc(left, bottom - d, d, d, 90, 90);
  path.CloseFigure();
}
// A rounded rectangle: its fill, then an outline of `width` pixels inside its
// bounds. look::None leaves either out.
void round_box(HDC dc, const RECT& r, int radius, COLORREF fill, COLORREF outline = look::None, int width = 1) {
  if (!shapes_ready() || r.right <= r.left || r.bottom <= r.top)
    return;
  Gdiplus::Graphics graphics(dc);
  graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  graphics.TranslateTransform(-0.5f, -0.5f);  // GDI+ puts pixel centres on whole coordinates.
  const float left = static_cast<float>(r.left), top = static_cast<float>(r.top), right = static_cast<float>(r.right),
              bottom = static_cast<float>(r.bottom);
  if (fill != look::None) {
    Gdiplus::GraphicsPath path;
    round_path(path, left, top, right, bottom, static_cast<float>(radius));
    Gdiplus::SolidBrush brush(shape_color(fill));
    graphics.FillPath(&brush, &path);
  }
  if (outline != look::None && width > 0) {
    const float half = width / 2.f;
    Gdiplus::GraphicsPath path;
    round_path(path, left + half, top + half, right - half, bottom - half, std::max(0.f, radius - half));
    Gdiplus::Pen pen(shape_color(outline), static_cast<float>(width));
    graphics.DrawPath(&pen, &path);
  }
}
void disc(HDC dc, int cx, int cy, int radius, COLORREF fill, COLORREF outline = look::None) {
  round_box(dc, {cx - radius, cy - radius, cx + radius, cy + radius}, radius, fill, outline);
}
// The tick of a check box, in the box `r`.
void check_mark(HDC dc, const RECT& r, COLORREF color) {
  if (!shapes_ready())
    return;
  Gdiplus::Graphics graphics(dc);
  graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
  const float w = static_cast<float>(r.right - r.left), h = static_cast<float>(r.bottom - r.top);
  const float x = static_cast<float>(r.left), y = static_cast<float>(r.top);
  Gdiplus::Pen pen(shape_color(color), std::max(1.5f, w / 8));
  pen.SetStartCap(Gdiplus::LineCapRound);
  pen.SetEndCap(Gdiplus::LineCapRound);
  pen.SetLineJoin(Gdiplus::LineJoinRound);
  const Gdiplus::PointF points[3] = {{x + w * 0.24f, y + h * 0.52f}, {x + w * 0.43f, y + h * 0.70f}, {x + w * 0.76f, y + h * 0.32f}};
  graphics.DrawLines(&pen, points, 3);
}
// Surfaces (the page, the panel, cards, fields, button faces) are filled with
// GDI, like the controls' own backgrounds, so that they stay one surface where
// a theme tool turns GDI's fills translucent; GDI+ draws only the marks on them.
void fill(HDC dc, const RECT& r, COLORREF color) {
  SetDCBrushColor(dc, color);
  FillRect(dc, &r, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
}
// A rounded surface: GDI's fill, its corners smoothed by an antialiased outline.
void surface(HDC dc, const RECT& r, int radius, COLORREF face, COLORREF outline) {
  if (HRGN region = CreateRoundRectRgn(r.left, r.top, r.right + 1, r.bottom + 1, radius * 2, radius * 2)) {
    SetDCBrushColor(dc, face);
    FillRgn(dc, region, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
    DeleteObject(region);
  }
  round_box(dc, r, radius, look::None, outline);
}
// Text in `r` in one colour; DT_CALCRECT flags give its size back in `r`.
void text_in(HDC dc, const wchar_t* text, RECT& r, HFONT font, COLORREF color, UINT flags) {
  SelectObject(dc, font);
  SetTextColor(dc, color);
  SetBkMode(dc, TRANSPARENT);
  DrawTextW(dc, text, -1, &r, flags | DT_NOPREFIX);
}
// The window, its menus and its lists dark, also where the system is light.
// The menu mode is an unnamed export of uxtheme (SetPreferredAppMode, 1903
// and later); without it the menus stay as the system draws them.
void dark_frame(HWND window) {
  static const bool menus = [] {
    if (HMODULE theme = LoadLibraryExW(L"uxtheme.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32)) {
      using SetMode = int(WINAPI*)(int);
      using Flush = void(WINAPI*)();
      if (auto set = reinterpret_cast<SetMode>(reinterpret_cast<void*>(GetProcAddress(theme, MAKEINTRESOURCEA(135)))))
        set(2);  // force dark
      if (auto flush = reinterpret_cast<Flush>(reinterpret_cast<void*>(GetProcAddress(theme, MAKEINTRESOURCEA(136)))))
        flush();
      return true;
    }
    return false;
  }();
  (void)menus;
  const BOOL dark = TRUE;
  DwmSetWindowAttribute(window, 20, &dark, sizeof(dark));  // DWMWA_USE_IMMERSIVE_DARK_MODE
  const COLORREF caption = look::Panel, edge = look::Border, title = look::Text;
  DwmSetWindowAttribute(window, 35, &caption, sizeof(caption));  // DWMWA_CAPTION_COLOR (Windows 11)
  DwmSetWindowAttribute(window, 34, &edge, sizeof(edge));        // DWMWA_BORDER_COLOR
  DwmSetWindowAttribute(window, 36, &title, sizeof(title));      // DWMWA_TEXT_COLOR
}

// --- layout -----------------------------------------------------------------
constexpr int PanelWidth = 360, Margin = 16, LabelHeight = 26;
// Where the help line starts, below the last card of the panel (create_controls).
constexpr int PanelHintTop = 756;
RECT preview_area() {
  RECT client{};
  GetClientRect(app.main, &client);
  return {px(PanelWidth + Margin), px(Margin), std::max(client.right - px(Margin), static_cast<LONG>(px(PanelWidth + Margin + 64))),
          std::max(client.bottom - px(Margin), static_cast<LONG>(px(Margin + 64)))};
}
// The previews: two columns of 16:9 pictures, each under its label line, as
// large as the area allows and packed from its top left.
SIZE cell_size() {
  const RECT area = preview_area();
  if (app.enlarged < Feeds) {
    const int border = px(2), label = px(LabelHeight);
    int width = std::max<int>(area.right - area.left - 2 * border, 32), height = width * 9 / 16;
    const int available = area.bottom - area.top - label - 2 * border;
    if (height > available) {
      height = std::max(available, 18);
      width = height * 16 / 9;
    }
    return {width, height};
  }
  const int gap = px(12), border = px(2), label = px(LabelHeight);
  int width = std::max<int>((area.right - area.left - gap) / 2 - 2 * border, 32), height = width * 9 / 16;
  const int available = (area.bottom - area.top - gap) / 2 - label - 2 * border;
  if (height > available) {
    height = std::max(available, 18);
    width = height * 16 / 9;
  }
  return {width, height};
}
// The cell's whole slot: its label line and, below it, the picture in its frame.
RECT slot_rect(unsigned index) {
  const RECT area = preview_area();
  const SIZE cell = cell_size();
  const int gap = px(12), border = px(2), label = px(LabelHeight);
  const int width = cell.cx + 2 * border, height = label + cell.cy + 2 * border;
  if (app.enlarged < Feeds)
    return index == app.enlarged ? RECT{area.left, area.top, area.left + width, area.top + height} : RECT{};
  const int left = area.left + static_cast<int>(index % 2) * (width + gap), top = area.top + static_cast<int>(index / 2) * (height + gap);
  return {left, top, left + width, top + height};
}
RECT label_rect(unsigned index) {
  RECT slot = slot_rect(index);
  slot.bottom = slot.top + px(LabelHeight);
  return slot;
}
RECT cell_rect(unsigned index) {
  const RECT slot = slot_rect(index);
  const SIZE cell = cell_size();
  const int left = slot.left + px(2), top = slot.top + px(LabelHeight) + px(2);
  return {left, top, left + cell.cx, top + cell.cy};
}
HWND control(int id) {
  return GetDlgItem(app.main, id);
}
void layout() {
  for (unsigned index = 0; index < Feeds; ++index) {
    const RECT cell = cell_rect(index);
    const bool shown = app.enlarged >= Feeds || index == app.enlarged;
    SetWindowPos(app.feeds[index].cell, nullptr, cell.left, cell.top, cell.right - cell.left, cell.bottom - cell.top,
                 SWP_NOZORDER | SWP_NOACTIVATE | (shown ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
  }
  RECT client{};
  GetClientRect(app.main, &client);
  // The help text takes what is left of the panel's height.
  const int hint_top = px(PanelHintTop);
  SetWindowPos(control(IdHint), nullptr, px(20), hint_top, px(PanelWidth - 20 - 16),
               std::max(static_cast<int>(client.bottom) - hint_top - px(Margin), px(20)), SWP_NOZORDER | SWP_NOACTIVATE);
  InvalidateRect(app.main, nullptr, TRUE);
}
// The panel's cards (rounded, on the panel), top and bottom at 96 DPI, all
// from CardLeft to CardRight; the controls sit inside them from x 24 to 336.
struct CardBand {
  int top, bottom;
};
constexpr int CardLeft = 12, CardRight = PanelWidth - 12, CardRadius = 10;
constexpr std::array<CardBand, 4> Cards{{{114, 270}, {278, 456}, {464, 606}, {614, 746}}};
// A text field: the edit sits inside a box the window draws (paint_panel).
struct InputBox {
  int id;
  RECT box;  // at 96 DPI
};
std::array<InputBox, 7> input_boxes{};
std::size_t input_count = 0;
// The framing panel (取景微調面板, framing_open): a window of its own with the
// panel's look, owned by the main one. Its client area at 96 DPI, its cards
// (two columns), and its text fields' boxes, as the main window's.
// The two lower cards leave room for a point's or the target's longest words
// (5 and 4 lines of the small font); the card across the bottom is the path
// and 定點錄影's (0.3.15): 664x728 is 830x910 at 125%, inside 1080p's work area.
constexpr int FramingWidth = 664, FramingHeight = 728;
constexpr std::array<RECT, 6> FramingCards{{{12, 12, 324, 300},
                                            {12, 308, 324, 414},
                                            {12, 422, 324, 576},
                                            {336, 12, 652, 300},
                                            {336, 308, 652, 576},
                                            {12, 584, 652, 668}}};
struct FramingPanel {
  HWND window = nullptr;
  std::array<InputBox, 10> boxes{};
  std::size_t box_count = 0;
  bool filling = false;  // its controls are being set from code
  std::vector<motion::MarkedPoint> points;  // 載入已記的點's list, as it shows them
} framing;
// A batch's end (0.3.14f1, batch_notice_show): its summary in a window of its
// own with the panel's look, owned by the main one and not modal, so that
// tick() and batch\start.flag go on while it is open; a run that begins
// closes it. Its client area's width and its one card, at 96 DPI.
constexpr int NoticeWidth = 440;
struct BatchNotice {
  HWND window = nullptr;
  RECT card{};
} batch_notice;
void batch_notice_close(const wchar_t* why);
RECT scaled(const RECT& r) {
  return {px(r.left), px(r.top), px(r.right), px(r.bottom)};
}
COLORREF framing_surface_at(POINT point) {
  for (const auto& card : FramingCards)
    if (point.x >= px(card.left) && point.x < px(card.right) && point.y >= px(card.top) && point.y < px(card.bottom))
      return look::Card;
  return look::Panel;
}
// The surface under a point of the panel (device pixels): a card's or the panel's.
COLORREF surface_at(POINT point) {
  if (point.x >= px(CardLeft) && point.x < px(CardRight))
    for (const auto& card : Cards)
      if (point.y >= px(card.top) && point.y < px(card.bottom))
        return look::Card;
  return look::Panel;
}
// The surface under a control: the main window's panel, the framing panel's, or the batch notice's.
COLORREF surface_of(HWND window) {
  RECT r{};
  GetWindowRect(window, &r);
  const HWND parent = GetParent(window);
  const bool framed = parent && parent == framing.window;
  const bool notice = parent && parent == batch_notice.window;
  if (parent && parent == map_window())
    return look::Panel;  // the top-down map's buttons: on its row above the map
  MapWindowPoints(nullptr, framed || notice ? parent : app.main, reinterpret_cast<POINT*>(&r), 2);
  const POINT middle{(r.left + r.right) / 2, (r.top + r.bottom) / 2};
  if (notice) {
    const RECT card = scaled(batch_notice.card);
    return PtInRect(&card, middle) ? look::Card : look::Panel;
  }
  return framed ? framing_surface_at(middle) : surface_at(middle);
}
// The status dot, left of the status text.
RECT status_dot_rect() {
  return {px(16), px(48), px(28), px(60)};
}
// A control of `parent` (the main window's, or the framing panel's), at 96 DPI.
HWND make_in(HWND parent, const wchar_t* type, const wchar_t* text, DWORD style, int x, int y, int width, int height, int id,
             HFONT font = nullptr, COLORREF color = look::None) {
  HWND window = CreateWindowExW(0, type, text, WS_CHILD | WS_VISIBLE | style, px(x), px(y), px(width), px(height), parent,
                                reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)), app.instance, nullptr);
  SendMessageW(window, WM_SETFONT, reinterpret_cast<WPARAM>(font ? font : app.font), TRUE);
  // A static's text colour (WM_CTLCOLORSTATIC), one more than it so that 0 is none.
  if (color != look::None)
    SetWindowLongPtrW(window, GWLP_USERDATA, static_cast<LONG_PTR>(color) + 1);
  if (std::wcscmp(type, L"COMBOBOX") == 0) {
    SetWindowTheme(window, L"DarkMode_CFD", nullptr);
    COMBOBOXINFO info{};
    info.cbSize = sizeof(info);
    if (GetComboBoxInfo(window, &info) && info.hwndList)
      SetWindowTheme(info.hwndList, L"DarkMode_Explorer", nullptr);
  } else if (std::wcscmp(type, L"EDIT") == 0 || std::wcscmp(type, L"BUTTON") == 0) {
    // An edit's menu and scroll bar; a button is drawn by draw_button, themed for its hover state.
    SetWindowTheme(window, L"DarkMode_Explorer", nullptr);
  }
  return window;
}
HWND make(const wchar_t* type, const wchar_t* text, DWORD style, int x, int y, int width, int height, int id, HFONT font = nullptr,
          COLORREF color = look::None) {
  return make_in(app.main, type, text, style, x, y, width, height, id, font, color);
}
// A text field in its box (x, y, width, height of the box).
HWND make_input(int x, int y, int width, int height, int id) {
  if (input_count < input_boxes.size())
    input_boxes[input_count++] = {id, {x, y, x + width, y + height}};
  return make(L"EDIT", L"", ES_AUTOHSCROLL | WS_TABSTOP, x + 9, y + (height - 18) / 2, width - 18, 18, id);
}
constexpr std::array<const wchar_t*, 6> FieldNames{L"左右 (m)", L"上下 (m)", L"前後 (m)", L"俯仰 (°)", L"轉向 (°)", L"視角 (°)"};
// The help line: one line until it is clicked, then the keys.
constexpr const wchar_t* HintShort = L"在預覽上拖曳可調位置。點這行看按鍵。";
constexpr const wchar_t* HintKeys =
    L"請開啟 MSFS 2024，執行同資料夾的 taxi-cam.exe 並按 Connect。\r\n\r\n"
    L"直播模式開啟時，駕駛艙螢幕上的滑行鏡頭會暫停。\r\n\r\n"
    L"在預覽上：左鍵拖曳 轉向　右鍵拖曳 平移\r\n"
    L"滾輪 前進後退　Ctrl＋滾輪 拉近拉遠\r\n"
    L"雙擊 放大這顆／回到四格\r\n"
    L"點過預覽後按住 W A S D 移動、Q E 下上、\r\n"
    L"方向鍵 轉向；Shift 快、Ctrl 慢。\r\n\r\n"
    L"OBS：來源 → 視窗擷取 → 選「Polaris Cam 1」…\r\n"
    L"擷取方式選「Windows 10 (1903 以上)」。\r\n"
    L"輸出視窗可拖到別的螢幕或被其他視窗蓋住，但不要最小化；在輸出視窗上按右鍵可關閉。";
// A mount value as its field shows it: metres to the centimetre, degrees to a tenth.
void field_text(wchar_t* text, std::size_t count, unsigned i, const Mount& mount) {
  if (i == 5)
    std::swprintf(text, count, L"%.1f", mount[5] * 180.0 / Pi);
  else
    std::swprintf(text, count, i < 3 ? L"%.2f" : L"%.1f", mount[i]);
}
// The four cameras' preset lists: the presets as they are on this aircraft, and 自訂.
void fill_preset_lists() {
  app.filling = true;
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    HWND list = control(IdPreset + static_cast<int>(feed));
    SendMessageW(list, CB_RESETCONTENT, 0, 0);
    for (std::size_t i = 0; i < Presets.size(); ++i)
      SendMessageW(list, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(preset_label(i).c_str()));
    SendMessageW(list, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"自訂"));
    SendMessageW(list, CB_SETCURSEL, static_cast<WPARAM>(app.settings.presets[feed]), 0);
  }
  app.filling = false;
}
void fill_mount_fields() {
  app.filling = true;
  const auto& mount = app.settings.mounts[app.selected];
  for (unsigned i = 0; i < 6; ++i) {
    wchar_t text[32];
    field_text(text, 32, i, mount);
    SetDlgItemTextW(app.main, IdField + static_cast<int>(i), text);
  }
  SendMessageW(control(IdSelect), CB_SETCURSEL, app.selected, 0);
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    SendMessageW(control(IdPreset + static_cast<int>(feed)), CB_SETCURSEL, static_cast<WPARAM>(app.settings.presets[feed]), 0);
    Button_SetCheck(control(IdCamera + static_cast<int>(feed)), (app.settings.mask >> feed) & 1u ? BST_CHECKED : BST_UNCHECKED);
  }
  app.filling = false;
  framing_fill();  // the framing panel shows the same camera
}
// Shows the rate that is sent: a rate from the ini that is not one of
// FpsChoices (33) gets an item of its own, in order, and is selected.
void select_fps(std::uint32_t fps) {
  HWND combo = control(IdFps);
  const auto count = SendMessageW(combo, CB_GETCOUNT, 0, 0);
  LRESULT item = 0, insert = count;
  for (; item < count; ++item) {
    const auto value = static_cast<std::uint32_t>(SendMessageW(combo, CB_GETITEMDATA, static_cast<WPARAM>(item), 0));
    if (value == fps)
      break;
    if (value > fps && insert == count)
      insert = item;
  }
  if (item == count) {
    wchar_t text[8];
    std::swprintf(text, 8, L"%u", fps);
    item = SendMessageW(combo, CB_INSERTSTRING, static_cast<WPARAM>(insert == count ? -1 : insert), reinterpret_cast<LPARAM>(text));
    if (item < 0)
      return;
    SendMessageW(combo, CB_SETITEMDATA, static_cast<WPARAM>(item), static_cast<LPARAM>(fps));
  }
  SendMessageW(combo, CB_SETCURSEL, static_cast<WPARAM>(item), 0);
}
void fill_controls() {
  app.filling = true;
  const auto& s = app.settings;
  Button_SetCheck(control(IdEnable), s.enabled ? BST_CHECKED : BST_UNCHECKED);
  Button_SetCheck(control(IdSize1080), s.height == 1080 ? BST_CHECKED : BST_UNCHECKED);
  Button_SetCheck(control(IdSize720), s.height == 720 ? BST_CHECKED : BST_UNCHECKED);
  select_fps(s.fps);
  Button_SetCheck(control(IdWindows), s.windows ? BST_CHECKED : BST_UNCHECKED);
  Button_SetCheck(control(IdRemote), s.remote ? BST_CHECKED : BST_UNCHECKED);
  SetDlgItemTextW(app.main, IdRemoteUrl, s.remote_url.c_str());
  for (std::size_t i = 0; i < RemoteQualities.size(); ++i)
    if (RemoteQualities[i] == s.remote_quality)
      SendMessageW(control(IdRemoteQuality), CB_SETCURSEL, static_cast<WPARAM>(i), 0);
  // (several cameras from the ini: the first shown; a choice here makes it one)
  SendMessageW(control(IdReplayCamera), CB_SETCURSEL, first_camera(s.replay_mask), 0);
  EnableWindow(control(IdReplayCamera), s.replay);
  Button_SetCheck(control(IdGuard), s.memory_guard ? BST_CHECKED : BST_UNCHECKED);
  Button_SetCheck(control(IdAntialias), s.antialias ? BST_CHECKED : BST_UNCHECKED);
  for (std::size_t i = 0; i < DrawDistances.size(); ++i)
    if (DrawDistances[i].metres == s.draw_distance)
      SendMessageW(control(IdDistance), CB_SETCURSEL, static_cast<WPARAM>(i), 0);
  app.filling = false;
  fill_mount_fields();
}
// The left panel at 96 DPI, top to bottom (x, y, width, height):
//   title 20,12 150x30 and version 176,22 160x18 (side by side, apart)
//   status dot 16,48 and status 34,44 310x64: four lines (state, simulator rate, graphics memory, one more)
//   card 114-270: 直播模式 (switch) 24,124 | 顯示記憶體快滿時暫停 156,125; a hairline at 158;
//     畫質 24,175 | 1080p 80,170 64x26 | 720p 144,170 64x26 (one segmented control) | 抗鋸齒 (FXAA) 220,172
//     幀數 24,208 | combo 80,204 72 | fps（每顆鏡頭）160,208
//     繪製距離 24,238 | combo 80,234 150 | 近一點較省 238,238
//   card 278-456: 鏡頭 heading at 288 (paint_panel); cameras 1-4 at 310, 338, 366, 394 (22 high, combo 1 above)
//     落地重播 24,425 | combo 92,421 76 | its note 176,425 160x18
//   card 464-606: select 24,473 68 and 的位置 96,477 (read as one heading, 鏡頭 N 的位置) | 重設 154,472 46x26 |
//     存為預設… 204,472 76x26 | 取景… 284,472 52x26 (the framing panel: framing_open)
//     six fields at 508, 538, 568 (boxes 88x26; two columns, labels at 24 and 182)
//   card 614-746: OBS output windows (switch) 24,624 | 傳送到後台監看 (switch) 24,652 | quality combo 256,651 80
//     後台連結 24,689 | link box 92,684 244x26 | remote status 24,718 312x18
//   help (HintShort, click for HintKeys) from PanelHintTop = 756 to the bottom
void create_controls() {
  make(L"STATIC", AppTitle, SS_NOPREFIX, 20, 12, 150, 30, -1, app.title, look::Text);
  make(L"STATIC", L"原型 " POLARIS_CAM_VERSION_WIDE L"（Taxi Cam " TAXI_CAM_VERSION_WIDE L"）", SS_RIGHT, 176, 22, 160, 18, -1, app.small,
       look::Faint);
  // Four lines: the state, the simulator's rate, graphics memory, and room for one more.
  make(L"STATIC", L"", 0, 34, 44, PanelWidth - 34 - 16, 64, IdStatus, nullptr, look::Text);
  make(L"BUTTON", L"直播模式", BS_AUTOCHECKBOX | WS_TABSTOP, 24, 124, 124, 24, IdEnable, app.bold);
  make(L"BUTTON", L"顯示記憶體快滿時暫停", BS_AUTOCHECKBOX | WS_TABSTOP, 156, 125, 180, 22, IdGuard);
  make(L"STATIC", L"畫質", 0, 24, 175, 52, 20, -1);
  make(L"BUTTON", L"1080p", BS_AUTORADIOBUTTON | WS_GROUP | WS_TABSTOP, 80, 170, 64, 26, IdSize1080);
  make(L"BUTTON", L"720p", BS_AUTORADIOBUTTON, 144, 170, 64, 26, IdSize720);
  make(L"BUTTON", L"抗鋸齒 (FXAA)", BS_AUTOCHECKBOX | WS_GROUP | WS_TABSTOP, 220, 172, 116, 22, IdAntialias);
  make(L"STATIC", L"幀數", WS_GROUP, 24, 208, 52, 20, -1);
  HWND fps = make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, 80, 204, 72, 240, IdFps);
  // Each item holds its rate as item data (select_fps adds one the list lacks).
  for (const auto value : FpsChoices) {
    wchar_t text[8];
    std::swprintf(text, 8, L"%u", value);
    const auto item = SendMessageW(fps, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text));
    if (item >= 0)
      SendMessageW(fps, CB_SETITEMDATA, static_cast<WPARAM>(item), static_cast<LPARAM>(value));
  }
  make(L"STATIC", L"fps（每顆鏡頭）", 0, 160, 208, 176, 20, -1, nullptr, look::Faint);
  make(L"STATIC", L"繪製距離", WS_GROUP, 24, 238, 54, 20, -1);
  HWND distance = make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, 80, 234, 150, 240, IdDistance);
  for (const auto& choice : DrawDistances)
    SendMessageW(distance, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(choice.name));
  make(L"STATIC", L"近一點較省", 0, 238, 238, 98, 20, -1, nullptr, look::Faint);
  // The cameras' card: its heading is drawn (paint_panel).
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t text[16];
    std::swprintf(text, 16, L"鏡頭 %u", feed + 1);
    const int y = 310 + static_cast<int>(feed) * 28;
    make(L"BUTTON", text, BS_AUTOCHECKBOX | WS_TABSTOP, 24, y, 66, 22, IdCamera + static_cast<int>(feed));
    make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, 92, y - 1, 244, 240, IdPreset + static_cast<int>(feed));
  }
  fill_preset_lists();
  // The instant replay's camera (Polaris Navdata cuts the one it keeps), and a
  // note: which it keeps now, or why none (remote_cams).
  make(L"STATIC", L"落地重播", 0, 24, 425, 66, 20, -1);
  HWND landing = make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, 92, 421, 76, 200, IdReplayCamera);
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t text[16];
    std::swprintf(text, 16, L"鏡頭 %u", feed + 1);
    SendMessageW(landing, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text));
  }
  make(L"STATIC", L"", SS_ENDELLIPSIS | SS_NOPREFIX, 176, 425, PanelWidth - 24 - 176, 18, IdReplayNote, app.small, look::Faint);
  // "鏡頭 N" chosen, then "的位置": the card's heading, and room on its line
  // for 取景… without the panel growing (it ends at the help line).
  HWND select = make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_TABSTOP, 24, 473, 68, 200, IdSelect);
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t text[16];
    std::swprintf(text, 16, L"鏡頭 %u", feed + 1);
    SendMessageW(select, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text));
  }
  make(L"STATIC", L"的位置", 0, 96, 477, 54, 20, IdMountTitle, app.bold, look::Text);
  make(L"BUTTON", L"重設", WS_TABSTOP, 154, 472, 46, 26, IdReset);
  make(L"BUTTON", L"存為預設…", WS_TABSTOP, 204, 472, 76, 26, IdSavePreset);
  make(L"BUTTON", L"取景…", WS_TABSTOP, 284, 472, 52, 26, IdFraming);
  // Two columns: position on the left, direction and view angle on the right.
  constexpr std::array<int, 6> Column{0, 0, 0, 1, 1, 1}, Row{0, 1, 2, 0, 1, 2};
  for (unsigned i = 0; i < 6; ++i) {
    const int x = 24 + Column[i] * 158, y = 508 + Row[i] * 30;
    make(L"STATIC", FieldNames[i], 0, x, y + 4, 54, 20, -1);
    make_input(x + 66, y, 88, 26, IdField + static_cast<int>(i));
  }
  make(L"BUTTON", L"開啟給 OBS 擷取的輸出視窗", BS_AUTOCHECKBOX | WS_TABSTOP, 24, 624, 312, 24, IdWindows);
  // The back office: a switch, the link it gave, and how sending goes.
  make(L"BUTTON", L"傳送到後台監看", BS_AUTOCHECKBOX | WS_TABSTOP, 24, 652, 224, 24, IdRemote);
  // The H.264's size there (the JPEG stays 540p): 540p, 720p, 1080p.
  HWND quality = make(L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, 256, 651, 80, 200, IdRemoteQuality);
  for (const auto lines : RemoteQualities) {
    wchar_t text[16];
    std::swprintf(text, 16, L"%up", lines);
    SendMessageW(quality, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text));
  }
  make(L"STATIC", L"後台連結", 0, 24, 689, 64, 20, -1);
  HWND url = make_input(92, 684, PanelWidth - 24 - 92, 26, IdRemoteUrl);
  // Left empty: the automatic mode, as the pilot Polaris Navdata is paired as (remote_stream.hpp).
  SendMessageW(url, EM_SETCUEBANNER, TRUE, reinterpret_cast<LPARAM>(L"留空＝自動使用 Polaris Navdata 身分"));
  make(L"STATIC", L"", SS_ENDELLIPSIS | SS_NOPREFIX, 24, 718, PanelWidth - 24 - 24, 18, IdRemoteStatus, app.small);
  make(L"STATIC", HintShort, SS_NOTIFY, 20, PanelHintTop, PanelWidth - 20 - 16, 200, IdHint, nullptr, look::Faint);
}

// --- the back office ----------------------------------------------------------
std::wstring preset_name(unsigned feed);
// The cameras the hello names: ticked or not, their place's name, and their
// pictures' own size (RemoteStream makes it the size sent).
void remote_cams() {
  std::array<remote::CamInfo, remote::Cams> cams{};
  const unsigned width = app.settings.width(), height = app.settings.height;
  remote_stream.set_quality(app.settings.remote_quality);
  for (unsigned index = 0; index < Feeds && index < remote::Cams; ++index) {
    const std::wstring name = preset_name(index);
    cams[index].on = (app.settings.mask >> index) & 1u;
    cams[index].name = name.substr(0, name.find(L'（'));
    cams[index].width = width;
    cams[index].height = height;
  }
  remote_stream.set_cams(cams);
  // The replay's cameras: the 落地重播 choice if ticked, else the first ticked
  // one (replay_cameras), while the broadcast is on (no pictures come
  // otherwise, and no encoder is held open for nothing).
  const auto& s = app.settings;
  const std::uint32_t ticked = s.mask & ((1u << Feeds) - 1), kept = replay_cameras(s.replay_mask, ticked);
  const unsigned replay_cams = s.replay && s.enabled && replay_server.running() ? kept : 0;
  if (replay_cams != remote_stream.replay_mask()) {
    if (replay_cams && !(s.replay_mask & ticked))
      note(L"replay: cameras 0x%x (camera %u not ticked: camera %u instead)", replay_cams, first_camera(s.replay_mask) + 1,
           first_camera(replay_cams) + 1);
    else
      note(L"replay: cameras 0x%x", replay_cams);
  }
  remote_stream.set_replay(replay_cams ? &replay_buffer : nullptr, replay_cams);
  // 落地重播's note: the camera kept, the one kept instead, or why none is.
  wchar_t text[64];
  COLORREF tone = look::Faint;
  if (!s.replay) {
    std::swprintf(text, 64, L"已在 polaris-cam.ini 關閉");
  } else if (!replay_server.running()) {
    std::swprintf(text, 64, L"沒有啟動，請看記錄檔");
    tone = look::Warn;
  } else if (!s.enabled) {
    std::swprintf(text, 64, L"直播模式開著才會錄");
  } else if (!(s.replay_mask & ticked)) {
    std::swprintf(text, 64, L"鏡頭 %u 沒勾，改錄鏡頭 %u", first_camera(s.replay_mask) + 1, first_camera(kept) + 1);
    tone = look::Warn;
  } else {
    std::swprintf(text, 64, L"OBS 和後台重播這顆");
  }
  const std::wstring shown = std::wstring(text) + (tone == look::Warn ? L"!" : L"");
  if (shown != app.replay_note) {
    app.replay_note = shown;
    HWND note_control = control(IdReplayNote);
    SetWindowLongPtrW(note_control, GWLP_USERDATA, static_cast<LONG_PTR>(tone) + 1);
    SetWindowTextW(note_control, text);
    InvalidateRect(note_control, nullptr, TRUE);
  }
}
// The instant replay's buffer and its door for Polaris Navdata (replay_server.hpp).
void start_replay() {
  const auto& s = app.settings;
  if (!s.replay) {
    note(L"replay: off (polaris-cam.ini [replay] enabled=0)");
    return;
  }
  replay::BufferOptions buffer;
  buffer.window_ms = s.replay_seconds * 1000;
  buffer.max_bytes = std::size_t{s.replay_memory_mb} << 20;
  replay_buffer.set_options(buffer);
  replay::ServerOptions options;
  options.port = static_cast<unsigned short>(s.replay_port);
  options.keep_clips = s.replay_keep;
  options.cams = [] { return remote_stream.replay_mask(); };
  std::wstring why;
  if (replay_server.start(options, &why))
    note(L"replay: 127.0.0.1:%u, cameras chosen 0x%x, %u s, %u MB, clips in %ls", replay_server.port(), s.replay_mask, s.replay_seconds,
         s.replay_memory_mb, replay_server.clip_dir().c_str());
  else
    note(L"replay: not started (%ls)", why.c_str());
}
// The tick box and the link as they are now: connects again only when either changed.
void apply_remote() {
  app.remote_dirty_ms = 0;
  HWND field = control(IdRemoteUrl);
  std::wstring url(static_cast<std::size_t>(std::max(GetWindowTextLengthW(field), 0)) + 1, L'\0');
  url.resize(static_cast<std::size_t>(std::max(GetWindowTextW(field, url.data(), static_cast<int>(url.size())), 0)));
  if (url != app.settings.remote_url) {
    app.settings.remote_url = url;
    save_settings();
  }
  remote_cams();
  remote_stream.configure(app.settings.remote, app.settings.remote_url);
  update_remote(GetTickCount64());
}
void update_remote(std::uint64_t now) {
  remote_cams();
  const auto text = remote_stream.status_text(now);
  if (text == app.remote_status)
    return;
  // A change of state, not every new rate; never the link itself, which is the cameras' key.
  if (app.remote_status.compare(0, 6, text, 0, 6) != 0)
    note(L"remote: %ls", text.c_str());
  app.remote_status = text;
  SetDlgItemTextW(app.main, IdRemoteStatus, text.c_str());
}

// --- changes ----------------------------------------------------------------
void settings_changed(bool mounts_only = false) {
  if (!mounts_only)
    note(L"settings: %ls %ux%u %u fps cameras 0x%x windows %d memory guard %d draw distance %u m antialias %d",
         app.settings.enabled ? L"on" : L"off", app.settings.width(), app.settings.height, app.settings.fps, app.settings.mask,
         app.settings.windows ? 1 : 0, app.settings.memory_guard ? 1 : 0, app.settings.draw_distance, app.settings.antialias ? 1 : 0);
  write_link();
  remote_cams();
  if (mounts_only)
    save_mounts();
  else
    save_settings();
  for (unsigned index = 0; index < Feeds; ++index) {
    sync_output(index);
    InvalidateRect(app.feeds[index].cell, nullptr, TRUE);
  }
  InvalidateRect(app.main, nullptr, TRUE);
}
void select_camera(unsigned index) {
  if (index >= Feeds)
    return;
  app.selected = index;
  fill_mount_fields();
  InvalidateRect(app.main, nullptr, TRUE);
}
// The six fields of `parent` from id `first` (the main window's, or the
// framing panel's) into `mount`; false when none was typed in.
bool mount_from_fields(HWND parent, int first, Mount& mount) {
  bool changed = false;
  for (unsigned i = 0; i < 6; ++i) {
    // Only a field that was typed in: one that still shows the value it was
    // filled with has not changed, though that text is rounded.
    wchar_t text[32]{}, shown[32]{};
    GetDlgItemTextW(parent, first + static_cast<int>(i), text, 32);
    field_text(shown, 32, i, mount);
    if (std::wcscmp(text, shown) == 0)
      continue;
    wchar_t* end = nullptr;
    double value = std::wcstod(text, &end);
    if (end == text || !std::isfinite(value))
      continue;
    mount[i] = i == 5 ? value * Pi / 180.0 : value;
    changed = true;
  }
  return changed;
}
void read_mount_fields() {
  if (app.filling)
    return;
  Mount mount = app.settings.mounts[app.selected];
  if (mount_from_fields(app.main, IdField, mount))
    apply_mount(mount);
  fill_mount_fields();
}
// Mount changes. They reach the bridge at once (write_link is a few bytes of
// shared memory) and are saved a moment after the last one, so a drag does
// not write the file on every step.
void apply_mount(Mount mount) {
  if (mount[4] > 180)
    mount[4] -= 360;
  if (mount[4] < -180)
    mount[4] += 360;
  mount[3] = std::clamp(mount[3], -MaximumPitch, MaximumPitch);
  mount[5] = std::clamp(mount[5], MinimumFov, MaximumFov);
  for (unsigned i = 0; i < 3; ++i)
    mount[i] = std::clamp(mount[i], -200.0, 200.0);
  if (!valid_mount(mount.data()))
    return;
  app.settings.mounts[app.selected] = mount;
  if (app.settings.presets[app.selected] != CustomPreset) {
    app.settings.presets[app.selected] = CustomPreset;
    app.filling = true;
    SendMessageW(control(IdPreset + static_cast<int>(app.selected)), CB_SETCURSEL, CustomPreset, 0);
    app.filling = false;
  }
  fill_mount_fields();
  write_link();
  app.mounts_dirty_ms = GetTickCount64();
}
// Movement in the camera's own directions, in the aircraft's axes (right, up,
// forward): forward is where it looks, level; right is square to that.
void move_camera(Mount& mount, double forward, double right, double up) {
  const double yaw = mount[4] * Pi / 180.0;
  mount[0] += std::sin(yaw) * forward + std::cos(yaw) * right;
  mount[2] += std::cos(yaw) * forward - std::sin(yaw) * right;
  mount[1] += up;
}
double speed_scale() {
  return GetKeyState(VK_SHIFT) < 0 ? 4.0 : GetKeyState(VK_CONTROL) < 0 ? 0.2 : 1.0;
}
// Held keys move the selected camera smoothly while a preview has the
// keyboard: 1 m/s and 45 degrees/s, four times with Shift, a fifth with Ctrl.
void held_keys(std::uint64_t now) {
  const double seconds = app.keys_ms && now > app.keys_ms ? std::min((now - app.keys_ms) / 1000.0, 0.1) : 0.0;
  app.keys_ms = now;
  if (!seconds || GetForegroundWindow() != app.main || !adjusting(GetFocus()))
    return;
  const auto down = [](int key) { return GetAsyncKeyState(key) < 0; };
  const double forward = (down('W') ? 1 : 0) - (down('S') ? 1 : 0), right = (down('D') ? 1 : 0) - (down('A') ? 1 : 0),
               up = (down('E') || down('R') ? 1 : 0) - (down('Q') || down('F') ? 1 : 0),
               turn = (down(VK_RIGHT) ? 1 : 0) - (down(VK_LEFT) ? 1 : 0), tilt = (down(VK_UP) ? 1 : 0) - (down(VK_DOWN) ? 1 : 0),
               zoom = (down(VK_OEM_PLUS) || down(VK_ADD) ? 1 : 0) - (down(VK_OEM_MINUS) || down(VK_SUBTRACT) ? 1 : 0);
  if (!forward && !right && !up && !turn && !tilt && !zoom)
    return;
  const double scale = speed_scale();
  Mount mount = app.settings.mounts[app.selected];
  move_camera(mount, forward * seconds * scale, right * seconds * scale, up * seconds * scale);
  mount[4] += turn * 45 * seconds * scale;
  mount[3] += tilt * 45 * seconds * scale;
  mount[5] -= zoom * (20 * Pi / 180) * seconds * scale;  // a narrower angle is closer
  apply_mount(mount);
}
// A drag on a preview. The camera turns the way the mouse moves, as in Taxi
// Cam's own live view: across the whole picture is its whole view angle.
void drag_to(HWND cell, POINT at) {
  const int dx = at.x - app.drag_at.x, dy = at.y - app.drag_at.y;
  if (!dx && !dy)
    return;
  app.drag_at = at;
  app.dragged = true;
  RECT client{};
  GetClientRect(cell, &client);
  const double width = std::max<LONG>(client.right, 1);
  Mount mount = app.settings.mounts[app.selected];
  if (app.drag == 1) {
    const double per_pixel = mount[5] * 180.0 / Pi / width;  // the view angle across the picture
    mount[4] += dx * per_pixel;
    mount[3] -= dy * per_pixel;
  } else {
    const double per_pixel = 3.0 / width * speed_scale();  // the picture's width is 3 m of movement
    move_camera(mount, 0, dx * per_pixel, -dy * per_pixel);
  }
  apply_mount(mount);
}
// "存為預設…": the selected camera's position as one of this aircraft's
// presets, or a preset back to its built-in position.
void show_preset_menu() {
  HMENU menu = CreatePopupMenu(), restore = CreatePopupMenu();
  if (!menu || !restore) {
    if (menu)
      DestroyMenu(menu);
    if (restore)
      DestroyMenu(restore);
    return;
  }
  // Without an aircraft there is no reference point to keep a position for.
  const bool aircraft = app.aircraft != L"default";
  wchar_t text[160];
  if (aircraft)
    std::swprintf(text, 160, L"把鏡頭 %u 現在的位置，存成這架飛機（%ls）的：", app.selected + 1, app.aircraft.c_str());
  else
    std::swprintf(text, 160, L"連上模擬器、載入飛機後才能存（每架飛機的原點不同）");
  AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, text);
  bool own = false;
  for (std::size_t i = 0; i < Presets.size(); ++i) {
    std::swprintf(text, 160, L"「%ls」%ls", preset_short(i).c_str(), app.own_presets[i] ? L"（取代自己調的）" : L"");
    AppendMenuW(menu, MF_STRING | (aircraft ? 0u : MF_GRAYED), static_cast<UINT_PTR>(IdSaveAs + static_cast<int>(i)), text);
    AppendMenuW(restore, MF_STRING | (app.own_presets[i] ? 0u : MF_GRAYED), static_cast<UINT_PTR>(IdRestore + static_cast<int>(i)),
                preset_short(i).c_str());
    own = own || app.own_presets[i].has_value();
  }
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_POPUP | (own && aircraft ? 0u : MF_GRAYED), reinterpret_cast<UINT_PTR>(restore), L"還原成原本的預設位置");
  RECT button{};
  GetWindowRect(control(IdSavePreset), &button);
  TrackPopupMenu(menu, TPM_LEFTALIGN | TPM_TOPALIGN | TPM_LEFTBUTTON, button.left, button.bottom, 0, app.main, nullptr);
  DestroyMenu(menu);  // and the submenu with it
}
// save: the preset becomes the selected camera's position, and that camera
// that preset. Otherwise: the preset is the built-in one again. Either way no
// camera moves: one that showed the preset at its old place keeps the place,
// as 自訂.
void change_preset(std::size_t preset, bool save) {
  if (preset >= Presets.size() || app.aircraft == L"default")
    return;
  auto& s = app.settings;
  if (save)
    app.own_presets[preset] = s.mounts[app.selected];
  else
    app.own_presets[preset].reset();
  save_preset(preset);
  for (unsigned feed = 0; feed < Feeds; ++feed)
    if (s.presets[feed] == static_cast<int>(preset) && s.mounts[feed] != preset_mount(static_cast<int>(preset)))
      s.presets[feed] = CustomPreset;
  if (save)
    s.presets[app.selected] = static_cast<int>(preset);
  note(L"preset %u on %ls: %ls", static_cast<unsigned>(preset + 1), app.aircraft.c_str(), save ? L"saved from the selected camera" : L"built-in again");
  fill_preset_lists();
  fill_mount_fields();
  save_mounts();
  InvalidateRect(app.main, nullptr, TRUE);
}
void on_command(int id, int code) {
  if (app.filling)
    return;
  auto& s = app.settings;
  if (id == IdEnable && code == BN_CLICKED) {
    s.enabled = Button_GetCheck(control(IdEnable)) == BST_CHECKED;
    settings_changed();
  } else if ((id == IdSize1080 || id == IdSize720) && code == BN_CLICKED) {
    s.height = id == IdSize720 ? 720 : 1080;
    settings_changed();
  } else if (id == IdFps && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(control(IdFps), CB_GETCURSEL, 0, 0);
    if (choice >= 0)
      s.fps = static_cast<std::uint32_t>(SendMessageW(control(IdFps), CB_GETITEMDATA, static_cast<WPARAM>(choice), 0));
    settings_changed();
  } else if (id == IdWindows && code == BN_CLICKED) {
    s.windows = Button_GetCheck(control(IdWindows)) == BST_CHECKED;
    settings_changed();
  } else if (id == IdGuard && code == BN_CLICKED) {
    s.memory_guard = Button_GetCheck(control(IdGuard)) == BST_CHECKED;
    settings_changed();
  } else if (id == IdAntialias && code == BN_CLICKED) {
    s.antialias = Button_GetCheck(control(IdAntialias)) == BST_CHECKED;
    settings_changed();
  } else if (id == IdDistance && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(control(IdDistance), CB_GETCURSEL, 0, 0);
    if (choice >= 0 && choice < static_cast<LRESULT>(DrawDistances.size()))
      s.draw_distance = DrawDistances[static_cast<std::size_t>(choice)].metres;
    settings_changed();
  } else if (id == IdRemote && code == BN_CLICKED) {
    s.remote = Button_GetCheck(control(IdRemote)) == BST_CHECKED;
    note(L"settings: remote %ls", s.remote ? L"on" : L"off");
    save_settings();
    apply_remote();
  } else if (id == IdRemoteQuality && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(control(IdRemoteQuality), CB_GETCURSEL, 0, 0);
    if (choice >= 0 && choice < static_cast<LRESULT>(RemoteQualities.size()) && RemoteQualities[static_cast<std::size_t>(choice)] != s.remote_quality) {
      s.remote_quality = RemoteQualities[static_cast<std::size_t>(choice)];
      note(L"settings: remote quality %up", s.remote_quality);
      save_settings();
      remote_cams();
    }
  } else if (id == IdReplayCamera && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(control(IdReplayCamera), CB_GETCURSEL, 0, 0);
    if (choice >= 0 && choice < static_cast<LRESULT>(Feeds) && s.replay_mask != 1u << static_cast<unsigned>(choice)) {
      s.replay_mask = 1u << static_cast<unsigned>(choice);
      note(L"settings: replay camera %u", static_cast<unsigned>(choice) + 1);
      save_settings();
      remote_cams();
    }
  } else if (id == IdRemoteUrl && code == EN_CHANGE) {
    app.remote_dirty_ms = GetTickCount64();  // used once the typing stops (tick)
  } else if (id == IdRemoteUrl && code == EN_KILLFOCUS) {
    if (app.remote_dirty_ms)
      apply_remote();
  } else if (id == IdSelect && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(control(IdSelect), CB_GETCURSEL, 0, 0);
    if (choice >= 0)
      select_camera(static_cast<unsigned>(choice));
  } else if (id >= IdCamera && id < IdCamera + static_cast<int>(Feeds) && code == BN_CLICKED) {
    const unsigned feed = static_cast<unsigned>(id - IdCamera);
    std::uint32_t mask = s.mask;
    if (Button_GetCheck(control(id)) == BST_CHECKED)
      mask |= 1u << feed;
    else
      mask &= ~(1u << feed);
    if (!mask) {
      // At least one camera: the last one stays ticked.
      Button_SetCheck(control(id), BST_CHECKED);
      return;
    }
    s.mask = mask;
    settings_changed();
  } else if (id >= IdPreset && id < IdPreset + static_cast<int>(Feeds) && code == CBN_SELCHANGE) {
    const unsigned feed = static_cast<unsigned>(id - IdPreset);
    const auto choice = SendMessageW(control(id), CB_GETCURSEL, 0, 0);
    if (choice >= 0 && choice < CustomPreset) {
      s.presets[feed] = static_cast<int>(choice);
      s.mounts[feed] = preset_mount(static_cast<int>(choice));
    } else {
      s.presets[feed] = CustomPreset;
    }
    app.selected = feed;
    fill_mount_fields();
    settings_changed(true);
  } else if (id == IdReset && code == BN_CLICKED) {
    // Back to the camera's starting place: its preset, or its default one.
    const int preset = s.presets[app.selected] < CustomPreset ? s.presets[app.selected] : DefaultPresets[app.selected];
    s.presets[app.selected] = preset;
    s.mounts[app.selected] = preset_mount(preset);
    fill_mount_fields();
    settings_changed(true);
  } else if (id == IdHint && code == STN_CLICKED) {
    app.hint_open = !app.hint_open;
    SetDlgItemTextW(app.main, IdHint, app.hint_open ? HintKeys : HintShort);
  } else if (id == IdSavePreset && code == BN_CLICKED) {
    show_preset_menu();
  } else if (id == IdFraming && code == BN_CLICKED) {
    framing_open();
  } else if (id >= IdSaveAs && id < IdSaveAs + CustomPreset && code == 0) {
    change_preset(static_cast<std::size_t>(id - IdSaveAs), true);
  } else if (id >= IdRestore && id < IdRestore + CustomPreset && code == 0) {
    change_preset(static_cast<std::size_t>(id - IdRestore), false);
  } else if (id >= IdField && id < IdField + 6 && code == EN_KILLFOCUS) {
    read_mount_fields();
  } else if (id == IDOK) {
    read_mount_fields();  // Enter in a field
    if (app.remote_dirty_ms)
      apply_remote();
  }
}

// --- painting ---------------------------------------------------------------
std::wstring preset_name(unsigned feed) {
  const int preset = app.settings.presets[feed];
  return preset >= 0 && preset < CustomPreset ? preset_label(static_cast<std::size_t>(preset)) : std::wstring(L"自訂");
}
// The panel behind its controls: the page, the panel, its cards, the drawn
// headings, the text fields' boxes and the status dot.
void paint_panel(HDC dc) {
  RECT client{};
  GetClientRect(app.main, &client);
  fill(dc, client, look::Page);
  const RECT panel{0, 0, px(PanelWidth), client.bottom};
  fill(dc, panel, look::Panel);
  fill(dc, {panel.right - 1, 0, panel.right, client.bottom}, look::Border);
  for (const auto& card : Cards)
    surface(dc, scaled({CardLeft, card.top, CardRight, card.bottom}), px(CardRadius), look::Card, look::Border);
  // Under the broadcast switch, apart from the picture settings.
  fill(dc, scaled({24, 158, 336, 159}), look::Border);
  RECT heading = scaled({24, 286, 336, 306});
  text_in(dc, L"鏡頭", heading, app.bold, look::Text, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
  RECT width = heading;
  text_in(dc, L"鏡頭", width, app.bold, look::Text, DT_LEFT | DT_SINGLELINE | DT_CALCRECT);
  heading.left = width.right + px(8);
  text_in(dc, L"勾選的才會渲染", heading, app.small, look::Faint, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
  const HWND focus = GetFocus();
  for (std::size_t i = 0; i < input_count; ++i) {
    const bool focused = focus && focus == control(input_boxes[i].id);
    surface(dc, scaled(input_boxes[i].box), px(6), look::Input, focused ? look::Accent : look::BorderStrong);
  }
  constexpr std::array<COLORREF, 4> Tones{look::Faint, look::Accent, look::Ok, look::Warn};
  const RECT dot = status_dot_rect();
  disc(dc, (dot.left + dot.right) / 2, (dot.top + dot.bottom) / 2, px(4), Tones[static_cast<std::size_t>(std::clamp(app.status_tone, 0, 3))]);
}
// A tick box, a switch, one half of the size's segmented control, or a push
// button: drawn whole over the button's own drawing (NM_CUSTOMDRAW), so that
// it keeps its own keys and state.
LRESULT draw_button(const NMCUSTOMDRAW& draw) {
  if (draw.dwDrawStage != CDDS_PREPAINT)
    return CDRF_DODEFAULT;
  HWND button = draw.hdr.hwndFrom;
  HDC dc = draw.hdc;
  const RECT r = draw.rc;
  const int id = GetDlgCtrlID(button);
  const auto type = GetWindowLongPtrW(button, GWL_STYLE) & BS_TYPEMASK;
  const bool hot = draw.uItemState & CDIS_HOT, down = draw.uItemState & CDIS_SELECTED, disabled = draw.uItemState & CDIS_DISABLED;
  const bool focus = (draw.uItemState & CDIS_FOCUS) && !(SendMessageW(button, WM_QUERYUISTATE, 0, 0) & UISF_HIDEFOCUS);
  const bool checked = Button_GetCheck(button) == BST_CHECKED;
  const COLORREF under = surface_of(button);
  fill(dc, r, under);
  wchar_t text[96]{};
  GetWindowTextW(button, text, 96);
  auto font = reinterpret_cast<HFONT>(SendMessageW(button, WM_GETFONT, 0, 0));
  const COLORREF ink = disabled ? look::Faint : look::Text;
  const int middle = (r.top + r.bottom) / 2;
  if (type == BS_AUTORADIOBUTTON || type == BS_RADIOBUTTON) {
    // One segmented control of the two: each half reaches under the other's
    // edge, where its own window clips it, and the left one draws the seam.
    const bool left = id == IdSize1080;
    const RECT shape{left ? r.left : r.left - px(12), r.top, left ? r.right + px(12) : r.right, r.bottom};
    const COLORREF face = checked ? (hot ? look::AccentHot : look::Accent) : hot ? look::Raised : look::Input;
    if (checked)
      round_box(dc, shape, px(6), face, face);
    else
      surface(dc, shape, px(6), face, look::BorderStrong);
    if (left)  // the seam between the two
      round_box(dc, {r.right - 1, r.top + 1, r.right, r.bottom - 1}, 0, look::BorderStrong);
    if (focus)
      round_box(dc, {r.left + px(2), r.top + px(2), r.right - px(2), r.bottom - px(2)}, px(4), look::None, look::White);
    RECT label = r;
    text_in(dc, text, label, checked ? app.bold : font, checked ? look::White : look::Muted, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    return CDRF_SKIPDEFAULT;
  }
  if (type == BS_AUTOCHECKBOX || type == BS_CHECKBOX) {
    const bool toggle = id == IdEnable || id == IdWindows || id == IdRemote;
    RECT label = r;
    if (toggle) {
      const int w = px(34), h = px(18), top = middle - h / 2;
      const RECT track{r.left, top, r.left + w, top + h};
      const COLORREF face = checked ? (hot ? look::AccentHot : look::Accent) : hot ? look::RaisedHot : look::Raised;
      round_box(dc, track, h / 2, face, checked ? face : look::BorderStrong);
      const int knob = h / 2 - px(3);
      disc(dc, checked ? track.right - h / 2 : track.left + h / 2, middle, knob, checked ? look::White : look::Muted);
      if (focus)
        round_box(dc, {track.left - px(2), track.top - px(2), track.right + px(2), track.bottom + px(2)}, h / 2 + px(2), look::None,
                  look::AccentHot);
      label.left = track.right + px(10);
    } else {
      const int size = px(16), top = middle - size / 2;
      const RECT box{r.left + px(1), top, r.left + px(1) + size, top + size};
      if (checked) {
        const COLORREF face = hot ? look::AccentHot : look::Accent;
        round_box(dc, box, px(4), face, face);
        check_mark(dc, box, look::White);
      } else {
        round_box(dc, box, px(4), down ? look::Raised : look::Input, hot ? look::Muted : look::BorderStrong);
      }
      if (focus)
        round_box(dc, {box.left - px(2), box.top - px(2), box.right + px(2), box.bottom + px(2)}, px(6), look::None, look::AccentHot);
      label.left = box.right + px(8);
    }
    text_in(dc, text, label, font, checked || toggle ? ink : (disabled ? look::Faint : look::Muted),
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    return CDRF_SKIPDEFAULT;
  }
  // A push button.
  const COLORREF face = down ? look::RaisedDown : hot ? look::RaisedHot : look::Raised;
  surface(dc, r, px(6), face, focus ? look::AccentHot : look::BorderStrong);
  RECT label = r;
  text_in(dc, text, label, font, ink, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  return CDRF_SKIPDEFAULT;
}
// Each preview's line above it: a dot for its state, "鏡頭 N", its place,
// and on the right what it sends; then its frame, the accent for the selected one.
void paint_main(HDC dc) {
  SetBkMode(dc, TRANSPARENT);
  for (unsigned index = 0; index < Feeds; ++index) {
    if (app.enlarged < Feeds && index != app.enlarged)
      continue;
    const auto& feed = app.feeds[index];
    RECT label = label_rect(index);
    label.bottom -= px(4);
    const bool selected = index == app.selected, ticked = (app.settings.mask >> index) & 1u;
    std::wstring name = ticked ? preset_name(index) : std::wstring(L"未勾選");
    name = name.substr(0, name.find(L'（'));
    wchar_t info[96]{};
    COLORREF dot = look::None, info_color = look::Muted;
    if (shows_failure(index)) {
      std::swprintf(info, 96, L"失敗");
      dot = info_color = look::Bad;
    } else if (feed.live && GetTickCount64() - feed.shown_ms > 2500) {
      std::swprintf(info, 96, L"%u×%u　暫停中", feed.width, feed.height);
      dot = info_color = look::Warn;
    } else if (feed.live) {
      std::swprintf(info, 96, L"%u×%u　%.1f fps", feed.width, feed.height, feed.fps);
      dot = look::Ok;
    } else if (ticked) {
      dot = look::Faint;
    }
    const int middle = (label.top + label.bottom) / 2;
    int x = label.left + px(2);
    if (dot != look::None) {
      disc(dc, x + px(4), middle, px(4), dot);
      x += px(16);
    }
    wchar_t head[16];
    std::swprintf(head, 16, L"鏡頭 %u", index + 1);
    RECT part{x, label.top, label.right, label.bottom}, measured = part;
    text_in(dc, head, measured, app.bold, look::Text, DT_LEFT | DT_SINGLELINE | DT_CALCRECT);
    text_in(dc, head, part, app.bold, selected ? look::AccentHot : look::Text, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
    x = measured.right + px(10);
    RECT right = label;
    int info_width = 0;
    if (info[0]) {
      RECT size = label;
      text_in(dc, info, size, app.font, info_color, DT_LEFT | DT_SINGLELINE | DT_CALCRECT);
      info_width = size.right - size.left;
      text_in(dc, info, right, app.font, info_color, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
    }
    RECT rest{x, label.top, label.right - info_width - (info_width ? px(12) : 0), label.bottom};
    text_in(dc, name.c_str(), rest, app.font, ticked ? look::Muted : look::Faint, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    RECT frame = cell_rect(index);
    InflateRect(&frame, px(2), px(2));
    if (selected) {
      for (int i = 0; i < px(2); ++i) {
        SetDCBrushColor(dc, look::Accent);
        FrameRect(dc, &frame, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        InflateRect(&frame, -1, -1);
      }
    } else {
      InflateRect(&frame, -px(1), -px(1));
      SetDCBrushColor(dc, look::Border);
      FrameRect(dc, &frame, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
    }
  }
}
constexpr COLORREF PlaceholderColor = look::Faint, FailureColor = look::Bad;
void paint_placeholder(HWND window, HDC dc, const wchar_t* text, COLORREF color = PlaceholderColor) {
  RECT client{};
  GetClientRect(window, &client);
  fill(dc, client, look::Well);
  SetBkMode(dc, TRANSPARENT);
  SetTextColor(dc, color);
  SelectObject(dc, app.font);
  DrawTextW(dc, text, -1, &client, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
}

// --- window procedures --------------------------------------------------------
unsigned feed_of(HWND window) {
  return static_cast<unsigned>(GetWindowLongPtrW(window, GWLP_USERDATA));
}
LRESULT CALLBACK cell_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_CREATE:
      SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams));
      return 0;
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      const unsigned index = feed_of(window);
      PAINTSTRUCT paint{};
      HDC dc = BeginPaint(window, &paint);
      auto& feed = app.feeds[index];
      if (feed.live && feed.cell_chain && feed.shown_slot < Slots && feed.textures[feed.shown_slot]) {
        // The picture on show again: its texture is still the one named as
        // being read, so the bridge has not written over it; the slot stays
        // named until this copy has finished too.
        present_cell(index, feed.textures[feed.shown_slot]);
        end_copies(feed);
      } else if (shows_failure(index)) {
        paint_placeholder(window, dc, failure_text(feed.failure), FailureColor);
      } else {
        const bool ticked = (app.settings.mask >> index) & 1u;
        paint_placeholder(window, dc, !ticked ? L"未勾選" : !app.settings.enabled ? L"直播模式未開啟" : L"等待畫面…");
      }
      EndPaint(window, &paint);
      return 0;
    }
    case WM_LBUTTONDOWN:
    case WM_RBUTTONDOWN:
      SetFocus(window);
      if (feed_of(window) != app.selected)
        select_camera(feed_of(window));
      app.drag = message == WM_LBUTTONDOWN ? 1 : 2;
      app.drag_at = {GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      app.dragged = false;
      SetCapture(window);
      SetCursor(LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(app.drag == 1 ? IDC_HAND : IDC_SIZEALL)));
      return 0;
    case WM_MOUSEMOVE:
      if (app.drag && GetCapture() == window)
        drag_to(window, {GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)});
      return 0;
    case WM_LBUTTONUP:
    case WM_RBUTTONUP:
    case WM_CAPTURECHANGED:
      if (app.drag && GetCapture() == window && message != WM_CAPTURECHANGED)
        ReleaseCapture();
      app.drag = 0;
      return 0;
    case WM_LBUTTONDBLCLK:
      // One preview large, or the four again.
      app.enlarged = app.enlarged < Feeds ? Feeds : feed_of(window);
      layout();
      SetFocus(window);
      return 0;
    case WM_MOUSEWHEEL: {
      const double notches = GET_WHEEL_DELTA_WPARAM(wparam) / static_cast<double>(WHEEL_DELTA);
      Mount mount = app.settings.mounts[app.selected];
      if (GET_KEYSTATE_WPARAM(wparam) & MK_CONTROL)
        mount[5] -= notches * 3 * Pi / 180;  // closer
      else
        move_camera(mount, notches * 0.25 * (GET_KEYSTATE_WPARAM(wparam) & MK_SHIFT ? 4 : 1), 0, 0);
      apply_mount(mount);
      return 0;
    }
    case WM_SETCURSOR:
      if (LOWORD(lparam) == HTCLIENT) {
        SetCursor(LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(app.drag == 2 ? IDC_SIZEALL : IDC_HAND)));
        return TRUE;
      }
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_SETFOCUS:
    case WM_KILLFOCUS:
      InvalidateRect(app.main, nullptr, TRUE);
      return 0;
    case WM_GETDLGCODE:
      return DLGC_WANTARROWS | DLGC_WANTCHARS;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
LRESULT CALLBACK output_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_CREATE:
      SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams));
      return 0;
    case WM_ERASEBKGND:
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT paint{};
      HDC dc = BeginPaint(window, &paint);
      auto& feed = app.feeds[feed_of(window)];
      if (feed.live && feed.output_chain && feed.shown_slot < Slots && feed.textures[feed.shown_slot]) {
        present(feed.output_chain, feed.textures[feed.shown_slot]);
        end_copies(feed);
      }
      else if (feed.output_chain)
        blank(feed.output_chain);
      else  // dark without a word while the camera failed: OBS sends what this shows
        paint_placeholder(window, dc, feed.failure != FeedFailure::none ? L"" : L"等待畫面…");
      EndPaint(window, &paint);
      return 0;
    }
    case WM_NCHITTEST:
      return HTCAPTION;  // drag it anywhere, by any part
    case WM_EXITSIZEMOVE:
      // Dragged: it opens there next time (load_output_place).
      save_output_place(feed_of(window), window);
      return 0;
    case WM_GETMINMAXINFO: {
      // Larger than the screen is fine: the picture has the size it has.
      auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
      info->ptMaxTrackSize = {4096, 4096};
      info->ptMaxSize = {4096, 4096};
      return 0;
    }
    case WM_NCRBUTTONUP:
    case WM_CLOSE:
      // Closing one closes them all, through the tick box that opened them.
      app.settings.windows = false;
      fill_controls();
      settings_changed();
      return 0;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
// --- motion control's feasibility test ----------------------------------------------
// The ini's [motion], written with its defaults the first time so that it can
// be found and changed. The keys, what each says and their defaults are
// motion_settings.hpp's: one table with the batch's (motion_batch.hpp).
constexpr const auto& MotionDefaults = motion::MotionKeyDefaults;
std::wstring motion_value(const wchar_t* key) {
  const auto path = ini_path();
  wchar_t text[MAX_PATH + 1]{};
  if (!GetPrivateProfileStringW(L"motion", key, L"\x1", text, MAX_PATH, path.c_str()) || std::wcscmp(text, L"\x1") == 0) {
    for (const auto& entry : MotionDefaults)
      if (std::wcscmp(entry.key, key) == 0) {
        WritePrivateProfileStringW(L"motion", key, entry.value, path.c_str());
        return entry.value;
      }
    return {};
  }
  return text;
}
// A key's text as motion_value gives it, without writing a missing key's
// default: for what the framing panel only shows or reads.
std::wstring motion_peek(const wchar_t* key) {
  wchar_t text[MAX_PATH + 1]{};
  if (!GetPrivateProfileStringW(L"motion", key, L"\x1", text, MAX_PATH, ini_path().c_str()) || std::wcscmp(text, L"\x1") == 0) {
    for (const auto& entry : MotionDefaults)
      if (std::wcscmp(entry.key, key) == 0)
        return entry.value;
    return {};
  }
  return text;
}
// Numbers separated by commas; false unless there are `count` of them.
bool motion_numbers(const wchar_t* key, double* out, unsigned count) {
  return motion::ini_numbers(motion_value(key), out, count);
}
// The takes' folder: beside the ini POLARIS_CAM_SETTINGS names (tests keep to
// their own folder); else [motion] output_dir when it is a local absolute path
// (motion::output_dir_folder) on a fixed or removable disk that is there; else
// %LOCALAPPDATA%\Polaris Cam\motion. An output_dir that cannot be used is said
// once in the log and the default is used. Read only: polaris-cam.ini is read
// with GetPrivateProfileStringW and never written here (motion_value writes a
// missing key's default), so a batch and closing the window leave it as it is.
std::wstring motion_folder() {
  if (const DWORD length = GetEnvironmentVariableW(L"POLARIS_CAM_SETTINGS", nullptr, 0); length > 1) {
    const auto ini = ini_path();
    return ini.substr(0, ini.find_last_of(L'\\')) + L"\\motion";
  }
  {
    wchar_t text[MAX_PATH + 1]{};
    GetPrivateProfileStringW(L"motion", L"output_dir", L"", text, MAX_PATH, ini_path().c_str());
    const std::wstring wanted = text;
    std::wstring folder, why;
    if (motion::output_dir_folder(wanted, folder, why)) {
      const UINT drive = GetDriveTypeW(folder.substr(0, 3).c_str());
      if (drive == DRIVE_FIXED || drive == DRIVE_REMOVABLE)
        return folder;
      why = drive == DRIVE_REMOTE ? L"output_dir 在網路磁碟上。" : L"output_dir 的磁碟不在。";
    }
    static std::wstring said;
    if (!why.empty() && said != wanted) {
      said = wanted;
      note(L"motion: [motion] output_dir=%ls not used (%ls); the default folder is", wanted.c_str(), why.c_str());
    }
  }
  wchar_t folder[MAX_PATH]{};
  if (FAILED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA | CSIDL_FLAG_CREATE, nullptr, SHGFP_TYPE_CURRENT, folder)))
    return {};
  return std::wstring(folder) + L"\\Polaris Cam\\motion";
}
// The window's own message boxes that are open now (motion::batch::ModalBoxes,
// 0.3.14f1): while there is one, start.flag waits (batch_trigger_tick) and a
// heartbeat that would say idle says dialog (boxes_beat).
motion::batch::ModalBoxes modal_boxes;
void boxes_beat();
// Every MessageBoxW of the window's goes through one of these, nested ones too.
struct ModalBox {
  ModalBox() {
    if (modal_boxes.open())
      boxes_beat();
  }
  ~ModalBox() {
    if (modal_boxes.close())
      boxes_beat();
  }
  ModalBox(const ModalBox&) = delete;
  ModalBox& operator=(const ModalBox&) = delete;
};
int modal_box(HWND owner, const std::wstring& text, const wchar_t* title, UINT type) {
  const ModalBox box;
  return MessageBoxW(owner, text.c_str(), title, type);
}
// A message box over the main window. The framing panel is owned by the main
// window, not disabled with it: it waits too, disabled until the box is
// answered, so that nothing is written from it that a take or a batch read
// before the question would not see (the checklist, a batch's or Watch's
// question), and no mark is written while a message about one is shown.
int main_box(const std::wstring& text, const wchar_t* title, UINT type) {
  const HWND panel = framing.window;
  const bool held = panel && IsWindowEnabled(panel);
  if (held)
    EnableWindow(panel, FALSE);
  const int answer = modal_box(app.main, text, title, type);
  if (held && IsWindow(panel))
    EnableWindow(panel, TRUE);
  return answer;
}
// Shown over the main window, or over `owner` (the framing panel's own messages).
void motion_message(const std::wstring& text, UINT icon = MB_ICONWARNING, HWND owner = nullptr) {
  if (owner && owner != app.main)
    modal_box(owner, text, L"Polaris Cam 運動控制測試", MB_OK | icon);
  else
    main_box(text, L"Polaris Cam 運動控制測試", MB_OK | icon);
}
// MSFS 2024's own settings file, read and never written: the one given in
// the ini, or the newer of the Steam and the Microsoft Store editions'.
motion::SimulatorSettings simulator_settings_in(const std::wstring& usercfg, std::wstring& path) {
  std::vector<std::wstring> candidates;
  if (!usercfg.empty()) {
    candidates.push_back(usercfg);
  } else {
    wchar_t folder[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, folder)))
      candidates.push_back(std::wstring(folder) + L"\\Microsoft Flight Simulator 2024\\UserCfg.opt");
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, folder)))
      candidates.push_back(std::wstring(folder) + L"\\Packages\\Microsoft.Limitless_8wekyb3d8bbwe\\LocalCache\\UserCfg.opt");
  }
  path.clear();
  ULONGLONG newest = 0;
  for (const auto& candidate : candidates) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(candidate.c_str(), GetFileExInfoStandard, &data) || (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
      continue;
    const ULONGLONG written = (ULONGLONG{data.ftLastWriteTime.dwHighDateTime} << 32) | data.ftLastWriteTime.dwLowDateTime;
    if (path.empty() || written > newest) {
      path = candidate;
      newest = written;
    }
  }
  if (path.empty())
    return {};
  const HANDLE file =
      CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return {};
  std::string text(64 * 1024, '\0');  // the {Video block is the file's first
  DWORD read = 0;
  const BOOL ok = ReadFile(file, text.data(), static_cast<DWORD>(text.size()), &read, nullptr);
  CloseHandle(file);
  if (!ok)
    return {};
  text.resize(read);
  return motion::parse_simulator_settings(text);
}
motion::SimulatorSettings simulator_settings(std::wstring& path) {
  return simulator_settings_in(motion_value(L"usercfg"), path);
}
// Other add-ons that take the simulator's camera: ChasePlane's programs, the
// Community package MSFS loads, and an enabled exe.xml launch. Empty: none found.
std::wstring camera_addons(const std::wstring& usercfg = {}) {
  const auto hit = motion::scan_camera_addons(usercfg);
  return hit.found() ? hit.summary() : std::wstring();
}
// What has to be so before a take, and what MSFS's settings file says of it.
// True when the user wants to go on.
bool motion_checklist(const motion::SimulatorSettings& simulator, const std::wstring& path, const std::wstring& addons,
                      const motion::TakeSettings& take, const std::wstring& words) {
  // Frame Generation and ChasePlane are refused before this dialog (hard stop).
  (void)addons;
  const bool hdr = simulator.hdr == "1";
  // The path, the camera's look and the target first: the ini keeps the last
  // ones (a marked target, orbit_look, curve_look) until they are changed.
  std::wstring text = L"Polaris Cam 會接管 MSFS 主畫面的鏡頭，錄完還回去。\n\n" + words;
  const bool fixed = take.kind == motion::path_fixed;
  if (motion::start_mark(take))
    text += fixed                             ? L"記完定點後不要再動 MSFS 的鏡頭，Cam 會比對畫面有沒有重現。\n"
            : take.kind == motion::path_orbit ? L"記完起點後不要再動 MSFS 的鏡頭，Cam 會比對畫面有沒有重現。\n"
            : take.kind == motion::path_curve ? L"記完最後一個關鍵點後不要再動 MSFS 的鏡頭，Cam 會比對畫面有沒有重現。\n"
                                              : L"記完終點後不要再動 MSFS 的鏡頭，Cam 會比對畫面有沒有重現。\n";
  text += L"\n開始前請確認：\n\n";
  text += L"1. 別的鏡頭外掛：沒有偵測到 ChasePlane（程式、Community 套件或 exe.xml 項目；偵測到時 Cam 會直接拒絕開始）。\n";
  text += L"2. 畫格生成（Frame Generation）：";
  if (!simulator.found)
    text += L"找不到 MSFS 的設定檔，請自己到「設定 > 一般 > 圖形」確認是關的。";
  else
    text += L"設定檔寫的是關閉（開著時 Cam 會直接拒絕開始）。";
  text += L"（DLSS 超解析度可以開。）\n";
  text += L"3. HDR 要關：";
  text += !simulator.found ? L"請自己確認。\n" : hdr ? L"【還開著】設定檔寫 HDR10 1，擷取到的顏色會不對。\n" : L"設定檔寫的是關閉。\n";
  text += L"4. 遊戲介面要藏起來：上方工具列收起、名牌／機場標記／提示文字關掉，滑鼠不要放在 MSFS 視窗上。\n";
  text += L"5. 頭部追蹤（TrackIR／Tobii／VR）關掉；飛機停好不動；MSFS 在駕駛艙或機外視角，不在選單、暫停或下機走動。\n";
  text += L"6. MSFS 視窗不要最小化，錄影中不要改它的大小。輸出 1080p 需要視窗裡至少有 1920×1080 的畫面。\n\n";
  text += fixed ? L"錄影前鏡頭會先左右、上下各擺一下（量延遲和方向），再回到定點停著錄 " + motion::seconds_words(take.seconds) + L"。\n"
                : std::wstring(L"錄影前鏡頭會先左右、上下各擺一下（量延遲和方向），再走路徑。\n");
  if (!path.empty())
    text += L"\n設定檔：" + path + L"（MSFS 存設定時才更新）\n";
  text += hdr ? L"\n還有沒關的項目。仍然要開始嗎？" : L"\n要開始嗎？";
  return main_box(text, L"Polaris Cam 運動控制測試", MB_YESNO | (hdr ? MB_ICONWARNING | MB_DEFBUTTON2 : MB_ICONQUESTION)) == IDYES;
}
// --- a batch of takes, from batch\queue, without a dialog between them ---------------
// One confirmation before the first job, then a timer drives the rest. Choosing the
// menu item again cancels the take that is recording and does not start another.
// The queue is read again before every job, so a job Python adds while the batch
// runs (a retake) is recorded in the same batch.
struct BatchJob {
  std::wstring id;
  motion::batch::Job spec;
  motion::batch::MotionTable motion;
  bool parsed = false;
  std::wstring parse_error;
};
struct BatchRun {
  bool active = false;
  bool abort = false;
  bool closing = false;
  bool have_current = false;
  bool summary_posted = false;
  unsigned taken_n = 0;  // jobs this run has taken from the queue
  unsigned ok_n = 0;
  unsigned fail_n = 0;
  std::size_t known_left = 0;  // queue files not taken yet, at the last look
  std::uint64_t cool_until = 0;
  std::uint64_t counted_at = 0;
  std::wstring started_at;
  std::wstring summary;
  std::wstring recovered;  // what was ended from a run that did not finish
  motion::batch::BatchDirs dirs{};
  std::wstring folder;  // the motion folder, as it was when the batch began
  motion::batch::MotionTable base;
  std::set<std::wstring> seen;  // ids this run has taken; never taken twice
  BatchJob job;                 // the job of have_current
  // The last job's failure_kind, or why the batch stopped; none after a take that was written.
  motion::FailureKind last_kind = motion::FailureKind::none;
  std::uint64_t beat_at = 0;  // when viewer.heartbeat.json was last written
  // Level 2, round 2.
  bool unattended = false;      // --batch, --watch, start.flag, or Watch once asked: no message box at all
  bool watch_mode = false;      // Watch: an empty queue is standby, not the end
  bool standby = false;         // Watch, and the queue was empty at the last look
  bool halted = false;          // stopped itself: stop.flag written, a halted alert
  bool encoding_held = false;   // the remote and replay encoders held for the takes
  std::uint64_t looked_at = 0;  // the last look between jobs (again every WaitPollMs while waiting)
  motion::batch::Waiting wait;  // what the next job waits for (MSFS, its window, the lock)
  motion::batch::AlertGate gate;
  motion::batch::Breaker breaker;
  std::set<std::wstring> usercfg_said;  // usercfg= whose UserCfg.opt was not found, said once
  motion::batch::QuitWatch quit;        // the MSFS a take saw quit, not MSFS back until it is gone
  motion::batch::MsfsReturn msfs_back;  // the first job after MSFS was waited for (back-off)
  motion::batch::ViewerState beat_state = motion::batch::ViewerState::idle;  // what the heartbeat said last
  // 0.3.14: Windows locked or MSFS at its pause/ESC menu.
  motion::batch::BatchWait resumed_from = motion::batch::BatchWait::none;  // the wait that ended before the last claim
  motion::batch::BatchWait menu_after = motion::batch::BatchWait::none;    // paused_menu: what it followed (the lock?)
  motion::batch::MenuProbe probe;                                          // paused_menu: MSFS's camera asked for now and then
  std::uint32_t probe_session = 0;
  std::uint64_t probe_beat_ms = 0;
} motion_batch;
// The window's wait for a cancelled take to give the camera back when it closes.
constexpr unsigned BatchCloseWaitMs = 30000;

// Fills a take from a merged [motion] table, read as 運動控制測試 reads the ini
// (motion::read_take): mount, marks, orbit and curve, an unknown path= refused.
// Does not read or write polaris-cam.ini.
bool batch_prepare(const motion::batch::MotionTable& table, motion::TakeSettings& take, motion::TakeRead& read, std::wstring& why) {
  if (!motion::batch::read_job_take(table, app.settings.mounts.data(), Feeds, app.selected, take, read, why))
    return false;
  take.simulator = simulator_settings_in(table.get(L"usercfg"), take.simulator_settings_path);
  take.camera_addons = camera_addons(take.simulator_settings_path);
  return true;
}
// --- what the window does for a batch besides the takes -----------------------------
// Windows must not turn the display off or sleep while a batch or a take runs:
// a display that goes dark stops Windows Graphics Capture and can reset
// MSFS's D3D12 device. Held on the window's thread, given back as soon as
// nothing runs and when the window goes.
void keep_awake(bool on) {
  static bool held = false;
  if (on == held)
    return;
  SetThreadExecutionState(on ? ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED : ES_CONTINUOUS);
  held = on;
  note(on ? L"motion: display and system kept awake while recording" : L"motion: display and system may sleep again");
}
// The Windows session's lock (WM_WTSSESSION_CHANGE): wtsapi32 is loaded from
// System32 only when the window is made, so the program does not link it.
#ifndef NOTIFY_FOR_THIS_SESSION
#define NOTIFY_FOR_THIS_SESSION 0
#endif
#ifndef WM_WTSSESSION_CHANGE
#define WM_WTSSESSION_CHANGE 0x02B1
#endif
#ifndef WTS_SESSION_LOCK
#define WTS_SESSION_LOCK 0x7
#endif
#ifndef WTS_SESSION_UNLOCK
#define WTS_SESSION_UNLOCK 0x8
#endif
struct SessionWatch {
  using Register = BOOL(WINAPI*)(HWND, DWORD);
  using Unregister = BOOL(WINAPI*)(HWND);
  HMODULE module = nullptr;
  Unregister unregister = nullptr;
  bool registered = false;
  bool locked = false;
} session_watch;
void session_watch_start(HWND window) {
  auto& w = session_watch;
  w.module = LoadLibraryExW(L"wtsapi32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!w.module) {
    note(L"motion: wtsapi32.dll not loaded; a locked session is not seen");
    return;
  }
  const auto add = reinterpret_cast<SessionWatch::Register>(reinterpret_cast<void*>(GetProcAddress(w.module, "WTSRegisterSessionNotification")));
  w.unregister =
      reinterpret_cast<SessionWatch::Unregister>(reinterpret_cast<void*>(GetProcAddress(w.module, "WTSUnRegisterSessionNotification")));
  w.registered = add && w.unregister && add(window, NOTIFY_FOR_THIS_SESSION);
  if (!w.registered) {
    note(L"motion: session notifications not registered; a locked session is not seen");
    FreeLibrary(w.module);
    w.module = nullptr;
    w.unregister = nullptr;
    return;
  }
  // Locked already (a --batch a scheduler starts in a locked session): the
  // notifications say only what changes from now on, so the lock as it is now
  // is asked once, after registering, so that an unlock is never missed.
  // Windows 7's SessionFlags are reversed (motion::batch::session_info_locked).
  using Query = BOOL(WINAPI*)(HANDLE, DWORD, WTS_INFO_CLASS, LPWSTR*, DWORD*);
  using FreeMemory = void(WINAPI*)(PVOID);
  const auto query = reinterpret_cast<Query>(reinterpret_cast<void*>(GetProcAddress(w.module, "WTSQuerySessionInformationW")));
  const auto free_memory = reinterpret_cast<FreeMemory>(reinterpret_cast<void*>(GetProcAddress(w.module, "WTSFreeMemory")));
  if (!query || !free_memory || !IsWindows8OrGreater())
    return;
  LPWSTR buffer = nullptr;
  DWORD bytes = 0;
  if (!query(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfoEx, &buffer, &bytes)) {
    note(L"motion: the session's lock could not be asked (%lu); an unlock is still seen", GetLastError());
    return;
  }
  if (motion::batch::session_info_locked(reinterpret_cast<const WTSINFOEXW*>(buffer), bytes)) {
    w.locked = true;
    motion_take.set_session_locked(true);
    note(L"motion: the Windows session is locked as the window starts");
  }
  free_memory(buffer);
}
void session_watch_stop(HWND window) {
  auto& w = session_watch;
  if (w.registered && w.unregister)
    w.unregister(window);
  w.registered = false;
  w.unregister = nullptr;
  if (w.module)
    FreeLibrary(w.module);
  w.module = nullptr;
}
void session_changed(WPARAM change) {
  if (change != WTS_SESSION_LOCK && change != WTS_SESSION_UNLOCK)
    return;
  session_watch.locked = change == WTS_SESSION_LOCK;
  motion_take.set_session_locked(session_watch.locked);
  note(session_watch.locked ? L"motion: the Windows session is locked" : L"motion: the Windows session is unlocked");
  // A batch's take stops at once (MSFS opens its pause menu as the desktop
  // locks and takes its camera back): paused, not failed. Its job goes back to
  // batch\queue when the take has ended (batch_on_take_done, take_back_after)
  // and is taken again from its beginning once MSFS gives its camera again.
  // A single take from the menu is not touched: it fails and says why, as always.
  if (session_watch.locked && motion_batch.active && !motion_batch.summary_posted && motion_batch.have_current && motion_take.active() &&
      !motion_batch.abort) {
    motion_take.pause();
    note(L"motion batch: %ls paused for the lock; it goes back to batch\\queue and is recorded again from its beginning",
         motion_batch.job.id.c_str());
  }
}
// batch\viewer.heartbeat.json: what the batch is doing now, from its state
// (batch_run_state), and dialog instead of idle while a message box of the
// window's own is open (motion::batch::boxed_state).
motion::batch::ViewerState batch_run_state() {
  using motion::batch::ViewerState;
  if (!motion_batch.active || motion_batch.summary_posted)
    return motion_batch.halted ? ViewerState::halted : ViewerState::idle;
  if (motion_batch.abort || motion_batch.closing)
    return ViewerState::stopping;
  if (motion_batch.have_current)
    return ViewerState::recording;
  if (motion_batch.wait.state != motion::batch::BatchWait::none)
    return motion::batch::viewer_state_of(motion_batch.wait.state);
  if (motion_batch.standby)
    return ViewerState::standby;
  if (motion_batch.cool_until)
    return ViewerState::cooldown;
  return ViewerState::starting;
}
motion::batch::ViewerState batch_viewer_state() {
  return motion::batch::boxed_state(batch_run_state(), modal_boxes.any());
}
// The heartbeat this window wrote last in this run and where, kept past
// motion_batch = {} (a run the menu opened and dropped: no queue, answered
// no), so that a message box can still say dialog in it (boxes_beat).
struct BeatWritten {
  motion::batch::BatchDirs dirs;  // empty: none written in this run
  motion::batch::ViewerHeartbeat beat;
} beat_written;
void batch_beat(motion::batch::ViewerState state) {
  if (motion_batch.dirs.root.empty())
    return;
  using motion::batch::ViewerState;
  motion::batch::ViewerHeartbeat beat;
  beat.pid = GetCurrentProcessId();
  beat.state = state;
  if (state == ViewerState::recording && motion_batch.have_current)
    beat.active_job_id = motion_batch.job.id;
  if (state != ViewerState::idle || motion_batch.taken_n)
    beat.batch_id = motion_batch.job.spec.batch_id;
  // While it waits, what for: sim_quit or bridge_gone, window_minimized, session_locked, game_controlled (its menu).
  const bool waiting = state == ViewerState::waiting_msfs || state == ViewerState::paused_minimized ||
                       state == ViewerState::paused_locked || state == ViewerState::paused_menu;
  beat.failure_kind =
      waiting ? motion::batch::wait_failure_kind(motion_batch.wait.state, motion_batch.wait.reason) : motion_batch.last_kind;
  beat.updated_at = motion::batch::local_iso8601();
  std::wstring error;
  if (!motion::batch::write_heartbeat(motion_batch.dirs, beat, error)) {
    static std::uint64_t said = 0;
    if (GetTickCount64() - said > 60000) {
      said = GetTickCount64();
      note(L"motion batch: viewer.heartbeat.json not written: %ls", error.c_str());
    }
  } else {
    beat_written = {motion_batch.dirs, beat};
  }
  motion_batch.beat_at = GetTickCount64();
  motion_batch.beat_state = state;
}
void batch_beat() {
  batch_beat(batch_viewer_state());
}
// A message box of the window's own opened (the first) or closed (the last):
// the heartbeat is said again at once, dialog or as it is now. Only a
// heartbeat this window wrote in this run: its run's (motion_batch), or, once
// that was dropped, the one it wrote last if that said idle (or dialog); a
// halted one, or another run's (its pid gone), is left as it is.
void boxes_beat() {
  using motion::batch::ViewerState;
  if (motion_batch.beat_at) {
    const auto state = batch_viewer_state();
    if (state != motion_batch.beat_state) {
      batch_beat(state);
      note(L"motion batch: viewer.heartbeat.json says %hs (%ls)", motion::batch::viewer_state_name(state),
           modal_boxes.any() ? L"a message box is open" : L"the message box is closed");
    }
    return;
  }
  auto& last = beat_written;
  if (last.dirs.root.empty() || (last.beat.state != ViewerState::idle && last.beat.state != ViewerState::dialog))
    return;
  const auto state = motion::batch::boxed_state(ViewerState::idle, modal_boxes.any());
  if (state == last.beat.state)
    return;
  auto beat = last.beat;
  beat.pid = GetCurrentProcessId();
  beat.state = state;
  beat.active_job_id.clear();
  beat.updated_at = motion::batch::local_iso8601();
  std::wstring error;
  if (motion::batch::write_heartbeat(last.dirs, beat, error)) {
    last.beat = beat;
    note(L"motion batch: viewer.heartbeat.json says %hs (%ls)", motion::batch::viewer_state_name(state),
         modal_boxes.any() ? L"a message box is open" : L"the message box is closed");
  } else {
    note(L"motion batch: viewer.heartbeat.json not written (%hs): %ls", motion::batch::viewer_state_name(state), error.c_str());
  }
}
// batch\alerts\: what needs someone, one file each (motion::batch::write_alert).
unsigned alert_seq = 0;
void batch_alert(motion::batch::AlertKind kind, motion::FailureKind failure, const std::wstring& job_id, const std::wstring& message) {
  if (motion_batch.dirs.root.empty())
    return;
  motion::batch::AlertEvent event;
  event.kind = kind;
  event.failure_kind = failure;
  event.batch_id = motion_batch.job.spec.batch_id;
  event.job_id = job_id;
  event.message = message;
  SYSTEMTIME at{};
  GetLocalTime(&at);
  std::wstring path, error;
  if (motion::batch::write_alert(motion_batch.dirs, event, at, alert_seq, path, error))
    note(L"motion batch: alert %hs: %ls", motion::batch::alert_kind_name(kind), path.c_str());
  else
    note(L"motion batch: alert %hs not written: %ls", motion::batch::alert_kind_name(kind), error.c_str());
}
// The remote view's and the replay's encoders give the GPU's encoder to the
// takes: held while a batch records, given back while it stands by or waits.
void batch_hold_encoding(bool held) {
  if (motion_batch.encoding_held == held)
    return;
  motion_batch.encoding_held = held;
  remote_stream.set_encoding_held(held);
  note(held ? L"motion batch: remote and replay encoding held" : L"motion batch: remote and replay encoding restored");
}
void batch_count() {
  motion::batch::QueueItem ignored;
  std::size_t left = 0;
  motion::batch::next_queue_item(motion_batch.dirs.queue, motion_batch.seen, ignored, &left);
  motion_batch.known_left = left;
  motion_batch.counted_at = GetTickCount64();
}
// A summary in the log, line by line: a batch no one watches shows no message box.
void note_lines(const std::wstring& text) {
  for (std::size_t start = 0; start < text.size();) {
    const auto end = text.find(L'\n', start);
    const auto line = text.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
    if (!line.empty())
      note(L"motion batch: %ls", line.c_str());
    if (end == std::wstring::npos)
      break;
    start = end + 1;
  }
}
void batch_probe_stop();
void batch_end(const std::wstring& extra, motion::batch::BatchEnd why) {
  if (motion_batch.summary_posted)
    return;
  batch_probe_stop();
  motion_batch.summary_posted = true;
  motion_batch.active = false;
  motion_batch.cool_until = 0;
  motion_batch.have_current = false;
  motion_batch.standby = false;
  motion_batch.wait = {};
  batch_hold_encoding(false);
  batch_count();
  const bool left = motion_batch.known_left > 0;
  std::wstring text = std::wstring(motion_batch.watch_mode ? L"運動控制常駐（Watch）結束。" : L"運動控制批次結束。") + L"\n成功 " +
                      std::to_wstring(motion_batch.ok_n) + L" 段，失敗 " + std::to_wstring(motion_batch.fail_n) + L" 段。";
  if (!motion_batch.recovered.empty())
    text += L"\n" + motion_batch.recovered;
  if (!extra.empty())
    text += L"\n" + extra;
  if (left)
    text += L"\n剩下的 " + std::to_wstring(motion_batch.known_left) + L" 段還留在 batch\\queue。";
  motion_batch.summary = text;
  note(L"motion batch: finished (%hs), %u ok, %u failed", motion::batch::batch_end_name(why), motion_batch.ok_n, motion_batch.fail_n);
  batch_beat(batch_viewer_state());
  keep_awake(motion_take.active());
  if (motion::batch::batch_stopped_alert(motion_batch.unattended, why, motion_batch.fail_n))
    batch_alert(motion::batch::AlertKind::batch_stopped, motion_batch.last_kind, {}, text);
  if (motion_batch.unattended) {
    // No one to show it to: the log has it, and batch\alerts when it needs someone.
    note_lines(text);
    motion_batch.summary.clear();
    return;
  }
  if (!motion_batch.closing)
    PostMessageW(app.main, MotionBatchDone, 0, 0);
}
// The batch stops itself: batch\stop.flag, so that nothing starts it again
// until someone has looked, a halted alert, and the end. The heartbeat then
// says halted.
void batch_halt(motion::batch::BatchStop stop, motion::FailureKind kind, const std::wstring& job_id, std::wstring why) {
  if (why.find(L"stop.flag") == std::wstring::npos)
    why += L"（已寫入 batch\\stop.flag）";
  why += L"\n處理好之後刪掉 batch\\stop.flag，再開始批次。";
  motion::batch::AlertEvent event;
  event.failure_kind = kind;
  event.batch_id = motion_batch.job.spec.batch_id;
  event.job_id = job_id;
  event.message = why;
  SYSTEMTIME at{};
  GetLocalTime(&at);
  const auto written = motion::batch::write_halt(motion_batch.dirs, stop, event, at, alert_seq);
  note(L"motion batch: halted (%hs, %hs); stop.flag %ls; alert %ls", motion::batch::halt_reason(stop), motion::failure_kind_name(kind),
       written.flag ? L"written" : written.flag_error.c_str(), written.alert ? written.alert_path.c_str() : written.alert_error.c_str());
  if (!written.flag)
    why += L"\nbatch\\stop.flag 沒寫成：" + written.flag_error;
  motion_batch.halted = true;
  if (kind != motion::FailureKind::none)
    motion_batch.last_kind = kind;
  batch_end(why, motion::batch::BatchEnd::halted);
}
std::wstring batch_wait_words(motion::batch::BatchWait wait) {
  switch (wait) {
    case motion::batch::BatchWait::waiting_msfs:
      return L"MSFS 不在了（或 MSFS 裡的 Polaris Cam 沒有回應；剛換新版的話 MSFS 要整個關掉重開），批次在等它回來；還沒開錄的工作留在 "
             L"batch\\queue。"
             L"MSFS 回來（Polaris Cam 在 MSFS 裡有回應）穩定 5 秒後自動續錄，等超過 2 小時就停止批次。"
             L"MSFS 還在主選單、回來後的第一段拿不到鏡頭時，那一段退回佇列、暫停等你進到飛行畫面（不算失敗）。";
    case motion::batch::BatchWait::paused_minimized:
      return L"MSFS 的視窗被最小化或隱藏了，已暫停批次（Cam 不會去動 MSFS 的視窗，也沒有再送鏡頭指令）。"
             L"請還原 MSFS 視窗，還原 2 秒後自動續錄。";
    case motion::batch::BatchWait::paused_locked:
      return L"Windows 已鎖定，已暫停批次（鎖定時擷取不到畫面）。錄到一半的那一段已退回 batch\\queue，不算失敗；"
             L"解鎖後先確認 MSFS 交得出鏡頭，再從頭續錄。";
    case motion::batch::BatchWait::paused_menu:
      return motion_batch.menu_after == motion::batch::BatchWait::paused_locked
                 ? L"Windows 解鎖後 MSFS 仍停在暫停／ESC 選單，請在 MSFS 按「繼續」回到飛行畫面，回到後會自動從頭續錄這一段。"
                 : L"MSFS 仍停在暫停／ESC 選單（或主選單），拿不到鏡頭；請在 MSFS 按「繼續」（或進入飛行）回到飛行畫面，"
                   L"回到後會自動從頭續錄這一段。";
    case motion::batch::BatchWait::none:
      break;
  }
  return {};
}
std::wstring batch_resumed_words(motion::batch::BatchWait was) {
  switch (was) {
    case motion::batch::BatchWait::waiting_msfs:
      return L"MSFS 已經回來，批次繼續錄 batch\\queue 的工作。";
    case motion::batch::BatchWait::paused_minimized:
      return L"MSFS 的視窗已還原，批次繼續。";
    case motion::batch::BatchWait::paused_locked:
      return L"Windows 已解鎖，批次繼續。";
    case motion::batch::BatchWait::paused_menu:
      return L"MSFS 已回到飛行畫面，批次從頭續錄這一段。";
    case motion::batch::BatchWait::none:
      break;
  }
  return L"批次繼續。";
}
// The wait's alert, unless the same was said within AlertRepeatMs and has not ended.
void batch_wait_alert(const std::wstring& job_id, std::uint64_t now) {
  const auto& wait = motion_batch.wait;
  // paused_menu: not while the probe keeps MSFS's camera (0.3.14f1).
  const bool holding = motion::batch::probe_holding(motion_batch.probe);
  if (motion::batch::wait_alert_ready(wait, now, holding) && motion_batch.gate.due(wait.state, now))
    batch_alert(motion::batch::alert_kind_of(wait.state), motion::batch::wait_failure_kind(wait.state, wait.reason), job_id,
                batch_wait_words(wait.state));
}
// A wait began, or became another: said in the log.
void batch_wait_note() {
  const auto& wait = motion_batch.wait;
  note(L"motion batch: %hs (%hs); the queue is left as it is, no camera is asked for", motion::batch::batch_wait_name(wait.state),
       motion::failure_kind_name(motion::batch::wait_failure_kind(wait.state, wait.reason)));
  if (wait.state == motion::batch::BatchWait::waiting_msfs)
    motion_batch.msfs_back.waiting();
  else
    motion_batch.msfs_back.paused_for();
}
// A queued job waits (`job_id`): the encoders given back, the wait's alert
// (once; none for a back-off) and the heartbeat when its state is another.
void batch_waiting(const std::wstring& job_id, std::uint64_t now) {
  batch_hold_encoding(false);
  if (!motion_batch.wait.quiet)
    batch_wait_alert(job_id, now);
  if (batch_viewer_state() != motion_batch.beat_state)
    batch_beat();
}
// After a job's result (motion::batch::after_job): the next job after the gap,
// a wait, the end, or a halt. The result is in done\ before any of them.
void batch_after(const motion::batch::JobVerdict& verdict, motion::FailureKind kind, const std::wstring& job_id, const std::wstring& why) {
  using motion::batch::AfterJob;
  motion_batch.have_current = false;
  if (verdict.counted)
    note(L"motion batch: %u failed in a row (the batch halts at %u)", motion_batch.breaker.consecutive, motion::batch::BreakerLimit);
  if (verdict.after == AfterJob::halt) {
    batch_halt(verdict.stop, kind, job_id, why.empty() ? std::wstring(motion::batch::batch_stop_words(verdict.stop)) : why);
    return;
  }
  if (verdict.after == AfterJob::end || motion_batch.abort) {
    const bool closing = motion_batch.closing || verdict.stop == motion::batch::BatchStop::closing;
    batch_end(closing ? L"視窗關閉，批次已取消。" : L"已取消。",
              closing ? motion::batch::BatchEnd::closing : motion::batch::BatchEnd::cancelled);
    return;
  }
  const std::uint64_t now = GetTickCount64();
  if (verdict.after == AfterJob::wait) {
    // This job has its result already; the next one, if there is one, waits in
    // queue\. Only the log here: the next look (at once) says the wait, and
    // writes its alert only when a job is really queued.
    auto& wait = motion_batch.wait;
    motion::batch::wait_enter(wait, verdict.wait, kind, now);
    if (verdict.backoff) {
      wait.settle_ms = motion::batch::MsfsBackoffSettleMs;
      wait.quiet = true;
      note(L"motion batch: %ls failed (%hs) as the first job since MSFS was back; not counted, waiting %u s for MSFS (%u of %u)",
           job_id.c_str(), motion::failure_kind_name(kind), motion::batch::MsfsBackoffSettleMs / 1000, motion_batch.msfs_back.backoffs,
           motion::batch::MsfsBackoffLimit);
    }
    // The MSFS that quit is not MSFS back while its process is still there.
    const auto* link = app.link.get();
    if (kind == motion::FailureKind::sim_quit && verdict.wait == motion::batch::BatchWait::waiting_msfs && link && link->status.pid) {
      motion_batch.quit.pid = link->status.pid;
      note(L"motion batch: MSFS (pid %lu) quit; it is not back until that process is gone",
           static_cast<unsigned long>(motion_batch.quit.pid));
    }
    batch_wait_note();
    motion_batch.cool_until = 0;
    motion_batch.looked_at = 0;
    return;
  }
  // Whether anything is left is asked of the queue after the gap: Python may add a job.
  motion_batch.cool_until = now + motion::batch::BatchGapMs;
  batch_beat();
}
motion::batch::JobResult batch_result_base(const BatchJob& job) {
  motion::batch::JobResult result;
  result.job_id = job.id;
  result.batch_id = job.spec.batch_id;
  result.label = job.spec.label;
  result.attempt = job.spec.attempt;
  return result;
}
// False: the result could not be stored (complete_job already tried again).
// The batch then halts, with `why` in its summary: going on would leave Python
// waiting for a job that has no result.
bool batch_store(const BatchJob& job, const motion::batch::JobResult& result, std::wstring& why) {
  std::wstring error;
  if (motion::batch::complete_job(motion_batch.dirs, job.id, result, error))
    return true;
  note(L"motion batch: result not written for %ls: %ls", job.id.c_str(), error.c_str());
  why = L"「" + job.id + L"」的結果存不進 batch\\done（" + error + L"），批次已停止。請檢查資料夾權限或是否被別的程式鎖住。";
  return false;
}
// A claimed job that does not get a take: its result (ok false), then what
// follows (after_job: a bad job goes on, MSFS gone waits, ChasePlane, Frame
// Generation and the disk halt; every one is counted by the breaker).
void batch_refuse(const BatchJob& job, const std::wstring& why, motion::FailureKind kind, bool chaseplane = false) {
  auto result = batch_result_base(job);
  result.ok = false;
  result.cancelled = false;
  result.failure_kind = kind;
  motion_batch.last_kind = kind;
  const auto now = motion::batch::local_iso8601();
  result.started_at = now;
  result.finished_at = now;
  result.summary = why;
  std::wstring store_why;
  const bool stored = batch_store(job, result, store_why);
  ++motion_batch.fail_n;
  note(L"motion batch: %ls refused (%hs): %ls", job.id.c_str(), motion::failure_kind_name(kind), why.c_str());
  const auto verdict =
      motion::batch::after_job(motion_batch.breaker, motion_batch.msfs_back, stored, motion_batch.closing, false, false, chaseplane, kind);
  batch_after(verdict, kind, job.id, stored ? std::wstring() : store_why);
}
std::wstring batch_title() {
  if (!motion_batch.active)
    return {};
  const wchar_t* name = motion_batch.watch_mode ? L"運動控制常駐" : L"運動控制批次";
  wchar_t text[256];
  if (!motion_batch.have_current && motion_batch.wait.state != motion::batch::BatchWait::none) {
    const auto& wait = motion_batch.wait;
    const unsigned minutes = static_cast<unsigned>((GetTickCount64() - wait.since) / 60000);
    const wchar_t* what = wait.state == motion::batch::BatchWait::waiting_msfs       ? L"等 MSFS 連線"
                          : wait.state == motion::batch::BatchWait::paused_minimized ? L"暫停，MSFS 視窗最小化了"
                          : wait.state == motion::batch::BatchWait::paused_menu      ? L"暫停，等 MSFS 回到飛行畫面（按「繼續」）"
                                                                                     : L"暫停，Windows 已鎖定";
    std::swprintf(text, 256, L"%ls：%ls（%u 分）%ls", name, what, minutes, wait.clearing ? L"，恢復中" : L"");
    return text;
  }
  if (!motion_batch.have_current && motion_batch.standby) {
    std::swprintf(text, 256, L"%ls：待命，等 batch\\queue 的工作（成功 %u 段，失敗 %u 段）", name, motion_batch.ok_n, motion_batch.fail_n);
    return text;
  }
  // Taken so far and what the queue holds now: the total grows when Python adds a job.
  unsigned total = motion_batch.taken_n + static_cast<unsigned>(motion_batch.known_left);
  unsigned index = motion_batch.have_current ? motion_batch.taken_n : motion_batch.taken_n + 1;
  if (total < 1)
    total = 1;
  if (index < 1)
    index = 1;
  if (index > total)
    index = total;
  if (motion_batch.have_current && motion_take.active()) {
    std::wstring detail = motion_take.progress();
    const auto mark = detail.find(L'：');
    if (mark != std::wstring::npos)
      detail.erase(0, mark + 1);
    if (detail.empty())
      detail = L"錄影中";
    // The job's path and look too, e.g. 運動控制批次 2/5 繞圈(frame)：錄影中 120 / 210.
    const std::wstring tag = motion_take.tag();
    std::swprintf(text, 256, L"%ls %u/%u%ls%ls：%ls", name, index, total, tag.empty() ? L"" : L" ", tag.c_str(), detail.c_str());
    return text;
  }
  if (motion_batch.cool_until)
    std::swprintf(text, 256, L"%ls %u/%u：間隔", name, index, total);
  else
    std::swprintf(text, 256, L"%ls %u/%u：準備", name, index, total);
  return text;
}
// A queue job read with the run's base [motion]. Not parsed: why, in parse_error.
BatchJob batch_load(const std::wstring& id, const std::wstring& path) {
  BatchJob job;
  job.id = id;
  job.parsed = motion::batch::load_job_file(path, job.spec, job.parse_error);
  if (job.parsed && !job.spec.id.empty() && job.spec.id != job.id) {
    job.parsed = false;
    job.parse_error = L"工作檔裡的 id 和檔名不一致。";
  }
  if (job.parsed) {
    if (job.spec.id.empty())
      job.spec.id = job.id;
    job.motion = motion::batch::overlay_motion(motion_batch.base, job.spec.motion);
  }
  return job;
}
// The job a look found, now that the lock, MSFS and its window are right:
// claimed (queue\ to running\), read, checked, and its take started.
void batch_claim(const motion::batch::QueueItem& item, std::size_t left) {
  const auto* link = app.link.get();
  if (!link) {
    // The look saw the bridge; without the shared block there is none: wait, the job stays queued.
    const auto now = GetTickCount64();
    motion::batch::wait_enter(motion_batch.wait, motion::batch::BatchWait::waiting_msfs, motion::FailureKind::bridge_gone, now);
    batch_wait_note();
    batch_waiting(item.id, now);
    return;
  }
  motion_batch.seen.insert(item.id);
  std::wstring error;
  if (!motion::batch::claim_next(motion_batch.dirs, item.id, error)) {
    if (error == L"stop.flag") {
      batch_end(L"已依 stop.flag 停止。", motion::batch::BatchEnd::stop_flag);
      return;
    }
    if (GetFileAttributesW(item.path.c_str()) == INVALID_FILE_ATTRIBUTES) {
      // Python took it back between the look and the claim: not a failure.
      note(L"motion batch: %ls left the queue before it was claimed", item.id.c_str());
      motion_batch.known_left = left - 1;
      motion_batch.looked_at = 0;
      return;
    }
    note(L"motion batch: %ls not claimed: %ls", item.id.c_str(), error.c_str());
    ++motion_batch.taken_n;
    ++motion_batch.fail_n;
    motion_batch.known_left = left - 1;
    // No result for Python, but a job this window could not take: counted.
    if (motion_batch.breaker.failed()) {
      batch_halt(motion::batch::BatchStop::breaker, motion::FailureKind::unknown, item.id,
                 motion::batch::batch_stop_words(motion::batch::BatchStop::breaker));
      return;
    }
    motion_batch.cool_until = GetTickCount64() + motion::batch::BatchGapMs;
    return;
  }
  ++motion_batch.taken_n;
  motion_batch.known_left = left - 1;
  motion_batch.msfs_back.claimed();  // the first job since MSFS was waited for may back off
  motion_batch.job = batch_load(item.id, motion_batch.dirs.running + L"\\" + item.id + L".ini");
  motion_batch.have_current = true;
  batch_hold_encoding(true);
  const auto& job = motion_batch.job;
  if (!job.parsed) {
    batch_refuse(job, L"工作檔格式錯誤，沒有開錄：" + (job.parse_error.empty() ? std::wstring(L"讀不懂。") : job.parse_error),
                 motion::FailureKind::bad_job);
    return;
  }
  // Windows' lock, MSFS and its window were looked at just before the claim
  // (batch_look); what is left is the job's own and the disk's.
  std::uint64_t free_bytes = 0;
  if (motion::batch::free_disk_bytes(motion_batch.folder, free_bytes) && motion::batch::disk_low(free_bytes)) {
    note(L"motion batch: %ls: %.1f GiB free on the output disk", job.id.c_str(), static_cast<double>(free_bytes) / (1024.0 * 1024 * 1024));
    batch_refuse(job, motion::batch::disk_low_words(free_bytes, motion_batch.folder), motion::FailureKind::disk_low);
    return;
  }
  motion::TakeSettings take;
  motion::TakeRead read;
  std::wstring why;
  if (!batch_prepare(job.motion, take, read, why)) {
    if (read.unknown_path)
      note(L"motion batch: %ls not started: path=%ls is not known", job.id.c_str(), read.path.c_str());
    batch_refuse(job, why, motion::FailureKind::bad_job);
    return;
  }
  note(L"motion batch: camera add-ons: %ls", take.camera_addons.empty() ? L"none found" : take.camera_addons.c_str());
  if (!take.camera_addons.empty()) {
    batch_refuse(job, L"偵測到 " + take.camera_addons + L"，不能開始錄製。\n\n" + motion::ChasePlaneHelp,
                 motion::FailureKind::addon_blocked, true);
    return;
  }
  if (motion::frame_generation_on(take.simulator)) {
    const auto value = widen(take.simulator.frame_generation.c_str(), take.simulator.frame_generation.size());
    batch_refuse(
        job,
        L"畫格生成（Frame Generation）還開著，不能開始錄製。\n\nMSFS 的設定檔寫 FrameGeneration " + value +
            L"。\n請先到遊戲「設定 > 一般 > 圖形」關掉 NVIDIA DLSS Frame Generation／FSR Frame Generation，存檔後再試。\n\n設定檔：\n" +
            take.simulator_settings_path,
        motion::FailureKind::frame_generation);
    return;
  }
  // No one to ask: an unreadable UserCfg.opt leaves Frame Generation unchecked.
  // Said once for each usercfg= (the log and an alert), and the batch goes on.
  const std::wstring usercfg = job.motion.get(L"usercfg");
  if (!take.simulator.found && motion_batch.unattended && motion_batch.usercfg_said.insert(usercfg).second) {
    note(L"motion batch: %ls: MSFS's UserCfg.opt not found (usercfg=%ls); Frame Generation is not checked, the batch goes on",
         job.id.c_str(), usercfg.c_str());
    batch_alert(motion::batch::AlertKind::usercfg_missing, motion::FailureKind::none, job.id,
                L"找不到 MSFS 的設定檔（UserCfg.opt），沒辦法確認畫格生成（Frame Generation）已經關閉；批次照常繼續。"
                L"請確認遊戲「設定 > 一般 > 圖形」的 Frame Generation 是關的（DLSS 超解析度可以開），HDR 也要關。" +
                    (usercfg.empty() ? std::wstring() : L"\n[motion] usercfg：" + usercfg));
  }
  take.process = link->status.pid;
  take.adapter = link->status.adapter;
  take.has_adapter = take.adapter.LowPart || take.adapter.HighPart;
  take.folder = motion_batch.folder;
  take.version = POLARIS_CAM_VERSION;
  if (!motion_link.get())
    motion_link.open();
  motion_batch.started_at = motion::batch::local_iso8601();
  motion::FailureKind refused = motion::FailureKind::none;
  if (!motion_take.start(motion_link.get(), take, why, &refused)) {
    // A take that cannot be planned is this job's (bad_job, the next goes on);
    // no motion link from MSFS (bridge_gone) ends this job and the next waits for MSFS.
    batch_refuse(job, L"沒有開始：" + why, refused == motion::FailureKind::none ? motion::FailureKind::unknown : refused);
    return;
  }
  batch_beat(motion::batch::ViewerState::recording);
  note(L"motion batch: job %u (%u known) %ls started, path=%hs", motion_batch.taken_n,
       motion_batch.taken_n + static_cast<unsigned>(motion_batch.known_left), job.id.c_str(),
       take.kind != motion::path_line ? motion::path_kind_name(take.kind) : take.marks ? "marks" : "mount");
}
// MSFS as a take needs it: Polaris Cam's bridge (bridge_present) and its
// motion control (the motion block's heartbeat, of this version), as
// 記下起點 asks. Not ready: the next job waits for MSFS and stays queued.
bool motion_ready(std::uint64_t now) {
  if (!app.link.get() || !bridge_present(now))
    return false;
  if (!motion_link.get())
    motion_link.open();
  const auto* block = motion_link.get();
  return block && fresh_heartbeat(block->bridge_heartbeat_ms, now, 4000) && block->status.version == motion::MotionVersion;
}
// Between two jobs (after the gap, then every WaitPollMs while it waits or
// stands by): stop.flag, the queue as it is now, and what the next job would
// wait for. Nothing is claimed until Windows' lock, MSFS and its window are
// right; a minimised MSFS is only looked at, never restored or touched.
void batch_look(std::uint64_t now) {
  using motion::batch::LookAction;
  using motion::batch::WaitStep;
  if (!motion_batch.active || motion_batch.summary_posted)
    return;
  if (motion_batch.abort) {
    batch_end(L"已取消。", motion::batch::BatchEnd::cancelled);
    return;
  }
  motion_batch.looked_at = now;
  // The MSFS a take saw quit: asked at every look (standing by too), so that
  // it is forgotten as soon as its bridge is gone or another MSFS's is there.
  const auto* link = app.link.get();
  const bool quitting = motion_batch.quit.still(link && bridge_present(now), link ? link->status.pid : 0);
  const auto inputs = [now, quitting] {
    motion::batch::WaitInputs in;
    in.locked = session_watch.locked;
    in.same_process_as_quit = quitting;
    in.bridge = motion_ready(now);
    in.window_hidden = in.bridge && !quitting && motion::game_window_state(app.link.get()->status.pid).hidden();
    return in;
  };
  const auto was = motion_batch.wait.state;
  const unsigned settle = motion::batch::settle_of(motion_batch.wait);
  const auto look =
      motion::batch::look_between_jobs(motion_batch.dirs, motion_batch.seen, motion_batch.watch_mode, motion_batch.wait, inputs, now);
  switch (look.action) {
    case LookAction::stop_flag:
      batch_end(L"已依 stop.flag 停止。", motion::batch::BatchEnd::stop_flag);
      return;
    case LookAction::queue_empty:
      motion_batch.known_left = 0;
      batch_end({}, motion::batch::BatchEnd::queue_empty);
      return;
    case LookAction::standby:
      motion_batch.known_left = 0;
      if (!motion_batch.standby) {
        motion_batch.standby = true;
        note(L"motion batch: Watch: batch\\queue is empty, standing by");
        batch_hold_encoding(false);
        batch_beat();
      }
      return;
    case LookAction::timed_out: {
      const bool menu = motion_batch.wait.state == motion::batch::BatchWait::paused_menu;
      note(menu ? L"motion batch: MSFS not back at its flight view within %u minutes" : L"motion batch: MSFS not back within %u minutes",
           static_cast<unsigned>(motion::batch::MsfsWaitLimitMs / 60000));
      motion_batch.last_kind = motion::batch::wait_failure_kind(motion_batch.wait.state, motion_batch.wait.reason);
      batch_end(menu ? L"MSFS 停在暫停／ESC 選單超過 2 小時，批次已停止；佇列裡沒開錄的工作原封不動。"
                     : motion::batch::batch_stop_words(motion::batch::BatchStop::waited_too_long),
                motion::batch::BatchEnd::waited_too_long);
      return;
    }
    case LookAction::wait:
      // A job is queued and waits: said (the alert once, again after
      // AlertRepeatMs of the same), whether the wait began here or after a take.
      motion_batch.standby = false;
      motion_batch.known_left = look.left;
      if (look.step == WaitStep::entered || look.step == WaitStep::changed) {
        // Windows unlocked: MSFS's camera is asked for before the job (paused_menu).
        if (motion_batch.wait.state == motion::batch::BatchWait::paused_menu)
          motion_batch.menu_after = was;
        batch_wait_note();
      }
      batch_waiting(look.item.id, now);
      return;
    case LookAction::claim:
      break;
  }
  motion_batch.standby = false;
  motion_batch.resumed_from = look.step == WaitStep::resumed ? was : motion::batch::BatchWait::none;
  if (look.step == WaitStep::resumed)
    note(L"motion batch: %hs is over (right again for %u ms), the batch goes on", motion::batch::batch_wait_name(was), settle);
  // A wait that was said is over: said once, whether it ended here or while nothing was queued.
  const auto said = motion_batch.gate.said;
  if (motion_batch.gate.recovered())
    batch_alert(motion::batch::AlertKind::resumed, motion::FailureKind::none, look.item.id, batch_resumed_words(said));
  batch_claim(look.item, look.left);
}
// The job that was recording goes back to batch\queue as it was claimed
// (motion::batch::take_back_after): nothing in done\, the breaker and Python's
// retries untouched, the run's counts as before the claim; the batch then
// waits for the lock or for MSFS's menu, and takes the job again from its
// beginning. False when its .ini could not be moved: its result is written.
bool batch_take_back(motion::batch::TakeBack back, const motion::TakeOutput& out) {
  const auto& job = motion_batch.job;
  std::wstring error;
  if (!motion::batch::requeue_job(motion_batch.dirs, job.id, error)) {
    note(L"motion batch: %ls could not go back to batch\\queue (%ls); its result is written instead", job.id.c_str(), error.c_str());
    return false;
  }
  motion_batch.seen.erase(job.id);
  if (motion_batch.taken_n)
    --motion_batch.taken_n;
  motion_batch.have_current = false;
  motion_batch.started_at.clear();
  batch_count();
  const auto wait = motion::batch::wait_of(back);
  if (wait == motion::batch::BatchWait::paused_menu && motion_batch.resumed_from != motion::batch::BatchWait::paused_menu)
    motion_batch.menu_after = motion_batch.resumed_from;
  const auto now = GetTickCount64();
  motion::batch::wait_enter(motion_batch.wait, wait, motion::batch::wait_failure_kind(wait, motion::FailureKind::none), now);
  note(L"motion batch: %ls went back to batch\\queue (%hs, the take %hs): no result, not counted, recorded again from its beginning",
       job.id.c_str(), motion::batch::batch_wait_name(wait), out.paused ? "paused" : motion::failure_kind_name(out.failure_kind));
  if (wait == motion::batch::BatchWait::paused_menu)
    note(L"motion batch: MSFS kept its camera (its pause/ESC menu?); %u of %u such returns until a take is written",
         motion_batch.msfs_back.menu_backs, motion::batch::MenuBackLimit);
  if (!out.failed_json.empty())
    note(L"motion batch: what the take saw stays in %ls", out.failed_json.c_str());
  batch_wait_note();
  motion_batch.cool_until = 0;
  motion_batch.looked_at = 0;
  batch_beat();
  return true;
}
void batch_on_take_done() {
  if (!motion_batch.have_current)
    return;
  motion::TakeOutput out;
  if (!motion_take.take_result(out))
    return;
  const auto back =
      motion::batch::take_back_after(motion_batch.msfs_back, out.paused, session_watch.locked, motion_batch.abort || motion_batch.closing,
                                     out.ok, out.chaseplane_blocked, out.failure_kind);
  if (back != motion::batch::TakeBack::none && batch_take_back(back, out))
    return;
  if (out.paused && !motion_batch.abort && !motion_batch.closing) {
    // Paused for the lock but not taken back: a take Windows' lock stopped, as before 0.3.14.
    out.cancelled = false;
    out.failure_kind = motion::FailureKind::session_locked;
  }
  const auto& job = motion_batch.job;
  auto result = batch_result_base(job);
  result.started_at = motion_batch.started_at.empty() ? motion::batch::local_iso8601() : motion_batch.started_at;
  result.finished_at = motion::batch::local_iso8601();
  result.summary = out.summary;
  if (out.ok) {
    result.ok = true;
    result.cancelled = false;
    result.failure_kind = motion::FailureKind::none;
    result.take_stem = out.take_stem;
    result.take_json = out.take_json;
    ++motion_batch.ok_n;
    note(L"motion batch: %ls written", job.id.c_str());
  } else {
    result.ok = false;
    // A take that ends because the batch was cancelled (or the window closed) is a cancellation.
    result.cancelled = out.cancelled || motion_batch.abort;
    result.failure_kind = result.cancelled ? motion::FailureKind::cancelled : out.failure_kind;
    result.failed_json = out.failed_json;
    if (motion_batch.closing && result.summary.empty())
      result.summary = L"視窗關閉，這一段沒有錄完。";
    ++motion_batch.fail_n;
    note(L"motion batch: %ls failed (%hs)", job.id.c_str(), motion::failure_kind_name(result.failure_kind));
  }
  motion_batch.last_kind = result.failure_kind;
  std::wstring store_why;
  const bool stored = batch_store(job, result, store_why);
  // The take's flag says whether ChasePlane was found (found(), not a leftover);
  // its failure_kind whether the next job waits, goes on, or the batch halts.
  // The result is in done\ (ok false) before any wait: a take is never picked
  // up half way. The first job since MSFS was waited for may back off instead
  // (motion::batch::MsfsReturn).
  const auto verdict = motion::batch::after_job(motion_batch.breaker, motion_batch.msfs_back, stored, motion_batch.closing,
                                                motion_batch.abort || out.cancelled, out.ok, out.chaseplane_blocked, result.failure_kind);
  if (verdict.after == motion::batch::AfterJob::halt)
    note(L"motion batch: %ls: the batch halts (%hs)", job.id.c_str(), motion::failure_kind_name(result.failure_kind));
  const std::wstring id = job.id;
  batch_after(verdict, result.failure_kind, id, stored ? std::wstring() : store_why);
}
// paused_menu's probe (motion::batch::MenuProbe): a session of its own with
// the bridge that asks for MSFS's camera with no pose, as 記下起點 does, and
// writes no file. Its request is written again every MenuProbeBeatMs while it
// asks, and given back (session 0) when it is done or the batch leaves paused_menu.
void batch_probe_write(bool live) {
  auto* block = motion_link.get();
  if (!block)
    return;
  motion::write_request(*block, [&](motion::Request& request) {
    request.session = live ? motion_batch.probe_session : 0;
    request.step = 0;
    request.look = 0;
    request.reserved = 0;
    request.heartbeat_ms = live ? GetTickCount64() : 0;
  });
  motion_batch.probe_beat_ms = GetTickCount64();
}
void batch_probe_stop() {
  auto& probe = motion_batch.probe;
  if (probe.asking) {
    batch_probe_write(false);
    note(L"motion batch: paused_menu's probe stopped, MSFS's camera given back");
  }
  probe = {};
}
void batch_menu_probe(std::uint64_t now) {
  using motion::batch::MenuProbeAction;
  auto& probe = motion_batch.probe;
  if (motion_batch.wait.state != motion::batch::BatchWait::paused_menu || motion_batch.wait.menu_passed || motion_batch.have_current ||
      motion_batch.abort) {
    if (probe.asking || probe.tries)
      batch_probe_stop();
    return;
  }
  if (!motion_link.get())
    motion_link.open();
  const auto* block = motion_link.get();
  if (!block || !fresh_heartbeat(block->bridge_heartbeat_ms, now, 4000) || block->status.version != motion::MotionVersion) {
    // MSFS gone: the next look waits for it (waiting_msfs), which stops the probe.
    return;
  }
  motion::Status status{};
  const bool ours = probe.asking && motion::read_status(*block, status) && status.session == motion_batch.probe_session &&
                    status.state == motion::bridge_open;
  const bool given = ours && status.status_packets && status.acquired == motion::camera_acquired && !status.game_controlled;
  switch (motion::batch::menu_probe_step(probe, given, now)) {
    case MenuProbeAction::none:
      return;
    case MenuProbeAction::ask:
      motion_batch.probe_session =
          ((motion_batch.probe_session ? motion_batch.probe_session + 2 : static_cast<std::uint32_t>(now)) & 0x7fffffffu) | 1u;
      batch_probe_write(true);
      note(L"motion batch: paused_menu: asking MSFS for its camera (probe %u)", probe.tries);
      return;
    case MenuProbeAction::keep:
      // Once for each time it is given (two passes may share a millisecond):
      // no paused_menu alert while it is kept (wait_alert_ready).
      if (given && motion::batch::menu_probe_held_news(probe))
        note(L"motion batch: paused_menu: MSFS gave its camera; kept %u s before the job, no paused_menu alert meanwhile",
             motion::batch::MenuStableMs / 1000);
      if (now - motion_batch.probe_beat_ms >= motion::batch::MenuProbeBeatMs)
        batch_probe_write(true);
      return;
    case MenuProbeAction::give_back:
      batch_probe_write(false);
      note(L"motion batch: paused_menu: MSFS keeps its camera (acquired %u, game_controlled %u); asked again in %u s",
           ours ? status.acquired : motion::NoValue, ours ? status.game_controlled : motion::NoValue,
           static_cast<unsigned>((probe.next_ms - now) / 1000));
      return;
    case MenuProbeAction::passed:
      batch_probe_write(false);
      motion_batch.wait.menu_passed = true;
      motion_batch.looked_at = 0;
      note(L"motion batch: paused_menu: MSFS kept giving its camera for %u s; given back, the job is taken again",
           motion::batch::MenuStableMs / 1000);
      return;
  }
}
void batch_tick(std::uint64_t now) {
  if (!motion_batch.active || motion_batch.summary_posted)
    return;
  // The title's total follows the queue while the batch runs.
  if (now - motion_batch.counted_at >= 2000)
    batch_count();
  if (now - motion_batch.beat_at >= motion::batch::HeartbeatMs)
    batch_beat();
  batch_menu_probe(now);
  if (motion_batch.have_current || motion_take.active() || motion_take.result_waiting())
    return;
  if (motion_batch.abort) {
    batch_end(L"已取消。", motion::batch::BatchEnd::cancelled);
    return;
  }
  if (motion_batch.cool_until) {
    if (now < motion_batch.cool_until)
      return;
    motion_batch.cool_until = 0;
    batch_look(now);
    return;
  }
  // Standing by or waiting: looked at again every WaitPollMs.
  if (motion_batch.looked_at && now - motion_batch.looked_at < motion::batch::WaitPollMs)
    return;
  batch_look(now);
}
// The window is closing while a batch runs: the take that is recording is
// cancelled and waited for (it gives the simulator its camera back), and its job
// is ended like a cancelled one, ok false and cancelled true in done\, so Python
// is not left waiting on running\. In the gap between two jobs nothing is
// running: the batch only stops, and queue\ is not touched.
void batch_close() {
  if (!motion_batch.active || motion_batch.summary_posted)
    return;
  motion_batch.abort = true;
  motion_batch.closing = true;
  note(L"motion batch: the window is closing, the batch is cancelled");
  batch_beat(motion::batch::ViewerState::stopping);
  if (motion_take.active()) {
    motion_take.cancel();
    const std::uint64_t until = GetTickCount64() + BatchCloseWaitMs;
    while (motion_take.active() && GetTickCount64() < until)
      Sleep(20);
  }
  if (motion_batch.have_current && motion_take.result_waiting())
    batch_on_take_done();
  if (motion_batch.have_current) {
    // No answer from the take in time: the result is written here. The take's
    // destructor still waits for it and gives the camera back.
    auto result = batch_result_base(motion_batch.job);
    result.ok = false;
    result.cancelled = true;
    result.failure_kind = motion::FailureKind::cancelled;
    motion_batch.last_kind = result.failure_kind;
    result.started_at = motion_batch.started_at.empty() ? motion::batch::local_iso8601() : motion_batch.started_at;
    result.finished_at = motion::batch::local_iso8601();
    result.summary = motion_take.active() ? L"視窗關閉，這一段沒有錄完（錄影收尾逾時）。" : L"視窗關閉，這一段沒有錄完。";
    std::wstring store_why;
    batch_store(motion_batch.job, result, store_why);
    ++motion_batch.fail_n;
    motion_batch.have_current = false;
  }
  batch_end(L"視窗關閉，批次已取消。", motion::batch::BatchEnd::closing);
}
// What has to be so before a batch or Watch, from MSFS's settings file.
std::wstring batch_checklist(const motion::SimulatorSettings& simulator) {
  const bool hdr = simulator.hdr == "1";
  std::wstring text = L"\n開始前請確認：\n";
  text += L"1. 別的鏡頭外掛：沒有偵測到 ChasePlane（偵測到時會停下）。\n";
  text += L"2. 畫格生成（Frame Generation）：";
  text += !simulator.found ? L"找不到 MSFS 的設定檔，請自己確認是關的。" : L"設定檔寫的是關閉（開著時會停下）。";
  text += L"（DLSS 超解析度可以開。）\n";
  text += L"3. HDR 要關：";
  text += !simulator.found ? L"請自己確認。\n" : hdr ? L"【還開著】設定檔寫 HDR10 1，擷取到的顏色會不對。\n" : L"設定檔寫的是關閉。\n";
  text += L"4. 遊戲介面藏起來，頭部追蹤關掉，飛機停好，MSFS 視窗不要最小化。\n";
  text +=
      L"MSFS 不在、視窗最小化、Windows 鎖定或 MSFS 停在暫停選單時會暫停等待，工作留在 batch\\queue，恢復後自動從頭續錄；"
      L"連續 3 段失敗、偵測到 ChasePlane、畫格生成開著或磁碟不足時會停下並寫入 batch\\stop.flag。\n";
  return text;
}
bool batch_confirm(const std::vector<BatchJob>& jobs, const motion::SimulatorSettings& simulator, const std::wstring& path) {
  const bool hdr = simulator.hdr == "1";
  std::wstring text = L"即將連續錄 " + std::to_wstring(jobs.size()) + L" 段。開始之後，段和段之間不會再詢問。\n\n";
  const std::size_t shown = jobs.size() > 20 ? 20 : jobs.size();
  for (std::size_t i = 0; i < shown; ++i) {
    const auto& job = jobs[i];
    const std::wstring label = job.parsed && !job.spec.label.empty() ? job.spec.label : job.id;
    text += std::to_wstring(i + 1) + L". " + label;
    if (job.parsed && !job.spec.label.empty())
      text += L"（" + job.id + L"）";
    if (!job.parsed)
      text += L"（格式錯誤，不會開錄）";
    text += L"\n";
  }
  if (jobs.size() > shown)
    text += L"…共 " + std::to_wstring(jobs.size()) + L" 段\n";
  text += L"批次進行中 batch\\queue 新加入的工作也會接著錄。\n";
  text += batch_checklist(simulator);
  text += L"每段錄完會先把鏡頭還給 MSFS，等約一秒再錄下一段。\n";
  if (!path.empty())
    text += L"\n設定檔：" + path + L"\n";
  const bool warn = hdr || !simulator.found;
  text += warn ? L"\n還有沒確認的項目。仍然要開始這一批嗎？" : L"\n要開始這一批嗎？";
  return main_box(text, L"Polaris Cam 運動控制批次", MB_YESNO | (warn ? MB_ICONWARNING | MB_DEFBUTTON2 : MB_ICONQUESTION)) == IDYES;
}
// Every job says skip_confirm_dialog=1, but MSFS's UserCfg.opt cannot be read,
// so Frame Generation cannot be checked: one warning before the batch anyway.
bool batch_confirm_unverified(const std::wstring& usercfg) {
  std::wstring text =
      L"這一批的工作都設定 skip_confirm_dialog=1，但找不到 MSFS 的設定檔（UserCfg.opt），"
      L"Cam 沒辦法確認畫格生成（Frame Generation）已經關閉。\n\n"
      L"畫格生成開著時錄出來的影片不能用。\n"
      L"請到遊戲「設定 > 一般 > 圖形」確認 NVIDIA DLSS Frame Generation／FSR Frame Generation 是關的（DLSS 超解析度可以開），HDR 也要關。\n";
  if (!usercfg.empty())
    text += L"\n[motion] usercfg：" + usercfg + L"\n";
  text += L"\n確定已經關閉，要開始這一批嗎？（按「否」取消整批）";
  return main_box(text, L"Polaris Cam 運動控制批次", MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) == IDYES;
}
// Watch's one question, before it starts; after it, no message box at all.
bool watch_confirm(std::size_t queued, bool connected, const motion::SimulatorSettings& simulator, const std::wstring& path) {
  const bool hdr = simulator.hdr == "1";
  std::wstring text =
      L"常駐等待批次佇列（Watch）：開始後這個視窗會一直看著 batch\\queue，有工作就錄，沒有就待命；"
      L"之後不會再跳出任何詢問或訊息，結果寫在 batch\\done，需要人處理時寫在 batch\\alerts。\n\n";
  text += L"目前佇列裡有 " + std::to_wstring(queued) + L" 段。\n";
  if (!connected)
    text += L"MSFS 還沒連上：有工作時會等它連上（最多 2 小時）。\n";
  text += batch_checklist(simulator);
  text += L"\n停止：再點一次這個選單，或寫入 batch\\stop.flag。\n";
  if (!path.empty())
    text += L"\n設定檔：" + path + L"\n";
  const bool warn = hdr || !simulator.found;
  text += warn ? L"\n還有沒確認的項目。仍然要開始常駐等待嗎？" : L"\n要開始常駐等待嗎？";
  return main_box(text, L"Polaris Cam 運動控制常駐（Watch）", MB_YESNO | (warn ? MB_ICONWARNING | MB_DEFBUTTON2 : MB_ICONQUESTION)) == IDYES;
}
// A run's folders, base [motion] and the jobs a crashed run left in running\,
// before anything starts. False: why (motion_batch is then not active).
bool batch_open(bool watch, bool unattended, std::wstring& why) {
  const auto folder = motion_folder();
  if (folder.empty()) {
    why = L"找不到運動控制的資料夾。";
    return false;
  }
  motion_batch = {};
  motion_batch.folder = folder;
  motion_batch.dirs = motion::batch::batch_dirs(folder);
  motion_batch.watch_mode = watch;
  motion_batch.unattended = unattended;
  if (!motion::batch::ensure_dirs(motion_batch.dirs)) {
    why = L"批次資料夾建不起來：\n" + motion_batch.dirs.root;
    return false;
  }
  std::wstring error;
  if (!motion::batch::load_base_motion(ini_path(), motion_batch.base, error)) {
    why = error.empty() ? L"polaris-cam.ini 的 [motion] 讀不了。" : error;
    return false;
  }
  // A job a closed or crashed window left in running\ is ended first, so Python
  // gets a result for it instead of waiting for ever.
  const auto recovered = motion::batch::recover_running(motion_batch.dirs, motion::batch::local_iso8601());
  for (const auto& id : recovered.ids)
    note(L"motion batch: %ls was left in running from a run that did not finish; ended as cancelled", id.c_str());
  if (!recovered.failed.empty()) {
    std::wstring list;
    for (const auto& id : recovered.failed)
      list += L"\n" + id;
    why = L"batch\\running 裡有上次沒有正常結束的工作，搬不到 batch\\done，批次不開始：" + list +
          L"\n\n請確認沒有別的程式開著這些檔案後再試。";
    return false;
  }
  if (!recovered.ids.empty())
    motion_batch.recovered = L"上次沒有正常結束的 " + std::to_wstring(recovered.ids.size()) + L" 段已收尾（cancelled）。";
  return true;
}
// Asked for from outside; started once the window is idle (batch_trigger_tick).
motion::batch::Launch batch_pending = motion::batch::Launch::none;
const wchar_t* batch_pending_from = L"";
void batch_request(motion::batch::Launch launch, const wchar_t* from) {
  using motion::batch::Launch;
  if (launch == Launch::none)
    return;
  if (motion_batch.active && !motion_batch.summary_posted) {
    if (launch == Launch::watch && !motion_batch.watch_mode) {
      // The batch that runs becomes Watch: an empty queue is standby from now on.
      motion_batch.watch_mode = true;
      motion_batch.unattended = true;
      note(L"motion batch: %ls: the batch that runs goes on as Watch", from);
      batch_beat();
    } else {
      note(L"motion batch: %ls: a %ls is running already", from, motion_batch.watch_mode ? L"Watch" : L"batch");
    }
    return;
  }
  if (batch_pending != Launch::watch)
    batch_pending = launch;
  batch_pending_from = from;
  note(L"motion batch: %ls asks for %ls; it starts when the window is idle", from, motion::batch::launch_name(launch));
}
// The run batch_open made begins; from here the window's timer drives it.
void batch_go(std::size_t queued) {
  // A launch asked for while this run was being opened (its question was open)
  // is used up here, as batch_request does for a run that is going: Watch
  // makes this run Watch; a batch is this one. It does not start later on its own.
  if (batch_pending == motion::batch::Launch::watch && !motion_batch.watch_mode) {
    motion_batch.watch_mode = true;
    motion_batch.unattended = true;
    note(L"motion batch: %ls asked for Watch while this run was being started; it goes on as Watch", batch_pending_from);
  } else if (batch_pending != motion::batch::Launch::none) {
    note(L"motion batch: %ls asked for %ls while this run was being started; this run is it", batch_pending_from,
         motion::batch::launch_name(batch_pending));
  }
  batch_pending = motion::batch::Launch::none;
  // The last batch's end notice, if it is still open: this run is what matters now.
  batch_notice_close(L"another run begins");
  motion_batch.active = true;
  motion_batch.known_left = queued;
  note(L"motion batch: %ls, %u job(s) queued%ls", motion_batch.watch_mode ? L"Watch" : L"batch", static_cast<unsigned>(queued),
       motion_batch.unattended ? L", unattended (no message box)" : L"");
  batch_hold_encoding(true);
  keep_awake(true);
  batch_beat(motion::batch::ViewerState::starting);
  batch_look(GetTickCount64());
}
// The menu item again (batch or Watch): the take that records is cancelled,
// and nothing else starts.
void batch_stop_command() {
  motion_batch.abort = true;
  note(L"motion batch: stop requested");
  if (motion_take.active())
    motion_take.cancel();
  else if (!motion_batch.have_current && !motion_take.result_waiting())
    batch_end(L"已取消。", motion::batch::BatchEnd::cancelled);
  if (!motion_batch.summary_posted)
    batch_beat(motion::batch::ViewerState::stopping);
}
// From the menu, before any question: stop.flag would end the run at once, so
// the user is told to delete it first (a halt, or the scheduler, left it).
// True: said, and the run batch_open made is dropped.
bool batch_stop_flag_said() {
  if (!motion::batch::stop_requested(motion_batch.dirs))
    return false;
  const std::wstring path = motion_batch.dirs.stop_flag;
  const std::wstring recovered = motion_batch.recovered;
  motion_batch = {};
  note(L"motion batch: not started from the menu: batch\\stop.flag is there");
  motion_message(
      L"batch\\stop.flag 還在，批次不會開始。\n它是上次批次自己停下來時（連續失敗、畫格生成、ChasePlane、磁碟不足），"
      L"或排程要求停止時寫的；原因寫在它的第二行和 batch\\alerts。\n確認處理好之後，請先刪掉它再開始。\n\n" +
      path + (recovered.empty() ? std::wstring() : L"\n" + recovered));
  return true;
}
bool motion_mark_busy();
void motion_batch_command() {
  if (motion_batch.active) {
    batch_stop_command();
    return;
  }
  batch_notice_close(L"the batch menu");
  // 記下起點 / 記下終點 owns the motion link until it finishes. The mark state
  // is defined further down, so the check lives in motion_mark_busy.
  if (motion_mark_busy())
    return;
  if (motion_take.active()) {
    motion_message(L"正在錄影，錄完再執行批次。");
    return;
  }
  const auto* link = app.link.get();
  if (!link || !bridge_present(GetTickCount64())) {
    motion_message(L"還沒接上 MSFS：先開 MSFS、進到飛行畫面，等這個視窗顯示已連線再試。");
    return;
  }
  std::wstring why;
  if (!batch_open(false, false, why)) {
    motion_batch = {};
    motion_message(why);
    return;
  }
  if (batch_stop_flag_said())
    return;
  // The queue as it is now, for the confirmation. Each job is read again when its turn comes.
  std::vector<BatchJob> preview;
  for (const auto& item : motion::batch::scan_queue(motion_batch.dirs.queue))
    preview.push_back(batch_load(item.id, item.path));
  if (preview.empty()) {
    const std::wstring recovered = motion_batch.recovered;
    motion_batch = {};
    motion_message(L"batch\\queue 裡沒有待錄的工作。" + (recovered.empty() ? std::wstring() : L"\n" + recovered), MB_ICONINFORMATION);
    return;
  }
  bool ask = false;
  for (const auto& job : preview)
    if (!job.parsed || !job.spec.skip_confirm_dialog)
      ask = true;
  if (ask) {
    std::wstring settings_path;
    const std::wstring usercfg = preview.front().parsed ? preview.front().motion.get(L"usercfg") : std::wstring();
    const auto simulator = simulator_settings_in(usercfg, settings_path);
    if (!batch_confirm(preview, simulator, settings_path)) {
      note(L"motion batch: not started: the checklist was answered no");
      motion_batch = {};
      return;
    }
  } else {
    // No dialog was asked for, but an unreadable UserCfg.opt leaves Frame
    // Generation unchecked: that is said once, whatever the jobs ask.
    std::set<std::wstring> asked;
    for (const auto& job : preview) {
      const std::wstring usercfg = job.motion.get(L"usercfg");
      if (!asked.insert(usercfg).second)
        continue;
      std::wstring settings_path;
      if (simulator_settings_in(usercfg, settings_path).found)
        continue;
      if (!batch_confirm_unverified(usercfg)) {
        note(L"motion batch: not started: UserCfg.opt not found and the warning was answered no");
        motion_batch = {};
        return;
      }
      note(L"motion batch: UserCfg.opt not found; the user confirmed Frame Generation is off");
      break;
    }
  }
  batch_go(preview.size());
}
// 常駐等待批次佇列（Watch）: one question, then no message box until it is
// stopped (this item again, or stop.flag). An empty queue is standby.
void motion_watch_command() {
  if (motion_batch.active) {
    if (motion_batch.watch_mode) {
      batch_stop_command();
      return;
    }
    // A batch that runs goes on as Watch, without a question, as --watch from
    // outside makes it (batch_request); this item again then stops it.
    batch_request(motion::batch::Launch::watch, L"the Watch menu");
    return;
  }
  batch_notice_close(L"the Watch menu");
  if (motion_mark_busy())
    return;
  if (motion_take.active()) {
    motion_message(L"正在錄影，錄完再開常駐等待。");
    return;
  }
  std::wstring why;
  if (!batch_open(true, false, why)) {
    motion_batch = {};
    motion_message(why);
    return;
  }
  if (batch_stop_flag_said())
    return;
  const auto items = motion::batch::scan_queue(motion_batch.dirs.queue);
  std::wstring usercfg = motion_batch.base.get(L"usercfg");
  if (!items.empty()) {
    const auto first = batch_load(items.front().id, items.front().path);
    if (first.parsed)
      usercfg = first.motion.get(L"usercfg");
  }
  std::wstring settings_path;
  const auto simulator = simulator_settings_in(usercfg, settings_path);
  const auto* link = app.link.get();
  if (!watch_confirm(items.size(), link && bridge_present(GetTickCount64()), simulator, settings_path)) {
    note(L"motion batch: Watch not started: the question was answered no");
    motion_batch = {};
    return;
  }
  motion_batch.unattended = true;  // from here on, nothing is asked and no message box is shown
  batch_go(items.size());
}
// --batch, --watch (from the command line, or a second start's WM_COPYDATA)
// and batch\start.flag: no question and no message box; what went wrong goes
// to the log, and to batch\alerts when the folder is there.
void batch_launch(motion::batch::Launch launch, const wchar_t* from) {
  const bool watch = launch == motion::batch::Launch::watch;
  std::wstring why;
  if (!batch_open(watch, true, why)) {
    note(L"motion batch: %ls from %ls not started: %ls", motion::batch::launch_name(launch), from, why.c_str());
    batch_alert(motion::batch::AlertKind::batch_stopped, motion::FailureKind::none, {}, L"無人值守批次沒有開始：" + why);
    motion_batch = {};
    return;
  }
  if (motion::batch::stop_requested(motion_batch.dirs)) {
    // Left by a halt, or by the scheduler: nothing starts until someone deletes
    // it. Its alert once for each stop.flag, however often a scheduler tries.
    const bool due = motion::batch::stop_flag_alert_due(motion_batch.dirs);
    note(L"motion batch: %ls from %ls not started: batch\\stop.flag is there%ls", motion::batch::launch_name(launch), from,
         due ? L"" : L" (its alert is written already)");
    if (due)
      batch_alert(motion::batch::AlertKind::batch_stopped, motion::FailureKind::none, {},
                  L"batch\\stop.flag 還在，無人值守批次沒有開始。確認上次停下的原因後刪掉 stop.flag 再試。"
                  L"（同一個 stop.flag 只告警這一次。）");
    motion_batch = {};
    return;
  }
  const std::size_t queued = motion::batch::scan_queue(motion_batch.dirs.queue).size();
  if (!watch && !queued) {
    note(L"motion batch: batch from %ls: batch\\queue is empty, nothing to do", from);
    motion_batch = {};
    return;
  }
  note(L"motion batch: %ls from %ls", motion::batch::launch_name(launch), from);
  batch_go(queued);
}
// While nothing runs: a launch asked for, or batch\start.flag (looked at every
// WaitPollMs, read only; the folder from motion_folder, which never writes
// polaris-cam.ini). Not while a message box of the window's own is open (over
// the main window or the framing panel: modal_boxes, and the heartbeat says
// dialog then), nor while a batch's summary waits to be shown. The notice of
// the last batch's end does not hold it (0.3.14f1): the run that begins closes it.
void batch_trigger_tick(std::uint64_t now) {
  motion::batch::StartGate gate;
  gate.batch_running = motion_batch.active;
  gate.take_running = motion_take.active() || motion_take.result_waiting();
  gate.marking = motion_mark_busy();
  gate.summary_pending = !motion_batch.summary.empty();
  gate.window_disabled = !IsWindowEnabled(app.main);
  gate.box_open = modal_boxes.any();
  gate.notice_open = batch_notice.window != nullptr;
  // A start.flag that waits for a box of the window's own: said once for each time a box is up.
  static bool box_said = false;
  static std::uint64_t box_looked = 0;
  if (!gate.box_open)
    box_said = false;
  if (!motion::batch::start_may_begin(gate)) {
    if (gate.box_open && !gate.batch_running && !box_said && now - box_looked >= motion::batch::WaitPollMs) {
      box_looked = now;
      const auto folder = motion_folder();
      const DWORD attr = folder.empty() ? INVALID_FILE_ATTRIBUTES
                                        : GetFileAttributesW(motion::batch::start_flag_path(motion::batch::batch_dirs(folder)).c_str());
      if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
        box_said = true;
        note(L"motion batch: start.flag waits: a message box of the window's own is open; taken once it is closed");
      }
    }
    return;
  }
  if (batch_pending != motion::batch::Launch::none) {
    const auto launch = batch_pending;
    batch_pending = motion::batch::Launch::none;
    batch_launch(launch, batch_pending_from);
    return;
  }
  static std::uint64_t looked = 0;
  if (looked && now - looked < motion::batch::WaitPollMs)
    return;
  looked = now;
  const auto folder = motion_folder();
  if (folder.empty())
    return;
  motion::batch::StartFlag flag;
  static motion::batch::StartFlagLook said = motion::batch::StartFlagLook::none;
  const auto found = motion::batch::take_start_flag(motion::batch::batch_dirs(folder), flag);
  if (found != said && (found == motion::batch::StartFlagLook::blocked || found == motion::batch::StartFlagLook::held))
    note(found == motion::batch::StartFlagLook::blocked ? L"motion batch: start.flag waits: batch\\stop.flag is there"
                                                        : L"motion batch: start.flag is held open by its writer; looked at again");
  said = found;
  if (found != motion::batch::StartFlagLook::taken)
    return;
  if (!flag.known)
    note(L"motion batch: start.flag says \"%ls\"; read as batch", flag.words.c_str());
  batch_launch(flag.launch, L"start.flag");
}
// --- the path's ends from the simulator's own view -----------------------------------
// 記下起點 and 記下終點: the user frames each end in MSFS with a camera of
// MSFS's own, and the window reads where that camera is: a session with the
// bridge that only looks (SimConnect_CameraGet; the camera is not asked
// for). The SDK says both that CameraGet answers "regardless of whether [the
// camera] has been acquired or not" and that it raises an exception "unless
// the camera has not been acquired": so when nothing is read, the camera is
// asked for, read and given back at once.
struct MotionMark {
  unsigned which = 0;  // 1: the start, 2: the end, 3: the target, 4: a curve's next key; 0: nothing is being read
  bool fixed = false;  // the start as 定點錄影's fixed point (記下定點): path=fixed with it
  unsigned stage = 0;  // 1: looking; 2: with the camera asked for
  std::uint32_t session = 0;
  std::uint64_t began_ms = 0, beat_ms = 0, acquired_at = 0;
  bool seen_acquired = false;
  // What came of it, until MotionMarked is handled.
  bool done = false, ok = false, taken = false, world_ok = false;
  motion::CameraData data{}, world{};
  std::wstring why;
} motion_mark;
bool motion_mark_busy() {
  return motion_mark.stage || motion_mark.done;
}
void motion_mark_write(bool live) {
  auto* block = motion_link.get();
  if (!block)
    return;
  motion::write_request(*block, [&](motion::Request& request) {
    request.session = live ? motion_mark.session : 0;
    request.step = 0;
    request.look = live && motion_mark.stage == 1 ? 1 : 0;
    request.reserved = 0;
    request.heartbeat_ms = live ? GetTickCount64() : 0;
  });
  motion_mark.beat_ms = GetTickCount64();
}
void motion_mark_stage(unsigned stage, std::uint64_t now) {
  auto& m = motion_mark;
  m.stage = stage;
  m.session = ((m.session ? m.session + 2 : static_cast<std::uint32_t>(now)) & 0x7fffffffu) | 1u;
  m.began_ms = now;
  m.seen_acquired = false;
  m.acquired_at = 0;
  motion_mark_write(true);
}
void motion_mark_end(bool ok, const std::wstring& why) {
  auto& m = motion_mark;
  motion_mark_write(false);
  m.ok = ok;
  m.why = why;
  m.done = true;
  m.stage = 0;
  PostMessageW(app.main, MotionMarked, 0, 0);
}
bool motion_marked(const wchar_t* key, motion::CameraData& data, double* world, bool& world_ok);
// A curve's keys as the ini has them: key1, key2, ... up to the first missing.
unsigned motion_key_count() {
  unsigned count = 0;
  for (; count < motion::MaximumKeys; ++count) {
    motion::CameraData data{};
    double world[3]{};
    bool world_ok = false;
    if (!motion_marked((L"key" + std::to_wstring(count + 1)).c_str(), data, world, world_ok))
      break;
  }
  return count;
}
void motion_mark_command(unsigned which, bool fixed = false) {
  auto& m = motion_mark;
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。");
    return;
  }
  if (motion_take.active()) {
    motion_message(L"正在錄影，錄完再記。");
    return;
  }
  if (m.stage || m.done)
    return;
  if (which == 4 && motion_key_count() >= motion::MaximumKeys) {
    motion_message(L"已經有 16 個關鍵點（最多 16 個）。要重來的話先選「運動控制：清除曲線關鍵點」。");
    return;
  }
  if (!motion_link.get())
    motion_link.open();
  auto* block = motion_link.get();
  const auto now = GetTickCount64();
  if (!app.link.get() || !bridge_present(now) || !block || !fresh_heartbeat(block->bridge_heartbeat_ms, now, 4000) ||
      block->status.version != motion::MotionVersion) {
    motion_message(
        L"還沒接上 MSFS（或 MSFS 裡的 Polaris Cam 是舊版）：先開 MSFS、進到飛行畫面，等這個視窗顯示已連線再試。\n"
        L"剛換新版的話，MSFS 要整個關掉重開。");
    return;
  }
  m = {};
  m.which = which;
  m.fixed = fixed && which == 1;
  motion_mark_stage(1, now);
  note(L"motion: reading the simulator's camera for the path's %ls",
       m.fixed       ? L"start (the fixed point, path=fixed)"
       : which == 1 ? L"start"
       : which == 2 ? L"end"
       : which == 3 ? L"target"
                    : L"next key");
}
// Each pass while a camera is being read.
void motion_mark_tick(std::uint64_t now) {
  auto& m = motion_mark;
  auto* block = motion_link.get();
  if (!m.stage || !block)
    return;
  if (now - m.beat_ms >= 100)
    motion_mark_write(true);
  if (!fresh_heartbeat(block->bridge_heartbeat_ms, now, 4000)) {
    motion_mark_end(false, L"MSFS 裡的 Polaris Cam 不見了（MSFS 關了？）。");
    return;
  }
  motion::Status s;
  const bool ours = motion::read_status(*block, s) && s.session == m.session;
  const auto waited = now - m.began_ms;
  if (ours && s.state == motion::bridge_failed) {
    motion_mark_end(false, L"MSFS 裡的 Polaris Cam 連不上 SimConnect：" + widen(s.error, sizeof(s.error)));
    return;
  }
  const bool open = ours && s.state == motion::bridge_open;
  const auto keep = [&] {
    m.data = s.on_aircraft.data;
    m.world = s.in_world.data;
    m.world_ok = s.in_world.count != 0 && s.in_world.data.position_referential == motion::ReferentialWorld;
  };
  if (m.stage == 1) {
    // A few answers, so that the one kept is of a camera standing; the
    // world's with it when it comes.
    if (open && s.on_aircraft.count >= 3 && (s.in_world.count || waited > 1200)) {
      keep();
      motion_mark_end(true, {});
    } else if (waited > 1500) {
      note(L"motion: the camera was not read without being asked for (%llu answers, %u refused, last code %u): asking for it",
           open ? static_cast<unsigned long long>(s.on_aircraft.count) : 0ull, open ? s.camera_exceptions : 0u,
           open ? s.last_exception : 0u);
      motion_mark_stage(2, now);
    }
    return;
  }
  // With the camera asked for: read once the simulator says it is ours (or
  // says nothing at all), and a few answers have come since.
  const bool acquired = open && (s.status_packets ? s.acquired == motion::camera_acquired && !s.game_controlled : waited > 1500);
  if (acquired && !m.seen_acquired) {
    m.seen_acquired = true;
    m.acquired_at = s.on_aircraft.count;
  }
  if (m.seen_acquired && s.on_aircraft.count >= m.acquired_at + 3 && (s.in_world.count || waited > 2500)) {
    keep();
    m.taken = true;
    motion_mark_end(true, {});
  } else if (waited > 6000) {
    motion_mark_end(
        false, !open                                            ? L"MSFS 裡的 Polaris Cam 沒有回應。"
               : s.game_controlled                              ? L"MSFS 自己拿著鏡頭（選單、暫停或過場動畫）。回到飛行畫面再試。"
               : s.acquired == motion::camera_acquired_by_other ? L"另一個外掛拿著 MSFS 的鏡頭（ChasePlane 之類）。先停用它的鏡頭再試。"
               : s.acquired == motion::camera_user_disabled     ? L"MSFS 把外掛鏡頭關掉了：在鏡頭面板（Camera）裡把 add-on camera 打開。"
               : m.seen_acquired ? L"MSFS 把鏡頭交出來了，但沒有回報鏡頭的位置。"
                                 : L"MSFS 沒有回報鏡頭的位置，也沒有把鏡頭交出來（在第一人稱／下機走動的視角拿不到）。");
  }
}
// An end as the ini keeps it: SimConnect's own numbers on the aircraft
// (position, Pbh, fov), and where it said that was in the world.
bool motion_marked(const wchar_t* key, motion::CameraData& data, double* world, bool& world_ok) {
  return motion::read_mark([](const wchar_t* name) { return motion_value(name); }, key, data, world, world_ok);
}
// Where a mark comes from: MSFS's camera (記下…), or a Cam camera in the
// framing panel (framing_store).
struct MarkFrom {
  bool cam = false;        // the framing panel
  unsigned feed = Feeds;   // its Cam camera; Feeds: 目標點設定's place
  bool taken = false;      // MSFS's camera was asked for, to be read
  bool fixed = false;      // the start as 定點錄影's fixed point: path=fixed with it (fixed_switch)
  HWND owner = nullptr;    // whose the message is (motion_message)
};
// A mark written to [motion], read from MSFS or written from the panel, the
// same way (motion_framing.hpp): the key and its _world, then target= and
// path= as the marks there are make them, the log, and (unless confirm=0)
// what to do next. `keys_now`: a curve's keys once it is written.
motion::MarkSwitch motion_mark_store(unsigned which, unsigned key_number, unsigned keys_now, std::uint32_t curve_kind,
                                     const motion::CameraData& d, const motion::CameraData* world, const MarkFrom& from) {
  const std::wstring key = motion::mark_key_name(which, key_number);
  const auto path = ini_path();
  for (const auto& change : motion::mark_changes(key, d, world, from.cam))
    WritePrivateProfileStringW(L"motion", change.key.c_str(), change.erase ? nullptr : change.text.c_str(), path.c_str());
  // Which path the marks make (mark_switch): with what path= and curve_look=
  // say, and for a start or an end whether the other end is marked.
  const std::wstring path_now = motion_value(L"path");
  const std::wstring curve_look = motion_value(L"curve_look");
  motion::CameraData other{};
  double other_world[3]{};
  bool other_world_ok = false;
  const bool other_end = (which == 1 || which == 2) && motion_marked(which == 1 ? L"end" : L"start", other, other_world, other_world_ok);
  const auto to = from.fixed && which == motion::mark_start ? motion::fixed_switch(path_now, other_end)
                                                             : motion::mark_switch(which, keys_now, path_now, curve_look, other_end);
  for (const auto& change : motion::switch_changes(to))
    WritePrivateProfileStringW(L"motion", change.key.c_str(), change.text.c_str(), path.c_str());
  if (from.cam)
    note(L"motion: %ls written from %ls (the framing panel): position %.3f, %.3f, %.3f m, Pbh %.3f, %.3f, %.3f deg, fov %.3f deg%ls",
         key.c_str(), from.feed < Feeds ? (L"camera " + std::to_wstring(from.feed + 1)).c_str() : L"the target's settings", d.position[0],
         d.position[1], d.position[2], double{d.pbh[0]}, double{d.pbh[1]}, double{d.pbh[2]}, d.fov * 180 / Pi, to.switched.c_str());
  else
    note(L"motion: %ls marked%ls: position %.3f, %.3f, %.3f m, Pbh %.3f, %.3f, %.3f deg, fov %.3f deg%ls%ls", key.c_str(),
         from.taken ? L" (with the camera asked for)" : L"", d.position[0], d.position[1], d.position[2], double{d.pbh[0]},
         double{d.pbh[1]}, double{d.pbh[2]}, d.fov * 180 / Pi, world ? L", the world's with it" : L", no world's", to.switched.c_str());
  double confirm = 1;
  if (motion_numbers(L"confirm", &confirm, 1) && confirm == 0)
    return to;
  motion::MarkReport report;
  report.which = which;
  report.key_number = key_number;
  report.keys_now = keys_now;
  report.bezier = curve_kind == motion::curve_bezier;
  report.from_cam = from.cam;
  report.cam = from.cam && from.feed < Feeds ? from.feed + 1 : 0;
  report.taken = from.taken;
  report.data = d;
  report.to = to;
  if (to.now_fixed)
    report.seconds = motion::fixed_seconds_words(motion_peek);
  if (which != 4 && !to.still_curve && to.now_orbit) {
    motion_numbers(L"orbit_sweep", &report.sweep, 1);
    motion::parse_orbit_from(motion_value(L"orbit_from"), report.from_mark);
    motion::CameraData start{};
    double start_world[3]{};
    bool start_world_ok = false;
    report.has_start = which == 1 || motion_marked(L"start", start, start_world, start_world_ok);
  }
  motion_message(motion::mark_words(report), MB_ICONINFORMATION, from.owner);
  return to;
}
void motion_mark_report() {
  auto& m = motion_mark;
  if (!m.done)
    return;
  const unsigned which = m.which;
  // A curve's key goes after the ones there are.
  const unsigned key_number = which == 4 ? motion_key_count() + 1 : 0;
  const std::wstring key = motion::mark_key_name(which, key_number),
                     name = m.fixed ? std::wstring(L"定點") : motion::mark_name(which, key_number);
  const MotionMark got = m;
  m = {};
  std::wstring why = got.why;
  // A Bézier curve's key may be a handle, of which only the place is used:
  // its view is checked when the curve is.
  std::uint32_t curve_kind = motion::curve_catmull_rom;
  motion::parse_curve_kind(motion_value(L"curve"), curve_kind);
  const bool place_only = which == 3 || (which == 4 && curve_kind == motion::curve_bezier);
  if (which == 4 && key_number > motion::MaximumKeys)
    why = L"已經有 16 個關鍵點（最多 16 個）。";
  if (!got.ok || (which == 4 && key_number > motion::MaximumKeys) ||
      !(place_only ? motion::target_usable(got.data, why) : motion::mark_usable(got.data, why))) {
    note(L"motion: %ls not marked: %ls", key.c_str(), why.c_str());
    motion_message(L"沒有記下" + name + L"：" + why);
    return;
  }
  MarkFrom from;
  from.taken = got.taken;
  from.fixed = got.fixed;
  motion_mark_store(which, key_number, key_number, curve_kind, got.data, got.world_ok ? &got.world : nullptr, from);
}
// The orbit_look submenu: the ini's value ticked, each time it opens.
void motion_orbit_look_refresh() {
  if (!motion_orbit_look_menu)
    return;
  std::uint32_t look = motion::orbit_frame;
  const bool known = motion::parse_orbit_look(motion_value(L"orbit_look"), look);
  const UINT ids[]{IdMotionOrbitFrame, IdMotionOrbitCenter, IdMotionOrbitFixed};
  for (UINT id : ids)
    CheckMenuItem(motion_orbit_look_menu, id, MF_BYCOMMAND | MF_UNCHECKED);
  if (known)
    CheckMenuRadioItem(motion_orbit_look_menu, IdMotionOrbitFrame, IdMotionOrbitFixed, ids[look], MF_BYCOMMAND);
}
void motion_orbit_look_command(UINT id) {
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。");
    return;
  }
  const wchar_t* value = id == IdMotionOrbitCenter ? L"center" : id == IdMotionOrbitFixed ? L"fixed" : L"frame";
  WritePrivateProfileStringW(L"motion", L"orbit_look", value, ini_path().c_str());
  note(L"motion: orbit_look=%ls", value);
  motion_orbit_look_refresh();
}
// The curve_look submenu, the same way.
void motion_curve_look_refresh() {
  if (!motion_curve_look_menu)
    return;
  std::uint32_t look = motion::curve_keys;
  const bool known = motion::parse_curve_look(motion_value(L"curve_look"), look);
  const UINT ids[]{IdMotionCurveKeys, IdMotionCurveTarget, IdMotionCurveTangent};
  for (UINT id : ids)
    CheckMenuItem(motion_curve_look_menu, id, MF_BYCOMMAND | MF_UNCHECKED);
  if (known)
    CheckMenuRadioItem(motion_curve_look_menu, IdMotionCurveKeys, IdMotionCurveTangent, ids[look], MF_BYCOMMAND);
}
void motion_curve_look_command(UINT id) {
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。");
    return;
  }
  const wchar_t* value = id == IdMotionCurveTarget ? L"target" : id == IdMotionCurveTangent ? L"tangent" : L"keys";
  WritePrivateProfileStringW(L"motion", L"curve_look", value, ini_path().c_str());
  note(L"motion: curve_look=%ls", value);
  motion_curve_look_refresh();
}
// 運動控制：路徑 (0.3.15): [motion] path= chosen from a list, the system
// menu's submenu or the framing panel's, ticked as the ini says. The marks
// stay as they are; a path that cannot be taken yet with them (no start for
// 定點, no target for 繞圈, ...) is said at once, in read_take's words.
constexpr std::array<UINT, 5> MotionPathIds{IdMotionPathMount, IdMotionPathMarks, IdMotionPathOrbit, IdMotionPathCurve, IdMotionPathFixed};
constexpr std::array<std::uint32_t, 5> MotionPathChoices{motion::path_choice_mount, motion::path_choice_marks, motion::path_choice_orbit,
                                                         motion::path_choice_curve, motion::path_choice_fixed};
void motion_path_refresh() {
  if (!motion_path_menu)
    return;
  std::uint32_t choice = motion::path_choice_mount;
  const bool known = motion::parse_path_choice(motion_peek(L"path"), choice);
  for (UINT id : MotionPathIds)
    CheckMenuItem(motion_path_menu, id, MF_BYCOMMAND | MF_UNCHECKED);
  for (std::size_t i = 0; known && i < MotionPathChoices.size(); ++i)
    if (MotionPathChoices[i] == choice)
      CheckMenuRadioItem(motion_path_menu, MotionPathIds.front(), MotionPathIds.back(), MotionPathIds[i], MF_BYCOMMAND);
}
// path= written as `choice`. False when it was not (a batch, a take or a mark
// being read); `owner`: whose the messages are (the framing panel's). With
// `not_yet`, why it cannot be taken yet is put there (empty: it can), not said.
bool motion_path_choose(std::uint32_t choice, HWND owner = nullptr, std::wstring* not_yet = nullptr) {
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。", MB_ICONWARNING, owner);
    return false;
  }
  if (motion_take.active() || motion_mark_busy()) {
    motion_message(L"正在錄影或讀鏡頭，結束後再換路徑。", MB_ICONWARNING, owner);
    return false;
  }
  const wchar_t* word = motion::path_choice_word(choice);
  WritePrivateProfileStringW(L"motion", L"path", word, ini_path().c_str());
  note(L"motion: path=%ls", word);
  motion_path_refresh();
  // What a take would say of it now: a path its marks cannot make yet.
  motion::TakeSettings take;
  motion::TakeRead read;
  std::wstring why;
  const bool can = motion::read_take([](const wchar_t* key) { return motion_peek(key); }, app.settings.mounts.data(), Feeds,
                                     app.selected, motion::ReadWords{L"[motion] 讀不懂 ", L""}, take, read, why);
  if (not_yet)
    *not_yet = can ? std::wstring() : why;
  else if (!can)
    motion_message(std::wstring(L"路徑改成「") + overlay::path_words(choice) + L"」了，但現在還不能錄：\n\n" + why, MB_ICONINFORMATION, owner);
  return true;
}
void motion_path_command(UINT id) {
  for (std::size_t i = 0; i < MotionPathIds.size(); ++i)
    if (MotionPathIds[i] == id)
      motion_path_choose(MotionPathChoices[i]);
}
// 清除曲線關鍵點: every key gone; a curve goes back to the line, or the mount.
// From the system menu, or the framing panel (`owner`, whose the messages are).
void motion_keys_clear_command(HWND owner = nullptr) {
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。", MB_ICONWARNING, owner);
    return;
  }
  if (motion_take.active() || motion_mark.stage || motion_mark.done) {
    motion_message(L"正在錄影或讀鏡頭，結束後再清除。", MB_ICONWARNING, owner);
    return;
  }
  const auto path = ini_path();
  const unsigned had = motion_key_count();
  for (unsigned i = 1; i <= motion::MaximumKeys; ++i) {
    const std::wstring key = L"key" + std::to_wstring(i);
    WritePrivateProfileStringW(L"motion", key.c_str(), nullptr, path.c_str());
    WritePrivateProfileStringW(L"motion", (key + L"_world").c_str(), nullptr, path.c_str());
  }
  std::uint32_t choice = motion::path_choice_mount;
  std::wstring now = L"";
  if (motion::parse_path_choice(motion_value(L"path"), choice) && choice == motion::path_choice_curve) {
    motion::CameraData data{};
    double world[3]{};
    bool world_ok = false;
    const bool ends = motion_marked(L"start", data, world, world_ok) && motion_marked(L"end", data, world, world_ok);
    now = ends ? L"marks" : L"mount";
    WritePrivateProfileStringW(L"motion", L"path", now.c_str(), path.c_str());
  }
  note(L"motion: %u keys cleared%ls%ls", had, now.empty() ? L"" : L"; path=", now.c_str());
  motion_message(std::wstring(L"已清除曲線關鍵點（原本 ") + std::to_wstring(had) + L" 個）。" +
                     (now == L"marks"   ? L"\n路徑改回起點到終點的直線（path=marks）。"
                      : now == L"mount" ? L"\n路徑改回從 Cam 鏡頭出發（path=mount）。"
                                        : L""),
                 MB_ICONINFORMATION, owner);
}
// Back to a path from a camera's mount; the marks stay in the ini.
void motion_mount_command() {
  if (motion_batch.active) {
    motion_message(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。");
    return;
  }
  WritePrivateProfileStringW(L"motion", L"path", L"mount", ini_path().c_str());
  note(L"motion: path=mount");
  motion_message(
      L"改回從選的那顆 Cam 鏡頭的位置出發，照 [motion] move／turn／zoom "
      L"走。\n（記下的起點和終點還留著；再記一次任何一個，就會改回用取景。）",
      MB_ICONINFORMATION);
}
// --- the framing panel (取景微調面板) ----------------------------------------------------
// A window of its own beside the main one (owned by it: in front of it, and
// gone with it) for the selected camera: its six numbers with steps,
// 對準目標點, the presets, a marked point loaded into it, its place written as
// a mark ([motion] start, end, a curve's key, the target) as 記下…（MSFS 現在
// 的畫面）writes the simulator's camera (motion_mark_store), and the target's
// own place (目標點設定). It shows what the main window does (fill_mount_fields
// calls framing_fill; a mark read from MSFS calls framing_marks_refresh), and
// what it changes goes the main window's own ways (apply_mount,
// settings_changed). The arithmetic and the words are motion_framing.hpp's.
constexpr wchar_t FramingClass[] = L"PolarisCamFraming";
enum FramingId : int {
  FxCamera = 100,
  FxPresetName,
  FxLook,
  FxPoint,
  FxLoad,
  FxPointWords,
  FxStart,
  FxEnd,
  FxKeyChoice,
  FxKey,
  FxKeysClear,
  FxTargetHere,
  FxMarks,
  FxTargetPreset,
  FxTargetApply,
  FxTargetNow,
  FxStatus,
  FxMap,                // 取景俯視圖… (0.3.15)
  FxPathChoice,         // 路徑 ([motion] path=, 0.3.15)
  FxSeconds,            // 錄影秒數 ([motion] seconds)
  FxSecondsApply,       // 套用秒數
  FxFixed,              // 記為定點（目前 Cam 鏡頭）: start written, path=fixed
  FxFixedMsfs,          // 記為定點（MSFS 現在的畫面）: as the system menu's 記下定點
  FxField = 200,        // + 0..5, as the main window's
  FxTargetField = 210,  // + 0..2: right, up, forward
  FxNudge = 220,        // + field * 4 + step
  FxPreset = 260,       // + preset
};
static_assert(FxFixedMsfs < FxField && FxField + 6 <= FxTargetField && FxTargetField + 3 <= FxNudge && FxNudge + 6 * 4 <= FxPreset,
              "framing ids overlap");
constexpr std::array<const wchar_t*, 6> FieldWords{L"左右", L"上下", L"前後", L"俯仰", L"轉向", L"視角"};
// [motion] as the panel reads it: nothing written for reading it.
std::wstring framing_value(const wchar_t* key) {
  return motion_peek(key);
}
HWND framing_control(int id) {
  return GetDlgItem(framing.window, id);
}
// The line at the bottom: what the last button did, orange when it did not.
void framing_status(const std::wstring& text, bool warn = false) {
  if (!framing.window)
    return;
  HWND status = framing_control(FxStatus);
  SetWindowLongPtrW(status, GWLP_USERDATA, static_cast<LONG_PTR>(warn ? look::Warn : look::Muted) + 1);
  SetWindowTextW(status, text.c_str());
  InvalidateRect(status, nullptr, TRUE);
}
// Refused, said in the line and in a message over the panel.
void framing_refuse(const std::wstring& text) {
  framing_status(text, true);
  motion_message(text, MB_ICONWARNING, framing.window);
}
void framing_create() {
  HWND w = framing.window;
  framing.box_count = 0;
  const auto label = [&](const wchar_t* text, int x, int y, int width, int height, int id = -1, HFONT font = nullptr,
                         COLORREF color = look::None) {
    return make_in(w, L"STATIC", text, SS_NOPREFIX, x, y, width, height, id, font, color);
  };
  const auto button = [&](const wchar_t* text, int x, int y, int width, int height, int id) {
    return make_in(w, L"BUTTON", text, WS_TABSTOP, x, y, width, height, id);
  };
  const auto input = [&](int x, int y, int width, int height, int id) {
    if (framing.box_count < framing.boxes.size())
      framing.boxes[framing.box_count++] = {id, {x, y, x + width, y + height}};
    return make_in(w, L"EDIT", L"", ES_AUTOHSCROLL | WS_TABSTOP, x + 9, y + (height - 18) / 2, width - 18, 18, id);
  };
  const auto combo = [&](int x, int y, int width, int id) {
    return make_in(w, L"COMBOBOX", L"", CBS_DROPDOWNLIST | WS_VSCROLL | WS_TABSTOP, x, y, width, 260, id);
  };
  // The camera, its six numbers with their steps, and 對準目標點.
  label(L"調整", 24, 26, 40, 20, -1, app.bold, look::Text);
  HWND camera = combo(66, 22, 76, FxCamera);
  for (unsigned feed = 0; feed < Feeds; ++feed) {
    wchar_t text[16];
    std::swprintf(text, 16, L"鏡頭 %u", feed + 1);
    SendMessageW(camera, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(text));
  }
  make_in(w, L"STATIC", L"", SS_NOPREFIX | SS_ENDELLIPSIS, 150, 26, 162, 20, FxPresetName, app.small, look::Faint);
  for (unsigned i = 0; i < 6; ++i) {
    const int y = 58 + static_cast<int>(i) * 30;
    label(FieldNames[i], 24, y + 4, 54, 20);
    input(78, y, 64, 26, FxField + static_cast<int>(i));
    const unsigned steps = i == motion::mount_fov ? 2 : 4;
    for (unsigned k = 0; k < steps; ++k) {
      const double step = i < 3 ? motion::MetreSteps[k] : i < 5 ? motion::DegreeSteps[k] : motion::FovSteps[k];
      wchar_t text[16];
      std::swprintf(text, 16, i == motion::mount_fov ? L"%+g°" : L"%+g", step);
      const int width = steps == 2 ? 81 : 39;
      button(text, 146 + static_cast<int>(k) * (width + 3), y, width, 26, FxNudge + static_cast<int>(i * 4 + k));
    }
  }
  button(L"對準目標點", 24, 242, 288, 28, FxLook);
  label(L"位置和視角不動，轉向 [motion] 的目標點", 24, 274, 288, 18, -1, app.small, look::Faint);
  // The presets.
  label(L"跳到機外預設點", 24, 318, 200, 20, -1, app.bold, look::Text);
  for (std::size_t i = 0; i < Presets.size(); ++i)
    button(preset_short(i).c_str(), 24 + static_cast<int>(i % 3) * 98, 344 + static_cast<int>(i / 3) * 32, 92, 28,
           FxPreset + static_cast<int>(i));
  // A marked point into the camera.
  label(L"載入已記的點", 24, 432, 200, 20, -1, app.bold, look::Text);
  combo(24, 458, 170, FxPoint);
  button(L"載入到目前鏡頭", 198, 457, 114, 26, FxLoad);
  label(L"", 24, 490, 288, 80, FxPointWords, app.small, look::Muted);
  // The camera's place written as a mark.
  label(L"寫入標記", 348, 22, 120, 20, -1, app.bold, look::Text);
  label(L"用目前 Cam 鏡頭寫入，規則同「記下…」", 348, 44, 292, 18, -1, app.small, look::Faint);
  button(L"寫入為起點 (start)", 348, 68, 144, 28, FxStart);
  button(L"寫入為終點 (end)", 496, 68, 144, 28, FxEnd);
  combo(348, 105, 104, FxKeyChoice);
  button(L"寫入／新增曲線關鍵點", 456, 104, 184, 28, FxKey);
  button(L"清除曲線關鍵點", 348, 140, 144, 28, FxKeysClear);
  button(L"用目前鏡頭位置寫入目標點", 348, 176, 292, 28, FxTargetHere);
  label(L"", 348, 212, 292, 82, FxMarks, app.small, look::Muted);
  // The target's own place.
  label(L"目標點設定", 348, 318, 120, 20, -1, app.bold, look::Text);
  label(L"鏡頭盯著看的中心，不是鏡頭自己站的位置", 348, 340, 292, 18, -1, app.small, look::Faint);
  label(L"預設", 348, 368, 36, 20);
  HWND presets = combo(388, 364, 140, FxTargetPreset);
  for (const auto& preset : motion::TargetPresets)
    SendMessageW(presets, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(preset.name));
  SendMessageW(presets, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"自訂"));
  label(L"單位：公尺", 536, 368, 104, 20, -1, app.small, look::Faint);
  constexpr std::array<const wchar_t*, 3> Axes{L"右", L"上", L"前"};
  for (unsigned i = 0; i < 3; ++i) {
    label(Axes[i], 348 + static_cast<int>(i) * 98, 404, 18, 20);
    input(368 + static_cast<int>(i) * 98, 400, 68, 26, FxTargetField + static_cast<int>(i));
  }
  button(L"套用為目標點", 348, 436, 144, 28, FxTargetApply);
  label(L"寫入 target=mark 和 target_mark（角度 0, 0, 0），單段和批次都讀得到", 348, 470, 292, 34, -1, app.small, look::Faint);
  label(L"", 348, 506, 292, 64, FxTargetNow, app.small, look::Muted);
  // The path, and 定點錄影 (0.3.15): one click from the list, the seconds a
  // take records, and the camera's place written as the fixed point.
  label(L"路徑", 24, 598, 36, 20, -1, app.bold, look::Text);
  HWND paths = combo(62, 594, 196, FxPathChoice);
  for (const auto choice : MotionPathChoices)
    SendMessageW(paths, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(overlay::path_words(choice)));
  label(L"錄影秒數", 272, 598, 60, 20);
  input(334, 594, 60, 26, FxSeconds);
  label(L"秒", 398, 598, 18, 20);
  button(L"套用秒數", 420, 594, 96, 28, FxSecondsApply);
  label(L"各路徑共用\n[motion] seconds", 524, 592, 116, 34, -1, app.small, look::Faint);
  button(L"記為定點（目前 Cam 鏡頭）", 24, 630, 200, 28, FxFixed);
  button(L"記為定點（MSFS 現在的畫面）", 228, 630, 200, 28, FxFixedMsfs);
  label(L"寫入 start，切到定點錄影；\n再選「運動控制測試」開始錄", 436, 628, 204, 34, -1, app.small, look::Faint);
  label(L"", 24, 680, 492, 40, FxStatus, nullptr, look::Muted);
  button(L"取景俯視圖…", 528, 684, 112, 30, FxMap);
}
// The selected camera's numbers, as the main window shows them.
void framing_fill() {
  if (!framing.window)
    return;
  framing.filling = true;
  const auto& mount = app.settings.mounts[app.selected];
  for (unsigned i = 0; i < 6; ++i) {
    HWND field = framing_control(FxField + static_cast<int>(i));
    wchar_t text[32], shown[32]{};
    field_text(text, 32, i, mount);
    GetWindowTextW(field, shown, 32);
    if (std::wcscmp(text, shown) != 0)  // unchanged text is left alone (a drag fills it many times a second)
      SetWindowTextW(field, text);
  }
  SendMessageW(framing_control(FxCamera), CB_SETCURSEL, app.selected, 0);
  const std::wstring place = L"位置：" + preset_name(app.selected);
  wchar_t shown[160]{};
  GetDlgItemTextW(framing.window, FxPresetName, shown, 160);
  if (place != shown)
    SetDlgItemTextW(framing.window, FxPresetName, place.c_str());
  framing.filling = false;
}
// What the chosen point is, under 載入已記的點.
void framing_point_words() {
  const auto choice = SendMessageW(framing_control(FxPoint), CB_GETCURSEL, 0, 0);
  if (choice < 0 || static_cast<std::size_t>(choice) >= framing.points.size()) {
    SetDlgItemTextW(framing.window, FxPointWords, L"");
    return;
  }
  const auto& point = framing.points[static_cast<std::size_t>(choice)];
  SetDlgItemTextW(framing.window, FxPointWords, motion::point_words(framing_value, point.key).c_str());
}
// [motion]'s marks as they are now: the points to load, the keys to write
// over, what is marked, and the target.
void framing_marks_refresh() {
  if (!framing.window)
    return;
  framing.filling = true;
  HWND points = framing_control(FxPoint);
  const auto was = SendMessageW(points, CB_GETCURSEL, 0, 0);
  const std::wstring was_key =
      was >= 0 && static_cast<std::size_t>(was) < framing.points.size() ? framing.points[static_cast<std::size_t>(was)].key : L"start";
  framing.points = motion::marked_points(framing_value);
  SendMessageW(points, CB_RESETCONTENT, 0, 0);
  LRESULT chosen = 0;
  for (std::size_t i = 0; i < framing.points.size(); ++i) {
    const auto& point = framing.points[i];
    SendMessageW(points, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>((point.label + (point.marked ? L"" : L"（未記）")).c_str()));
    if (point.key == was_key)
      chosen = static_cast<LRESULT>(i);
  }
  SendMessageW(points, CB_SETCURSEL, static_cast<WPARAM>(chosen), 0);
  // Which key 寫入／新增曲線關鍵點 writes: one more, or one there is, written over.
  HWND keys = framing_control(FxKeyChoice);
  const auto key_was = SendMessageW(keys, CB_GETCURSEL, 0, 0);
  const unsigned count = motion::marked_key_count(framing_value);
  SendMessageW(keys, CB_RESETCONTENT, 0, 0);
  const std::wstring more = count < motion::MaximumKeys ? L"追加 key" + std::to_wstring(count + 1) : std::wstring(L"追加（已滿 16 點）");
  SendMessageW(keys, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>(more.c_str()));
  for (unsigned n = 1; n <= count; ++n)
    SendMessageW(keys, CB_ADDSTRING, 0, reinterpret_cast<LPARAM>((L"覆寫 key" + std::to_wstring(n)).c_str()));
  SendMessageW(keys, CB_SETCURSEL, key_was > 0 && key_was <= static_cast<LRESULT>(count) ? static_cast<WPARAM>(key_was) : 0, 0);
  SetDlgItemTextW(framing.window, FxMarks, motion::marks_summary(framing_value).c_str());
  SetDlgItemTextW(framing.window, FxTargetNow, (L"目前 " + motion::point_words(framing_value, L"target")).c_str());
  framing_point_words();
  // The path as [motion] says it (none chosen when the ini's is not known), and
  // its seconds, unless they are being typed.
  std::uint32_t choice = motion::path_choice_mount;
  LRESULT shown = -1;
  if (motion::parse_path_choice(framing_value(L"path"), choice))
    for (std::size_t i = 0; i < MotionPathChoices.size(); ++i)
      if (MotionPathChoices[i] == choice)
        shown = static_cast<LRESULT>(i);
  SendMessageW(framing_control(FxPathChoice), CB_SETCURSEL, static_cast<WPARAM>(shown), 0);
  if (GetFocus() != framing_control(FxSeconds))
    SetDlgItemTextW(framing.window, FxSeconds, framing_value(L"seconds").c_str());
  framing.filling = false;
}
// 目標點設定's place: its three fields, and its preset when they are one.
void framing_target_show(const double* place) {
  framing.filling = true;
  int preset = static_cast<int>(motion::TargetPresets.size());  // 自訂
  for (std::size_t i = 0; i < motion::TargetPresets.size(); ++i) {
    const auto* at = motion::TargetPresets[i].place;
    if (std::abs(at[0] - place[0]) < 1e-9 && std::abs(at[1] - place[1]) < 1e-9 && std::abs(at[2] - place[2]) < 1e-9) {
      preset = static_cast<int>(i);
      break;
    }
  }
  for (unsigned i = 0; i < 3; ++i) {
    wchar_t text[32];
    std::swprintf(text, 32, L"%.2f", place[i]);
    SetDlgItemTextW(framing.window, FxTargetField + static_cast<int>(i), text);
  }
  SendMessageW(framing_control(FxTargetPreset), CB_SETCURSEL, static_cast<WPARAM>(preset), 0);
  framing.filling = false;
}
bool framing_target_read(double* place) {
  for (unsigned i = 0; i < 3; ++i) {
    wchar_t text[32]{};
    GetDlgItemTextW(framing.window, FxTargetField + static_cast<int>(i), text, 32);
    wchar_t* end = nullptr;
    place[i] = std::wcstod(text, &end);
    while (end && *end == L' ')
      ++end;
    if (end == text || !end || *end || !std::isfinite(place[i]))
      return false;
  }
  return true;
}
// Typed in: its preset, if the numbers are one.
void framing_target_typed() {
  double place[3]{};
  if (framing_target_read(place)) {
    // Only the preset follows: the fields keep what was typed.
    int preset = static_cast<int>(motion::TargetPresets.size());
    for (std::size_t i = 0; i < motion::TargetPresets.size(); ++i) {
      const auto* at = motion::TargetPresets[i].place;
      if (at[0] == place[0] && at[1] == place[1] && at[2] == place[2])
        preset = static_cast<int>(i);
    }
    framing.filling = true;
    SendMessageW(framing_control(FxTargetPreset), CB_SETCURSEL, static_cast<WPARAM>(preset), 0);
    framing.filling = false;
  }
}
// Typed in the six fields: the numbers that changed, the main window's way.
void framing_read_fields() {
  if (!framing.window || framing.filling)
    return;
  Mount mount = app.settings.mounts[app.selected];
  if (mount_from_fields(framing.window, FxField, mount))
    apply_mount(mount);
  framing_fill();
}
void framing_nudge(unsigned field, unsigned k) {
  if (field >= motion::MountFields || k >= (field == motion::mount_fov ? 2u : 4u))
    return;
  const double step = field < 3 ? motion::MetreSteps[k] : field < 5 ? motion::DegreeSteps[k] : motion::FovSteps[k];
  const Mount was = app.settings.mounts[app.selected];
  const Mount now = motion::nudged(was, field, step);
  wchar_t text[160];
  if (now[field] == was[field]) {
    std::swprintf(text, 160, L"鏡頭 %u 的%ls已經到上限，沒有再動。", app.selected + 1, FieldWords[field]);
    framing_status(text, true);
    return;
  }
  apply_mount(now);
  const double shown = field == motion::mount_fov ? now[field] * 180 / Pi : now[field];
  std::swprintf(text, 160, L"鏡頭 %u：%ls %+g%ls（現在 %.2f%ls）", app.selected + 1, FieldWords[field], step, field < 3 ? L" m" : L"°", shown,
                field < 3 ? L" m" : L"°");
  framing_status(text);
}
void framing_look() {
  Mount turned{};
  std::wstring why;
  if (!motion::look_at_motion_target(framing_value, app.settings.mounts[app.selected], turned, why)) {
    note(L"framing panel: camera %u not turned to the target: %ls", app.selected + 1, why.c_str());
    framing_refuse(why);
    return;
  }
  apply_mount(turned);
  wchar_t text[160];
  std::swprintf(text, 160, L"鏡頭 %u 已對準目標點：俯仰 %.1f°、轉向 %.1f°（位置和視角不變）。", app.selected + 1, turned[motion::mount_pitch],
                turned[motion::mount_yaw]);
  framing_status(text);
}
// A preset, as the camera's own preset list chooses it.
void framing_preset(std::size_t preset) {
  if (preset >= Presets.size())
    return;
  auto& s = app.settings;
  s.presets[app.selected] = static_cast<int>(preset);
  s.mounts[app.selected] = preset_mount(static_cast<int>(preset));
  fill_mount_fields();
  settings_changed(true);
  framing_status(L"鏡頭 " + std::to_wstring(app.selected + 1) + L" 跳到「" + preset_short(preset) + L"」。");
}
void framing_load() {
  const auto choice = SendMessageW(framing_control(FxPoint), CB_GETCURSEL, 0, 0);
  if (choice < 0 || static_cast<std::size_t>(choice) >= framing.points.size())
    return;
  const auto load =
      motion::load_point(framing_value, framing.points[static_cast<std::size_t>(choice)].key, app.settings.mounts[app.selected]);
  if (!load.ok) {
    framing_refuse(load.said);
    return;
  }
  apply_mount(load.mount);
  note(L"framing panel: %ls loaded into camera %u", framing.points[static_cast<std::size_t>(choice)].key.c_str(), app.selected + 1);
  framing_status(load.said);
  if (load.noted)
    motion_message(load.said, MB_ICONINFORMATION, framing.window);
}
// Nothing is written while a batch or a take runs, or while MSFS's camera is read.
bool framing_can_write() {
  if (motion_batch.active)
    framing_refuse(L"批次佇列（或常駐 Watch）還在跑，先等它結束或再點一次批次／Watch 選單停掉。");
  else if (motion_take.active())
    framing_refuse(L"正在錄影，錄完再寫入。");
  else if (motion_mark_busy())
    framing_refuse(L"正在讀 MSFS 的鏡頭（記下…），讀完再寫入。");
  else
    return true;
  return false;
}
// A mark written from the panel: checked as one read from MSFS would be,
// then written the same way (motion_mark_store). `feed`: the Cam camera it
// is from; Feeds: 目標點設定's place. `fixed`: the start as 定點錄影's point
// (path=fixed after it).
void framing_store(unsigned which, unsigned key_number, unsigned keys_now, const motion::CameraData& d, unsigned feed, bool fixed = false) {
  std::uint32_t curve_kind = motion::curve_catmull_rom;
  motion::parse_curve_kind(motion_value(L"curve"), curve_kind);
  const bool place_only = which == motion::mark_target || (which == motion::mark_key && curve_kind == motion::curve_bezier);
  fixed = fixed && which == motion::mark_start;
  const std::wstring name = fixed ? std::wstring(L"定點") : motion::mark_name(which, key_number);
  std::wstring why;
  if (!motion::cam_mark_usable(d, place_only, which == motion::mark_target, why)) {
    note(L"motion: %ls not written from the framing panel: %ls", motion::mark_key_name(which, key_number).c_str(), why.c_str());
    framing_refuse(L"沒有寫入" + name + L"：" + why);
    return;
  }
  MarkFrom from;
  from.cam = true;
  from.feed = feed;
  from.owner = framing.window;
  from.fixed = fixed;
  framing_status(L"已寫入" + name + L"…");
  const auto to = motion_mark_store(which, key_number, keys_now, curve_kind, d, nullptr, from);
  framing_marks_refresh();
  framing_status(L"已寫入" + name + L"（" + motion::mark_key_name(which, key_number) + L"）" +
                 (to.target_mark ? L"，target=mark" : L"") + (to.path.empty() ? std::wstring() : L"，path=" + to.path) + L"。");
}
void framing_write(unsigned which) {
  if (!framing_can_write())
    return;
  const auto d = motion::mark_of_mount(app.settings.mounts[app.selected]);
  if (which != motion::mark_key) {
    framing_store(which, 0, 0, d, app.selected);
    return;
  }
  const unsigned count = motion_key_count();
  const auto chosen = SendMessageW(framing_control(FxKeyChoice), CB_GETCURSEL, 0, 0);
  std::wstring why;
  const unsigned key_number = motion::key_to_write(count, chosen > 0 ? static_cast<unsigned>(chosen) : 0u, why);
  if (!key_number) {
    framing_refuse(L"沒有寫入曲線關鍵點：" + why);
    return;
  }
  framing_store(which, key_number, std::max(count, key_number), d, app.selected);
}
void framing_target_apply() {
  if (!framing_can_write())
    return;
  double place[3]{};
  if (!framing_target_read(place)) {
    framing_refuse(L"目標點設定的右、上、前要是數字（公尺）。");
    return;
  }
  for (const double at : place)
    if (std::abs(at) > motion::MaximumOffset) {
      framing_refuse(L"目標點設定離飛機超過 ±200 m。");
      return;
    }
  framing_store(motion::mark_target, 0, 0, motion::target_mark_of(place), Feeds);
}
// 路徑 chosen from the panel's list: path= written (as the system menu's
// 運動控制：路徑), and in the line what a take would need first.
void framing_path_pick() {
  const auto picked = SendMessageW(framing_control(FxPathChoice), CB_GETCURSEL, 0, 0);
  if (picked < 0 || static_cast<std::size_t>(picked) >= MotionPathChoices.size())
    return;
  const auto choice = MotionPathChoices[static_cast<std::size_t>(picked)];
  std::uint32_t was = motion::path_choice_mount;
  if (motion::parse_path_choice(framing_value(L"path"), was) && was == choice)
    return;
  std::wstring not_yet;
  if (!framing_can_write() || !motion_path_choose(choice, framing.window, &not_yet)) {
    framing_marks_refresh();  // the list back to the ini's
    return;
  }
  framing_marks_refresh();
  const std::wstring said = std::wstring(L"路徑改成「") + overlay::path_words(choice) + L"」（path=" + motion::path_choice_word(choice) + L"）";
  if (not_yet.empty())
    framing_status(said + L"。");
  else
    framing_status(said + L"，但還不能錄：" + not_yet, true);
}
// 錄影秒數 typed in: [motion] seconds written when it is a number a take can
// record. `loud` (套用秒數, Enter): a refusal in a message too; leaving the
// field only says it in the line, and an unchanged field writes nothing.
void framing_seconds_apply(bool loud) {
  wchar_t typed[64]{};
  GetDlgItemTextW(framing.window, FxSeconds, typed, 64);
  const std::wstring now = framing_value(L"seconds");
  if (!loud && now == typed)
    return;
  const auto refuse = [&](const std::wstring& text) {
    if (loud)
      framing_refuse(text);
    else
      framing_status(text, true);
  };
  if (motion_batch.active || motion_take.active() || motion_mark_busy()) {
    refuse(L"正在跑批次、錄影或讀 MSFS 的鏡頭，錄影秒數沒有改（還是 " + now + L" 秒）。");
    SetDlgItemTextW(framing.window, FxSeconds, now.c_str());
    return;
  }
  double fps = 30;
  if (!motion::ini_numbers(framing_value(L"fps"), &fps, 1) || !(fps > 0))
    fps = 30;
  double seconds = 0;
  std::wstring ini, why;
  if (!motion::parse_seconds_field(typed, static_cast<unsigned>(std::lround(std::clamp(fps, 1.0, 1000.0))), seconds, ini, why)) {
    refuse(L"錄影秒數沒有改：" + why);
    return;
  }
  SetDlgItemTextW(framing.window, FxSeconds, ini.c_str());
  if (ini == now) {
    framing_status(L"錄影秒數是 " + ini + L" 秒（[motion] seconds）。");
    return;
  }
  WritePrivateProfileStringW(L"motion", L"seconds", ini.c_str(), ini_path().c_str());
  note(L"motion: seconds=%ls (the framing panel)", ini.c_str());
  framing_marks_refresh();
  framing_status(L"錄影秒數改成 " + ini + L" 秒（[motion] seconds，單段錄影和選單都讀它；批次的工作檔可以自己再設）。");
}
// 記為定點（目前 Cam 鏡頭）: the selected camera's place written as the start,
// and the path made fixed.
void framing_fixed() {
  if (!framing_can_write())
    return;
  framing_store(motion::mark_start, 0, 0, motion::mark_of_mount(app.settings.mounts[app.selected]), app.selected, true);
}
void framing_command(int id, int code) {
  if (framing.filling)
    return;
  if (id >= FxField && id < FxField + 6 && code == EN_KILLFOCUS) {
    framing_read_fields();
  } else if (id >= FxTargetField && id < FxTargetField + 3 && code == EN_KILLFOCUS) {
    framing_target_typed();
  } else if (id == FxSeconds && code == EN_KILLFOCUS) {
    framing_seconds_apply(false);
  } else if (id == IDOK) {  // Enter in a field
    if (GetFocus() == framing_control(FxSeconds)) {
      framing_seconds_apply(true);
      return;
    }
    framing_read_fields();
    framing_target_typed();
  } else if (id == FxSecondsApply && code == BN_CLICKED) {
    framing_seconds_apply(true);
  } else if (id == FxPathChoice && code == CBN_SELCHANGE) {
    framing_path_pick();
  } else if (id == FxFixed && code == BN_CLICKED) {
    framing_fixed();
  } else if (id == FxFixedMsfs && code == BN_CLICKED) {
    motion_mark_command(1, true);
    framing_marks_refresh();
  } else if (id >= FxNudge && id < FxNudge + 6 * 4 && code == BN_CLICKED) {
    framing_nudge(static_cast<unsigned>(id - FxNudge) / 4, static_cast<unsigned>(id - FxNudge) % 4);
  } else if (id == FxCamera && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(framing_control(FxCamera), CB_GETCURSEL, 0, 0);
    if (choice >= 0)
      select_camera(static_cast<unsigned>(choice));
  } else if (id == FxLook && code == BN_CLICKED) {
    framing_look();
  } else if (id >= FxPreset && id < FxPreset + static_cast<int>(Presets.size()) && code == BN_CLICKED) {
    framing_preset(static_cast<std::size_t>(id - FxPreset));
  } else if (id == FxPoint && code == CBN_SELCHANGE) {
    framing_point_words();
  } else if (id == FxLoad && code == BN_CLICKED) {
    framing_load();
  } else if ((id == FxStart || id == FxEnd || id == FxKey || id == FxTargetHere) && code == BN_CLICKED) {
    framing_write(id == FxStart ? motion::mark_start
                  : id == FxEnd ? motion::mark_end
                  : id == FxKey ? motion::mark_key
                                : motion::mark_target);
  } else if (id == FxKeysClear && code == BN_CLICKED) {
    motion_keys_clear_command(framing.window);
    framing_marks_refresh();
  } else if (id == FxTargetPreset && code == CBN_SELCHANGE) {
    const auto choice = SendMessageW(framing_control(FxTargetPreset), CB_GETCURSEL, 0, 0);
    if (choice >= 0 && static_cast<std::size_t>(choice) < motion::TargetPresets.size())
      framing_target_show(motion::TargetPresets[static_cast<std::size_t>(choice)].place);
  } else if (id == FxTargetApply && code == BN_CLICKED) {
    framing_target_apply();
  } else if (id == FxMap && code == BN_CLICKED) {
    map_open();
  }
}
// Its surfaces: the panel, its cards and its fields' boxes.
void framing_paint(HDC dc) {
  RECT client{};
  GetClientRect(framing.window, &client);
  fill(dc, client, look::Panel);
  for (const auto& card : FramingCards)
    surface(dc, scaled(card), px(CardRadius), look::Card, look::Border);
  const HWND focus = GetFocus();
  for (std::size_t i = 0; i < framing.box_count; ++i) {
    const bool focused = focus && focus == framing_control(framing.boxes[i].id);
    surface(dc, scaled(framing.boxes[i].box), px(6), look::Input, focused ? look::Accent : look::BorderStrong);
  }
}
LRESULT CALLBACK framing_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_COMMAND:
      if (HIWORD(wparam) == EN_SETFOCUS || HIWORD(wparam) == EN_KILLFOCUS)
        for (std::size_t i = 0; i < framing.box_count; ++i)
          if (framing.boxes[i].id == LOWORD(wparam)) {
            RECT box = scaled(framing.boxes[i].box);
            InvalidateRect(window, &box, TRUE);
          }
      framing_command(LOWORD(wparam), HIWORD(wparam));
      return 0;
    case WM_NOTIFY: {
      const auto* header = reinterpret_cast<const NMHDR*>(lparam);
      wchar_t type[16]{};
      if (header->code == static_cast<UINT>(NM_CUSTOMDRAW) && GetClassNameW(header->hwndFrom, type, 16) &&
          std::wcscmp(type, L"Button") == 0)
        return draw_button(*reinterpret_cast<const NMCUSTOMDRAW*>(lparam));
      return 0;
    }
    case WM_ERASEBKGND:
      if (framing.window)
        framing_paint(reinterpret_cast<HDC>(wparam));
      return 1;
    case WM_CTLCOLORSTATIC: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      const auto child = reinterpret_cast<HWND>(lparam);
      const auto color = GetWindowLongPtrW(child, GWLP_USERDATA);
      SetTextColor(dc, color ? static_cast<COLORREF>(color - 1) : look::Muted);
      SetBkMode(dc, TRANSPARENT);
      return reinterpret_cast<LRESULT>(surface_of(child) == look::Card ? app.card_brush : app.panel_brush);
    }
    case WM_CTLCOLOREDIT: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      SetTextColor(dc, look::Text);
      SetBkColor(dc, look::Input);
      return reinterpret_cast<LRESULT>(app.input_brush);
    }
    case WM_CTLCOLORLISTBOX: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      SetTextColor(dc, look::Text);
      SetBkColor(dc, look::Raised);
      return reinterpret_cast<LRESULT>(app.list_brush);
    }
    case WM_LBUTTONDOWN: {
      // In a text field's box, around its edit: the edit.
      const POINT at{GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      for (std::size_t i = 0; i < framing.box_count; ++i) {
        const RECT box = scaled(framing.boxes[i].box);
        if (PtInRect(&box, at)) {
          SetFocus(framing_control(framing.boxes[i].id));
          return 0;
        }
      }
      SetFocus(window);
      return 0;
    }
    case WM_ACTIVATE:
      // [motion] may have been changed by hand, or by a mark read from MSFS.
      if (LOWORD(wparam) != WA_INACTIVE)
        framing_marks_refresh();
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_CLOSE:
      // Only the panel: the main window and its cameras go on.
      DestroyWindow(window);
      return 0;
    case WM_DESTROY:
      if (framing.window == window) {
        framing.window = nullptr;
        framing.box_count = 0;
        framing.points.clear();
        note(L"framing panel: closed");
      }
      return 0;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
// 取景… and the system menu's 運動控制：打開取景微調面板: the panel, made
// beside the main window's own panel the first time, shown again after.
void framing_open() {
  if (framing.window) {
    ShowWindow(framing.window, SW_SHOWNORMAL);
    SetForegroundWindow(framing.window);
    return;
  }
  const DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_CLIPCHILDREN;
  RECT frame{0, 0, px(FramingWidth), px(FramingHeight)};
  AdjustWindowRectExForDpi(&frame, style, FALSE, 0, app.dpi);
  const int width = frame.right - frame.left, height = frame.bottom - frame.top;
  RECT main{};
  GetWindowRect(app.main, &main);
  int x = main.left + px(PanelWidth + Margin), y = main.top + px(48);
  MONITORINFO monitor{};
  monitor.cbSize = sizeof(monitor);
  if (GetMonitorInfoW(MonitorFromWindow(app.main, MONITOR_DEFAULTTONEAREST), &monitor)) {
    x = std::clamp<int>(x, monitor.rcWork.left, std::max<int>(monitor.rcWork.left, monitor.rcWork.right - width));
    y = std::clamp<int>(y, monitor.rcWork.top, std::max<int>(monitor.rcWork.top, monitor.rcWork.bottom - height));
  }
  HWND window =
      CreateWindowExW(0, FramingClass, L"Polaris Cam 取景微調與標記", style, x, y, width, height, app.main, nullptr, app.instance, nullptr);
  if (!window)
    return;
  framing.window = window;
  dark_frame(window);
  framing_create();
  // 目標點設定 starts at [motion]'s target when it has a place, else 機身中段.
  double place[3]{};
  std::wstring said;
  const unsigned kind = motion::target_place(framing_value, place, said);
  if (kind != motion::target_place_numbers && kind != motion::target_place_mark)
    std::copy(std::begin(motion::TargetPresets[0].place), std::end(motion::TargetPresets[0].place), place);
  framing_target_show(place);
  framing_fill();
  framing_marks_refresh();
  framing_status(L"調整的是主視窗選的鏡頭；預覽上的拖曳、WASD 和這裡的按鈕會互相同步。");
  ShowWindow(window, SW_SHOWNORMAL);
  note(L"framing panel: opened");
}
// --- the top-down framing map (取景俯視圖, 0.3.15) ------------------------------------------
// A window of its own with the panel's look, owned by the main one and not
// modal (as the framing panel; closing it closes only it): the aircraft seen
// from above, its reference point at the grid's (0, 0), +right to the right
// and +forward up, in metres; the cast (cast.json) where they stand and the
// way they face, green when the selected camera has them in its picture and
// orange when part of them; the cameras, the selected one with its angle
// across (the picture's sides seen from above) and what of the ground it
// takes in; [motion]'s marks and the path a take would move along. The wheel
// zooms about the pointer, a drag moves the map, a double click or 重置視角
// fits it all in. It reads [motion] as the framing panel does, and writes
// only [framing]'s cast=, outline= and figures= when it is told to.
constexpr wchar_t MapClass[] = L"PolarisCamMap";
constexpr int MapWidth = 760, MapHeight = 684, MapMinimumWidth = 640, MapMinimumHeight = 480;  // client area at 96 DPI
constexpr int MapBar = 50, MapFoot = 94;  // the buttons' row above the map, the lines under it
constexpr double MapReach = 400;          // metres the picture's sides are drawn out to
enum MapId : int { MxFit = 500, MxCast, MxOutline, MxReload, MxFigures };
struct MapWindow {
  HWND window = nullptr;
  overlay::MapView view;
  bool fitted = false;
  bool dragging = false;
  POINT drag_at{};
  bool cursor_in = false;
  overlay::Point2 cursor{};
  std::wstring said;  // what the last button did
  bool said_warn = false;
  // What it was drawn from: map_tick redraws when one of them changes.
  std::array<Mount, Feeds> mounts{};
  unsigned selected = Feeds;
  FILETIME ini_time{};
  std::uint64_t generation = 0;
  std::uint64_t checked_ms = 0;
  std::vector<overlay::MapMark> marks;
  overlay::PathPreview path;
} topdown;
HWND map_window() {
  return topdown.window;
}
RECT map_area() {
  RECT client{};
  GetClientRect(topdown.window, &client);
  return {0, px(MapBar), client.right, std::max<LONG>(px(MapBar), client.bottom - px(MapFoot))};
}
// [motion]'s marks and path as they are now, read as the framing panel reads them.
void map_read() {
  topdown.marks = overlay::map_marks(framing_value);
  topdown.path = overlay::path_preview(framing_value, app.settings.mounts.data(), Feeds, app.selected);
  topdown.mounts = app.settings.mounts;
  topdown.selected = app.selected;
}
void map_fit() {
  overlay::Bounds b;
  for (const auto& polygon : scene_outline().polygons)
    for (const auto& p : polygon)
      b.add(p[0], p[1]);
  if (scene.cast.ok)
    for (const auto& m : scene.cast.members)
      b.add(m.right, m.forward);
  for (unsigned i = 0; i < Feeds; ++i)
    if (i == app.selected || ((app.settings.mask >> i) & 1u))
      b.add(app.settings.mounts[i][0], app.settings.mounts[i][2]);
  for (const auto& m : topdown.marks)
    b.add(m.place[0], m.place[2]);
  if (topdown.path.ok)
    for (const auto& pose : topdown.path.poses)
      b.add(pose[motion::pose_right], pose[motion::pose_forward]);
  const RECT area = map_area();
  topdown.view = overlay::fit_view(b, area.right - area.left, area.bottom - area.top, px(40));
  topdown.fitted = true;
}
std::wstring map_number(double value, int digits) {
  wchar_t text[32];
  std::swprintf(text, 32, L"%.*f", digits, value + 0.0);
  return text;
}
// The camera's line under the map.
std::wstring map_camera_words(const overlay::ViewCamera& camera) {
  const auto& m = app.settings.mounts[app.selected];
  wchar_t text[400];
  std::swprintf(text, 400, L"鏡頭 %u：右 %.2f、上 %.2f、前 %.2f m，轉向 %.1f°、俯仰 %.1f°，水平視角 %.1f°（MSFS fov %.1f° 讀作%ls）",
                app.selected + 1, m[0] + 0.0, m[1] + 0.0, m[2] + 0.0, m[4] + 0.0, m[3] + 0.0,
                camera.ok ? overlay::horizontal_degrees(camera) : 0.0, m[5] * 180 / Pi, overlay::fov_axis_words(scene.fov_axis));
  return text;
}
// Who the selected camera has in its picture, the line under that.
std::wstring map_seen_words(const std::vector<unsigned>& seen) {
  if (!scene.cast.ok || scene.cast.members.empty())
    return L"沒有角色可以對（角色檔沒有讀進來）";
  std::wstring inside, partly;
  for (std::size_t i = 0; i < seen.size() && i < scene.cast.members.size(); ++i) {
    if (!overlay::in_picture(seen[i]))
      continue;
    auto& list = seen[i] == overlay::seen_inside ? inside : partly;
    list += (list.empty() ? L"" : L"、") + scene.cast.members[i].name;
  }
  const auto camera = L"鏡頭 " + std::to_wstring(app.selected + 1);
  if (inside.empty() && partly.empty())
    return camera + L" 畫面裡沒有角色";
  std::wstring words = camera + L" 入鏡（綠）：" + (inside.empty() ? std::wstring(L"無") : inside);
  if (!partly.empty())
    words += L"　｜　部分入鏡（橙）：" + partly;
  return words;
}
void map_paint(HDC target) {
  RECT client{};
  GetClientRect(topdown.window, &client);
  if (client.right <= 0 || client.bottom <= 0)
    return;
  HDC dc = CreateCompatibleDC(target);
  HBITMAP bitmap = CreateCompatibleBitmap(target, client.right, client.bottom);
  const HGDIOBJ was_bitmap = SelectObject(dc, bitmap);
  const HGDIOBJ was_font = SelectObject(dc, app.small);
  fill(dc, client, look::Panel);
  const RECT area = map_area();
  fill(dc, area, look::Well);
  const double mw = area.right - area.left, mh = area.bottom - area.top;
  if (!topdown.fitted && mw > 1 && mh > 1)
    map_fit();
  const auto& view = topdown.view;
  const auto at = [&](double x, double y) {
    const auto p = overlay::map_to_screen(view, mw, mh, x, y);
    return Gdiplus::PointF(static_cast<Gdiplus::REAL>(area.left + p[0]), static_cast<Gdiplus::REAL>(area.top + p[1]));
  };
  // A direction seen from above (degrees: 0 forward, + right) on the screen.
  const auto toward = [](const Gdiplus::PointF& from, double degrees, double length) {
    return Gdiplus::PointF(static_cast<Gdiplus::REAL>(from.X + std::sin(degrees * Pi / 180) * length),
                           static_cast<Gdiplus::REAL>(from.Y - std::cos(degrees * Pi / 180) * length));
  };
  const auto argb = [](COLORREF c, int alpha) {
    return Gdiplus::Color(static_cast<BYTE>(alpha), GetRValue(c), GetGValue(c), GetBValue(c));
  };
  // A word on the map. One with a rank moves off the ones placed before it
  // (lower ranks first: the cast in the picture, the rest of the cast, the
  // selected camera ...), up or down a line at a time, with a line back to
  // what it names (ax, ay); one without stays where it is put.
  struct Label {
    float x, y;  // its left end's middle, or (centre) its middle
    std::wstring text;
    COLORREF color;
    HFONT font;
    bool centre;
    int rank = 0;
    float ax = 0, ay = 0;
    int left = 0, top = 0;  // placed
    SIZE size{};
    bool moved = false;
  };
  std::vector<Label> labels;
  const auto camera = camera_view(app.selected);
  std::vector<unsigned> seen;
  if (scene.cast.ok)
    for (const auto& member : scene.cast.members)
      seen.push_back(overlay::figure_of(camera, member).seen);
  constexpr COLORREF StartColor = RGB(72, 212, 148), EndColor = RGB(255, 112, 104), TargetColor = RGB(255, 214, 90),
                     KeyColor = RGB(110, 170, 255), PathColor = RGB(190, 136, 255), Idle = RGB(204, 210, 220);
  if (shapes_ready() && mw > 1 && mh > 1) {
    Gdiplus::Graphics g(dc);
    g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    g.SetClip(Gdiplus::Rect(area.left, area.top, area.right - area.left, area.bottom - area.top));
    // The grid, every fifth line stronger, the axes through the reference point, and the ruler.
    const double step = overlay::grid_step(view.scale, px(44));
    const auto low = overlay::screen_to_map(view, mw, mh, 0, mh), high = overlay::screen_to_map(view, mw, mh, mw, 0);
    const int digits = step >= 1 ? 0 : 1;
    Gdiplus::Pen minor(argb(RGB(28, 32, 39), 255), 1), major(argb(RGB(44, 50, 60), 255), 1), axis(argb(RGB(84, 94, 112), 255), 1.5f);
    unsigned lines = 0;
    for (double x = std::floor(low[0] / step) * step; x <= high[0] && lines < 400; x += step, ++lines) {
      const bool is_axis = std::abs(x) < step / 2, is_major = std::abs(std::remainder(x, step * 5)) < step / 2;
      const auto a = at(x, low[1]), b = at(x, high[1]);
      g.DrawLine(is_axis ? &axis : is_major ? &major : &minor, a.X, a.Y, b.X, b.Y);
      if (is_axis || is_major)
        labels.push_back({a.X + px(3), static_cast<float>(area.top + px(9)), map_number(x, digits), look::Faint, app.small, false});
    }
    lines = 0;
    for (double y = std::floor(low[1] / step) * step; y <= high[1] && lines < 400; y += step, ++lines) {
      const bool is_axis = std::abs(y) < step / 2, is_major = std::abs(std::remainder(y, step * 5)) < step / 2;
      const auto a = at(low[0], y), b = at(high[0], y);
      g.DrawLine(is_axis ? &axis : is_major ? &major : &minor, a.X, a.Y, b.X, b.Y);
      if (is_axis || is_major)
        labels.push_back({static_cast<float>(area.left + px(4)), a.Y - px(8), map_number(y, digits), look::Faint, app.small, false});
    }
    // The aircraft: filled, then its edges (dashed for the schematic).
    const auto& outline = scene_outline();
    Gdiplus::SolidBrush body(argb(RGB(44, 52, 66), 255));
    Gdiplus::Pen edge(argb(RGB(110, 122, 144), 255), 1.2f);
    if (outline.schematic)
      edge.SetDashStyle(Gdiplus::DashStyleDash);
    std::vector<std::vector<Gdiplus::PointF>> shapes;
    for (const auto& polygon : outline.polygons) {
      std::vector<Gdiplus::PointF> points;
      for (const auto& p : polygon)
        points.push_back(at(p[0], p[1]));
      g.FillPolygon(&body, points.data(), static_cast<INT>(points.size()));
      shapes.push_back(std::move(points));
    }
    for (const auto& points : shapes)
      g.DrawPolygon(&edge, points.data(), static_cast<INT>(points.size()));
    if (outline.schematic) {
      const auto under = at(0, -40);
      labels.push_back({under.X, under.Y + px(10), L"通用示意（沒有輪廓檔）", look::Faint, app.small, true});
    }
    // The reference point.
    {
      const auto o = at(0, 0);
      Gdiplus::Pen cross(argb(look::Muted, 255), 1.2f);
      const float r = static_cast<float>(px(7));
      g.DrawLine(&cross, o.X - r, o.Y, o.X + r, o.Y);
      g.DrawLine(&cross, o.X, o.Y - r, o.X, o.Y + r);
      g.DrawEllipse(&cross, o.X - r / 2, o.Y - r / 2, r, r);
      labels.push_back({o.X + r + px(3), o.Y + r, L"參考點", look::Muted, app.small, false, 7, o.X, o.Y});
    }
    // What of the ground the selected camera takes in, and its angle across.
    double ground = 0;
    if (camera.ok && scene_ground(ground)) {
      const auto foot = overlay::view_footprint(camera, ground, MapReach, 16);
      if (!foot.empty()) {
        std::vector<Gdiplus::PointF> points;
        for (const auto& p : foot)
          points.push_back(at(p[0], p[1]));
        Gdiplus::SolidBrush seen_fill(argb(look::Accent, 34));
        Gdiplus::Pen seen_edge(argb(look::Accent, 120), 1);
        seen_edge.SetDashStyle(Gdiplus::DashStyleDash);
        g.FillPolygon(&seen_fill, points.data(), static_cast<INT>(points.size()));
        g.DrawPolygon(&seen_edge, points.data(), static_cast<INT>(points.size()));
      }
    }
    const auto sector = overlay::view_sector(camera);
    const auto here = at(camera.place[0], camera.place[2]);
    if (sector.ok) {
      Gdiplus::Pen ray(argb(look::Accent, 170), 1.3f);
      for (const double side : {sector.left, sector.right})
        g.DrawLine(&ray, here, toward(here, side, MapReach * view.scale));
      const float r = static_cast<float>(px(48));
      Gdiplus::Pen arc(argb(look::AccentHot, 220), 1.6f);
      g.DrawArc(&arc, here.X - r, here.Y - r, 2 * r, 2 * r, static_cast<Gdiplus::REAL>(sector.left - 90),
                static_cast<Gdiplus::REAL>(sector.right - sector.left));
      const auto mark = toward(here, sector.heading, r + px(16));
      labels.push_back({mark.X, mark.Y, map_number(overlay::horizontal_degrees(camera), 1) + L"°", look::AccentHot, app.small, true, 4, mark.X, mark.Y});
    }
    // The path a take would move along, and where it ends. A fixed one has no
    // line: its point, ringed, and the picture it holds, as the camera's above.
    const bool fixed = topdown.path.choice == motion::path_choice_fixed;
    if (fixed && topdown.path.ok && !topdown.path.poses.empty()) {
      const auto& pose = topdown.path.poses.front();
      const auto held = overlay::view_camera(pose.data(), 16, 9, scene.fov_axis);
      const auto spot = at(pose[motion::pose_right], pose[motion::pose_forward]);
      const auto wedge = overlay::view_sector(held);
      if (wedge.ok) {
        Gdiplus::Pen ray(argb(PathColor, 200), 1.6f);
        ray.SetDashStyle(Gdiplus::DashStyleDash);
        for (const double side : {wedge.left, wedge.right})
          g.DrawLine(&ray, spot, toward(spot, side, MapReach * view.scale));
        const float r = static_cast<float>(px(40));
        Gdiplus::Pen arc(argb(PathColor, 235), 2.2f);
        g.DrawArc(&arc, spot.X - r, spot.Y - r, 2 * r, 2 * r, static_cast<Gdiplus::REAL>(wedge.left - 90),
                  static_cast<Gdiplus::REAL>(wedge.right - wedge.left));
        const auto mark = toward(spot, wedge.heading, r + px(14));
        labels.push_back({mark.X, mark.Y, map_number(overlay::horizontal_degrees(held), 1) + L"°", PathColor, app.small, true, 4, mark.X,
                          mark.Y});
      }
      Gdiplus::Pen ring(argb(PathColor, 255), 2.2f);
      const float r = static_cast<float>(px(10));
      g.DrawEllipse(&ring, spot.X - r, spot.Y - r, 2 * r, 2 * r);
      labels.push_back(
          {spot.X + r + px(4), spot.Y - px(9), overlay::fixed_words(topdown.path), PathColor, app.bold, false, 3, spot.X, spot.Y});
    } else if (topdown.path.ok && topdown.path.poses.size() > 1) {
      std::vector<Gdiplus::PointF> points;
      for (const auto& pose : topdown.path.poses)
        points.push_back(at(pose[motion::pose_right], pose[motion::pose_forward]));
      Gdiplus::Pen line(argb(PathColor, 230), 2.2f);
      line.SetLineJoin(Gdiplus::LineJoinRound);
      g.DrawLines(&line, points.data(), static_cast<INT>(points.size()));
      for (std::size_t i = points.size() - 1; i > 0; --i)
        if (std::hypot(points[i].X - points[i - 1].X, points[i].Y - points[i - 1].Y) > 1) {
          Gdiplus::Pen arrow(argb(PathColor, 255), 2.2f);
          arrow.SetEndCap(Gdiplus::LineCapArrowAnchor);
          g.DrawLine(&arrow, points[i - 1], points[i]);
          break;
        }
      Gdiplus::SolidBrush dot(argb(PathColor, 255));
      const float r = static_cast<float>(px(3));
      g.FillEllipse(&dot, points.front().X - r, points.front().Y - r, 2 * r, 2 * r);
    }
    // [motion]'s marks: where each stands and which way it looks; those the
    // path does not use (a fixed one's end, target and keys) faint.
    for (const auto& m : topdown.marks) {
      const auto p = at(m.place[0], m.place[2]);
      const bool used = overlay::mark_in_path(topdown.path.choice, m.which);
      const COLORREF colour = !used                            ? look::Faint
                              : m.which == motion::mark_start  ? StartColor
                              : m.which == motion::mark_end    ? EndColor
                              : m.which == motion::mark_target ? TargetColor
                                                               : KeyColor;
      Gdiplus::SolidBrush brush(argb(colour, used ? 255 : 120));
      Gdiplus::Pen rim(argb(look::Well, 255), 1.2f);
      const float r = static_cast<float>(px(m.which == motion::mark_key ? 4 : 5));
      if (m.has_look && used) {
        Gdiplus::Pen look_line(argb(colour, 220), 1.6f);
        g.DrawLine(&look_line, p, toward(p, m.yaw, px(16)));
      }
      if (m.which == motion::mark_target) {
        const Gdiplus::PointF diamond[4]{{p.X, p.Y - r - 2}, {p.X + r + 2, p.Y}, {p.X, p.Y + r + 2}, {p.X - r - 2, p.Y}};
        g.FillPolygon(&brush, diamond, 4);
        g.DrawPolygon(&rim, diamond, 4);
      } else if (m.which == motion::mark_key) {
        g.FillRectangle(&brush, p.X - r, p.Y - r, 2 * r, 2 * r);
        g.DrawRectangle(&rim, p.X - r, p.Y - r, 2 * r, 2 * r);
      } else {
        g.FillEllipse(&brush, p.X - r, p.Y - r, 2 * r, 2 * r);
        g.DrawEllipse(&rim, p.X - r, p.Y - r, 2 * r, 2 * r);
      }
      labels.push_back(
          {p.X + r + px(4), p.Y + px(9), used ? m.label : m.label + L"（未用）", colour, app.small, false, used ? 5 : 8, p.X, p.Y});
    }
    // The other cameras ticked, then the selected one with the way it looks.
    for (unsigned i = 0; i < Feeds; ++i) {
      if (i == app.selected || !((app.settings.mask >> i) & 1u))
        continue;
      const auto& m = app.settings.mounts[i];
      const auto p = at(m[0], m[2]);
      Gdiplus::Pen tick(argb(look::Faint, 255), 1.5f);
      g.DrawLine(&tick, p, toward(p, m[4], px(14)));
      Gdiplus::SolidBrush brush(argb(look::Faint, 255));
      const float r = static_cast<float>(px(4));
      g.FillEllipse(&brush, p.X - r, p.Y - r, 2 * r, 2 * r);
      labels.push_back({p.X + r + px(3), p.Y - px(8), L"鏡頭 " + std::to_wstring(i + 1), look::Faint, app.small, false, 6, p.X, p.Y});
    }
    {
      const auto& m = app.settings.mounts[app.selected];
      Gdiplus::Pen arrow(argb(look::AccentHot, 255), 2.2f);
      arrow.SetEndCap(Gdiplus::LineCapArrowAnchor);
      g.DrawLine(&arrow, here, toward(here, m[4], px(30)));
      Gdiplus::SolidBrush brush(argb(look::Accent, 255));
      Gdiplus::Pen rim(argb(look::White, 255), 1.5f);
      const float r = static_cast<float>(px(6));
      g.FillEllipse(&brush, here.X - r, here.Y - r, 2 * r, 2 * r);
      g.DrawEllipse(&rim, here.X - r, here.Y - r, 2 * r, 2 * r);
      labels.push_back({here.X + r + px(4), here.Y - px(9), L"鏡頭 " + std::to_wstring(app.selected + 1), look::AccentHot, app.bold, false, 3,
                        here.X, here.Y});
    }
    // The cast: where each stands, the way each faces, who is in the picture.
    if (scene.cast.ok)
      for (std::size_t i = 0; i < scene.cast.members.size(); ++i) {
        const auto& member = scene.cast.members[i];
        const bool in = overlay::in_picture(seen[i]);
        const COLORREF colour = seen[i] == overlay::seen_inside ? look::Ok : seen[i] == overlay::seen_partly ? look::Warn : Idle;
        const auto p = at(member.right, member.forward);
        const float r = std::max(static_cast<float>(px(4)), static_cast<float>(0.28 * view.scale));
        if (in) {
          Gdiplus::SolidBrush glow(argb(colour, 70));
          const float halo = r + px(5);
          g.FillEllipse(&glow, p.X - halo, p.Y - halo, 2 * halo, 2 * halo);
        }
        if (member.has_facing) {
          Gdiplus::Pen facing(argb(colour, 255), 2);
          facing.SetEndCap(Gdiplus::LineCapArrowAnchor);
          g.DrawLine(&facing, p, toward(p, member.facing, std::max<double>(px(18), 1.0 * view.scale)));
        }
        Gdiplus::SolidBrush brush(argb(colour, 255));
        Gdiplus::Pen rim(argb(look::Well, 255), 1.2f);
        g.FillEllipse(&brush, p.X - r, p.Y - r, 2 * r, 2 * r);
        g.DrawEllipse(&rim, p.X - r, p.Y - r, 2 * r, 2 * r);
        labels.push_back({p.X + r + px(4), p.Y + px(9), member.name, colour, in ? app.bold : app.small, false, in ? 1 : 2, p.X, p.Y});
      }
    // The scale: one step of the grid.
    {
      const float length = static_cast<float>(step * view.scale);
      const float x = static_cast<float>(area.left + px(16)), y = static_cast<float>(area.bottom - px(14));
      Gdiplus::Pen bar(argb(look::Muted, 255), 1.5f);
      g.DrawLine(&bar, x, y, x + length, y);
      g.DrawLine(&bar, x, y - px(4), x, y + px(1));
      g.DrawLine(&bar, x + length, y - px(4), x + length, y + px(1));
      labels.push_back({x + length + px(6), y - px(1), map_number(step, digits) + L" m", look::Muted, app.small, false});
    }
  }
  // The words on the map: placed (those with a rank off one another), then
  // each over a dark edge so that it reads on any line.
  SetBkMode(dc, TRANSPARENT);
  {
    std::vector<std::size_t> order(labels.size());
    for (std::size_t i = 0; i < order.size(); ++i)
      order[i] = i;
    std::stable_sort(order.begin(), order.end(), [&](std::size_t a, std::size_t b) { return labels[a].rank < labels[b].rank; });
    std::vector<RECT> taken;
    for (const auto i : order) {
      auto& l = labels[i];
      SelectObject(dc, l.font);
      GetTextExtentPoint32W(dc, l.text.c_str(), static_cast<int>(l.text.size()), &l.size);
      l.left = static_cast<int>(l.centre ? l.x - l.size.cx / 2.f : l.x);
      l.top = static_cast<int>(l.y - l.size.cy / 2.f);
      if (!l.rank)
        continue;
      const int step = l.size.cy + px(1);
      for (int n = 0; n <= 16; ++n) {
        const int dy = (n + 1) / 2 * step * (n % 2 ? 1 : -1);  // 0, +1, -1, +2, -2 ... lines
        const RECT box{l.left - 2, l.top + dy - 1, l.left + l.size.cx + 2, l.top + dy + l.size.cy + 1};
        RECT both{};
        bool clear = true;
        for (const auto& other : taken)
          if (IntersectRect(&both, &box, &other)) {
            clear = false;
            break;
          }
        if (clear || n == 16) {
          if (clear) {
            l.top += dy;
            l.moved = dy != 0;
          }
          taken.push_back(clear ? box : RECT{l.left - 2, l.top - 1, l.left + l.size.cx + 2, l.top + l.size.cy + 1});
          break;
        }
      }
    }
    // A word moved off its place: a thin line back to what it names.
    if (shapes_ready()) {
      Gdiplus::Graphics g(dc);
      g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
      g.SetClip(Gdiplus::Rect(area.left, area.top, area.right - area.left, area.bottom - area.top));
      for (const auto& l : labels)
        if (l.moved) {
          Gdiplus::Pen lead(Gdiplus::Color(150, GetRValue(l.color), GetGValue(l.color), GetBValue(l.color)), 1);
          g.DrawLine(&lead, l.ax, l.ay, static_cast<Gdiplus::REAL>(l.centre ? l.left + l.size.cx / 2 : l.left - px(2)),
                     static_cast<Gdiplus::REAL>(l.top + l.size.cy / 2));
        }
    }
  }
  IntersectClipRect(dc, area.left, area.top, area.right, area.bottom);
  for (const auto& l : labels) {
    SelectObject(dc, l.font);
    SetTextColor(dc, look::Well);
    for (const POINT d : {POINT{-1, 0}, POINT{1, 0}, POINT{0, -1}, POINT{0, 1}})
      TextOutW(dc, l.left + d.x, l.top + d.y, l.text.c_str(), static_cast<int>(l.text.size()));
    SetTextColor(dc, l.color);
    TextOutW(dc, l.left, l.top, l.text.c_str(), static_cast<int>(l.text.size()));
  }
  SelectClipRgn(dc, nullptr);
  // The lines under the map: the files, the selected camera and who it has, the path and the pointer.
  {
    const int top = area.bottom + px(6), line = px(20), left = px(14), right = client.right - px(14);
    const bool files_warn =
        (!scene.cast.ok && !scene.cast.missing) || (!scene.outline.ok && !scene.outline.missing) || !scene.axis_said.empty();
    std::wstring files = scene_cast_words() + L"　｜　" + scene_outline_words();
    if (!scene.axis_said.empty())
      files += L"　" + scene.axis_said;
    RECT r{left, top, right, top + line};
    text_in(dc, files.c_str(), r, app.small, files_warn ? look::Warn : look::Muted, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    r = {left, top + line, right, top + 2 * line};
    text_in(dc, map_camera_words(camera).c_str(), r, app.small, look::Text, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    r = {left, top + 2 * line, right, top + 3 * line};
    const bool anyone = std::any_of(seen.begin(), seen.end(), [](unsigned s) { return overlay::in_picture(s); });
    text_in(dc, map_seen_words(seen).c_str(), r, app.small, anyone ? look::Ok : look::Muted,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    std::wstring third;
    COLORREF third_color = look::Faint;
    if (!topdown.said.empty()) {
      third = topdown.said;
      third_color = topdown.said_warn ? look::Warn : look::Ok;
    } else {
      third = L"路徑：" + (!topdown.path.ok ? L"沒有預覽（" + topdown.path.why + L"）"
                           : topdown.path.choice == motion::path_choice_fixed
                               ? std::wstring(overlay::path_words(topdown.path.choice)) + L"（紫圈：" + overlay::fixed_words(topdown.path) +
                                     L"，鏡頭不動）"
                               : std::wstring(overlay::path_words(topdown.path.choice)) + L"（紫線）");
      if (topdown.cursor_in) {
        wchar_t text[96];
        std::swprintf(text, 96, L"　｜　游標：右 %.2f、前 %.2f m", topdown.cursor[0] + 0.0, topdown.cursor[1] + 0.0);
        third += text;
      }
      third += L"　｜　滾輪縮放、拖曳移動、雙擊框選";
    }
    for (auto& c : third)
      if (c == L'\n')
        c = L' ';
    r = {left, top + 3 * line, right, top + 4 * line};
    text_in(dc, third.c_str(), r, app.small, third_color, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
  }
  BitBlt(target, 0, 0, client.right, client.bottom, dc, 0, 0, SRCCOPY);
  SelectObject(dc, was_font);
  SelectObject(dc, was_bitmap);
  DeleteObject(bitmap);
  DeleteDC(dc);
}
// What the map and the previews draw has changed: both again.
void map_scene_shown() {
  for (unsigned index = 0; index < Feeds; ++index)
    InvalidateRect(app.feeds[index].cell, nullptr, FALSE);
  if (!topdown.window)
    return;
  Button_SetCheck(GetDlgItem(topdown.window, MxFigures), scene.figures ? BST_CHECKED : BST_UNCHECKED);
  InvalidateRect(topdown.window, nullptr, FALSE);
}
void map_say(const std::wstring& text, bool warn) {
  topdown.said = text;
  topdown.said_warn = warn;
  if (topdown.window)
    InvalidateRect(topdown.window, nullptr, FALSE);
}
// [framing]'s key written, unless a batch runs (the ini is then the batch's to read).
bool map_write(const wchar_t* key, const std::wstring& value) {
  if (motion_batch.active)
    return false;
  WritePrivateProfileStringW(L"framing", key, value.c_str(), ini_path().c_str());
  return true;
}
void map_choose(bool cast) {
  wchar_t file[MAX_PATH * 2]{};
  const std::wstring& now = cast ? scene.cast_path : scene.outline_path;
  const std::wstring folder = now.substr(0, now.find_last_of(L'\\'));
  OPENFILENAMEW open{};
  open.lStructSize = sizeof(open);
  open.hwndOwner = topdown.window;
  open.lpstrFilter = L"JSON（*.json）\0*.json\0所有檔案（*.*）\0*.*\0";
  open.lpstrFile = file;
  open.nMaxFile = static_cast<DWORD>(std::size(file));
  open.lpstrInitialDir = folder.c_str();
  open.lpstrTitle = cast ? L"選擇角色檔（cast.json）" : L"選擇飛機輪廓檔（aircraft_outline.json）";
  open.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_HIDEREADONLY;
  BOOL chosen = FALSE;
  {
    const ModalBox box;  // a batch's start.flag waits while it is open
    chosen = GetOpenFileNameW(&open);
  }
  if (!chosen)
    return;
  const std::wstring path = file;
  // Read first: a file that is not one is said, and the one in use stays.
  std::wstring why;
  bool read = false;
  if (cast) {
    const auto r = overlay::load_cast(path);
    read = r.ok;
    why = r.why;
  } else {
    const auto r = overlay::load_outline(path);
    read = r.ok;
    why = r.why;
  }
  if (!read) {
    note(L"framing map: %ls not taken: %ls", path.c_str(), why.c_str());
    map_say(L"沒有換：" + overlay::file_part(path) + L" 讀不了：" + why, true);
    return;
  }
  auto& chosen_path = cast ? scene.cast_chosen : scene.outline_chosen;
  const bool written = map_write(cast ? L"cast" : L"outline", path);
  chosen_path = written ? std::wstring() : path;
  scene_load(cast ? L"a cast chosen" : L"an outline chosen");
  topdown.fitted = false;
  map_say(std::wstring(cast ? L"角色檔改用 " : L"輪廓檔改用 ") + path +
              (written ? L"（已寫入 polaris-cam.ini [framing]）" : L"（批次執行中：沒有寫入 polaris-cam.ini，只用到視窗關閉）"),
          !written);
  map_scene_shown();
}
void map_command(int id, int code) {
  if (code != BN_CLICKED)
    return;
  if (id == MxFit) {
    map_read();
    map_fit();
    map_say(L"", false);
  } else if (id == MxCast || id == MxOutline) {
    map_choose(id == MxCast);
  } else if (id == MxReload) {
    scene_load(L"reloaded");
    map_read();
    map_say(L"已重新載入：" + scene_cast_words() + L"；" + scene_outline_words(),
            (!scene.cast.ok && !scene.cast.missing) || (!scene.outline.ok && !scene.outline.missing));
    map_scene_shown();
  } else if (id == MxFigures) {
    scene.figures = Button_GetCheck(GetDlgItem(topdown.window, MxFigures)) == BST_CHECKED;
    const bool written = map_write(L"figures", scene.figures ? L"1" : L"0");
    scene.figures_held = !written;
    map_say(std::wstring(scene.figures ? L"預覽畫面顯示角色人形框" : L"預覽畫面不顯示角色人形框") +
                (written ? L"。" : L"（批次執行中：沒有寫入 polaris-cam.ini）。") + L"人形框只畫在這個視窗的預覽上，不進錄影、不進輸出視窗。",
            false);
    map_scene_shown();
  }
}
// Redrawn when a camera, the selection, polaris-cam.ini (the marks) or the
// files have changed; looked at a few times a second while it is open.
void map_tick(std::uint64_t now) {
  if (!topdown.window || now - topdown.checked_ms < 150)
    return;
  topdown.checked_ms = now;
  FILETIME time{};
  WIN32_FILE_ATTRIBUTE_DATA ini{};
  if (GetFileAttributesExW(ini_path().c_str(), GetFileExInfoStandard, &ini))
    time = ini.ftLastWriteTime;
  const bool marks = CompareFileTime(&time, &topdown.ini_time) != 0;
  const bool cameras = topdown.mounts != app.settings.mounts || topdown.selected != app.selected;
  if (marks || cameras) {
    topdown.ini_time = time;
    map_read();
  }
  if (marks || cameras || topdown.generation != scene.generation) {
    topdown.generation = scene.generation;
    InvalidateRect(topdown.window, nullptr, FALSE);
  }
}
LRESULT CALLBACK map_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_COMMAND:
      map_command(LOWORD(wparam), HIWORD(wparam));
      return 0;
    case WM_NOTIFY: {
      const auto* header = reinterpret_cast<const NMHDR*>(lparam);
      wchar_t type[16]{};
      if (header->code == static_cast<UINT>(NM_CUSTOMDRAW) && GetClassNameW(header->hwndFrom, type, 16) &&
          std::wcscmp(type, L"Button") == 0)
        return draw_button(*reinterpret_cast<const NMCUSTOMDRAW*>(lparam));
      return 0;
    }
    case WM_ERASEBKGND:
      return 1;  // all of it in WM_PAINT, through a bitmap
    case WM_PAINT: {
      PAINTSTRUCT paint{};
      HDC dc = BeginPaint(window, &paint);
      if (topdown.window)
        map_paint(dc);
      EndPaint(window, &paint);
      return 0;
    }
    case WM_SIZE:
      InvalidateRect(window, nullptr, FALSE);
      return 0;
    case WM_GETMINMAXINFO: {
      RECT frame{0, 0, px(MapMinimumWidth), px(MapMinimumHeight)};
      AdjustWindowRectExForDpi(&frame, WS_OVERLAPPEDWINDOW, FALSE, 0, app.dpi);
      reinterpret_cast<MINMAXINFO*>(lparam)->ptMinTrackSize = {frame.right - frame.left, frame.bottom - frame.top};
      return 0;
    }
    case WM_MOUSEWHEEL: {
      POINT at{GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      ScreenToClient(window, &at);
      const RECT area = map_area();
      if (!PtInRect(&area, at))
        return 0;
      const double notches = GET_WHEEL_DELTA_WPARAM(wparam) / static_cast<double>(WHEEL_DELTA);
      topdown.view = overlay::zoom_at(topdown.view, area.right - area.left, area.bottom - area.top, at.x - area.left, at.y - area.top,
                                      std::pow(1.25, notches));
      topdown.fitted = true;
      InvalidateRect(window, nullptr, FALSE);
      return 0;
    }
    case WM_LBUTTONDOWN: {
      const POINT at{GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      const RECT area = map_area();
      SetFocus(window);
      if (!PtInRect(&area, at))
        return 0;
      topdown.dragging = true;
      topdown.drag_at = at;
      SetCapture(window);
      return 0;
    }
    case WM_MOUSEMOVE: {
      const POINT at{GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      const RECT area = map_area();
      if (topdown.dragging && GetCapture() == window) {
        topdown.view = overlay::panned(topdown.view, at.x - topdown.drag_at.x, at.y - topdown.drag_at.y);
        topdown.drag_at = at;
        topdown.fitted = true;
      }
      const bool in = PtInRect(&area, at) != FALSE;
      if (in && !topdown.cursor_in) {
        TRACKMOUSEEVENT track{sizeof(track), TME_LEAVE, window, 0};
        TrackMouseEvent(&track);
      }
      topdown.cursor_in = in;
      if (in)
        topdown.cursor =
            overlay::screen_to_map(topdown.view, area.right - area.left, area.bottom - area.top, at.x - area.left, at.y - area.top);
      InvalidateRect(window, nullptr, FALSE);
      return 0;
    }
    case WM_MOUSELEAVE:
      topdown.cursor_in = false;
      InvalidateRect(window, nullptr, FALSE);
      return 0;
    case WM_LBUTTONUP:
    case WM_CAPTURECHANGED:
      if (topdown.dragging && GetCapture() == window && message != WM_CAPTURECHANGED)
        ReleaseCapture();
      topdown.dragging = false;
      return 0;
    case WM_LBUTTONDBLCLK:
      map_read();
      map_fit();
      InvalidateRect(window, nullptr, FALSE);
      return 0;
    case WM_SETCURSOR:
      if (LOWORD(lparam) == HTCLIENT) {
        POINT at{};
        GetCursorPos(&at);
        ScreenToClient(window, &at);
        const RECT area = map_area();
        SetCursor(LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(PtInRect(&area, at) ? IDC_SIZEALL : IDC_ARROW)));
        return TRUE;
      }
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_ACTIVATE:
      // [motion] may have been changed by hand meanwhile.
      if (LOWORD(wparam) != WA_INACTIVE && topdown.window) {
        map_read();
        InvalidateRect(window, nullptr, FALSE);
      }
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_CLOSE:
      // Only the map: the main window, its cameras and the framing panel go on.
      DestroyWindow(window);
      return 0;
    case WM_DESTROY:
      if (topdown.window == window) {
        topdown.window = nullptr;
        topdown.dragging = false;
        topdown.cursor_in = false;
        topdown.said.clear();
        note(L"framing map: closed");
      }
      return 0;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
// 取景俯視圖… (the framing panel) and the system menu's 運動控制：打開取景俯視圖:
// the map, made at the right of the main window the first time (inside its
// monitor's work area), shown again after.
void map_open() {
  if (topdown.window) {
    ShowWindow(topdown.window, SW_SHOWNORMAL);
    SetForegroundWindow(topdown.window);
    return;
  }
  const DWORD style = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
  RECT frame{0, 0, px(MapWidth), px(MapHeight)};
  AdjustWindowRectExForDpi(&frame, style, FALSE, WS_EX_CONTROLPARENT, app.dpi);
  int width = frame.right - frame.left, height = frame.bottom - frame.top;
  RECT main{};
  GetWindowRect(app.main, &main);
  int x = main.right - width, y = main.top + px(32);
  MONITORINFO monitor{};
  monitor.cbSize = sizeof(monitor);
  if (GetMonitorInfoW(MonitorFromWindow(app.main, MONITOR_DEFAULTTONEAREST), &monitor)) {
    const RECT& work = monitor.rcWork;
    width = std::min<int>(width, work.right - work.left);
    height = std::min<int>(height, work.bottom - work.top);
    x = std::clamp<int>(x, work.left, std::max<int>(work.left, work.right - width));
    y = std::clamp<int>(y, work.top, std::max<int>(work.top, work.bottom - height));
  }
  HWND window = CreateWindowExW(WS_EX_CONTROLPARENT, MapClass, L"Polaris Cam 取景俯視圖", style, x, y, width, height, app.main, nullptr,
                                app.instance, nullptr);
  if (!window)
    return;
  topdown.window = window;
  topdown.fitted = false;
  topdown.said.clear();
  dark_frame(window);
  make_in(window, L"BUTTON", L"重置視角／自動框選", WS_TABSTOP, 12, 10, 150, 30, MxFit);
  make_in(window, L"BUTTON", L"選擇角色檔…", WS_TABSTOP, 168, 10, 110, 30, MxCast);
  make_in(window, L"BUTTON", L"選擇輪廓檔…", WS_TABSTOP, 284, 10, 110, 30, MxOutline);
  make_in(window, L"BUTTON", L"重新載入", WS_TABSTOP, 400, 10, 84, 30, MxReload);
  make_in(window, L"BUTTON", L"預覽畫面人形框", BS_AUTOCHECKBOX | WS_TABSTOP, 498, 10, 136, 30, MxFigures);
  Button_SetCheck(GetDlgItem(window, MxFigures), scene.figures ? BST_CHECKED : BST_UNCHECKED);
  map_read();
  topdown.generation = scene.generation;
  WIN32_FILE_ATTRIBUTE_DATA ini{};
  if (GetFileAttributesExW(ini_path().c_str(), GetFileExInfoStandard, &ini))
    topdown.ini_time = ini.ftLastWriteTime;
  ShowWindow(window, SW_SHOWNORMAL);
  note(L"framing map: opened (%ls; %ls)", scene_cast_words().c_str(), scene_outline_words().c_str());
}
// --- a batch's end, said without a message box (0.3.14f1) -----------------------------
// MotionBatchDone showed a batch's summary in a message box: the window's
// thread waited in it, and batch\start.flag with it (on 12/19 a 重錄 from MIRAI
// at 12:32:04 was recorded only once OK was pressed at 12:32:14, though the
// heartbeat said idle). The notice is a window of its own (BatchNotice): 確定,
// Enter, Esc or its close box close only it, and a run that begins
// (start.flag, --batch / --watch, the menu's batch or Watch) closes it.
constexpr wchar_t NoticeClass[] = L"PolarisCamBatchNotice";
void batch_notice_close(const wchar_t* why) {
  if (!batch_notice.window)
    return;
  note(L"motion batch: the last batch's end notice is closed (%ls)", why);
  DestroyWindow(batch_notice.window);  // WM_DESTROY forgets it
}
void batch_notice_show(const std::wstring& summary, bool warn) {
  batch_notice_close(L"another batch's end");
  // Its first line (運動控制批次結束。) as the title, the rest under it.
  const auto cut = summary.find(L'\n');
  const std::wstring head = summary.substr(0, cut);
  const std::wstring body = cut == std::wstring::npos ? std::wstring() : summary.substr(cut + 1);
  constexpr int TextLeft = 28, TextWidth = NoticeWidth - 2 * TextLeft, HeadTop = 28, HeadHeight = 24;
  constexpr int BodyTop = HeadTop + HeadHeight + 6, ButtonWidth = 112, ButtonHeight = 30;
  // The body's height at the card's width in the window's font, back at 96 DPI.
  int body_height = 0;
  if (!body.empty()) {
    if (HDC dc = GetDC(nullptr)) {
      const HGDIOBJ was = SelectObject(dc, app.font);
      RECT r{0, 0, px(TextWidth), 0};
      DrawTextW(dc, body.c_str(), -1, &r, DT_CALCRECT | DT_WORDBREAK | DT_EDITCONTROL | DT_NOPREFIX);
      SelectObject(dc, was);
      ReleaseDC(nullptr, dc);
      body_height = std::min(MulDiv(r.bottom - r.top, 96, static_cast<int>(app.dpi)) + 4, 420);
    }
  }
  const int card_bottom = (body.empty() ? HeadTop + HeadHeight : BodyTop + body_height) + 18;
  batch_notice.card = {12, 12, NoticeWidth - 12, card_bottom};
  const int button_top = card_bottom + 14, client_height = button_top + ButtonHeight + 16;
  const DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_CLIPCHILDREN;
  RECT frame{0, 0, px(NoticeWidth), px(client_height)};
  AdjustWindowRectExForDpi(&frame, style, FALSE, WS_EX_CONTROLPARENT, app.dpi);
  const int width = frame.right - frame.left, height = frame.bottom - frame.top;
  // Over the middle of the main window, inside its monitor's work area.
  RECT main{};
  GetWindowRect(app.main, &main);
  int x = (main.left + main.right - width) / 2, y = (main.top + main.bottom - height) / 2;
  MONITORINFO monitor{};
  monitor.cbSize = sizeof(monitor);
  if (GetMonitorInfoW(MonitorFromWindow(app.main, MONITOR_DEFAULTTONEAREST), &monitor)) {
    x = std::clamp<int>(x, monitor.rcWork.left, std::max<int>(monitor.rcWork.left, monitor.rcWork.right - width));
    y = std::clamp<int>(y, monitor.rcWork.top, std::max<int>(monitor.rcWork.top, monitor.rcWork.bottom - height));
  }
  HWND window = CreateWindowExW(WS_EX_CONTROLPARENT, NoticeClass, L"Polaris Cam 運動控制批次", style, x, y, width, height, app.main,
                                nullptr, app.instance, nullptr);
  if (!window) {
    note(L"motion batch: the end notice was not made (%lu); its summary:", GetLastError());
    note_lines(summary);
    return;
  }
  batch_notice.window = window;
  dark_frame(window);
  make_in(window, L"STATIC", head.c_str(), SS_NOPREFIX | SS_ENDELLIPSIS, TextLeft, HeadTop, TextWidth, HeadHeight, -1, app.bold,
          warn ? look::Warn : look::Ok);
  if (!body.empty())
    make_in(window, L"STATIC", body.c_str(), SS_NOPREFIX | SS_EDITCONTROL, TextLeft, BodyTop, TextWidth, body_height, -1, nullptr,
            look::Text);
  const wchar_t* hint = L"這個通知不會擋住批次：收到 start.flag 或開始新的批次時會自動關閉。";
  make_in(window, L"STATIC", hint, SS_NOPREFIX, 16, button_top, NoticeWidth - 16 - 16 - ButtonWidth - 16, 34, -1, app.small, look::Faint);
  make_in(window, L"BUTTON", L"確定", WS_TABSTOP | BS_DEFPUSHBUTTON, NoticeWidth - 16 - ButtonWidth, button_top, ButtonWidth,
          ButtonHeight, IDOK);
  ShowWindow(window, SW_SHOWNORMAL);  // activated, its 確定 has the keyboard (WM_ACTIVATE)
  MessageBeep(warn ? MB_ICONWARNING : MB_ICONINFORMATION);
  note(L"motion batch: its end is shown in a notice, not a message box (start.flag is taken meanwhile)");
}
LRESULT CALLBACK notice_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_COMMAND:
      // 確定, Enter (IsDialogMessageW: IDOK) or Esc (IDCANCEL): the notice only, never the main window.
      if (LOWORD(wparam) == IDOK || LOWORD(wparam) == IDCANCEL)
        DestroyWindow(window);
      return 0;
    case WM_NOTIFY: {
      const auto* header = reinterpret_cast<const NMHDR*>(lparam);
      wchar_t type[16]{};
      if (header->code == static_cast<UINT>(NM_CUSTOMDRAW) && GetClassNameW(header->hwndFrom, type, 16) &&
          std::wcscmp(type, L"Button") == 0)
        return draw_button(*reinterpret_cast<const NMCUSTOMDRAW*>(lparam));
      return 0;
    }
    case WM_ERASEBKGND: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      RECT client{};
      GetClientRect(window, &client);
      fill(dc, client, look::Panel);
      surface(dc, scaled(batch_notice.card), px(CardRadius), look::Card, look::Border);
      return 1;
    }
    case WM_CTLCOLORSTATIC: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      const auto child = reinterpret_cast<HWND>(lparam);
      const auto color = GetWindowLongPtrW(child, GWLP_USERDATA);
      SetTextColor(dc, color ? static_cast<COLORREF>(color - 1) : look::Muted);
      SetBkMode(dc, TRANSPARENT);
      return reinterpret_cast<LRESULT>(surface_of(child) == look::Card ? app.card_brush : app.panel_brush);
    }
    case WM_ACTIVATE: {
      const HWND ok = LOWORD(wparam) != WA_INACTIVE ? GetDlgItem(window, IDOK) : nullptr;
      if (!ok)
        return DefWindowProcW(window, message, wparam, lparam);
      SetFocus(ok);
      return 0;
    }
    case WM_CLOSE:
      DestroyWindow(window);  // the notice only
      return 0;
    case WM_DESTROY:
      if (batch_notice.window == window) {
        batch_notice.window = nullptr;
        note(L"motion batch: the end notice closed");
      }
      return 0;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
// The system menu's 運動控制測試: a take, or, while one runs, its end.
void motion_command() {
  if (motion_batch.active) {
    motion_message(
        L"批次佇列（或常駐 Watch）還在跑。要停的話，再點一次「運動控制：執行批次佇列（batch）」或「常駐等待批次佇列（Watch）」。");
    return;
  }
  if (motion_mark.stage || motion_mark.done)
    return;
  if (motion_take.active()) {
    if (main_box(L"運動控制測試正在錄影，要停下來嗎？（停下來就不會寫檔）", L"Polaris Cam 運動控制測試", MB_YESNO | MB_ICONQUESTION) ==
        IDYES) {
      motion_take.cancel();
      note(L"motion: take stopped by the user");
    }
    return;
  }
  // [motion] as a batch's job reads it too (motion_settings.hpp): the numbers,
  // the line from the mount, and the path with the marks it needs.
  motion::TakeSettings take;
  motion::TakeRead read;
  std::wstring why;
  const motion::ReadWords words{L"polaris-cam.ini 的 [motion] 有一項讀不懂：\n", L"\n" + ini_path()};
  const auto value = [](const wchar_t* key) { return motion_value(key); };
  if (!motion::read_take(value, app.settings.mounts.data(), Feeds, app.selected, words, take, read, why)) {
    motion_message(why);
    if (read.unknown_path)
      note(L"motion: not started: path=%ls is not known", read.path.c_str());
    return;
  }
  const auto* link = app.link.get();
  if (!link || !bridge_present(GetTickCount64())) {
    motion_message(L"還沒接上 MSFS：先開 MSFS、進到飛行畫面，等這個視窗顯示已連線再試。");
    return;
  }
  const unsigned feed = read.feed;
  const double confirm = read.confirm, seconds = take.seconds, slate = take.slate_yaw, slate_pitch = take.slate_pitch;
  const double slate_roll = take.slate_roll;
  take.simulator = simulator_settings(take.simulator_settings_path);
  take.camera_addons = camera_addons(take.simulator_settings_path);
  note(L"motion: camera add-ons: %ls", take.camera_addons.empty() ? L"none found" : take.camera_addons.c_str());
  take.process = link->status.pid;
  take.adapter = link->status.adapter;
  take.has_adapter = take.adapter.LowPart || take.adapter.HighPart;
  // A single take writes [motion]'s missing defaults, as for every key it reads,
  // so output_dir= can be found in the ini; motion_folder() itself only reads.
  motion_value(L"output_dir");
  take.folder = motion_folder();
  take.version = POLARIS_CAM_VERSION;
  note(L"motion: MSFS settings %ls: FrameGeneration %hs, AntiAliasing %hs, DLSSMode %hs, HDR10 %hs, Windowed %hs, Resolution %hs",
       take.simulator.found ? take.simulator_settings_path.c_str() : L"(not found)", take.simulator.frame_generation.c_str(),
       take.simulator.anti_aliasing.c_str(), take.simulator.dlss_mode.c_str(), take.simulator.hdr.c_str(), take.simulator.windowed.c_str(),
       take.simulator.resolution.c_str());
  if (!take.camera_addons.empty()) {
    motion_message(L"偵測到 " + take.camera_addons + L"，不能開始錄製。\n\n" + motion::ChasePlaneHelp);
    note(L"motion: not started: %ls (refused)", take.camera_addons.c_str());
    return;
  }
  if (motion::frame_generation_on(take.simulator)) {
    const auto value = widen(take.simulator.frame_generation.c_str(), take.simulator.frame_generation.size());
    motion_message(
        L"畫格生成（Frame Generation）還開著，不能開始錄製。\n\n"
        L"MSFS 的設定檔寫 FrameGeneration " +
        value +
        L"。\n請先到遊戲「設定 > 一般 > 圖形」關掉 NVIDIA DLSS Frame Generation／FSR Frame Generation，"
        L"存檔後再試。\n（DLSS 超解析度可以開；關掉畫格生成後設定檔會寫 NONE。）\n\n設定檔：\n" +
        take.simulator_settings_path);
    note(L"motion: not started: FrameGeneration %ls (refused)", value.c_str());
    return;
  }
  motion_take_words = motion::take_words(take, motion_key_count());
  note(L"motion: this take is %ls%ls", motion::take_tag(take).c_str(),
       motion::uses_marked_target(take) ? L", with the target marked earlier (target=mark)" : L"");
  if (confirm != 0 && !motion_checklist(take.simulator, take.simulator_settings_path, take.camera_addons, take, motion_take_words)) {
    note(L"motion: not started: the checklist was answered no");
    return;
  }
  if (!motion_link.get())
    motion_link.open();
  // Free NVENC / GPU encode sessions used by remote + 落地重播 for the take.
  remote_stream.set_encoding_held(true);
  note(L"motion: remote and replay encoding held for the take");
  if (!motion_take.start(motion_link.get(), take, why)) {
    remote_stream.set_encoding_held(false);
    motion_message(L"沒有開始：" + why);
    note(L"motion: not started: %ls", why.c_str());
    return;
  }
  if (take.kind == motion::path_curve) {
    note(L"motion: curve take through %u keys, curve=%hs, curve_look=%hs%ls%ls, %.2f s at %u fps", static_cast<unsigned>(take.keys_data.size()),
         motion::curve_kind_name(take.curve_kind), motion::curve_look_name(take.curve_look),
         take.curve_look == motion::curve_target ? L", target=" : L"",
         take.curve_look == motion::curve_target ? motion_value(L"target").c_str() : L"", seconds, take.fps);
    return;
  }
  if (take.kind == motion::path_orbit) {
    note(L"motion: orbit take from %ls around target=%ls, sweep %.1f deg, rise %.2f m, widen %.2f m, look %hs, zoom %.3f, %.2f s at %u fps",
         take.orbit_from_mark ? L"the marked start" : L"the camera's mount", motion_value(L"target").c_str(), take.orbit_sweep, take.orbit_rise,
         take.orbit_widen, motion::orbit_look_name(take.orbit_look), take.zoom, seconds, take.fps);
    return;
  }
  if (take.kind == motion::path_fixed) {
    note(L"motion: fixed take at the marked start (the simulator's own camera), %.2f s at %u fps, height %u, "
         L"slates %.1f/%.1f/%.1f deg, settle %u",
         seconds, take.fps, take.height, slate, slate_pitch, slate_roll, take.settle);
    return;
  }
  if (take.marks) {
    note(
        L"motion: take between the marked start and end (the simulator's own camera), %.2f s at %u fps, height %u, slates %.1f/%.1f/%.1f "
        L"deg, settle %u",
        seconds, take.fps, take.height, slate, slate_pitch, slate_roll, take.settle);
    return;
  }
  note(
      L"motion: take from camera %u's mount, %.2f s at %u fps, height %u, from %.2f,%.2f,%.2f pitch %.1f yaw %.1f fov %.1f deg to "
      L"%.2f,%.2f,%.2f "
      L"pitch %.1f yaw %.1f roll %.1f fov %.1f deg, slates %.1f and %.1f deg, settle %u",
      feed + 1, seconds, take.fps, take.height, take.from[0], take.from[1], take.from[2], take.from[3], take.from[4],
      take.from[6] * 180 / Pi, take.to[0], take.to[1], take.to[2], take.to[3], take.to[4], take.to[5], take.to[6] * 180 / Pi, slate,
      slate_pitch, take.settle);
}
// Each pass: the take's progress in the title, and its end.
void motion_tick(std::uint64_t now) {
  motion_mark_tick(now);
  batch_tick(now);
  batch_trigger_tick(now);
  keep_awake(motion_batch.active || motion_take.active());
  static std::wstring shown;
  const std::wstring progress = motion_mark.stage ? std::wstring(L"運動控制：讀 MSFS 的鏡頭")
                                 : motion_batch.active ? batch_title()
                                                       : motion_take.progress();
  const std::wstring title = progress.empty() ? std::wstring(AppTitle) : std::wstring(AppTitle) + L"  —  " + progress;
  if (title != shown) {
    shown = title;
    SetWindowTextW(app.main, title.c_str());
  }
  // Shown from a message of its own: a message box inside tick() would stop it.
  static bool posted = false;
  if (!motion_take.result_waiting())
    posted = false;
  else if (!posted)
    posted = PostMessageW(app.main, MotionResult, 0, 0) != FALSE;
}
void motion_report() {
  if (motion_batch.have_current) {
    batch_on_take_done();
    return;
  }
  std::wstring summary, folder;
  bool ok = false;
  if (!motion_take.take_result(summary, ok, folder))
    return;
  remote_stream.set_encoding_held(false);
  note(L"motion: remote and replay encoding restored");
  note(L"motion: take %ls", ok ? L"written" : L"failed");
  for (std::size_t start = 0; start < summary.size();) {
    const auto end = summary.find(L'\n', start);
    const auto line = summary.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
    if (!line.empty())
      note(L"motion: %ls", line.c_str());
    if (end == std::wstring::npos)
      break;
    start = end + 1;
  }
  // What this take was (path, look, target), then what became of it.
  if (!ok) {
    motion_message(L"運動控制測試沒有完成。\n" + motion_take_words + L"\n原因：" + summary);
    return;
  }
  const std::wstring shown = motion_take_words.empty() ? summary : motion_take_words + L"\n" + summary;
  if (main_box(shown, L"Polaris Cam 運動控制測試", MB_YESNO | MB_ICONINFORMATION) == IDYES)
    ShellExecuteW(app.main, L"open", folder.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
}

LRESULT CALLBACK main_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_COMMAND:
      if (HIWORD(wparam) == EN_SETFOCUS || HIWORD(wparam) == EN_KILLFOCUS)
        for (std::size_t i = 0; i < input_count; ++i)
          if (input_boxes[i].id == LOWORD(wparam)) {
            RECT box = scaled(input_boxes[i].box);
            InvalidateRect(window, &box, TRUE);
          }
      on_command(LOWORD(wparam), HIWORD(wparam));
      return 0;
    case WM_NOTIFY: {
      const auto* header = reinterpret_cast<const NMHDR*>(lparam);
      wchar_t type[16]{};
      if (header->code == static_cast<UINT>(NM_CUSTOMDRAW) && GetClassNameW(header->hwndFrom, type, 16) && std::wcscmp(type, L"Button") == 0)
        return draw_button(*reinterpret_cast<const NMCUSTOMDRAW*>(lparam));
      return 0;
    }
    case WM_TIMER:
      tick();
      return 0;
    case WM_SIZE:
      if (app.main)
        layout();
      return 0;
    case WM_GETMINMAXINFO: {
      auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
      // The panel down to its help line (PanelHintTop), one line of it, and the
      // frame; never taller than the monitor's work area (a 1080p one at 125 %
      // then shows the cards whole and the help line in part).
      LONG height = px(PanelHintTop + 20 + Margin) + GetSystemMetricsForDpi(SM_CYCAPTION, app.dpi) +
                    2 * GetSystemMetricsForDpi(SM_CYSIZEFRAME, app.dpi) + 2 * GetSystemMetricsForDpi(SM_CXPADDEDBORDER, app.dpi);
      MONITORINFO monitor{};
      monitor.cbSize = sizeof(monitor);
      if (GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor) && monitor.rcWork.bottom > monitor.rcWork.top)
        height = std::min(height, monitor.rcWork.bottom - monitor.rcWork.top);
      info->ptMinTrackSize = {px(940), height};
      return 0;
    }
    case WM_DPICHANGED: {
      // Fonts and positions were made for the first monitor's scale; the
      // suggested rectangle keeps the window the same physical size.
      const auto* suggested = reinterpret_cast<const RECT*>(lparam);
      SetWindowPos(window, nullptr, suggested->left, suggested->top, suggested->right - suggested->left, suggested->bottom - suggested->top,
                   SWP_NOZORDER | SWP_NOACTIVATE);
      return 0;
    }
    case WM_ERASEBKGND:
      paint_panel(reinterpret_cast<HDC>(wparam));
      return 1;
    case WM_PAINT: {
      PAINTSTRUCT paint{};
      HDC dc = BeginPaint(window, &paint);
      paint_main(dc);
      EndPaint(window, &paint);
      return 0;
    }
    case WM_CTLCOLORSTATIC: {
      // Its own colour (make), or the labels' muted one, on the surface it sits on.
      HDC dc = reinterpret_cast<HDC>(wparam);
      const auto child = reinterpret_cast<HWND>(lparam);
      const auto color = GetWindowLongPtrW(child, GWLP_USERDATA);
      SetTextColor(dc, color ? static_cast<COLORREF>(color - 1) : look::Muted);
      SetBkMode(dc, TRANSPARENT);
      return reinterpret_cast<LRESULT>(surface_of(child) == look::Card ? app.card_brush : app.panel_brush);
    }
    case WM_CTLCOLOREDIT: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      SetTextColor(dc, look::Text);
      SetBkColor(dc, look::Input);
      return reinterpret_cast<LRESULT>(app.input_brush);
    }
    case WM_CTLCOLORLISTBOX: {
      HDC dc = reinterpret_cast<HDC>(wparam);
      SetTextColor(dc, look::Text);
      SetBkColor(dc, look::Raised);
      return reinterpret_cast<LRESULT>(app.list_brush);
    }
    case WM_LBUTTONDOWN: {
      // In a text field's box, around its edit: the edit.
      const POINT at{GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam)};
      for (std::size_t i = 0; i < input_count; ++i) {
        const RECT box = scaled(input_boxes[i].box);
        if (PtInRect(&box, at)) {
          SetFocus(control(input_boxes[i].id));
          return 0;
        }
      }
      SetFocus(window);
      return 0;
    }
    case WM_SYSCOMMAND:
      if ((wparam & 0xFFF0) == IdMotionTake) {
        motion_command();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionStart || (wparam & 0xFFF0) == IdMotionEnd) {
        motion_mark_command((wparam & 0xFFF0) == IdMotionStart ? 1 : 2);
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionMount) {
        motion_mount_command();
        framing_marks_refresh();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionTarget) {
        motion_mark_command(3);
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionOrbitFrame || (wparam & 0xFFF0) == IdMotionOrbitCenter || (wparam & 0xFFF0) == IdMotionOrbitFixed) {
        motion_orbit_look_command(static_cast<UINT>(wparam & 0xFFF0));
        framing_marks_refresh();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionKey) {
        motion_mark_command(4);
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionKeysClear) {
        motion_keys_clear_command();
        framing_marks_refresh();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionCurveKeys || (wparam & 0xFFF0) == IdMotionCurveTarget || (wparam & 0xFFF0) == IdMotionCurveTangent) {
        motion_curve_look_command(static_cast<UINT>(wparam & 0xFFF0));
        framing_marks_refresh();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionBatch) {
        motion_batch_command();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionWatch) {
        motion_watch_command();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionFraming) {
        framing_open();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionMap) {
        map_open();
        return 0;
      }
      if ((wparam & 0xFFF0) == IdMotionFixed) {
        motion_mark_command(1, true);
        return 0;
      }
      if (std::find(MotionPathIds.begin(), MotionPathIds.end(), static_cast<UINT>(wparam & 0xFFF0)) != MotionPathIds.end()) {
        motion_path_command(static_cast<UINT>(wparam & 0xFFF0));
        framing_marks_refresh();
        return 0;
      }
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_INITMENUPOPUP:
      if (reinterpret_cast<HMENU>(wparam) == motion_path_menu)
        motion_path_refresh();
      else if (reinterpret_cast<HMENU>(wparam) == motion_orbit_look_menu)
        motion_orbit_look_refresh();
      else if (reinterpret_cast<HMENU>(wparam) == motion_curve_look_menu)
        motion_curve_look_refresh();
      else if (HIWORD(lparam))  // the window menu: Watch is checked while it runs
        CheckMenuItem(
            GetSystemMenu(window, FALSE), IdMotionWatch,
            MF_BYCOMMAND | (motion_batch.active && motion_batch.watch_mode && !motion_batch.summary_posted ? MF_CHECKED : MF_UNCHECKED));
      return DefWindowProcW(window, message, wparam, lparam);
    case WM_COPYDATA: {
      // A second polaris-cam.exe started with --batch or --watch: it hands the
      // run to this window and exits. Only the two words are taken; no data is read.
      const auto* data = reinterpret_cast<const COPYDATASTRUCT*>(lparam);
      const auto launch = data ? motion::batch::launch_of_copy_data(data->dwData) : motion::batch::Launch::none;
      if (launch == motion::batch::Launch::none)
        return FALSE;
      batch_request(launch, launch == motion::batch::Launch::watch ? L"--watch (a second start)" : L"--batch (a second start)");
      return TRUE;
    }
    case MotionResult:
      motion_report();
      return 0;
    case MotionMarked:
      motion_mark_report();
      framing_marks_refresh();  // the framing panel lists what was just marked
      return 0;
    case MotionBatchDone:
      // Only a batch someone started from the menu (an unattended one has none).
      // In a notice, not a message box (0.3.14f1): start.flag is taken while it is open.
      if (!motion_batch.summary.empty()) {
        const std::wstring summary = motion_batch.summary;
        const unsigned failed = motion_batch.fail_n;
        motion_batch.summary.clear();
        batch_notice_show(summary, failed != 0);
      }
      return 0;
    case WM_CLOSE:
      // A batch's job that is recording ends with a result in batch\done before the window goes.
      batch_close();
      DestroyWindow(window);
      return 0;
    case WM_ENDSESSION:
      // Windows is signing out or shutting down: the window will not get WM_CLOSE.
      if (wparam) {
        batch_close();
        keep_awake(false);
      }
      return 0;
    case WM_WTSSESSION_CHANGE:
      session_changed(wparam);
      return 0;
    case WM_DESTROY:
      // Nothing of the batch's is left held: the display may sleep, the
      // session is not watched, and the heartbeat says idle.
      keep_awake(false);
      session_watch_stop(window);
      // Only a window that has written the heartbeat in this run says idle
      // again (or halted, after a halt): one that ran no batch leaves another
      // run's (and its failure_kind) as it is. Not dialog: the window is going,
      // whatever box of its own is still open.
      if (!motion_batch.active && motion_batch.beat_at)
        batch_beat(batch_run_state());
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(window, message, wparam, lparam);
  }
}
// Keys adjust the selected camera while a preview (or nothing in the window)
// has the keyboard; fields, lists and tick boxes keep their own keys.
bool adjusting(HWND focus) {
  if (!focus)
    return false;
  if (focus == app.main)
    return true;
  for (const auto& feed : app.feeds)
    if (focus == feed.cell)
      return true;
  return false;
}

// --check: used by the build's self-test. Opens every announced camera with
// Direct3D 11, reads the newest picture back and writes a few of its pixels
// to a text file. No window. Exit code 0 when every announced camera opened.
int check(const wchar_t* out_path) {
  if (!app.link.open())
    return 10;
  const auto* link = app.link.get();
  const auto started = GetTickCount64();
  while (!bridge_present(GetTickCount64()) || link->status.state != link_live) {
    if (GetTickCount64() - started > 15000)
      return 11;
    Sleep(50);
  }
  if (!open_gpu(link->status.adapter))
    return 12;
  FILE* out = _wfopen(out_path, L"w");
  if (!out)
    return 13;
  int result = 0;
  for (unsigned index = 0; index < Feeds; ++index) {
    if (!((link->status.feed_mask >> index) & 1u))
      continue;
    Feed feed;
    const auto generation = static_cast<std::uint32_t>(load(link->status.feeds[index].generation));
    const auto published = static_cast<std::uint64_t>(load(link->status.feeds[index].published));
    const auto slot = published_slot(published);
    if (!generation || !published_frames(published) || slot >= Slots || !open_textures(feed, index, link->status.pid, generation)) {
      std::fprintf(out, "camera %u: not opened (generation %u, pictures %llu)\n", index + 1, generation,
                   static_cast<unsigned long long>(published_frames(published)));
      result = 14;
      continue;
    }
    D3D11_TEXTURE2D_DESC desc{};
    feed.textures[slot]->GetDesc(&desc);
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.MiscFlags = 0;
    ID3D11Texture2D* staging = nullptr;
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(app.device->CreateTexture2D(&desc, nullptr, &staging))) {
      result = 15;
      close_textures(feed);
      continue;
    }
    app.context->CopyResource(staging, feed.textures[slot]);
    if (FAILED(app.context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped))) {
      result = 16;
    } else {
      const auto pixel = [&](UINT x, UINT y) {
        const auto* p = static_cast<const unsigned char*>(mapped.pData) + std::size_t{y} * mapped.RowPitch + std::size_t{x} * 4;
        return (static_cast<unsigned>(p[2]) << 16) | (static_cast<unsigned>(p[1]) << 8) | p[0];  // 0xRRGGBB
      };
      std::fprintf(out, "camera %u: %ux%u top %06x middle %06x bottom %06x\n", index + 1, desc.Width, desc.Height, pixel(desc.Width / 2, 0),
                   pixel(desc.Width / 2, desc.Height / 2), pixel(desc.Width / 2, desc.Height - 1));
      app.context->Unmap(staging, 0);
    }
    staging->Release();
    close_textures(feed);
  }
  std::fclose(out);
  close_gpu();
  return result;
}
// A second start with --batch or --watch while the window runs: the window is
// told by WM_COPYDATA and starts it when idle; it is not restored or brought
// to the front. 0: told; 2: no window found (the first may still be making
// it: looked for up to 10 s); 3: no answer; 4: not taken.
int send_launch(motion::batch::Launch launch) {
  HWND existing = nullptr;
  for (unsigned i = 0; i < 100 && !(existing = FindWindowW(MainClass, nullptr)); ++i)
    Sleep(100);
  if (!existing)
    return 2;
  COPYDATASTRUCT data{};
  data.dwData = motion::batch::copy_data_of(launch);
  DWORD_PTR answer = 0;
  if (!SendMessageTimeoutW(existing, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&data), SMTO_ABORTIFHUNG | SMTO_BLOCK, 10000, &answer))
    return 3;
  return answer ? 0 : 4;
}
}  // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int show) {
  app.instance = instance;
  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv && argc >= 3 && std::wcscmp(argv[1], L"--check") == 0)
    return check(argv[2]);
  // --batch: the queue as it is and as it grows, unattended, until it is empty.
  // --watch: the same, and an empty queue is standby (stop.flag or the menu ends it).
  const auto launch = motion::batch::launch_of_args(argc, argv);
  HANDLE single = CreateMutexW(nullptr, FALSE, L"Local\\PolarisCam.Window");
  if (single && GetLastError() == ERROR_ALREADY_EXISTS) {
    if (launch != motion::batch::Launch::none)
      return send_launch(launch);  // nothing is brought to the front
    if (HWND existing = FindWindowW(MainClass, nullptr)) {
      ShowWindow(existing, SW_RESTORE);
      SetForegroundWindow(existing);
    }
    return 0;
  }
  INITCOMMONCONTROLSEX controls{sizeof(controls), ICC_STANDARD_CLASSES};
  InitCommonControlsEx(&controls);
  {
    auto path = ini_path();
    path.replace(path.size() - 3, 3, L"log");
    // Past 1 MB, put aside before it is opened; otherwise this run is added.
    WIN32_FILE_ATTRIBUTE_DATA existing{};
    if (GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &existing) &&
        ((static_cast<std::uint64_t>(existing.nFileSizeHigh) << 32) | existing.nFileSizeLow) > 1024 * 1024) {
      auto previous = path;
      previous.replace(previous.size() - 4, 4, L".previous.log");
      MoveFileExW(path.c_str(), previous.c_str(), MOVEFILE_REPLACE_EXISTING);
    }
    log_file = _wfopen(path.c_str(), L"a, ccs=UTF-8");
    if (log_file) {
      SYSTEMTIME time{};
      GetLocalTime(&time);
      std::fwprintf(log_file, L"==== %04u-%02u-%02u %02u:%02u:%02u ====\n", time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute,
                    time.wSecond);
    }
  }
  note(L"Polaris Cam " POLARIS_CAM_VERSION_WIDE L" (Taxi Cam " TAXI_CAM_VERSION_WIDE L")");
  note(app.link.open() ? L"link: open" : L"link: unavailable");
  note(motion_link.open() ? L"motion link: open" : L"motion link: unavailable");
  app.frame_event = CreateEventW(nullptr, FALSE, FALSE, FrameEventName);
  load_settings();
  scene_load(L"start");  // the cast and the outline: read only (motion_overlay.hpp)

  WNDCLASSEXW type{};
  type.cbSize = sizeof(type);
  type.hInstance = instance;
  type.hCursor = LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_ARROW));
  type.hIcon = LoadIconW(nullptr, reinterpret_cast<LPCWSTR>(IDI_APPLICATION));
  type.hbrBackground = nullptr;
  type.lpfnWndProc = main_proc;
  type.lpszClassName = MainClass;
  RegisterClassExW(&type);
  type.lpfnWndProc = cell_proc;
  type.lpszClassName = CellClass;
  type.style = CS_DBLCLKS;
  RegisterClassExW(&type);
  type.style = 0;
  type.lpfnWndProc = output_proc;
  type.lpszClassName = OutputClass;
  type.hCursor = LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_SIZEALL));
  RegisterClassExW(&type);
  type.lpfnWndProc = framing_proc;
  type.lpszClassName = FramingClass;
  type.hCursor = LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_ARROW));
  RegisterClassExW(&type);
  type.lpfnWndProc = notice_proc;
  type.lpszClassName = NoticeClass;
  RegisterClassExW(&type);
  type.lpfnWndProc = map_proc;
  type.lpszClassName = MapClass;
  type.style = CS_DBLCLKS;
  RegisterClassExW(&type);
  type.style = 0;

  app.main = CreateWindowExW(0, MainClass, AppTitle, WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, 1240, 820, nullptr,
                             nullptr, instance, nullptr);
  if (!app.main)
    return 1;
  session_watch_start(app.main);
  dark_frame(app.main);
  if (HMENU menu = GetSystemMenu(app.main, FALSE)) {
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, IdMotionFraming, L"運動控制：打開取景微調面板");
    AppendMenuW(menu, MF_STRING, IdMotionMap, L"運動控制：打開取景俯視圖（角色、鏡頭視角、路徑）");
    AppendMenuW(menu, MF_STRING, IdMotionStart, L"運動控制：記下起點（MSFS 現在的畫面）");
    AppendMenuW(menu, MF_STRING, IdMotionEnd, L"運動控制：記下終點（MSFS 現在的畫面）");
    AppendMenuW(menu, MF_STRING, IdMotionTake, L"運動控制測試（錄一段運鏡）");
    AppendMenuW(menu, MF_STRING, IdMotionMount, L"運動控制：改回從 Cam 鏡頭出發");
    AppendMenuW(menu, MF_STRING, IdMotionFixed, L"運動控制：記下定點（MSFS 現在的畫面，定點錄影）");
    if ((motion_path_menu = CreatePopupMenu()) != nullptr) {
      AppendMenuW(motion_path_menu, MF_STRING, IdMotionPathMount, L"直線：從 Cam 鏡頭出發（mount）");
      AppendMenuW(motion_path_menu, MF_STRING, IdMotionPathMarks, L"直線：起點→終點（marks）");
      AppendMenuW(motion_path_menu, MF_STRING, IdMotionPathOrbit, L"繞圈（orbit）");
      AppendMenuW(motion_path_menu, MF_STRING, IdMotionPathCurve, L"曲線（curve）");
      AppendMenuW(motion_path_menu, MF_STRING, IdMotionPathFixed, L"定點：停在起點不動（fixed）");
      if (!AppendMenuW(menu, MF_POPUP, reinterpret_cast<UINT_PTR>(motion_path_menu), L"運動控制：路徑")) {
        DestroyMenu(motion_path_menu);
        motion_path_menu = nullptr;
      }
    }
    AppendMenuW(menu, MF_STRING, IdMotionTarget, L"運動控制：記下目標點（繞圈中心＝MSFS 現在鏡頭的位置）");
    if ((motion_orbit_look_menu = CreatePopupMenu()) != nullptr) {
      AppendMenuW(motion_orbit_look_menu, MF_STRING, IdMotionOrbitFrame, L"保持起點構圖（frame）");
      AppendMenuW(motion_orbit_look_menu, MF_STRING, IdMotionOrbitCenter, L"目標放正中央（center）");
      AppendMenuW(motion_orbit_look_menu, MF_STRING, IdMotionOrbitFixed, L"姿態不轉，只平移（fixed）");
      if (!AppendMenuW(menu, MF_POPUP, reinterpret_cast<UINT_PTR>(motion_orbit_look_menu), L"運動控制：繞圈的盯住方式")) {
        DestroyMenu(motion_orbit_look_menu);
        motion_orbit_look_menu = nullptr;
      }
    }
    AppendMenuW(menu, MF_STRING, IdMotionKey, L"運動控制：加一個曲線關鍵點（MSFS 現在的畫面）");
    AppendMenuW(menu, MF_STRING, IdMotionKeysClear, L"運動控制：清除曲線關鍵點");
    if ((motion_curve_look_menu = CreatePopupMenu()) != nullptr) {
      AppendMenuW(motion_curve_look_menu, MF_STRING, IdMotionCurveKeys, L"照關鍵點（keys）");
      AppendMenuW(motion_curve_look_menu, MF_STRING, IdMotionCurveTarget, L"盯住目標點（target）");
      AppendMenuW(motion_curve_look_menu, MF_STRING, IdMotionCurveTangent, L"沿行進方向（tangent）");
      if (!AppendMenuW(menu, MF_POPUP, reinterpret_cast<UINT_PTR>(motion_curve_look_menu), L"運動控制：曲線的鏡頭方向")) {
        DestroyMenu(motion_curve_look_menu);
        motion_curve_look_menu = nullptr;
      }
    }
    AppendMenuW(menu, MF_STRING, IdMotionBatch, L"運動控制：執行批次佇列（batch）");
    AppendMenuW(menu, MF_STRING, IdMotionWatch, L"運動控制：常駐等待批次佇列（Watch）");
  }
  app.panel_brush = CreateSolidBrush(look::Panel);
  app.card_brush = CreateSolidBrush(look::Card);
  app.input_brush = CreateSolidBrush(look::Input);
  app.list_brush = CreateSolidBrush(look::Raised);
  app.dpi = GetDpiForWindow(app.main);
  if (!app.dpi)
    app.dpi = 96;
  // A window test's (0.3.15): POLARIS_CAM_DPI (96 to 288) lays the windows out and
  // makes their fonts as at that scale on any screen, e.g. 120 for 125% on a 100% one.
  if (wchar_t forced[8]{}; GetEnvironmentVariableW(L"POLARIS_CAM_DPI", forced, 8) > 0 && _wtoi(forced) >= 96 && _wtoi(forced) <= 288)
    app.dpi = static_cast<UINT>(_wtoi(forced));
  NONCLIENTMETRICSW metrics{};
  metrics.cbSize = sizeof(metrics);
  LOGFONTW face{};
  if (SystemParametersInfoForDpi(SPI_GETNONCLIENTMETRICS, sizeof(metrics), &metrics, 0, app.dpi))
    face = metrics.lfMessageFont;
  else
    std::wcscpy(face.lfFaceName, L"Segoe UI");
  if (!face.lfHeight)
    face.lfHeight = -px(12);
  face.lfQuality = CLEARTYPE_QUALITY;
  app.font = CreateFontIndirectW(&face);
  {
    LOGFONTW small = face;
    small.lfHeight = small.lfHeight * 11 / 12;
    app.small = CreateFontIndirectW(&small);
  }
  face.lfWeight = FW_SEMIBOLD;
  app.bold = CreateFontIndirectW(&face);
  face.lfHeight = face.lfHeight * 5 / 3;
  face.lfWeight = FW_BOLD;
  app.title = CreateFontIndirectW(&face);
  create_controls();
  for (unsigned index = 0; index < Feeds; ++index)
    app.feeds[index].cell = CreateWindowExW(0, CellClass, L"", WS_CHILD | WS_VISIBLE, 0, 0, 16, 9, app.main, nullptr, instance,
                                            reinterpret_cast<void*>(static_cast<UINT_PTR>(index)));
  SetWindowPos(app.main, nullptr, 0, 0, px(1240), px(820), SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
  fill_controls();
  layout();
  write_link();
  update_status(GetTickCount64());
  start_replay();
  remote_cams();
  remote_stream.configure(app.settings.remote, app.settings.remote_url);
  update_remote(GetTickCount64());
  for (unsigned index = 0; index < Feeds; ++index)
    sync_output(index);
  SetTimer(app.main, 1, USER_TIMER_MINIMUM, nullptr);
  if (launch != motion::batch::Launch::none)
    batch_request(launch, launch == motion::batch::Launch::watch ? L"--watch" : L"--batch");
  // Started for a batch: shown, but the window in front (MSFS) keeps the keyboard.
  const bool plain = show == SW_SHOWNORMAL || show == SW_SHOW || show == SW_SHOWDEFAULT;
  ShowWindow(app.main, launch != motion::batch::Launch::none && plain ? SW_SHOWNOACTIVATE : show);
  UpdateWindow(app.main);

  for (;;) {
    MsgWaitForMultipleObjects(app.frame_event ? 1 : 0, &app.frame_event, FALSE, 15, QS_ALLINPUT);
    MSG message{};
    bool quit = false;
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
      if (message.message == WM_QUIT) {
        quit = true;
        break;
      }
      // Held keys are read in tick(); here they are only kept from the dialog keys.
      if ((message.message == WM_KEYDOWN || message.message == WM_CHAR) && adjusting(GetFocus()) && message.wParam != VK_TAB)
        continue;
      // The framing panel's keys (Tab, Enter in a field) are its own.
      if (framing.window && IsDialogMessageW(framing.window, &message))
        continue;
      // The batch's end notice: Enter and Esc close it (and only it).
      if (batch_notice.window && IsDialogMessageW(batch_notice.window, &message))
        continue;
      // The top-down map's buttons (Tab between them).
      if (topdown.window && IsDialogMessageW(topdown.window, &message))
        continue;
      if (IsDialogMessageW(app.main, &message))
        continue;
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    if (quit)
      break;
    tick();
  }
  // Off before leaving: the bridge would otherwise wait out the heartbeat.
  app.settings.enabled = false;
  write_link();
  save_mounts();
  // The replay's door first (a clip being made reads the buffer), then its
  // encoders, then the back office's.
  replay_server.stop();
  remote_stream.set_replay(nullptr, 0);
  remote_stream.stop();
  for (auto& feed : app.feeds)
    close_output(feed);
  close_gpu();
  return 0;
}
