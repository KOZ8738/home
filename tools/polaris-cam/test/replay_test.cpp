// Polaris Cam: the test of the instant replay (src/viewer/replay_buffer.cpp, mp4_muxer.cpp, replay_server.cpp and
// its part of remote_stream.cpp), on Windows.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
//   polaris-cam-replay-test.exe [--keep <folder>]
//       The whole test; exit code 0 when everything held. Every .mp4 made is also read and decoded by Windows'
//       own Media Foundation; Node.js on PATH checks the shared clock against process.hrtime.bigint(); ffprobe
//       and ffmpeg on PATH, when there, also read and decode them. Without a hardware H.264 encoder the
//       encoder's part is skipped (said so). --keep: the .mp4 files are left in <folder>.
//
//   polaris-cam-replay-test.exe --serve <replay.json> <clip folder> <seconds> [--port N] [--synthetic]
//       Stands in for the Polaris Cam window for Polaris Navdata's test (tools/polaris-navdata/test_replay_flight.js):
//       the replay door on 127.0.0.1 (its replay.json where said), camera 1's pictures as this PC's H.264 encoder
//       makes them of a moving test picture, 30 a second (or, with --synthetic or no hardware encoder, a small
//       H.264 stream made here: I_PCM pictures, which any decoder plays), until <seconds> are over or
//       <replay.json>.stop exists. Prints "serving <port>" once it listens.
//
// What is tested:
// - the shared clock: QPC ticks to microseconds without overflow, never going back, and the same clock as Node's
//   process.hrtime.bigint() / 1000n (a value Node prints lies between two read here around it);
// - H.264 units: start codes of 3 and 4 bytes, trailing zeros, the SPS's size (cropping, emulation prevention);
// - the buffer: the window kept (whole groups, always from a key picture), the memory cap across cameras (the
//   oldest group first, never above it), nothing undecodable kept, the clock kept monotonic, encoder sessions;
// - a clip: from the key picture at or before its start, to its end, durations clamped to 10..500 ms;
// - the .mp4: every box (ftyp, moov/mvhd/trak/tkhd/mdia/mdhd/hdlr/minf/vmhd/dinf/stbl/stsd/avc1/avcC/stts/
//   stss/stsc/stsz/stco, mdat), the SPS and PPS in avcC, each sample's AVCC lengths, the key pictures, the times;
//   and ffprobe's count of decoded pictures;
// - the files: written whole or not at all, at most N clips kept;
// - the door: 127.0.0.1 only, the token (401), Origin (403), Host (403), the routes, the status, a clip asked
//   for before its end (it waits, the camera's pictures go on meanwhile), a camera with none, bad requests, two
//   at once, stop() while one waits (503), replay.json written and removed, another port when 2051 is taken;
// - the encoder (hardware): kept open for the replay with the back office off, its pictures stamped on the
//   shared clock, let go when the replay goes off.
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <map>
#include <string>
#include <thread>
#include <vector>
#include "../src/viewer/h264_encoder.hpp"
#include "../src/viewer/mp4_muxer.hpp"
#include "../src/viewer/remote_stream.hpp"
#include "../src/viewer/replay_buffer.hpp"
#include "../src/viewer/replay_server.hpp"

namespace {
using namespace polaris_cam;
using namespace polaris_cam::replay;

int failures = 0;
void check(bool ok, const char* what, int line) {
  if (!ok) {
    ++failures;
    std::printf("FAIL (line %d): %s\n", line, what);
    std::fflush(stdout);
  }
}
#define CHECK(condition) check((condition), #condition, __LINE__)
void say(const char* format, ...) __attribute__((format(printf, 1, 2)));
void say(const char* format, ...) {
  va_list args;
  va_start(args, format);
  std::vprintf(format, args);
  va_end(args);
  std::printf("\n");
  std::fflush(stdout);
}
void sleep_ms(unsigned ms) {
  std::this_thread::sleep_for(std::chrono::milliseconds(ms));
}
// About 1 ms (Sleep's is 15.6 ms on most computers): 30 pictures a second have to be kept to.
void nap() {
  static thread_local HANDLE timer = [] {
    HANDLE t = CreateWaitableTimerExW(nullptr, nullptr, 0x00000002 /* high resolution */, TIMER_ALL_ACCESS);
    return t ? t : CreateWaitableTimerExW(nullptr, nullptr, 0, TIMER_ALL_ACCESS);
  }();
  LARGE_INTEGER due{};
  due.QuadPart = -10000;
  if (timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE))
    WaitForSingleObject(timer, 100);
  else
    Sleep(1);
}
void wait_until_qpc(std::uint64_t qpc_us) {
  while (qpc_now_us() + 1500 < qpc_us)
    nap();
  while (qpc_now_us() < qpc_us)
    std::this_thread::yield();
}
std::wstring widen(std::string_view text) {
  if (text.empty())
    return {};
  const int n = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
  std::wstring out(static_cast<std::size_t>(std::max(n, 0)), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), n);
  return out;
}
bool exists(const std::wstring& path) {
  return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES;
}
std::vector<unsigned char> read_file(const std::wstring& path) {
  std::vector<unsigned char> out;
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return out;
  LARGE_INTEGER size{};
  GetFileSizeEx(file, &size);
  out.resize(static_cast<std::size_t>(size.QuadPart));
  DWORD read = 0;
  if (!out.empty() && (!ReadFile(file, out.data(), static_cast<DWORD>(out.size()), &read, nullptr) || read != out.size()))
    out.clear();
  CloseHandle(file);
  return out;
}
std::vector<std::wstring> files_in(const std::wstring& dir, const wchar_t* pattern) {
  std::vector<std::wstring> out;
  WIN32_FIND_DATAW found{};
  HANDLE search = FindFirstFileW((dir + L"\\" + pattern).c_str(), &found);
  if (search == INVALID_HANDLE_VALUE)
    return out;
  do {
    if (!(found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
      out.push_back(found.cFileName);
  } while (FindNextFileW(search, &found));
  FindClose(search);
  std::sort(out.begin(), out.end());
  return out;
}
void remove_tree(const std::wstring& dir) {
  WIN32_FIND_DATAW found{};
  HANDLE search = FindFirstFileW((dir + L"\\*").c_str(), &found);
  if (search != INVALID_HANDLE_VALUE) {
    do {
      const std::wstring name = found.cFileName;
      if (name == L"." || name == L"..")
        continue;
      if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
        remove_tree(dir + L"\\" + name);
      else
        DeleteFileW((dir + L"\\" + name).c_str());
    } while (FindNextFileW(search, &found));
    FindClose(search);
  }
  RemoveDirectoryW(dir.c_str());
}
std::wstring temp_dir(const wchar_t* name) {
  wchar_t base[MAX_PATH]{};
  GetTempPathW(MAX_PATH, base);
  std::wstring dir = std::wstring(base) + name + L"-" + std::to_wstring(GetCurrentProcessId());
  remove_tree(dir);
  make_directories(dir);
  return dir;
}
// A program's output (stdout and stderr) and its exit code.
bool run_program(const std::wstring& command, std::string& output, DWORD& code, DWORD timeout_ms = 60000) {
  output.clear();
  code = 0xFFFFFFFF;
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  HANDLE read = nullptr, write = nullptr;
  if (!CreatePipe(&read, &write, &inherit, 0))
    return false;
  SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdOutput = write;
  startup.hStdError = write;
  startup.hStdInput = nullptr;
  PROCESS_INFORMATION process{};
  std::wstring line = command;
  const BOOL started = CreateProcessW(nullptr, line.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process);
  CloseHandle(write);
  if (!started) {
    CloseHandle(read);
    return false;
  }
  char buffer[4096];
  DWORD got = 0;
  while (ReadFile(read, buffer, sizeof(buffer), &got, nullptr) && got)
    output.append(buffer, got);
  CloseHandle(read);
  WaitForSingleObject(process.hProcess, timeout_ms);
  GetExitCodeProcess(process.hProcess, &code);
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return true;
}
std::wstring on_path(const wchar_t* exe) {
  wchar_t found[MAX_PATH]{};
  return SearchPathW(nullptr, exe, nullptr, MAX_PATH, found, nullptr) ? std::wstring(found) : std::wstring{};
}
// An .mp4 read and decoded by Windows itself (Media Foundation's MPEG-4 source and its H.264 decoder: another
// reader than the one here, on every Windows): the pictures decoded, the size shown, the last picture's time.
struct Decoded {
  bool ok = false;
  unsigned frames = 0, width = 0, height = 0;
  std::uint64_t last_us = 0, duration_us = 0;
  std::string why;
};
Decoded mf_decode(const std::wstring& path) {
  Decoded d;
  const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_LITE))) {
    d.why = "MFStartup";
    return d;
  }
  IMFSourceReader* reader = nullptr;
  IMFMediaType* type = nullptr;
  IMFMediaType* current = nullptr;
  HRESULT hr = MFCreateSourceReaderFromURL(path.c_str(), nullptr, &reader);
  if (SUCCEEDED(hr)) {
    PROPVARIANT duration;
    PropVariantInit(&duration);
    if (SUCCEEDED(reader->GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &duration)) && duration.vt == VT_UI8)
      d.duration_us = duration.uhVal.QuadPart / 10;
    PropVariantClear(&duration);
    hr = MFCreateMediaType(&type);
  }
  if (SUCCEEDED(hr)) {
    type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    hr = reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), nullptr, type);
  }
  if (SUCCEEDED(hr) && SUCCEEDED(reader->GetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), &current))) {
    UINT32 w = 0, h = 0;
    MFGetAttributeSize(current, MF_MT_FRAME_SIZE, &w, &h);
    MFVideoArea area{};
    if (SUCCEEDED(current->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&area), sizeof(area), nullptr))) {
      w = static_cast<UINT32>(area.Area.cx);
      h = static_cast<UINT32>(area.Area.cy);
    }
    d.width = w;
    d.height = h;
  }
  while (SUCCEEDED(hr)) {
    DWORD flags = 0;
    LONGLONG time = 0;
    IMFSample* sample = nullptr;
    hr = reader->ReadSample(static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM), 0, nullptr, &flags, &time, &sample);
    if (FAILED(hr))
      break;
    if (sample) {
      ++d.frames;
      d.last_us = static_cast<std::uint64_t>(time) / 10;
      sample->Release();
    }
    if (flags & MF_SOURCE_READERF_ERROR) {
      hr = E_FAIL;
      break;
    }
    if (flags & MF_SOURCE_READERF_ENDOFSTREAM) {
      d.ok = true;
      break;
    }
  }
  if (FAILED(hr)) {
    char text[32];
    std::snprintf(text, sizeof(text), "0x%08lX", static_cast<unsigned long>(hr));
    d.why = text;
  }
  if (current)
    current->Release();
  if (type)
    type->Release();
  if (reader)
    reader->Release();
  MFShutdown();
  if (SUCCEEDED(com))
    CoUninitialize();
  return d;
}

