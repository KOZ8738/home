// Polaris Cam: a replay's H.264 pictures as an .mp4 file (mp4_muxer.hpp).
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
#include "mp4_muxer.hpp"
#include <windows.h>
#include <algorithm>
#include <cstring>
#include <cwchar>
#include <limits>

namespace polaris_cam::replay {
// --- the H.264 bitstream ---------------------------------------------------------
std::vector<NalUnit> annexb_units(const unsigned char* data, std::size_t size) {
  std::vector<NalUnit> out;
  if (!data)
    return out;
  constexpr std::size_t None = std::numeric_limits<std::size_t>::max();
  std::size_t start = None;
  const auto close = [&](std::size_t end) {
    if (start == None)
      return;
    // The zero of a 4-byte start code, and any trailing zeros, belong to no unit.
    while (end > start && data[end - 1] == 0)
      --end;
    if (end > start)
      out.push_back({start, end - start, data[start] & 0x1Fu});
  };
  std::size_t i = 0;
  while (i + 2 < size) {
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
      close(i);
      i += 3;
      start = i;
      continue;
    }
    ++i;
  }
  close(size);
  return out;
}

UnitScan scan_units(const unsigned char* data, std::size_t size) noexcept {
  UnitScan scan;
  try {
    for (const auto& unit : annexb_units(data, size)) {
      ++scan.count;
      scan.idr = scan.idr || unit.type == 5;
      scan.slice = scan.slice || unit.type == 1;
      scan.sps = scan.sps || unit.type == 7;
      scan.pps = scan.pps || unit.type == 8;
    }
  } catch (...) {
    scan = UnitScan{};  // out of memory: nothing found
  }
  return scan;
}

void parameter_units(const unsigned char* data, std::size_t size, std::vector<unsigned char>& sps, std::vector<unsigned char>& pps) {
  sps.clear();
  pps.clear();
  for (const auto& unit : annexb_units(data, size)) {
    if (unit.type == 7 && sps.empty())
      sps.assign(data + unit.offset, data + unit.offset + unit.size);
    else if (unit.type == 8 && pps.empty())
      pps.assign(data + unit.offset, data + unit.offset + unit.size);
  }
}

namespace {
// Exp-Golomb and plain bits of an RBSP (emulation prevention bytes taken out).
class Bits {
 public:
  explicit Bits(std::vector<unsigned char> rbsp) : b_(std::move(rbsp)) {}
  bool bad() const noexcept { return bad_; }
  unsigned bit() noexcept {
    if (pos_ >= b_.size() * 8) {
      bad_ = true;
      return 0;
    }
    const unsigned v = (b_[pos_ >> 3] >> (7 - (pos_ & 7))) & 1u;
    ++pos_;
    return v;
  }
  std::uint32_t bits(unsigned n) noexcept {
    std::uint32_t v = 0;
    while (n--)
      v = (v << 1) | bit();
    return v;
  }
  std::uint32_t ue() noexcept {
    unsigned zeros = 0;
    while (!bad_ && bit() == 0)
      if (++zeros > 31) {
        bad_ = true;
        return 0;
      }
    if (bad_)
      return 0;
    const std::uint64_t v = (std::uint64_t{1} << zeros) - 1 + bits(zeros);
    if (v > 0xFFFFFFFFull) {
      bad_ = true;
      return 0;
    }
    return static_cast<std::uint32_t>(v);
  }
  std::int32_t se() noexcept {
    const std::uint32_t k = ue();
    return (k & 1) ? static_cast<std::int32_t>((k + 1) / 2) : -static_cast<std::int32_t>(k / 2);
  }

 private:
  std::vector<unsigned char> b_;
  std::size_t pos_ = 0;
  bool bad_ = false;
};
void skip_scaling_list(Bits& r, int size) {
  int last = 8, next = 8;
  for (int j = 0; j < size && !r.bad(); ++j) {
    if (next != 0)
      next = (last + r.se() + 256) % 256;
    last = next == 0 ? last : next;
  }
}
}  // namespace

