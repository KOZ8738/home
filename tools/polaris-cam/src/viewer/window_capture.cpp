// Polaris Cam: the pictures a window shows, one by one (window_capture.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include "window_capture.hpp"
#include <dwmapi.h>
#ifndef DWMWA_CLOAKED
#define DWMWA_CLOAKED 14
#endif
#include <dxgi1_2.h>
#include <inspectable.h>
#include <roapi.h>
#include <winstring.h>
#include <algorithm>
// mingw-w64's windows.foundation.h declares IReference<boolean> after
// IReference<BYTE>, the same type to C++; nothing here uses either, so the
// second is left out.
#define ____FIReference_1_boolean_INTERFACE_DEFINED__
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

namespace polaris_cam::motion {
namespace {
namespace capture = ABI::Windows::Graphics::Capture;
namespace direct3d = ABI::Windows::Graphics::DirectX::Direct3D11;
using Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;

template <typename T>
void drop(T*& object) noexcept {
  if (object)
    object->Release();
  object = nullptr;
}
std::wstring failed(const wchar_t* what, HRESULT hr) {
  wchar_t text[160];
  std::swprintf(text, 160, L"%ls（0x%08lX）", what, static_cast<unsigned long>(hr));
  return text;
}
// Windows 11 24H2's (not in mingw-w64's header yet), as the Windows SDK
// 10.0.26100 declares it: how long Windows waits at least between two
// pictures of a session. Left alone it hands over about sixty a second and
// drops what a window presents sooner than that after the last one.
// {67c0ea62-1f85-5061-925a-239be0ac09cb}
constexpr GUID IID_GraphicsCaptureSession5{0x67c0ea62, 0x1f85, 0x5061, {0x92, 0x5a, 0x23, 0x9b, 0xe0, 0xac, 0x09, 0xcb}};
struct IGraphicsCaptureSession5 : IInspectable {
  virtual HRESULT STDMETHODCALLTYPE get_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan* value) = 0;
  virtual HRESULT STDMETHODCALLTYPE put_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan value) = 0;
};

template <typename T>
HRESULT factory(const wchar_t* name, T** out) noexcept {
  HSTRING_HEADER header;
  HSTRING text = nullptr;
  HRESULT hr = WindowsCreateStringReference(name, static_cast<UINT32>(std::wcslen(name)), &header, &text);
  if (SUCCEEDED(hr))
    hr = RoGetActivationFactory(text, __uuidof(T), reinterpret_cast<void**>(out));
  return hr;
}
}  // namespace

struct WindowCapture::Impl {
  HWND window = nullptr;
  ID3D11Device* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  direct3d::IDirect3DDevice* winrt_device = nullptr;
  capture::IGraphicsCaptureItem* item = nullptr;
  capture::IDirect3D11CaptureFramePool* pool = nullptr;
  capture::IGraphicsCaptureSession* session = nullptr;
  capture::IDirect3D11CaptureFrame* frame = nullptr;
  ID3D11Texture2D* texture = nullptr;
  ABI::Windows::Graphics::SizeInt32 size{};
  bool border_removed = false, cursor_removed = false, every_picture = false;
  std::uint64_t pictures = 0;

  void release_frame() noexcept {
    drop(texture);
    if (frame) {
      ABI::Windows::Foundation::IClosable* closable = nullptr;
      if (SUCCEEDED(frame->QueryInterface(__uuidof(ABI::Windows::Foundation::IClosable), reinterpret_cast<void**>(&closable)))) {
        closable->Close();
        closable->Release();
      }
    }
    drop(frame);
  }
  void close() noexcept {
    release_frame();
    for (IUnknown* object : {static_cast<IUnknown*>(session), static_cast<IUnknown*>(pool)}) {
      ABI::Windows::Foundation::IClosable* closable = nullptr;
      if (object && SUCCEEDED(object->QueryInterface(__uuidof(ABI::Windows::Foundation::IClosable), reinterpret_cast<void**>(&closable)))) {
        closable->Close();
        closable->Release();
      }
    }
    drop(session);
    drop(pool);
    drop(item);
    drop(winrt_device);
    drop(context);
    drop(device);
    window = nullptr;
  }
};