// --- a small H.264 stream made here ----------------------------------------------------
// Baseline profile, CAVLC, every macroblock I_PCM (its samples as they are): no encoder needed, and any decoder
// plays it. Key pictures are IDR with an access unit delimiter, SPS and PPS before them, as the card's encoder
// makes them; the others are P pictures (I_PCM macroblocks in a P slice), each a new picture.
class BitWriter {
 public:
  void bit(unsigned v) {
    if (bits_ % 8 == 0)
      b_.push_back(0);
    if (v)
      b_.back() |= static_cast<unsigned char>(0x80u >> (bits_ % 8));
    ++bits_;
  }
  void u(unsigned n, std::uint32_t v) {
    while (n--)
      bit((v >> n) & 1u);
  }
  void ue(std::uint32_t v) {
    const std::uint64_t x = std::uint64_t{v} + 1;
    unsigned n = 0;
    while ((x >> n) > 1)
      ++n;
    u(n, 0);
    for (int i = static_cast<int>(n); i >= 0; --i)
      bit(static_cast<unsigned>((x >> i) & 1u));
  }
  void se(std::int32_t v) { ue(v > 0 ? static_cast<std::uint32_t>(2 * v - 1) : static_cast<std::uint32_t>(-2 * v)); }
  void align_zero() {
    while (bits_ % 8)
      bit(0);
  }
  void byte(unsigned char v) {
    align_zero();
    b_.push_back(v);
    bits_ += 8;
  }
  void trailing() {
    bit(1);
    align_zero();
  }
  const std::vector<unsigned char>& bytes() const { return b_; }

 private:
  std::vector<unsigned char> b_;
  std::size_t bits_ = 0;
};
// A NAL unit, from its header on, with emulation prevention (00 00 0x -> 00 00 03 0x).
std::vector<unsigned char> nal_unit(unsigned char header, const std::vector<unsigned char>& rbsp) {
  std::vector<unsigned char> out{header};
  unsigned zeros = 0;
  for (const unsigned char b : rbsp) {
    if (zeros >= 2 && b <= 3) {
      out.push_back(3);
      zeros = 0;
    }
    out.push_back(b);
    zeros = b == 0 ? zeros + 1 : 0;
  }
  return out;
}
void put_annexb(std::vector<unsigned char>& out, const std::vector<unsigned char>& nal) {
  static constexpr unsigned char Code[]{0, 0, 0, 1};
  out.insert(out.end(), Code, Code + 4);
  out.insert(out.end(), nal.begin(), nal.end());
}
struct SpsShape {
  unsigned width_mbs = 4, height_mbs = 3;
  unsigned crop_right = 0, crop_bottom = 0;  // in crop units (2 luma samples for 4:2:0)
  unsigned level = 30, constraint = 0, sps_id = 0;
};
std::vector<unsigned char> make_sps(const SpsShape& shape) {
  BitWriter w;
  w.u(8, 66);  // baseline
  w.u(8, shape.constraint);
  w.u(8, shape.level);
  w.ue(shape.sps_id);
  w.ue(0);  // log2_max_frame_num_minus4: frame_num in 4 bits
  w.ue(2);  // pic_order_cnt_type 2: from frame_num
  w.ue(1);  // max_num_ref_frames
  w.bit(0);
  w.ue(shape.width_mbs - 1);
  w.ue(shape.height_mbs - 1);
  w.bit(1);  // frame_mbs_only_flag
  w.bit(1);  // direct_8x8_inference_flag
  const bool crop = shape.crop_right || shape.crop_bottom;
  w.bit(crop ? 1 : 0);
  if (crop) {
    w.ue(0);
    w.ue(shape.crop_right);
    w.ue(0);
    w.ue(shape.crop_bottom);
  }
  w.bit(0);  // no VUI
  w.trailing();
  return nal_unit(0x67, w.bytes());
}
std::vector<unsigned char> make_pps() {
  BitWriter w;
  w.ue(0);   // pps id
  w.ue(0);   // sps id
  w.bit(0);  // CAVLC
  w.bit(0);
  w.ue(0);  // one slice group
  w.ue(0);
  w.ue(0);
  w.bit(0);
  w.u(2, 0);
  w.se(0);
  w.se(0);
  w.se(0);
  w.bit(1);  // deblocking_filter_control_present_flag
  w.bit(0);
  w.bit(0);
  w.trailing();
  return nal_unit(0x68, w.bytes());
}
class SyntheticH264 {
 public:
  explicit SyntheticH264(SpsShape shape = {}, unsigned gop = 30) : shape_(shape), gop_(std::max(gop, 1u)) {
    sps_ = make_sps(shape_);
    pps_ = make_pps();
  }
  const std::vector<unsigned char>& sps() const { return sps_; }
  const std::vector<unsigned char>& pps() const { return pps_; }
  unsigned width() const { return shape_.width_mbs * 16 - 2 * shape_.crop_right; }
  unsigned height() const { return shape_.height_mbs * 16 - 2 * shape_.crop_bottom; }
  // The next access unit (Annex-B); key: whether it is an IDR.
  std::vector<unsigned char> next(bool& key) {
    key = count_ % gop_ == 0;
    std::vector<unsigned char> out;
    put_annexb(out, {0x09, 0xF0});  // access unit delimiter, as Media Foundation's encoders put first
    if (key) {
      put_annexb(out, sps_);
      put_annexb(out, pps_);
      frame_num_ = 0;
    }
    BitWriter w;
    w.ue(0);              // first_mb_in_slice
    w.ue(key ? 7 : 5);    // I or P, all slices alike
    w.ue(0);              // pps
    w.u(4, frame_num_);   // frame_num
    if (key) {
      w.ue(idr_id_++ % 16);  // idr_pic_id
      w.bit(0);              // no_output_of_prior_pics_flag
      w.bit(0);              // long_term_reference_flag
    } else {
      w.bit(0);  // num_ref_idx_active_override_flag
      w.bit(0);  // ref_pic_list_modification_flag_l0
      w.bit(0);  // adaptive_ref_pic_marking_mode_flag
    }
    w.se(0);  // slice_qp_delta
    w.ue(1);  // deblocking off
    const unsigned mbs = shape_.width_mbs * shape_.height_mbs;
    for (unsigned mb = 0; mb < mbs; ++mb) {
      if (!key)
        w.ue(0);  // mb_skip_run
      w.ue(key ? 25 : 30);  // I_PCM
      w.align_zero();
      const unsigned mx = mb % shape_.width_mbs, my = mb / shape_.width_mbs;
      for (unsigned i = 0; i < 256; ++i) {
        const unsigned x = mx * 16 + i % 16, y = my * 16 + i / 16;
        w.byte(static_cast<unsigned char>(16 + (x * 3 + y * 2 + count_ * 5) % 220));
      }
      for (unsigned i = 0; i < 128; ++i)
        w.byte(static_cast<unsigned char>(i < 64 ? 128 + (count_ % 40) : 128 - (count_ % 40)));
    }
    w.trailing();
    put_annexb(out, nal_unit(key ? 0x65 : 0x41, w.bytes()));
    frame_num_ = (frame_num_ + 1) % 16;
    ++count_;
    return out;
  }

 private:
  SpsShape shape_;
  unsigned gop_;
  std::vector<unsigned char> sps_, pps_;
  std::uint64_t count_ = 0;
  unsigned frame_num_ = 0, idr_id_ = 0;
};
// A unit that only looks like one (for the buffer, which reads no more than the NAL types).
std::vector<unsigned char> fake_unit(bool key, std::size_t size, unsigned char fill, unsigned char sps_byte = 0x42) {
  std::vector<unsigned char> out;
  if (key) {
    put_annexb(out, {0x67, sps_byte, 0x00, 0x1E, 0xAB});
    put_annexb(out, {0x68, 0xCE, 0x3C, 0x80});
  }
  std::vector<unsigned char> slice{static_cast<unsigned char>(key ? 0x65 : 0x41)};
  while (out.size() + 4 + slice.size() < size)
    slice.push_back(fill ? fill : 0x5A);
  put_annexb(out, slice);
  return out;
}