bool parse_sps(const unsigned char* nal, std::size_t size, SpsInfo& out) {
  if (!nal || size < 4 || (nal[0] & 0x1F) != 7)
    return false;
  // 00 00 03 -> 00 00 (the 03 only keeps a start code out of the unit).
  std::vector<unsigned char> rbsp;
  rbsp.reserve(size);
  unsigned zeros = 0;
  for (std::size_t i = 1; i < size; ++i) {
    if (zeros >= 2 && nal[i] == 3) {
      zeros = 0;
      continue;
    }
    zeros = nal[i] == 0 ? zeros + 1 : 0;
    rbsp.push_back(nal[i]);
  }
  Bits r(std::move(rbsp));
  SpsInfo s;
  s.profile = r.bits(8);
  s.compatibility = r.bits(8);
  s.level = r.bits(8);
  r.ue();  // seq_parameter_set_id
  bool separate_planes = false;
  switch (s.profile) {
    case 100: case 110: case 122: case 244: case 44: case 83: case 86: case 118: case 128: case 138: case 139: case 134: case 135: {
      s.chroma_format = r.ue();
      if (s.chroma_format > 3)
        return false;
      if (s.chroma_format == 3)
        separate_planes = r.bit() != 0;
      s.bit_depth_luma = r.ue() + 8;
      s.bit_depth_chroma = r.ue() + 8;
      if (s.bit_depth_luma > 14 || s.bit_depth_chroma > 14)
        return false;
      r.bit();  // qpprime_y_zero_transform_bypass_flag
      if (r.bit()) {  // seq_scaling_matrix_present_flag
        const int lists = s.chroma_format != 3 ? 8 : 12;
        for (int i = 0; i < lists && !r.bad(); ++i)
          if (r.bit())
            skip_scaling_list(r, i < 6 ? 16 : 64);
      }
      break;
    }
    default:
      break;
  }
  r.ue();  // log2_max_frame_num_minus4
  const std::uint32_t poc_type = r.ue();
  if (poc_type == 0) {
    r.ue();  // log2_max_pic_order_cnt_lsb_minus4
  } else if (poc_type == 1) {
    r.bit();  // delta_pic_order_always_zero_flag
    r.se();   // offset_for_non_ref_pic
    r.se();   // offset_for_top_to_bottom_field
    const std::uint32_t cycle = r.ue();
    if (cycle > 255)
      return false;
    for (std::uint32_t i = 0; i < cycle && !r.bad(); ++i)
      r.se();
  } else if (poc_type != 2) {
    return false;
  }
  r.ue();   // max_num_ref_frames
  r.bit();  // gaps_in_frame_num_value_allowed_flag
  const std::uint32_t width_mbs = r.ue() + 1, height_units = r.ue() + 1;
  const unsigned frame_mbs_only = r.bit();
  if (!frame_mbs_only)
    r.bit();  // mb_adaptive_frame_field_flag
  r.bit();    // direct_8x8_inference_flag
  std::uint32_t crop_left = 0, crop_right = 0, crop_top = 0, crop_bottom = 0;
  if (r.bit()) {
    crop_left = r.ue();
    crop_right = r.ue();
    crop_top = r.ue();
    crop_bottom = r.ue();
  }
  if (r.bad() || width_mbs > 1024 || height_units > 1024)
    return false;
  const unsigned array_type = separate_planes ? 0 : s.chroma_format;
  const unsigned unit_x = array_type == 1 || array_type == 2 ? 2 : 1;
  const unsigned unit_y = (array_type == 1 ? 2 : 1) * (2 - frame_mbs_only);
  const std::uint64_t width = std::uint64_t{width_mbs} * 16, height = std::uint64_t{2 - frame_mbs_only} * height_units * 16;
  const std::uint64_t cut_x = std::uint64_t{unit_x} * (std::uint64_t{crop_left} + crop_right);
  const std::uint64_t cut_y = std::uint64_t{unit_y} * (std::uint64_t{crop_top} + crop_bottom);
  if (cut_x >= width || cut_y >= height)
    return false;
  s.width = static_cast<unsigned>(width - cut_x);
  s.height = static_cast<unsigned>(height - cut_y);
  out = s;
  return true;
}