WindowCapture::WindowCapture() : impl_(std::make_unique<Impl>()) {}
WindowCapture::~WindowCapture() {
  impl_->close();
}
bool WindowCapture::is_open() const noexcept {
  return impl_->session != nullptr;
}
ID3D11Device* WindowCapture::device() const noexcept {
  return impl_->device;
}
ID3D11DeviceContext* WindowCapture::context() const noexcept {
  return impl_->context;
}
bool WindowCapture::border_removed() const noexcept {
  return impl_->border_removed;
}
bool WindowCapture::cursor_removed() const noexcept {
  return impl_->cursor_removed;
}
bool WindowCapture::every_picture() const noexcept {
  return impl_->every_picture;
}
std::uint64_t WindowCapture::pictures() const noexcept {
  return impl_->pictures;
}
void WindowCapture::close() noexcept {
  impl_->close();
}
void WindowCapture::release() noexcept {
  impl_->release_frame();
}

bool WindowCapture::open(HWND window, bool has_adapter, LUID adapter, std::wstring& why) {
  auto& s = *impl_;
  s.close();
  if (!IsWindow(window) || IsIconic(window)) {
    why = L"MSFS 的視窗不在或被最小化了。";
    return false;
  }
  // The device: on the simulator's graphics card, so that Windows copies nothing across cards.
  IDXGIAdapter1* chosen = nullptr;
  if (has_adapter) {
    IDXGIFactory1* dxgi = nullptr;
    if (SUCCEEDED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&dxgi)))) {
      IDXGIAdapter1* candidate = nullptr;
      for (UINT i = 0; !chosen && dxgi->EnumAdapters1(i, &candidate) != DXGI_ERROR_NOT_FOUND; ++i) {
        DXGI_ADAPTER_DESC1 description{};
        if (SUCCEEDED(candidate->GetDesc1(&description)) && description.AdapterLuid.LowPart == adapter.LowPart &&
            description.AdapterLuid.HighPart == adapter.HighPart)
          chosen = candidate;
        else
          candidate->Release();
      }
      dxgi->Release();
    }
  }
  HRESULT hr = D3D11CreateDevice(chosen, chosen ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE, nullptr,
                                 D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &s.device, nullptr, &s.context);
  if (chosen)
    chosen->Release();
  if (FAILED(hr)) {
    why = failed(L"開不了擷取用的 Direct3D 裝置", hr);
    return false;
  }
  IDXGIDevice* dxgi_device = nullptr;
  IInspectable* inspectable = nullptr;
  hr = s.device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgi_device));
  if (SUCCEEDED(hr))
    hr = CreateDirect3D11DeviceFromDXGIDevice(dxgi_device, &inspectable);
  if (SUCCEEDED(hr))
    hr = inspectable->QueryInterface(__uuidof(direct3d::IDirect3DDevice), reinterpret_cast<void**>(&s.winrt_device));
  drop(dxgi_device);
  drop(inspectable);
  if (FAILED(hr)) {
    why = failed(L"Windows Graphics Capture 用不了這個裝置", hr);
    s.close();
    return false;
  }
  // The window as something to capture.
  IGraphicsCaptureItemInterop* interop = nullptr;
  hr = factory(L"Windows.Graphics.Capture.GraphicsCaptureItem", &interop);
  if (SUCCEEDED(hr))
    hr = interop->CreateForWindow(window, __uuidof(capture::IGraphicsCaptureItem), reinterpret_cast<void**>(&s.item));
  drop(interop);
  if (SUCCEEDED(hr))
    hr = s.item->get_Size(&s.size);
  if (FAILED(hr) || s.size.Width < 16 || s.size.Height < 16) {
    why = failed(L"Windows Graphics Capture 擷取不了 MSFS 的視窗（要 Windows 10 1903 以上）", FAILED(hr) ? hr : E_FAIL);
    s.close();
    return false;
  }
  // Its pictures: a pool no thread of ours has to pump messages for.
  capture::IDirect3D11CaptureFramePoolStatics2* pools = nullptr;
  hr = factory(L"Windows.Graphics.Capture.Direct3D11CaptureFramePool", &pools);
  if (SUCCEEDED(hr))
    // Five buffers: the take holds one while it copies to staging, and encode
    // can take longer than a few presents; three overflowed under load.
    hr = pools->CreateFreeThreaded(s.winrt_device, ABI::Windows::Graphics::DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized, 5, s.size,
                                   &s.pool);
  drop(pools);
  if (SUCCEEDED(hr))
    hr = s.pool->CreateCaptureSession(s.item, &s.session);
  if (FAILED(hr)) {
    why = failed(L"Windows Graphics Capture 開不起來", hr);
    s.close();
    return false;
  }
  capture::IGraphicsCaptureSession2* session2 = nullptr;
  if (SUCCEEDED(s.session->QueryInterface(__uuidof(capture::IGraphicsCaptureSession2), reinterpret_cast<void**>(&session2)))) {
    s.cursor_removed = SUCCEEDED(session2->put_IsCursorCaptureEnabled(false));
    session2->Release();
  }
  capture::IGraphicsCaptureSession3* session3 = nullptr;
  if (SUCCEEDED(s.session->QueryInterface(__uuidof(capture::IGraphicsCaptureSession3), reinterpret_cast<void**>(&session3)))) {
    s.border_removed = SUCCEEDED(session3->put_IsBorderRequired(false));
    session3->Release();
  }
  IGraphicsCaptureSession5* session5 = nullptr;
  if (SUCCEEDED(s.session->QueryInterface(IID_GraphicsCaptureSession5, reinterpret_cast<void**>(&session5)))) {
    ABI::Windows::Foundation::TimeSpan least{};
    least.Duration = 10000;  // a millisecond
    s.every_picture = SUCCEEDED(session5->put_MinUpdateInterval(least));
    session5->Release();
  }
  hr = s.session->StartCapture();
  if (FAILED(hr)) {
    why = failed(L"Windows Graphics Capture 沒有開始", hr);
    s.close();
    return false;
  }
  s.window = window;
  return true;
}