// --- reading an .mp4 back -------------------------------------------------------------------
std::uint32_t be32(const std::vector<unsigned char>& f, std::size_t at) {
  return at + 4 <= f.size() ? (std::uint32_t{f[at]} << 24) | (std::uint32_t{f[at + 1]} << 16) | (std::uint32_t{f[at + 2]} << 8) | f[at + 3] : 0;
}
unsigned be16(const std::vector<unsigned char>& f, std::size_t at) {
  return at + 2 <= f.size() ? (unsigned{f[at]} << 8) | f[at + 1] : 0;
}
struct Box {
  std::string type;
  std::size_t start = 0, end = 0;  // the whole box
  std::size_t payload() const { return start + 8; }
};
std::vector<Box> boxes_in(const std::vector<unsigned char>& f, std::size_t from, std::size_t to, bool& ok) {
  std::vector<Box> out;
  std::size_t at = from;
  while (at + 8 <= to) {
    const std::uint32_t size = be32(f, at);
    if (size < 8 || at + size > to) {
      ok = false;
      return out;
    }
    out.push_back({std::string(reinterpret_cast<const char*>(&f[at + 4]), 4), at, at + size});
    at += size;
  }
  if (at != to)
    ok = false;
  return out;
}
const Box* child(const std::vector<Box>& list, const char* type) {
  for (const auto& box : list)
    if (box.type == type)
      return &box;
  return nullptr;
}
struct Mp4 {
  bool ok = false;
  std::vector<std::string> top;  // the top-level boxes in order
  unsigned width = 0, height = 0;   // tkhd
  unsigned entry_width = 0, entry_height = 0;  // avc1
  std::uint32_t movie_timescale = 0, movie_duration = 0, media_timescale = 0, media_duration = 0;
  std::string handler;
  std::vector<unsigned char> sps, pps;
  unsigned length_size = 0;
  std::vector<std::uint32_t> durations, sizes, sync;
  std::uint32_t chunk_offset = 0, samples_per_chunk = 0, chunks = 0;
  std::size_t mdat_payload = 0, mdat_size = 0;
  std::vector<std::vector<unsigned>> sample_units;  // each sample's NAL unit types, read by their lengths
  bool lengths_fill_samples = true;
};
Mp4 read_mp4(const std::vector<unsigned char>& f) {
  Mp4 m;
  bool ok = true;
  const auto top = boxes_in(f, 0, f.size(), ok);
  for (const auto& box : top)
    m.top.push_back(box.type);
  const Box* moov = child(top, "moov");
  const Box* mdat = child(top, "mdat");
  if (!ok || !moov || !mdat)
    return m;
  m.mdat_payload = mdat->payload();
  m.mdat_size = mdat->end - mdat->payload();
  const auto moov_list = boxes_in(f, moov->payload(), moov->end, ok);
  const Box* mvhd = child(moov_list, "mvhd");
  const Box* trak = child(moov_list, "trak");
  if (!mvhd || !trak)
    return m;
  m.movie_timescale = be32(f, mvhd->payload() + 12);
  m.movie_duration = be32(f, mvhd->payload() + 16);
  const auto trak_list = boxes_in(f, trak->payload(), trak->end, ok);
  const Box* tkhd = child(trak_list, "tkhd");
  const Box* mdia = child(trak_list, "mdia");
  if (!tkhd || !mdia)
    return m;
  m.width = be32(f, tkhd->payload() + 76) >> 16;
  m.height = be32(f, tkhd->payload() + 80) >> 16;
  const auto mdia_list = boxes_in(f, mdia->payload(), mdia->end, ok);
  const Box* mdhd = child(mdia_list, "mdhd");
  const Box* hdlr = child(mdia_list, "hdlr");
  const Box* minf = child(mdia_list, "minf");
  if (!mdhd || !hdlr || !minf)
    return m;
  m.media_timescale = be32(f, mdhd->payload() + 12);
  m.media_duration = be32(f, mdhd->payload() + 16);
  m.handler = std::string(reinterpret_cast<const char*>(&f[hdlr->payload() + 8]), 4);
  const auto minf_list = boxes_in(f, minf->payload(), minf->end, ok);
  const Box* stbl = child(minf_list, "stbl");
  if (!child(minf_list, "vmhd") || !child(minf_list, "dinf") || !stbl)
    return m;
  {
    const Box* dinf = child(minf_list, "dinf");
    const auto dinf_list = boxes_in(f, dinf->payload(), dinf->end, ok);
    if (!child(dinf_list, "dref"))
      return m;
  }
  const auto stbl_list = boxes_in(f, stbl->payload(), stbl->end, ok);
  const Box* stsd = child(stbl_list, "stsd");
  const Box* stts = child(stbl_list, "stts");
  const Box* stss = child(stbl_list, "stss");
  const Box* stsc = child(stbl_list, "stsc");
  const Box* stsz = child(stbl_list, "stsz");
  const Box* stco = child(stbl_list, "stco");
  if (!stsd || !stts || !stss || !stsc || !stsz || !stco || be32(f, stsd->payload() + 4) != 1)
    return m;
  const auto entries = boxes_in(f, stsd->payload() + 8, stsd->end, ok);
  const Box* avc1 = child(entries, "avc1");
  if (!avc1)
    return m;
  m.entry_width = be16(f, avc1->start + 32);
  m.entry_height = be16(f, avc1->start + 34);
  const auto avc1_list = boxes_in(f, avc1->start + 86, avc1->end, ok);
  const Box* avcc = child(avc1_list, "avcC");
  if (!avcc)
    return m;
  {
    std::size_t at = avcc->payload();
    if (f[at] != 1)
      return m;
    m.length_size = (f[at + 4] & 3u) + 1;
    const unsigned sps_count = f[at + 5] & 0x1Fu;
    at += 6;
    for (unsigned i = 0; i < sps_count; ++i) {
      const unsigned n = be16(f, at);
      if (i == 0)
        m.sps.assign(f.begin() + static_cast<std::ptrdiff_t>(at + 2), f.begin() + static_cast<std::ptrdiff_t>(at + 2 + n));
      at += 2 + n;
    }
    const unsigned pps_count = f[at++];
    for (unsigned i = 0; i < pps_count; ++i) {
      const unsigned n = be16(f, at);
      if (i == 0)
        m.pps.assign(f.begin() + static_cast<std::ptrdiff_t>(at + 2), f.begin() + static_cast<std::ptrdiff_t>(at + 2 + n));
      at += 2 + n;
    }
  }
  for (std::uint32_t i = 0, n = be32(f, stts->payload() + 4); i < n; ++i)
    for (std::uint32_t k = 0, count = be32(f, stts->payload() + 8 + i * 8); k < count; ++k)
      m.durations.push_back(be32(f, stts->payload() + 12 + i * 8));
  for (std::uint32_t i = 0, n = be32(f, stss->payload() + 4); i < n; ++i)
    m.sync.push_back(be32(f, stss->payload() + 8 + i * 4));
  if (be32(f, stsc->payload() + 4) == 1) {
    m.samples_per_chunk = be32(f, stsc->payload() + 12);
  }
  if (be32(f, stsz->payload() + 4) == 0)
    for (std::uint32_t i = 0, n = be32(f, stsz->payload() + 8); i < n; ++i)
      m.sizes.push_back(be32(f, stsz->payload() + 12 + i * 4));
  m.chunks = be32(f, stco->payload() + 4);
  m.chunk_offset = be32(f, stco->payload() + 8);
  // The samples, one after another from the chunk's offset, each its NAL units after their lengths.
  std::size_t at = m.chunk_offset;
  for (const auto size : m.sizes) {
    std::vector<unsigned> units;
    const std::size_t end = at + size;
    if (end > f.size()) {
      m.lengths_fill_samples = false;
      break;
    }
    while (at < end) {
      const std::uint32_t n = be32(f, at);
      if (n == 0 || at + 4 + n > end) {
        m.lengths_fill_samples = false;
        break;
      }
      units.push_back(f[at + 4] & 0x1Fu);
      at += 4 + n;
    }
    if (at != end)
      m.lengths_fill_samples = false;
    at = end;
    m.sample_units.push_back(std::move(units));
  }
  m.ok = ok;
  return m;
}

// --- the tests ------------------------------------------------------------------------------
void test_clock() {
  say("== the shared clock");
  CHECK(qpc_ticks_to_us(10000000, 10000000) == 1000000);
  CHECK(qpc_ticks_to_us(0xFFFFFFFFFFFFFFFFull, 10000000) == 1844674407370955161ull);
  CHECK(qpc_ticks_to_us(3579545ull * 1000 + 1, 3579545) == 1000000000ull);
  CHECK(qpc_ticks_to_us(12345, 0) == 0);
  // Against 128-bit arithmetic, for counters from a few kHz to a few GHz, up to years of uptime.
  std::uint64_t seed = 0x9E3779B97F4A7C15ull;
  bool same = true;
  for (int i = 0; i < 100000; ++i) {
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    const std::uint64_t frequency = 1000 + seed % 4000000000ull, ticks = seed * 2654435761ull;
    const auto exact = static_cast<std::uint64_t>(static_cast<unsigned __int128>(ticks) * 1000000 / frequency);
    same = same && qpc_ticks_to_us(ticks, frequency) == exact;
  }
  CHECK(same);
  std::uint64_t last = qpc_now_us();
  bool monotonic = last > 0;
  for (int i = 0; i < 200000; ++i) {
    const std::uint64_t now = qpc_now_us();
    monotonic = monotonic && now >= last;
    last = now;
  }
  CHECK(monotonic);
  const std::wstring node = on_path(L"node.exe");
  if (node.empty()) {
    say("  Node.js not on PATH: its clock not compared");
    return;
  }
  // Node's process.hrtime.bigint() / 1000n between two readings here: the same clock, as Polaris Navdata reads it.
  int agreed = 0;
  std::uint64_t widest = 0;
  for (int i = 0; i < 3; ++i) {
    std::string out;
    DWORD code = 0;
    const std::uint64_t before = qpc_now_us();
    const bool ran = run_program(L"\"" + node + L"\" -e \"process.stdout.write(String(process.hrtime.bigint() / 1000n))\"", out, code);
    const std::uint64_t after = qpc_now_us();
    const std::uint64_t theirs = std::strtoull(out.c_str(), nullptr, 10);
    if (ran && code == 0 && theirs >= before && theirs <= after)
      ++agreed;
    else
      say("  node said %s, here %llu..%llu", out.c_str(), static_cast<unsigned long long>(before), static_cast<unsigned long long>(after));
    widest = std::max(widest, after - before);
  }
  CHECK(agreed == 3);
  say("  Node's process.hrtime.bigint() / 1000n fell between two QPC readings here, 3 of 3 (within %llu ms)",
      static_cast<unsigned long long>(widest / 1000));
}