// --- the file ----------------------------------------------------------------------
namespace {
class Out {
 public:
  explicit Out(std::vector<unsigned char>& b) : b_(b) {}
  void u8(unsigned v) { b_.push_back(static_cast<unsigned char>(v & 0xFF)); }
  void u16(unsigned v) {
    u8(v >> 8);
    u8(v);
  }
  void u24(std::uint32_t v) {
    u8(v >> 16);
    u8(v >> 8);
    u8(v);
  }
  void u32(std::uint32_t v) {
    u8(v >> 24);
    u8(v >> 16);
    u8(v >> 8);
    u8(v);
  }
  void tag(const char (&t)[5]) { b_.insert(b_.end(), t, t + 4); }
  void bytes(const unsigned char* p, std::size_t n) { b_.insert(b_.end(), p, p + n); }
  void zeros(std::size_t n) { b_.insert(b_.end(), n, 0); }
  std::size_t open(const char (&t)[5]) {
    const std::size_t at = b_.size();
    u32(0);
    tag(t);
    return at;
  }
  std::size_t open_full(const char (&t)[5], unsigned version, std::uint32_t flags) {
    const std::size_t at = open(t);
    u8(version);
    u24(flags);
    return at;
  }
  void close(std::size_t at) { put32(at, static_cast<std::uint32_t>(b_.size() - at)); }
  void put32(std::size_t at, std::uint32_t v) {
    b_[at] = static_cast<unsigned char>(v >> 24);
    b_[at + 1] = static_cast<unsigned char>(v >> 16);
    b_[at + 2] = static_cast<unsigned char>(v >> 8);
    b_[at + 3] = static_cast<unsigned char>(v);
  }
  std::size_t size() const noexcept { return b_.size(); }
  void matrix() {
    static constexpr std::uint32_t Unity[9]{0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000};
    for (const auto v : Unity)
      u32(v);
  }

 private:
  std::vector<unsigned char>& b_;
};
// Seconds since 1904-01-01 (UTC), as ISO BMFF counts them (32-bit until 2040).
std::uint32_t mac_time() {
  FILETIME now{};
  GetSystemTimeAsFileTime(&now);
  const std::uint64_t since_1601 = ((std::uint64_t{now.dwHighDateTime} << 32) | now.dwLowDateTime) / 10000000ull;
  constexpr std::uint64_t From1601To1904 = 9561628800ull;
  return static_cast<std::uint32_t>(since_1601 > From1601To1904 ? since_1601 - From1601To1904 : 0);
}
bool high_profile(unsigned profile) noexcept {
  return profile == 100 || profile == 110 || profile == 122 || profile == 144;
}
}  // namespace