bool WindowCapture::next(CapturedPicture& out) {
  auto& s = *impl_;
  if (!s.pool)
    return false;
  s.release_frame();
  if (FAILED(s.pool->TryGetNextFrame(&s.frame)) || !s.frame)
    return false;
  ABI::Windows::Foundation::TimeSpan time{};
  ABI::Windows::Graphics::SizeInt32 size{};
  direct3d::IDirect3DSurface* surface = nullptr;
  IDirect3DDxgiInterfaceAccess* access = nullptr;
  HRESULT hr = s.frame->get_SystemRelativeTime(&time);
  if (SUCCEEDED(hr))
    hr = s.frame->get_ContentSize(&size);
  if (SUCCEEDED(hr))
    hr = s.frame->get_Surface(&surface);
  if (SUCCEEDED(hr))
    hr = surface->QueryInterface(__uuidof(IDirect3DDxgiInterfaceAccess), reinterpret_cast<void**>(&access));
  if (SUCCEEDED(hr))
    hr = access->GetInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&s.texture));
  drop(access);
  drop(surface);
  if (FAILED(hr) || !s.texture) {
    s.release_frame();
    return false;
  }
  D3D11_TEXTURE2D_DESC description{};
  s.texture->GetDesc(&description);
  out.texture = s.texture;
  out.time_us = time.Duration / 10;
  out.width = static_cast<unsigned>(std::clamp<INT32>(size.Width, 0, static_cast<INT32>(description.Width)));
  out.height = static_cast<unsigned>(std::clamp<INT32>(size.Height, 0, static_cast<INT32>(description.Height)));
  ++s.pictures;
  // The window changed its size: the pictures after this one at the new size.
  if (size.Width != s.size.Width || size.Height != s.size.Height) {
    s.size = size;
    if (size.Width >= 16 && size.Height >= 16)
      s.pool->Recreate(s.winrt_device, ABI::Windows::Graphics::DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized, 5, size);
  }
  return true;
}

bool WindowCapture::client(unsigned width, unsigned height, D3D11_BOX& box) const noexcept {
  const HWND window = impl_->window;
  RECT client_area{}, frame{};
  POINT corner{};
  BOOL cloaked = FALSE;
  if (!window || !IsWindow(window) || IsIconic(window) || !GetClientRect(window, &client_area) || client_area.right <= 0 ||
      client_area.bottom <= 0 || FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame))) ||
      !ClientToScreen(window, &corner))
    return false;
  // Cloaked (UWP / another desktop): capture still exists but is not the game view.
  if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked)
    return false;
  const long frame_w = frame.right - frame.left, frame_h = frame.bottom - frame.top;
  if (frame_w <= 0 || frame_h <= 0)
    return false;
  // When the yellow capture border is present, ContentSize is larger than the
  // DWM extended frame; the border sits outside the frame, roughly centred.
  const long border_x = std::max(0L, (static_cast<long>(width) - frame_w) / 2);
  const long border_y = std::max(0L, (static_cast<long>(height) - frame_h) / 2);
  const long left = border_x + std::max(0L, corner.x - frame.left);
  const long top = border_y + std::max(0L, corner.y - frame.top);
  if (left >= static_cast<long>(width) || top >= static_cast<long>(height))
    return false;
  box.left = static_cast<UINT>(left);
  box.top = static_cast<UINT>(top);
  box.right = static_cast<UINT>(left + std::min(static_cast<long>(width) - left, static_cast<long>(client_area.right)));
  box.bottom = static_cast<UINT>(top + std::min(static_cast<long>(height) - top, static_cast<long>(client_area.bottom)));
  box.front = 0;
  box.back = 1;
  return box.right > box.left && box.bottom > box.top;
}