void test_units() {
  say("== H.264 units and the SPS");
  const std::vector<unsigned char> stream{0, 0, 0, 1, 0x09, 0xF0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 9, 9, 9, 0, 0};
  const auto units = annexb_units(stream.data(), stream.size());
  CHECK(units.size() == 4);
  if (units.size() == 4) {
    CHECK(units[0].type == 9 && units[0].size == 2 && units[0].offset == 4);
    CHECK(units[1].type == 7 && units[1].size == 3);  // its trailing zeros are no part of it
    CHECK(units[2].type == 8 && units[2].size == 2);
    CHECK(units[3].type == 5 && units[3].size == 4);
  }
  const auto scan = scan_units(stream.data(), stream.size());
  CHECK(scan.idr && scan.sps && scan.pps && !scan.slice && scan.count == 4);
  CHECK(annexb_units(nullptr, 10).empty());
  const std::vector<unsigned char> garbage{1, 2, 3, 4, 5};
  CHECK(annexb_units(garbage.data(), garbage.size()).empty());
  // The size, with cropping (960 x 540 as the card's encoder makes it: 60 x 34 macroblocks less 4 rows).
  SpsShape shape;
  shape.width_mbs = 60;
  shape.height_mbs = 34;
  shape.crop_bottom = 2;
  SpsInfo info;
  auto sps = make_sps(shape);
  CHECK(parse_sps(sps.data(), sps.size(), info) && info.width == 960 && info.height == 540 && info.profile == 66 && info.level == 30);
  shape = SpsShape{};
  shape.width_mbs = 4;
  shape.height_mbs = 3;
  shape.crop_right = 1;
  sps = make_sps(shape);
  CHECK(parse_sps(sps.data(), sps.size(), info) && info.width == 62 && info.height == 48);
  // An SPS that needs emulation prevention (00 00 02 -> 00 00 03 02), read back the same.
  shape = SpsShape{};
  shape.constraint = 0;
  shape.level = 0;
  shape.sps_id = 63;
  shape.width_mbs = 40;
  shape.height_mbs = 30;
  sps = make_sps(shape);
  bool prevented = false;
  for (std::size_t i = 2; i + 1 < sps.size(); ++i)
    prevented = prevented || (sps[i - 2] == 0 && sps[i - 1] == 0 && sps[i] == 3);
  CHECK(prevented);
  CHECK(parse_sps(sps.data(), sps.size(), info) && info.width == 640 && info.height == 480);
  CHECK(!parse_sps(sps.data(), 3, info));
  const unsigned char pps_header[]{0x68, 0xCE, 0x3C, 0x80};
  CHECK(!parse_sps(pps_header, sizeof(pps_header), info));
  std::vector<unsigned char> s2, p2;
  SyntheticH264 synthetic;
  bool key = false;
  const auto first = synthetic.next(key);
  parameter_units(first.data(), first.size(), s2, p2);
  CHECK(key && s2 == synthetic.sps() && p2 == synthetic.pps());
}

void test_buffer() {
  say("== the buffer: the window, the memory cap, never undecodable");
  constexpr std::uint64_t T0 = 5000000000ull, Frame = 33333;
  {
    BufferOptions options;
    options.window_ms = 2000;
    ReplayBuffer buffer(options);
    // A picture with no key picture before it is not kept.
    CHECK(!buffer.append(0, T0, fake_unit(false, 500, 1).data(), 500));
    CHECK(buffer.dropped_frames() == 1 && buffer.stats(0).frames == 0);
    bool window_ok = true, starts_on_key = true, bytes_ok = true;
    std::size_t peak = 0;
    for (unsigned i = 0; i < 30 * 8; ++i) {
      const auto unit = fake_unit(i % 30 == 0, 1000, static_cast<unsigned char>(1 + i % 200));
      CHECK(buffer.append(0, T0 + i * Frame, unit.data(), unit.size()));
      const auto s = buffer.stats(0);
      peak = std::max(peak, s.frames);
      if (i >= 30 * 3)  // the window (2 s), and less than one group (1 s) more
        window_ok = window_ok && s.buffered_ms() >= 2000 && s.buffered_ms() < 2000 + 1000 + 34;
      Clip all;
      if (buffer.extract_clip(0, 0, ~0ull, all))
        starts_on_key = starts_on_key && all.frames.front().key;
      bytes_ok = bytes_ok && buffer.total_bytes() == s.bytes;
    }
    CHECK(window_ok);
    CHECK(starts_on_key);
    CHECK(bytes_ok);
    CHECK(peak <= 30 * 3 + 1);
    CHECK(buffer.evicted_frames() >= 30 * 4);
    const auto s = buffer.stats(0);
    CHECK(s.keys >= 2 && s.keys <= 4);
    say("  window 2 s at 30 fps, groups of 30: %zu kept (%llu ms), at most %zu, %llu let go", s.frames,
        static_cast<unsigned long long>(s.buffered_ms()), peak, static_cast<unsigned long long>(buffer.evicted_frames()));
    // The clock never goes back in the buffer.
    const auto unit = fake_unit(false, 300, 7);
    CHECK(buffer.append(0, T0, unit.data(), unit.size()));
    Clip last;
    CHECK(buffer.extract_clip(0, 0, ~0ull, last) && last.frames.size() >= 2 &&
          last.frames.back().qpc_us == last.frames[last.frames.size() - 2].qpc_us + 1);
    buffer.clear(0);
    CHECK(buffer.stats(0).frames == 0 && buffer.total_bytes() == 0);
  }
  {
    // The memory cap, for two cameras together: never above it, the oldest group first, each still from a key picture.
    BufferOptions options;
    options.window_ms = 60000;
    options.max_bytes = 100 * 1024;
    ReplayBuffer buffer(options);
    bool under = true, keys_first = true;
    for (unsigned i = 0; i < 2000; ++i) {
      const unsigned cam = i % 2;
      const auto unit = fake_unit((i / 2) % 10 == 0, 4000, 9);
      buffer.append(cam, T0 + i * Frame / 2, unit.data(), unit.size());
      under = under && buffer.total_bytes() <= options.max_bytes;
      for (unsigned c = 0; c < 2; ++c) {
        Clip all;
        if (buffer.extract_clip(c, 0, ~0ull, all))
          keys_first = keys_first && all.frames.front().key;
      }
    }
    CHECK(under);
    CHECK(keys_first);
    const auto a = buffer.stats(0), b = buffer.stats(1);
    CHECK(a.frames > 0 && b.frames > 0);
    CHECK(a.bytes + b.bytes == buffer.total_bytes());
    // Both cameras keep about the same span: the oldest went first, whichever camera it was.
    CHECK(a.first_qpc_us + 400000 > b.first_qpc_us && b.first_qpc_us + 400000 > a.first_qpc_us);
    say("  cap 100 KB, two cameras of 4 KB pictures: %zu + %zu kept, %zu bytes", a.frames, b.frames, buffer.total_bytes());
    // A smaller cap at once.
    options.max_bytes = 30 * 1024;
    buffer.set_options(options);
    CHECK(buffer.total_bytes() <= 30 * 1024);
  }
  {
    // A long run with a short window: what is kept stays the same size (no leak).
    BufferOptions options;
    options.window_ms = 1000;
    ReplayBuffer buffer(options);
    std::size_t after_warmup = 0;
    for (unsigned i = 0; i < 100000; ++i) {
      const auto unit = fake_unit(i % 15 == 0, 200, 3);
      buffer.append(2, T0 + i * Frame, unit.data(), unit.size());
      if (i == 1000)
        after_warmup = buffer.total_bytes();
    }
    CHECK(buffer.total_bytes() <= after_warmup + 15 * ReplayBuffer::cost(replay::Frame{}) + 15 * 200);
    CHECK(buffer.stats(2).frames <= 30 + 15 + 1);
  }
  {
    // Another SPS: another encoder session.
    ReplayBuffer buffer;
    for (unsigned i = 0; i < 60; ++i) {
      const auto unit = fake_unit(i % 30 == 0, 300, 5, i < 30 ? 0x42 : 0x4D);
      buffer.append(1, T0 + i * Frame, unit.data(), unit.size());
    }
    Clip both;
    CHECK(buffer.extract_clip(1, T0, T0 + 59 * Frame, both));
    CHECK(both.frames.size() == 30 && both.frames.front().qpc_us == T0 + 30 * Frame && both.frames.front().segment == 1);
    // A picture outside the cameras is not kept.
    CHECK(!buffer.append(4, T0, both.frames.front().bytes->data(), both.frames.front().bytes->size()));
  }
  {
    // wait_for: woken by a picture, or not, at its time.
    ReplayBuffer buffer;
    const auto unit = fake_unit(true, 100, 1);
    std::thread later([&] {
      sleep_ms(150);
      buffer.append(3, T0 + 5000, unit.data(), unit.size());
    });
    const auto t = GetTickCount64();
    CHECK(buffer.wait_for(3, T0 + 5000, 3000));
    CHECK(GetTickCount64() - t < 2000);
    later.join();
    const auto t2 = GetTickCount64();
    CHECK(!buffer.wait_for(3, T0 + 6000, 200));
    CHECK(GetTickCount64() - t2 >= 150);
  }
}