bool mux_mp4(const std::vector<MuxFrame>& frames, std::vector<unsigned char>& out, MuxResult* result, std::string* error) {
  const auto fail = [&](const char* why) {
    if (error)
      *error = why;
    return false;
  };
  out.clear();
  if (frames.empty())
    return fail("no pictures");
  std::vector<unsigned char> sps, pps, mdat;
  std::vector<std::uint32_t> sizes, ticks, sync;
  std::size_t total = 0;
  for (const auto& frame : frames)
    total += frame.size;
  mdat.reserve(total + frames.size() * 8);
  std::uint64_t elapsed_us = 0, placed_ticks = 0;
  const auto to_ticks = [](std::uint64_t us) { return (us * MediaTimescale + 500000) / 1000000; };
  for (std::size_t k = 0; k < frames.size(); ++k) {
    const auto& frame = frames[k];
    const auto units = annexb_units(frame.data, frame.size);
    std::vector<unsigned char> frame_sps, frame_pps;
    bool idr = false;
    for (const auto& unit : units) {
      if (unit.type == 7 && frame_sps.empty())
        frame_sps.assign(frame.data + unit.offset, frame.data + unit.offset + unit.size);
      else if (unit.type == 8 && frame_pps.empty())
        frame_pps.assign(frame.data + unit.offset, frame.data + unit.offset + unit.size);
      idr = idr || unit.type == 5;
    }
    if (k == 0) {
      if (!idr || frame_sps.empty() || frame_pps.empty())
        return fail("the first picture is not a key picture with its SPS and PPS");
      sps = frame_sps;
      pps = frame_pps;
    } else if ((!frame_sps.empty() && frame_sps != sps) || (!frame_pps.empty() && frame_pps != pps)) {
      // A new encoder session mid-clip: truncating would leave the .mp4 shorter
      // than the caller's log. Fail so the take can refuse to write a mismatch.
      return fail("encoder parameter sets changed mid-clip");
    }
    const std::size_t before = mdat.size();
    for (const auto& unit : units) {
      if (unit.type == 7 || unit.type == 8 || unit.type == 9 || unit.type == 12)
        continue;  // in avcC, or of no use in a file
      if (unit.size > 0xFFFFFFFFull)
        return fail("a NAL unit too large");
      const auto n = static_cast<std::uint32_t>(unit.size);
      const unsigned char length[4]{static_cast<unsigned char>(n >> 24), static_cast<unsigned char>(n >> 16),
                                    static_cast<unsigned char>(n >> 8), static_cast<unsigned char>(n)};
      mdat.insert(mdat.end(), length, length + 4);
      mdat.insert(mdat.end(), frame.data + unit.offset, frame.data + unit.offset + unit.size);
    }
    elapsed_us += frame.duration_us;
    // Each picture lasts until the next one's start, rounded once on the
    // running total: no drift over a long clip.
    const std::uint64_t end_ticks = std::max(to_ticks(elapsed_us), placed_ticks + 1);
    const auto duration = static_cast<std::uint32_t>(end_ticks - placed_ticks);
    placed_ticks = end_ticks;
    if (mdat.size() == before) {
      if (!ticks.empty())
        ticks.back() += duration;  // nothing to show (an empty unit): the picture before lasts longer
      continue;
    }
    sizes.push_back(static_cast<std::uint32_t>(mdat.size() - before));
    ticks.push_back(duration);
    if (idr)
      sync.push_back(static_cast<std::uint32_t>(sizes.size()));
  }
  if (sizes.empty())
    return fail("no pictures");
  if (mdat.size() > 0xFFFFFFFFull - 8 - (1u << 20))
    return fail("the clip is too large");
  SpsInfo info;
  if (!parse_sps(sps.data(), sps.size(), info) || !info.width || !info.height)
    return fail("the SPS could not be read");
  if (sps.size() > 0xFFFF || pps.size() > 0xFFFF)
    return fail("parameter sets too large");
  std::uint64_t media_duration = 0;
  for (const auto t : ticks)
    media_duration += t;
  const std::uint64_t movie_duration = (media_duration * MovieTimescale + MediaTimescale / 2) / MediaTimescale;
  if (media_duration > 0xFFFFFFFFull)
    return fail("the clip is too long");
  const std::uint32_t when = mac_time();

  std::vector<unsigned char> head;
  Out o(head);
  // ftyp
  {
    const auto box = o.open("ftyp");
    o.tag("isom");
    o.u32(0x200);
    o.tag("isom");
    o.tag("iso2");
    o.tag("avc1");
    o.tag("mp41");
    o.close(box);
  }
  std::size_t chunk_offset_at = 0;
  {
    const auto moov = o.open("moov");
    {
      const auto box = o.open_full("mvhd", 0, 0);
      o.u32(when);
      o.u32(when);
      o.u32(MovieTimescale);
      o.u32(static_cast<std::uint32_t>(movie_duration));
      o.u32(0x00010000);  // rate 1.0
      o.u16(0x0100);      // volume 1.0
      o.zeros(2 + 8);     // reserved
      o.matrix();
      o.zeros(24);  // pre_defined
      o.u32(2);     // next_track_ID
      o.close(box);
    }
    const auto trak = o.open("trak");
    {
      const auto box = o.open_full("tkhd", 0, 0x000003);  // enabled, in the movie
      o.u32(when);
      o.u32(when);
      o.u32(1);  // track_ID
      o.u32(0);
      o.u32(static_cast<std::uint32_t>(movie_duration));
      o.zeros(8);
      o.u16(0);  // layer
      o.u16(0);  // alternate_group
      o.u16(0);  // volume (video)
      o.u16(0);
      o.matrix();
      o.u32(info.width << 16);
      o.u32(info.height << 16);
      o.close(box);
    }
    const auto mdia = o.open("mdia");
    {
      const auto box = o.open_full("mdhd", 0, 0);
      o.u32(when);
      o.u32(when);
      o.u32(MediaTimescale);
      o.u32(static_cast<std::uint32_t>(media_duration));
      o.u16(0x55C4);  // "und"
      o.u16(0);
      o.close(box);
    }
    {
      const auto box = o.open_full("hdlr", 0, 0);
      o.u32(0);
      o.tag("vide");
      o.zeros(12);
      static constexpr char Name[] = "Polaris Replay";
      o.bytes(reinterpret_cast<const unsigned char*>(Name), sizeof(Name));  // with its 0
      o.close(box);
    }
    const auto minf = o.open("minf");
    {
      const auto box = o.open_full("vmhd", 0, 1);
      o.zeros(8);  // graphicsmode, opcolor
      o.close(box);
    }
    {
      const auto dinf = o.open("dinf");
      const auto dref = o.open_full("dref", 0, 0);
      o.u32(1);
      const auto url = o.open_full("url ", 0, 1);  // in this file
      o.close(url);
      o.close(dref);
      o.close(dinf);
    }
    const auto stbl = o.open("stbl");
    {
      const auto stsd = o.open_full("stsd", 0, 0);
      o.u32(1);
      const auto avc1 = o.open("avc1");
      o.zeros(6);
      o.u16(1);  // data_reference_index
      o.zeros(16);
      o.u16(info.width);
      o.u16(info.height);
      o.u32(0x00480000);  // 72 dpi
      o.u32(0x00480000);
      o.u32(0);
      o.u16(1);  // frame_count
      unsigned char compressor[32]{};
      static constexpr char Compressor[] = "Polaris Cam H.264";
      compressor[0] = static_cast<unsigned char>(sizeof(Compressor) - 1);
      std::memcpy(compressor + 1, Compressor, sizeof(Compressor) - 1);
      o.bytes(compressor, sizeof(compressor));
      o.u16(0x0018);  // depth
      o.u16(0xFFFF);  // pre_defined -1
      const auto avcc = o.open("avcC");
      o.u8(1);
      o.u8(sps[1]);
      o.u8(sps[2]);
      o.u8(sps[3]);
      o.u8(0xFF);  // 4-byte lengths
      o.u8(0xE1);  // one SPS
      o.u16(static_cast<unsigned>(sps.size()));
      o.bytes(sps.data(), sps.size());
      o.u8(1);  // one PPS
      o.u16(static_cast<unsigned>(pps.size()));
      o.bytes(pps.data(), pps.size());
      if (high_profile(info.profile)) {
        o.u8(0xFC | (info.chroma_format & 3));
        o.u8(0xF8 | ((info.bit_depth_luma - 8) & 7));
        o.u8(0xF8 | ((info.bit_depth_chroma - 8) & 7));
        o.u8(0);  // no SPS extensions
      }
      o.close(avcc);
      o.close(avc1);
      o.close(stsd);
    }
    {
      const auto box = o.open_full("stts", 0, 0);
      const auto count_at = o.size();
      o.u32(0);
      std::uint32_t runs = 0;
      for (std::size_t i = 0; i < ticks.size();) {
        std::size_t j = i;
        while (j < ticks.size() && ticks[j] == ticks[i])
          ++j;
        o.u32(static_cast<std::uint32_t>(j - i));
        o.u32(ticks[i]);
        ++runs;
        i = j;
      }
      o.put32(count_at, runs);
      o.close(box);
    }
    {
      const auto box = o.open_full("stss", 0, 0);
      o.u32(static_cast<std::uint32_t>(sync.size()));
      for (const auto n : sync)
        o.u32(n);
      o.close(box);
    }
    {
      const auto box = o.open_full("stsc", 0, 0);
      o.u32(1);
      o.u32(1);  // first_chunk
      o.u32(static_cast<std::uint32_t>(sizes.size()));
      o.u32(1);  // sample_description_index
      o.close(box);
    }
    {
      const auto box = o.open_full("stsz", 0, 0);
      o.u32(0);  // sizes differ
      o.u32(static_cast<std::uint32_t>(sizes.size()));
      for (const auto n : sizes)
        o.u32(n);
      o.close(box);
    }
    {
      const auto box = o.open_full("stco", 0, 0);
      o.u32(1);
      chunk_offset_at = o.size();
      o.u32(0);  // once moov's size is known
      o.close(box);
    }
    o.close(stbl);
    o.close(minf);
    o.close(mdia);
    o.close(trak);
    o.close(moov);
  }
  const std::size_t mdat_offset = head.size() + 8;
  o.put32(chunk_offset_at, static_cast<std::uint32_t>(mdat_offset));
  const auto mdat_box = o.open("mdat");
  o.put32(mdat_box, static_cast<std::uint32_t>(8 + mdat.size()));
  out = std::move(head);
  out.reserve(out.size() + mdat.size());
  out.insert(out.end(), mdat.begin(), mdat.end());
  if (result) {
    result->samples = sizes.size();
    result->keys = sync.size();
    result->mdat_bytes = mdat.size();
    result->duration_us = (media_duration * 1000000 + MediaTimescale / 2) / MediaTimescale;
    result->width = info.width;
    result->height = info.height;
  }
  return true;
}