GameWindowState window_state(HWND window) noexcept {
  GameWindowState state;
  if (!window || !IsWindow(window))
    return state;
  state.found = true;
  state.minimized = IsIconic(window) != FALSE;
  BOOL cloaked = FALSE;
  state.cloaked = SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked;
  RECT area{};
  state.zero_size = !GetClientRect(window, &area) || area.right - area.left <= 0 || area.bottom - area.top <= 0;
  return state;
}

namespace {
// The process's visible, unowned top-level windows, each read only: no call
// here shows, restores, focuses or sends a message to a window
// (GetWindowThreadProcessId, IsWindowVisible, GetWindow, IsIconic,
// GetClientRect, GetWindowPlacement, DWMWA_CLOAKED, MonitorFromWindow).
// False when there was no room to list them.
bool game_windows(DWORD process, std::vector<HWND>& windows, std::vector<WindowCandidate>& candidates) noexcept {
  struct Search {
    DWORD process;
    std::vector<HWND>* windows;
    std::vector<WindowCandidate>* candidates;
    bool ok;
  } search{process, &windows, &candidates, true};
  windows.clear();
  candidates.clear();
  if (!process)
    return true;
  EnumWindows(
      [](HWND window, LPARAM parameter) -> BOOL {
        auto& found = *reinterpret_cast<Search*>(parameter);
        DWORD owner = 0;
        GetWindowThreadProcessId(window, &owner);
        if (owner != found.process || !IsWindowVisible(window) || GetWindow(window, GW_OWNER))
          return TRUE;
        WindowCandidate c;
        c.iconic = IsIconic(window) != FALSE;
        RECT client{};
        if (GetClientRect(window, &client) && client.right > client.left && client.bottom > client.top)
          c.client_area = static_cast<long long>(client.right - client.left) * (client.bottom - client.top);
        WINDOWPLACEMENT placement{};
        placement.length = sizeof(placement);
        if (GetWindowPlacement(window, &placement)) {
          const RECT& normal = placement.rcNormalPosition;
          if (normal.right > normal.left && normal.bottom > normal.top)
            c.normal_area = static_cast<long long>(normal.right - normal.left) * (normal.bottom - normal.top);
          // Minimised from maximised: it comes back as large as its monitor's work area.
          if (c.iconic && (placement.flags & WPF_RESTORETOMAXIMIZED)) {
            MONITORINFO monitor{};
            monitor.cbSize = sizeof(monitor);
            if (GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor)) {
              const RECT& work = monitor.rcWork;
              c.normal_area = std::max(c.normal_area, static_cast<long long>(work.right - work.left) * (work.bottom - work.top));
            }
          }
        }
        if (!c.iconic && c.client_area > c.normal_area)
          c.normal_area = c.client_area;
        BOOL cloaked = FALSE;
        c.cloaked = SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked;
        try {
          found.windows->push_back(window);
          found.candidates->push_back(c);
        } catch (...) {
          found.ok = false;
          return FALSE;
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&search));
  return search.ok;
}
}  // namespace

// One choice for both (pick_game_window, motion_failure.hpp): the largest of
// the process's windows by the size it has or will have again when restored.
// A minimised game window is the game window still, and makes main_window_of
// null, however many smaller windows (a panel, a map) are open beside it.
GameWindowState game_window_state(DWORD process) noexcept {
  std::vector<HWND> windows;
  std::vector<WindowCandidate> candidates;
  if (!game_windows(process, windows, candidates))
    return {};
  return game_window_of(candidates);
}

HWND main_window_of(DWORD process) noexcept {
  std::vector<HWND> windows;
  std::vector<WindowCandidate> candidates;
  if (!game_windows(process, windows, candidates))
    return nullptr;
  const int index = capture_window_index(candidates);
  return index < 0 ? nullptr : windows[static_cast<std::size_t>(index)];
}
}  // namespace polaris_cam::motion