void test_clip_and_mp4(const std::wstring& dir) {
  say("== a clip, and its .mp4");
  constexpr std::uint64_t T0 = 7000000000ull, Frame = 33333;
  ReplayBuffer buffer;
  SyntheticH264 synthetic({}, 30);
  std::vector<std::uint64_t> times;
  for (unsigned i = 0; i < 30 * 6; ++i) {
    bool key = false;
    const auto unit = synthetic.next(key);
    times.push_back(T0 + i * Frame);
    CHECK(buffer.append(0, times.back(), unit.data(), unit.size()));
  }
  // From the key picture at or before the start (2.5 s: the one at 2.0 s), to the last picture by the end.
  Clip clip;
  const std::uint64_t start = T0 + 2500000, end = T0 + 4200000;
  CHECK(buffer.extract_clip(0, start, end, clip));
  CHECK(!clip.frames.empty() && clip.frames.front().key && clip.frames.front().qpc_us == T0 + 60 * Frame);
  CHECK(clip.frames.back().qpc_us <= end && clip.frames.back().qpc_us + Frame > end);
  CHECK(clip.frames.size() == static_cast<std::size_t>((clip.frames.back().qpc_us - clip.frames.front().qpc_us) / Frame) + 1);
  CHECK(std::all_of(clip.durations_us.begin(), clip.durations_us.end(), [](std::uint64_t d) { return d == 33333; }));
  CHECK(clip.start_qpc_us == T0 + 60 * Frame && clip.end_qpc_us == clip.frames.back().qpc_us + Frame);
  // Before everything kept: from the first picture; after the end of all: nothing.
  Clip early;
  CHECK(buffer.extract_clip(0, 0, T0 + 1000, early) && early.frames.size() == 1 && early.frames.front().key);
  CHECK(!buffer.extract_clip(0, 0, T0 - 1, early));
  CHECK(!buffer.extract_clip(0, end, start, early));
  CHECK(!buffer.extract_clip(2, start, end, early));
  // Durations clamped: a long gap (the simulator paused) 500 ms, a burst 10 ms.
  {
    ReplayBuffer gaps;
    SyntheticH264 g({}, 100);
    const std::uint64_t at[]{T0, T0 + 3000000, T0 + 3000001, T0 + 3033334};
    for (const auto t : at) {
      bool key = false;
      const auto unit = g.next(key);
      gaps.append(0, t, unit.data(), unit.size());
    }
    Clip c;
    CHECK(gaps.extract_clip(0, T0, T0 + 4000000, c) && c.durations_us.size() == 4);
    if (c.durations_us.size() == 4)
      CHECK(c.durations_us[0] == 500000 && c.durations_us[1] == 10000 && c.durations_us[2] == 33333 && c.durations_us[3] == 33333);
  }
  // The .mp4.
  std::vector<MuxFrame> frames;
  for (std::size_t k = 0; k < clip.frames.size(); ++k)
    frames.push_back({clip.frames[k].bytes->data(), clip.frames[k].bytes->size(), clip.frames[k].key, clip.durations_us[k]});
  std::vector<unsigned char> file;
  MuxResult made;
  std::string why;
  CHECK(mux_mp4(frames, file, &made, &why));
  const Mp4 m = read_mp4(file);
  CHECK(m.ok);
  CHECK(m.top.size() == 3 && m.top[0] == "ftyp" && m.top[1] == "moov" && m.top[2] == "mdat");
  CHECK(file.size() > 16 && std::memcmp(&file[8], "isom", 4) == 0);
  CHECK(m.width == synthetic.width() && m.height == synthetic.height() && m.entry_width == m.width && m.entry_height == m.height);
  CHECK(made.width == 64 && made.height == 48);
  CHECK(m.handler == "vide");
  CHECK(m.sps == synthetic.sps() && m.pps == synthetic.pps() && m.length_size == 4);
  CHECK(m.sizes.size() == clip.frames.size() && made.samples == clip.frames.size());
  CHECK(m.durations.size() == clip.frames.size());
  CHECK(m.media_timescale == 90000 && m.movie_timescale == 1000);
  std::uint64_t ticks = 0;
  for (const auto d : m.durations)
    ticks += d;
  std::uint64_t clip_us = 0;
  for (const auto d : clip.durations_us)
    clip_us += d;
  CHECK(ticks == m.media_duration && std::llabs(static_cast<long long>(ticks) - std::llround(static_cast<double>(clip_us) * 0.09)) <= 1);
  CHECK(std::llabs(static_cast<long long>(m.movie_duration) - static_cast<long long>(ticks / 90)) <= 1);
  CHECK(m.chunks == 1 && m.samples_per_chunk == clip.frames.size() && m.chunk_offset == m.mdat_payload);
  std::uint64_t total = 0;
  for (const auto n : m.sizes)
    total += n;
  CHECK(total == m.mdat_size && m.lengths_fill_samples);
  std::vector<std::uint32_t> keys;
  for (std::size_t k = 0; k < clip.frames.size(); ++k)
    if (clip.frames[k].key)
      keys.push_back(static_cast<std::uint32_t>(k + 1));
  CHECK(m.sync == keys && made.keys == keys.size() && keys.size() >= 2);
  bool clean = m.sample_units.size() == clip.frames.size();
  for (std::size_t k = 0; clean && k < m.sample_units.size(); ++k) {
    const auto& units = m.sample_units[k];
    clean = units.size() == 1 && units[0] == (clip.frames[k].key ? 5u : 1u);  // no AUD, SPS or PPS left in a sample
  }
  CHECK(clean);
  say("  %zu pictures from the key picture at 2.0 s, %u ms, %zu bytes; boxes, avcC, stts, stss, stsz, stco and AVCC lengths as made",
      made.samples, static_cast<unsigned>(made.duration_us / 1000), file.size());
  // Slower: each picture twice as long.
  for (auto& f : frames)
    f.duration_us *= 2;
  std::vector<unsigned char> slow;
  MuxResult slow_made;
  CHECK(mux_mp4(frames, slow, &slow_made) && slow_made.duration_us >= 2 * made.duration_us - 50 && read_mp4(slow).ok);
  // Not from a key picture, or nothing: refused.
  std::vector<MuxFrame> wrong(frames.begin() + 1, frames.end());
  CHECK(!mux_mp4(wrong, slow, nullptr, &why) && !why.empty());
  CHECK(!mux_mp4({}, slow, nullptr, &why));
  // Another session in the middle: the clip ends before it.
  {
    SyntheticH264 other({8, 6, 0, 0, 30, 0, 0}, 30);
    bool key = false;
    std::vector<std::vector<unsigned char>> units;
    for (int i = 0; i < 3; ++i)
      units.push_back(synthetic.next(key));
    units.push_back(other.next(key));
    std::vector<MuxFrame> mixed;
    SyntheticH264 fresh({}, 30);
    units[0] = fresh.next(key);
    for (const auto& u : units)
      mixed.push_back({u.data(), u.size(), false, 33333});
    MuxResult r;
    CHECK(mux_mp4(mixed, slow, &r) && r.samples == 3);
  }
  // Written, and read by FFmpeg when it is here.
  const std::wstring path = dir + L"\\" + clip_file_name(0);
  CHECK(write_file_atomic(path, file.data(), file.size()));
  CHECK(read_file(path) == file && !exists(path + L".tmp"));
  {
    const Decoded d = mf_decode(path);
    CHECK(d.ok && d.frames == clip.frames.size() && d.width == 64 && d.height == 48);
    CHECK(d.duration_us + 1000 >= made.duration_us && d.duration_us <= made.duration_us + 1000);
    CHECK(d.last_us + 33333 + 1000 >= made.duration_us && d.last_us + 33333 <= made.duration_us + 1000);
    say("  Media Foundation (Windows' own MPEG-4 reader and H.264 decoder): %u pictures decoded, %ux%u, %llu ms%s%s", d.frames, d.width,
        d.height, static_cast<unsigned long long>(d.duration_us / 1000), d.why.empty() ? "" : ", ", d.why.c_str());
  }
  const std::wstring ffprobe = on_path(L"ffprobe.exe");
  if (ffprobe.empty()) {
    say("  ffprobe not on PATH: the file not decoded here");
  } else {
    std::string out;
    DWORD code = 0;
    run_program(L"\"" + ffprobe + L"\" -v error -count_frames -select_streams v:0 -show_entries stream=codec_name,profile,width,height,nb_read_frames -of csv=p=0 \"" +
                    path + L"\"",
                out, code);
    while (!out.empty() && (out.back() == '\n' || out.back() == '\r'))
      out.pop_back();
    const std::string want = "h264,Constrained Baseline,64,48," + std::to_string(clip.frames.size());
    const std::string also = "h264,Baseline,64,48," + std::to_string(clip.frames.size());
    CHECK(code == 0 && (out == want || out == also));
    say("  ffprobe: %s", out.c_str());
    const std::wstring ffmpeg = on_path(L"ffmpeg.exe");
    if (!ffmpeg.empty()) {
      std::string errors;
      run_program(L"\"" + ffmpeg + L"\" -v error -i \"" + path + L"\" -f null -", errors, code);
      CHECK(code == 0 && errors.empty());
      if (!errors.empty())
        say("  ffmpeg: %s", errors.c_str());
      else
        say("  ffmpeg decoded every picture without an error");
    }
  }
}