// --- files -----------------------------------------------------------------------
bool write_file_atomic(const std::wstring& path, const void* data, std::size_t size) {
  if (path.empty())
    return false;
  const std::wstring temporary = path + L".tmp";
  HANDLE file = CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE)
    return false;
  bool ok = true;
  const auto* p = static_cast<const unsigned char*>(data);
  std::size_t left = size;
  while (ok && left) {
    const DWORD chunk = static_cast<DWORD>(std::min<std::size_t>(left, std::size_t{1} << 24));
    DWORD written = 0;
    ok = WriteFile(file, p, chunk, &written, nullptr) && written == chunk;
    p += written;
    left -= written;
  }
  ok = ok && FlushFileBuffers(file);
  CloseHandle(file);
  if (ok)
    ok = MoveFileExW(temporary.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
  if (!ok)
    DeleteFileW(temporary.c_str());
  return ok;
}

bool make_directories(const std::wstring& path) {
  if (path.empty())
    return false;
  for (std::size_t at = 0; (at = path.find_first_of(L"\\/", at + 1)) != std::wstring::npos;) {
    const std::wstring part = path.substr(0, at);
    if (part.size() <= 2 || part.back() == L':' || part.find_first_not_of(L"\\/") == std::wstring::npos)
      continue;  // a drive, or the start of a network path
    CreateDirectoryW(part.c_str(), nullptr);
  }
  CreateDirectoryW(path.c_str(), nullptr);
  const DWORD attributes = GetFileAttributesW(path.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY);
}