void test_files(const std::wstring& dir) {
  say("== the files: written whole, at most N kept");
  const std::wstring clips = dir + L"\\a\\b\\replays";
  CHECK(make_directories(clips) && exists(clips));
  for (int i = 0; i < 25; ++i) {
    wchar_t name[64];
    std::swprintf(name, 64, L"replay-20261212-0130%02d-000-cam1.mp4", i);
    const char data[] = "x";
    CHECK(write_file_atomic(clips + L"\\" + name, data, 1));
  }
  CHECK(write_file_atomic(clips + L"\\other.mp4", "y", 1));
  CHECK(write_file_atomic(clips + L"\\replay-20261212-013099-000-cam1.mp4.tmp.keep", "z", 1));
  HANDLE fresh = CreateFileW((clips + L"\\replay-20261212-013100-000-cam1.mp4.tmp").c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  CHECK(fresh != INVALID_HANDLE_VALUE);
  CloseHandle(fresh);
  CHECK(prune_clips(clips, 20) == 5);
  const auto left = files_in(clips, L"replay-*.mp4");
  std::size_t mp4 = 0;
  for (const auto& name : left)
    mp4 += name.size() > 4 && name.compare(name.size() - 4, 4, L".mp4") == 0 ? 1 : 0;
  CHECK(mp4 == 20);
  CHECK(!exists(clips + L"\\replay-20261212-013004-000-cam1.mp4") && exists(clips + L"\\replay-20261212-013005-000-cam1.mp4"));
  CHECK(exists(clips + L"\\other.mp4"));
  CHECK(exists(clips + L"\\replay-20261212-013100-000-cam1.mp4.tmp"));  // fresh: maybe being written
  CHECK(prune_clips(clips, 20) == 0);
  const std::wstring name = clip_file_name(2);
  CHECK(name.size() == std::wcslen(L"replay-20261212-013005-123-cam3.mp4") && name.compare(0, 7, L"replay-") == 0 &&
        name.compare(name.size() - 9, 9, L"-cam3.mp4") == 0);
  // Over a file that is there: the new one whole.
  CHECK(write_file_atomic(clips + L"\\other.mp4", "new", 3) && read_file(clips + L"\\other.mp4") == std::vector<unsigned char>({'n', 'e', 'w'}));
  CHECK(!write_file_atomic(clips + L"\\no\\such\\folder\\x.mp4", "x", 1));
}

// --- the door ---------------------------------------------------------------------------------
struct Reply {
  int status = 0;
  std::string head, body;
  std::uint64_t ms = 0;
};
// As Node's http and curl do: the answer is whole at its Content-Length, and this side closes then (the door
// waits for that, so that no TIME_WAIT holds its port). wait_for_close: read on until the door closes instead.
Reply http(unsigned short port, const std::string& request, unsigned timeout_ms = 30000, bool wait_for_close = false) {
  Reply reply;
  const auto started = GetTickCount64();
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET)
    return reply;
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_port = htons(port);
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(s, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) != 0) {
    closesocket(s);
    return reply;
  }
  DWORD timeout = timeout_ms;
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));
  std::size_t sent = 0;
  while (sent < request.size()) {
    const int n = send(s, request.data() + sent, static_cast<int>(request.size() - sent), 0);
    if (n <= 0)
      break;
    sent += static_cast<std::size_t>(n);
  }
  std::string data;
  char buffer[4096];
  const auto whole = [&] {
    const auto split = data.find("\r\n\r\n");
    if (split == std::string::npos)
      return false;
    std::string head = data.substr(0, split);
    for (auto& c : head)
      c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    const auto length = head.find("\r\ncontent-length:");
    return length != std::string::npos && data.size() - split - 4 >= std::strtoull(head.c_str() + length + 17, nullptr, 10);
  };
  for (;;) {
    if (!wait_for_close && whole())
      break;
    const int n = recv(s, buffer, sizeof(buffer), 0);
    if (n <= 0)
      break;
    data.append(buffer, static_cast<std::size_t>(n));
  }
  closesocket(s);
  reply.ms = GetTickCount64() - started;
  const auto split = data.find("\r\n\r\n");
  reply.head = data.substr(0, split);
  reply.body = split == std::string::npos ? std::string{} : data.substr(split + 4);
  if (data.rfind("HTTP/1.1 ", 0) == 0)
    reply.status = std::atoi(data.c_str() + 9);
  return reply;
}
std::string make_request(const std::string& method, const std::string& path, const std::string& token, const std::string& body = {},
                         const std::string& extra = {}, const std::string& host = {}) {
  std::string r = method + " " + path + " HTTP/1.1\r\nHost: " + host + "\r\n";
  if (!token.empty())
    r += "Authorization: Bearer " + token + "\r\n";
  r += extra;
  if (!body.empty() || method == "POST")
    r += "Content-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) + "\r\n";
  r += "Connection: close\r\n\r\n" + body;
  return r;
}
std::string json_text(const std::string& body, const char* key) {
  const std::string tag = std::string("\"") + key + "\":\"";
  auto at = body.find(tag);
  if (at == std::string::npos)
    return {};
  at += tag.size();
  std::string out;
  for (; at < body.size() && body[at] != '"'; ++at) {
    if (body[at] == '\\' && at + 1 < body.size())
      ++at;
    out += body[at];
  }
  return out;
}
long long json_int(const std::string& body, const char* key) {
  const std::string tag = std::string("\"") + key + "\":";
  const auto at = body.find(tag);
  return at == std::string::npos ? -1 : std::strtoll(body.c_str() + at + tag.size(), nullptr, 10);
}
// A camera at 30 pictures a second on the shared clock, into the buffer, until stopped.
class Camera {
 public:
  Camera(ReplayBuffer& buffer, unsigned cam) : buffer_(buffer), cam_(cam) {
    thread_ = std::thread([this] { run(); });
  }
  ~Camera() { stop(); }
  void stop() {
    stop_ = true;
    if (thread_.joinable())
      thread_.join();
  }
  std::uint64_t worst_append_us() const { return worst_.load(); }
  std::uint64_t frames() const { return frames_.load(); }

 private:
  void run() {
    SyntheticH264 h264({}, 30);
    std::uint64_t due = qpc_now_us();
    while (!stop_.load()) {
      wait_until_qpc(due);
      bool key = false;
      const auto unit = h264.next(key);
      const std::uint64_t t = qpc_now_us();
      buffer_.append(cam_, t, unit.data(), unit.size());
      const std::uint64_t took = qpc_now_us() - t;
      if (took > worst_.load())
        worst_ = took;
      ++frames_;
      due += 33333;
    }
  }
  ReplayBuffer& buffer_;
  unsigned cam_;
  std::atomic<bool> stop_{false};
  std::atomic<std::uint64_t> worst_{0}, frames_{0};
  std::thread thread_;
};

void test_server(const std::wstring& dir) {
  say("== the door on 127.0.0.1");
  ReplayBuffer buffer;
  Camera camera(buffer, 0);
  sleep_ms(1500);
  // 2051's stand-in taken by another program: any free port, as replay.json says.
  SOCKET taken = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  CHECK(bind(taken, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) == 0 && listen(taken, 1) == 0);
  int size = sizeof(address);
  getsockname(taken, reinterpret_cast<sockaddr*>(&address), &size);
  const unsigned short busy = ntohs(address.sin_port);
  ReplayServer server(buffer);
  ServerOptions options;
  options.port = busy;
  options.info_path = dir + L"\\state\\replay.json";
  options.clip_dir = dir + L"\\replays";
  options.keep_clips = 3;
  options.grace_ms = 400;
  options.cams = [] { return 1u; };
  std::wstring why;
  CHECK(server.start(options, &why));
  const unsigned short port = server.port();
  CHECK(port != 0 && port != busy);
  const std::string info(reinterpret_cast<const char*>(read_file(options.info_path).data()), read_file(options.info_path).size());
  const std::string token = json_text(info, "token");
  CHECK(json_int(info, "port") == port && json_int(info, "pid") == static_cast<long long>(GetCurrentProcessId()));
  CHECK(token.size() == 32 && token.find_first_not_of("0123456789abcdef") == std::string::npos && token == server.token());
  say("  port %u taken: listening on %u instead; replay.json has it, a 32-hex token and this process", busy, port);
  const std::string host = "127.0.0.1:" + std::to_string(port);
  // Refused.
  auto r = http(port, make_request("GET", "/replay/status", "", {}, {}, host));
  CHECK(r.status == 401 && r.head.find("WWW-Authenticate: Bearer") != std::string::npos && r.body.find("\"ok\":false") != std::string::npos);
  r = http(port, make_request("GET", "/replay/status", std::string(32, '0'), {}, {}, host));
  CHECK(r.status == 401);
  r = http(port, make_request("GET", "/replay/status", token.substr(0, 31), {}, {}, host));
  CHECK(r.status == 401);
  r = http(port, make_request("GET", "/replay/status", token + "0", {}, {}, host));
  CHECK(r.status == 401);
  r = http(port, make_request("GET", "/replay/status", token, {}, "Origin: http://evil.example\r\n", host));
  CHECK(r.status == 403);
  r = http(port, make_request("GET", "/replay/status", token, {}, "Origin: null\r\n", host));
  CHECK(r.status == 403);
  r = http(port, make_request("POST", "/replay/clip", token, "{\"cam\":0,\"touchdown_qpc_us\":1}", "Origin: https://koz8738.com\r\n", host));
  CHECK(r.status == 403);
  r = http(port, make_request("OPTIONS", "/replay/clip", "", {}, "Origin: http://evil.example\r\nAccess-Control-Request-Method: POST\r\n", host));
  CHECK(r.status == 403 && r.head.find("Access-Control-Allow") == std::string::npos);
  r = http(port, make_request("GET", "/replay/status", token, {}, {}, "evil.example:" + std::to_string(port)));
  CHECK(r.status == 403);
  r = http(port, make_request("GET", "/replay/status", token, {}, {}, "127.0.0.1:1"));
  CHECK(r.status == 403);
  r = http(port, "BREW /replay/status HTTCP/9\r\n\r\n");
  CHECK(r.status == 400);
  r = http(port, "POST /replay/clip HTTP/1.1\r\nHost: " + host + "\r\nAuthorization: Bearer " + token + "\r\nContent-Length: 999999\r\n\r\n");
  CHECK(r.status == 413);
  r = http(port, "POST /replay/clip HTTP/1.1\r\nHost: " + host + "\r\nAuthorization: Bearer " + token + "\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
  CHECK(r.status == 400);
  CHECK(server.refused() >= 10);
  // A client that never closes: the door lets it go after a second.
  r = http(port, make_request("GET", "/replay/nothing", token, {}, {}, host), 10000, true);
  CHECK(r.status == 404 && r.ms >= 900 && r.ms < 2500);
  // A client that sends nothing: let go at read_timeout_ms.
  {
    SOCKET idle = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(port);
    to.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    CHECK(connect(idle, reinterpret_cast<const sockaddr*>(&to), sizeof(to)) == 0);
    DWORD timeout = 10000;
    setsockopt(idle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout), sizeof(timeout));
    const auto t = GetTickCount64();
    char b[64];
    CHECK(recv(idle, b, sizeof(b), 0) <= 0);
    const auto waited = GetTickCount64() - t;
    CHECK(waited >= 4000 && waited < 8000);
    closesocket(idle);
    say("  a client that keeps its connection open is let go after %llu ms; one that says nothing after %llu ms",
        static_cast<unsigned long long>(r.ms), static_cast<unsigned long long>(waited));
  }
  // The routes.
  r = http(port, make_request("GET", "/replay/clip", token, {}, {}, host));
  CHECK(r.status == 405);
  r = http(port, make_request("POST", "/replay/status", token, "{}", {}, host));
  CHECK(r.status == 405);
  r = http(port, make_request("GET", "/replay/nothing", token, {}, {}, host));
  CHECK(r.status == 404);
  // The status (the scheme's case does not matter; localhost is this computer too).
  const std::uint64_t before = qpc_now_us();
  r = http(port, "GET /replay/status?x=1 HTTP/1.1\r\nHost: localhost:" + std::to_string(port) + "\r\nauthorization: bearer " + token + "\r\n\r\n");
  const std::uint64_t after = qpc_now_us();
  CHECK(r.status == 200 && r.body.find("\"ok\":true") != std::string::npos && r.body.find("\"cams\":[0]") != std::string::npos);
  const long long status_qpc = json_int(r.body, "qpc_us");
  CHECK(status_qpc >= static_cast<long long>(before) && status_qpc <= static_cast<long long>(after));
  const auto buffered_at = r.body.find("\"buffered_ms\":[");
  CHECK(buffered_at != std::string::npos && std::atoi(r.body.c_str() + buffered_at + 15) >= 1000);
  say("  401 without the token or with a wrong one, 403 with an Origin or another Host, 400/413/405/404 as they come; status: %s",
      r.body.substr(0, 120).c_str());
  // Bad clip requests.
  const auto clip_request = [&](const std::string& body) { return http(port, make_request("POST", "/replay/clip", token, body, {}, host)); };
  CHECK(clip_request("not json").status == 400);
  CHECK(clip_request("{\"cam\":[0]}").status == 400);
  CHECK(clip_request("{\"cam\":7,\"touchdown_qpc_us\":5}").status == 400);
  CHECK(clip_request("{\"cam\":0}").status == 400);
  CHECK(clip_request("{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(qpc_now_us() + 3600000000ull) + "}").status == 400);
  // A clip asked for 1 s after the touchdown, 1.5 s after it wanted: it waits for those pictures, then the .mp4.
  const std::uint64_t touchdown = qpc_now_us() - 1000000;
  const std::string body = "{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(touchdown) + ",\"before_ms\":2000,\"after_ms\":1500}";
  r = clip_request(body);
  CHECK(r.status == 200 && r.body.find("\"ok\":true") != std::string::npos);
  CHECK(r.ms >= 350 && r.ms < 3000);
  const std::wstring path = widen(json_text(r.body, "path"));
  CHECK(!path.empty() && exists(path) && path.compare(0, options.clip_dir.size(), options.clip_dir) == 0);
  const long long frames = json_int(r.body, "frames"), start = json_int(r.body, "start_qpc_us"), end = json_int(r.body, "end_qpc_us");
  CHECK(json_int(r.body, "cam") == 0 && start <= static_cast<long long>(touchdown - 2000000) && start > static_cast<long long>(touchdown - 3100000));
  CHECK(end >= static_cast<long long>(touchdown + 1500000) && end < static_cast<long long>(touchdown + 1600000));
  CHECK(frames >= 3500000 / 33333 - 2 && frames <= 4600000 / 33333 + 2);
  CHECK(std::llabs(json_int(r.body, "duration_ms") - (end - start) / 1000) <= 2);
  const Mp4 m = read_mp4(read_file(path));
  CHECK(m.ok && static_cast<long long>(m.sizes.size()) == frames && !m.sync.empty() && m.sync.front() == 1 && m.lengths_fill_samples);
  const Decoded decoded = mf_decode(path);
  CHECK(decoded.ok && static_cast<long long>(decoded.frames) == frames);
  say("  a clip asked for before its end: answered after %llu ms, %lld pictures from %.2f s before the touchdown to %.2f s after",
      static_cast<unsigned long long>(r.ms), frames, (static_cast<double>(touchdown) - static_cast<double>(start)) / 1e6,
      (static_cast<double>(end) - static_cast<double>(touchdown)) / 1e6);
  // Slow: twice as long.
  r = clip_request("{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(qpc_now_us() - 1500000) + ",\"before_ms\":500,\"after_ms\":200,\"slow\":2}");
  CHECK(r.status == 200 && json_int(r.body, "duration_ms") >= 2 * (json_int(r.body, "end_qpc_us") - json_int(r.body, "start_qpc_us")) / 1000 - 4);
  // A camera with no pictures: not found, after the grace, not before.
  r = clip_request("{\"cam\":3,\"touchdown_qpc_us\":" + std::to_string(qpc_now_us()) + ",\"before_ms\":1000,\"after_ms\":0}");
  CHECK(r.status == 404 && r.ms >= 300 && r.ms < 2000);
  // Two at once, while the camera goes on and the status answers: nothing waits on the clip.
  {
    const std::uint64_t t = qpc_now_us();
    Reply a, b, s;
    std::thread first([&] { a = clip_request("{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(t) + ",\"before_ms\":1000,\"after_ms\":1000}"); });
    std::thread second([&] { b = clip_request("{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(t) + ",\"before_ms\":500,\"after_ms\":1200}"); });
    sleep_ms(300);
    s = http(port, make_request("GET", "/replay/status", token, {}, {}, host));
    first.join();
    second.join();
    CHECK(s.status == 200 && s.ms < 300);
    CHECK(a.status == 200 && b.status == 200 && json_text(a.body, "path") != json_text(b.body, "path"));
    CHECK(a.ms >= 800 && b.ms >= 1000);
    say("  two clips at once (%llu and %llu ms), the status meanwhile in %llu ms; the camera's slowest append %llu us",
        static_cast<unsigned long long>(a.ms), static_cast<unsigned long long>(b.ms), static_cast<unsigned long long>(s.ms),
        static_cast<unsigned long long>(camera.worst_append_us()));
  }
  CHECK(camera.worst_append_us() < 50000);
  CHECK(files_in(options.clip_dir, L"replay-*.mp4").size() == 3);  // keep_clips
  CHECK(server.clips_written() == 4);
  // Stopped while a clip waits: it is told, at once, and replay.json goes.
  Reply waiting;
  std::thread pending([&] {
    waiting = clip_request("{\"cam\":0,\"touchdown_qpc_us\":" + std::to_string(qpc_now_us()) + ",\"after_ms\":20000}");
  });
  sleep_ms(400);
  const auto t = GetTickCount64();
  server.stop();
  const auto stopping = GetTickCount64() - t;
  pending.join();
  CHECK(waiting.status == 503);
  CHECK(stopping < 1500);
  CHECK(!exists(options.info_path));
  CHECK(http(port, make_request("GET", "/replay/status", token, {}, {}, host)).status == 0);  // nothing listens
  say("  stopped with a clip waiting: 503 for it, stopped in %llu ms, replay.json removed", static_cast<unsigned long long>(stopping));
  // Started again: a new token, and the file is not taken away from a newer one.
  CHECK(server.start(options, &why));
  const std::string info2(reinterpret_cast<const char*>(read_file(options.info_path).data()), read_file(options.info_path).size());
  CHECK(json_text(info2, "token") != token && json_text(info2, "token").size() == 32);
  CHECK(write_file_atomic(options.info_path, "{\"port\":1,\"token\":\"someone-else\"}", 34));
  server.stop();
  CHECK(exists(options.info_path));
  closesocket(taken);
  camera.stop();
}

// --- the encoder kept for the replay (hardware) ---------------------------------------------------
void test_encoder(const std::wstring& dir) {
  say("== the card's encoder, kept for the replay with the back office off");
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool hardware = remote::hardware_h264_available();
  if (!hardware) {
    say("  no hardware H.264 encoder on this computer: skipped");
    return;
  }
  ReplayBuffer buffer;
  remote::RemoteStream stream;
  std::array<remote::CamInfo, remote::Cams> cams{};
  cams[0] = {true, L"CAM 1", 640, 360, remote::Codec::h264};
  cams[1] = {true, L"CAM 2", 640, 360, remote::Codec::h264};
  stream.set_cams(cams);
  constexpr unsigned W = 1280, H = 720;
  std::vector<unsigned char> picture(std::size_t{W} * H * 4);
  CHECK(!stream.wants_frame(0, GetTickCount64()));  // nothing asked for yet
  stream.set_replay(&buffer, 1);
  CHECK(stream.replay_mask() == 1 && stream.state() == remote::State::off);
  CHECK(stream.wants_frame(0, GetTickCount64()) && !stream.wants_frame(1, GetTickCount64()));
  const std::uint64_t began = qpc_now_us();
  unsigned given = 0;
  std::uint64_t due = GetTickCount64();
  while (qpc_now_us() - began < 3500000) {
    while (GetTickCount64() < due)
      nap();
    for (unsigned y = 0; y < H; ++y)
      for (unsigned x = 0; x < W; ++x) {
        unsigned char* p = &picture[(std::size_t{y} * W + x) * 4];
        p[0] = static_cast<unsigned char>(x + given * 4);
        p[1] = static_cast<unsigned char>(y + given * 2);
        p[2] = static_cast<unsigned char>((x ^ y) + given);
        p[3] = 255;
      }
    if (stream.submit_bgra(0, picture.data(), W, H, std::size_t{W} * 4, GetTickCount64()))
      ++given;
    due += 33;
  }
  sleep_ms(300);
  const std::uint64_t ended = qpc_now_us();
  const auto stats = stream.h264_stats();
  const auto kept = buffer.stats(0);
  CHECK(stats.encoders_open == 1 && stats.fallbacks == 0);
  CHECK(kept.frames >= given * 8 / 10 && kept.keys >= 1);
  CHECK(kept.first_qpc_us >= began && kept.last_qpc_us <= ended);
  Clip all;
  CHECK(buffer.extract_clip(0, 0, ~0ull, all) && all.frames.front().key);
  std::vector<std::uint64_t> gaps;
  for (std::size_t k = 1; k < all.frames.size(); ++k)
    gaps.push_back(all.frames[k].qpc_us - all.frames[k - 1].qpc_us);
  std::sort(gaps.begin(), gaps.end());
  const std::uint64_t median = gaps.empty() ? 0 : gaps[gaps.size() / 2];
  CHECK(median >= 25000 && median <= 45000);
  CHECK(stream.frames_sent() == 0 && stream.watchers() == 0);  // nothing went anywhere
  say("  %u pictures given, %zu kept (%zu key), %llu ms; the stamps %llu us apart (median); %ls", given, kept.frames, kept.keys,
      static_cast<unsigned long long>(kept.buffered_ms()), static_cast<unsigned long long>(median), stats.encoder.c_str());
  // Its last two seconds as an .mp4, read by FFmpeg when it is here.
  Clip clip;
  CHECK(buffer.extract_clip(0, kept.last_qpc_us - 2000000, kept.last_qpc_us, clip));
  std::vector<MuxFrame> frames;
  for (std::size_t k = 0; k < clip.frames.size(); ++k)
    frames.push_back({clip.frames[k].bytes->data(), clip.frames[k].bytes->size(), clip.frames[k].key, clip.durations_us[k]});
  std::vector<unsigned char> file;
  MuxResult made;
  std::string why;
  CHECK(mux_mp4(frames, file, &made, &why));
  CHECK(made.width == 640 && made.height == 360);
  const std::wstring path = dir + L"\\encoder-clip.mp4";
  CHECK(write_file_atomic(path, file.data(), file.size()));
  const Mp4 m = read_mp4(file);
  CHECK(m.ok && m.sizes.size() == made.samples && m.lengths_fill_samples && m.width == 640 && m.height == 360);
  {
    const Decoded d = mf_decode(path);
    CHECK(d.ok && d.frames == made.samples && d.width == 640 && d.height == 360);
    say("  its last 2 s as an .mp4 (%zu pictures, %zu bytes); Media Foundation decoded %u, %ux%u, %llu ms%s%s", made.samples, file.size(),
        d.frames, d.width, d.height, static_cast<unsigned long long>(d.duration_us / 1000), d.why.empty() ? "" : ", ", d.why.c_str());
  }
  const std::wstring ffprobe = on_path(L"ffprobe.exe");
  if (!ffprobe.empty()) {
    std::string out;
    DWORD code = 0;
    run_program(L"\"" + ffprobe + L"\" -v error -count_frames -select_streams v:0 -show_entries stream=codec_name,width,height,nb_read_frames -of csv=p=0 \"" +
                    path + L"\"",
                out, code);
    while (!out.empty() && (out.back() == '\n' || out.back() == '\r'))
      out.pop_back();
    CHECK(code == 0 && out == "h264,640,360," + std::to_string(made.samples));
    say("  its last 2 s as an .mp4 (%zu pictures, %zu bytes): ffprobe %s", made.samples, file.size(), out.c_str());
  }
  // The replay off: the encoder let go (no back office, so the encoders go), the pictures kept let go too.
  stream.set_replay(nullptr, 0);
  const auto t = GetTickCount64();
  while (stream.h264_stats().encoders_open && GetTickCount64() - t < 3000)
    sleep_ms(20);
  CHECK(stream.h264_stats().encoders_open == 0);
  CHECK(buffer.stats(0).frames == 0);
  CHECK(!stream.wants_frame(0, GetTickCount64()));
  say("  replay off: the encoder closed in %llu ms, its pictures let go", static_cast<unsigned long long>(GetTickCount64() - t));
}

// --- standing in for the window, for Polaris Navdata's test ------------------------------------------
int serve(int argc, wchar_t** argv) {
  if (argc < 5) {
    std::printf("usage: --serve <replay.json> <clip folder> <seconds> [--port N] [--synthetic]\n");
    return 2;
  }
  const std::wstring info = argv[2], clips = argv[3];
  const unsigned seconds = static_cast<unsigned>(std::wcstoul(argv[4], nullptr, 10));
  unsigned short port = 0;
  bool synthetic = false;
  for (int i = 5; i < argc; ++i) {
    if (std::wcscmp(argv[i], L"--port") == 0 && i + 1 < argc)
      port = static_cast<unsigned short>(std::wcstoul(argv[++i], nullptr, 10));
    else if (std::wcscmp(argv[i], L"--synthetic") == 0)
      synthetic = true;
  }
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (!synthetic && !remote::hardware_h264_available())
    synthetic = true;
  ReplayBuffer buffer;
  remote::RemoteStream stream;
  std::atomic<bool> done{false};
  std::thread camera;
  if (synthetic) {
    camera = std::thread([&] {
      SyntheticH264 h264({10, 6, 0, 0, 30, 0, 0}, 30);
      std::uint64_t due = qpc_now_us();
      while (!done.load()) {
        wait_until_qpc(due);
        bool key = false;
        const auto unit = h264.next(key);
        buffer.append(0, qpc_now_us(), unit.data(), unit.size());
        due += 33333;
      }
    });
  } else {
    std::array<remote::CamInfo, remote::Cams> cams{};
    cams[0] = {true, L"CAM 1", 640, 360, remote::Codec::h264};
    stream.set_cams(cams);
    stream.set_replay(&buffer, 1);
    camera = std::thread([&] {
      constexpr unsigned W = 640, H = 360;
      std::vector<unsigned char> picture(std::size_t{W} * H * 4);
      unsigned n = 0;
      std::uint64_t due = GetTickCount64();
      while (!done.load()) {
        while (GetTickCount64() < due)
          nap();
        for (unsigned y = 0; y < H; ++y)
          for (unsigned x = 0; x < W; ++x) {
            unsigned char* p = &picture[(std::size_t{y} * W + x) * 4];
            const bool bar = (x + n * 6) % W < 40;
            p[0] = bar ? 255 : static_cast<unsigned char>(x / 3);
            p[1] = bar ? 255 : static_cast<unsigned char>(y / 2);
            p[2] = bar ? 255 : static_cast<unsigned char>(n);
            p[3] = 255;
          }
        stream.submit_bgra(0, picture.data(), W, H, std::size_t{W} * 4, GetTickCount64());
        ++n;
        due += 33;
      }
    });
  }
  ReplayServer server(buffer);
  ServerOptions options;
  options.port = port;
  options.info_path = info;
  options.clip_dir = clips;
  options.cams = [] { return 1u; };
  std::wstring why;
  if (!server.start(options, &why)) {
    std::printf("could not serve: %ls\n", why.c_str());
    done = true;
    camera.join();
    return 3;
  }
  std::printf("serving %u (%s)\n", server.port(), synthetic ? "synthetic H.264" : "this PC's H.264 encoder");
  std::fflush(stdout);
  const auto started = GetTickCount64();
  while (GetTickCount64() - started < std::uint64_t{seconds} * 1000 && !exists(info + L".stop"))
    sleep_ms(100);
  server.stop();
  done = true;
  camera.join();
  stream.set_replay(nullptr, 0);
  DeleteFileW((info + L".stop").c_str());
  std::printf("stopped: %llu clips written, %llu refused\n", static_cast<unsigned long long>(server.clips_written()),
              static_cast<unsigned long long>(server.refused()));
  return 0;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc >= 2 && std::wcscmp(argv[1], L"--serve") == 0)
    return serve(argc, argv);
  // --keep <folder>: the .mp4 files made are left there (for another reader to look at).
  std::wstring keep;
  for (int i = 1; i + 1 < argc; ++i)
    if (std::wcscmp(argv[i], L"--keep") == 0)
      keep = argv[i + 1];
  WSADATA data{};
  WSAStartup(MAKEWORD(2, 2), &data);
  const std::wstring dir = keep.empty() ? temp_dir(L"polaris-cam-replay-test") : keep;
  if (!keep.empty())
    make_directories(keep);
  test_clock();
  test_units();
  test_buffer();
  test_clip_and_mp4(dir);
  test_files(dir);
  test_server(dir);
  test_encoder(dir);
  if (keep.empty())
    remove_tree(dir);
  else
    say("the .mp4 files made are in %ls", keep.c_str());
  WSACleanup();
  std::printf(failures ? "replay test FAILED (%d)\n" : "replay test passed%.0d\n", failures);
  return failures ? 1 : 0;
}