namespace {
bool ends_with_icase(const std::wstring& text, const wchar_t* tail) {
  const std::size_t n = std::wcslen(tail);
  return text.size() >= n && _wcsicmp(text.c_str() + text.size() - n, tail) == 0;
}
bool starts_with_icase(const std::wstring& text, const wchar_t* head) {
  const std::size_t n = std::wcslen(head);
  return text.size() >= n && _wcsnicmp(text.c_str(), head, n) == 0;
}
}  // namespace

unsigned prune_clips(const std::wstring& dir, unsigned keep) {
  if (dir.empty())
    return 0;
  std::vector<std::wstring> clips;
  WIN32_FIND_DATAW found{};
  HANDLE search = FindFirstFileW((dir + L"\\replay-*").c_str(), &found);
  std::uint64_t now = 0;
  {
    FILETIME t{};
    GetSystemTimeAsFileTime(&t);
    now = (std::uint64_t{t.dwHighDateTime} << 32) | t.dwLowDateTime;
  }
  if (search != INVALID_HANDLE_VALUE) {
    do {
      if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
        continue;
      const std::wstring name = found.cFileName;
      if (!starts_with_icase(name, L"replay-"))
        continue;
      if (ends_with_icase(name, L".mp4")) {
        clips.push_back(name);
      } else if (ends_with_icase(name, L".tmp")) {
        // Left by a write that never finished (the program closed meanwhile).
        const std::uint64_t written = (std::uint64_t{found.ftLastWriteTime.dwHighDateTime} << 32) | found.ftLastWriteTime.dwLowDateTime;
        if (now > written && now - written > 3600ull * 10000000ull)
          DeleteFileW((dir + L"\\" + name).c_str());
      }
    } while (FindNextFileW(search, &found));
    FindClose(search);
  }
  if (clips.size() <= keep)
    return 0;
  std::sort(clips.begin(), clips.end());
  unsigned deleted = 0;
  for (std::size_t i = 0; i + keep < clips.size(); ++i)
    if (DeleteFileW((dir + L"\\" + clips[i]).c_str()))
      ++deleted;
  return deleted;
}

std::wstring clip_file_name(unsigned cam) {
  SYSTEMTIME t{};
  GetLocalTime(&t);
  wchar_t name[64];
  std::swprintf(name, 64, L"replay-%04u%02u%02u-%02u%02u%02u-%03u-cam%u.mp4", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond,
                t.wMilliseconds, cam + 1);
  return name;
}
}  // namespace polaris_cam::replay
