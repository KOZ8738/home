// Polaris Cam: a replay's H.264 pictures as an .mp4 file, with nothing but the standard library and Windows.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// The pictures kept for the instant replay (replay_buffer.hpp) are the
// encoder's Annex-B access units, each key picture with its SPS and PPS
// (h264_encoder.hpp). mux_mp4 makes an ISO BMFF file of them that OBS's Media
// Source (FFmpeg), Windows and browsers play as they are:
//
//   ftyp  isom, iso2, avc1, mp41
//   moov  mvhd (1 ms units), one trak: tkhd (the SPS's size), mdia: mdhd (90 kHz),
//         hdlr "vide", minf: vmhd, dinf/dref, stbl: stsd (avc1 + avcC with the
//         first key picture's SPS and PPS), stts (each picture's own duration),
//         stss (the key pictures), stsc, stsz, stco (one chunk)
//   mdat  the pictures, each NAL unit after a 4-byte big-endian length (AVCC)
//         instead of a start code; SPS, PPS and access unit delimiters left
//         out (they are in avcC)
//
// moov comes before mdat, so a player can start before the file is read whole.
// The first picture has to be a key picture; a later SPS or PPS that differs
// from the first is refused (the buffer keeps one encoder session per clip).
#pragma once
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace polaris_cam::replay {
// --- the H.264 bitstream ---------------------------------------------------------
// One NAL unit of an Annex-B buffer: its bytes from the NAL header on, the
// start code (00 00 01 or 00 00 00 01) not included, trailing zero bytes
// (before the next start code) taken off.
struct NalUnit {
  std::size_t offset = 0, size = 0;
  unsigned type = 0;  // 1 slice, 5 IDR slice, 6 SEI, 7 SPS, 8 PPS, 9 access unit delimiter
};
std::vector<NalUnit> annexb_units(const unsigned char* data, std::size_t size);
struct UnitScan {
  bool idr = false, slice = false, sps = false, pps = false;
  unsigned count = 0;
};
UnitScan scan_units(const unsigned char* data, std::size_t size) noexcept;
// The SPS and PPS of an access unit (their NAL units, no start codes); empty
// when it has neither.
void parameter_units(const unsigned char* data, std::size_t size, std::vector<unsigned char>& sps, std::vector<unsigned char>& pps);

// What mux_mp4 reads from an SPS: the avcC's three bytes and the picture size
// (frame cropping applied).
struct SpsInfo {
  unsigned profile = 0, compatibility = 0, level = 0;
  unsigned chroma_format = 1, bit_depth_luma = 8, bit_depth_chroma = 8;
  unsigned width = 0, height = 0;
};
// nal: an SPS NAL unit, from its header byte (0x67) on. False when it is not
// one, or is cut short.
bool parse_sps(const unsigned char* nal, std::size_t size, SpsInfo& out);

// --- the file ----------------------------------------------------------------------
struct MuxFrame {
  const unsigned char* data = nullptr;  // Annex-B access unit
  std::size_t size = 0;
  bool key = false;              // IDR (the first has to be one, with its SPS and PPS)
  std::uint64_t duration_us = 0;  // until the next picture
};
struct MuxResult {
  std::size_t samples = 0, keys = 0, mdat_bytes = 0;
  std::uint64_t duration_us = 0;
  unsigned width = 0, height = 0;
};
inline constexpr std::uint32_t MediaTimescale = 90000;  // the track's units (mdhd, stts)
inline constexpr std::uint32_t MovieTimescale = 1000;   // the movie's (mvhd, tkhd)
// The whole file into out. False (and why) when there is nothing to make one of.
bool mux_mp4(const std::vector<MuxFrame>& frames, std::vector<unsigned char>& out, MuxResult* result = nullptr, std::string* error = nullptr);

// path.tmp written and flushed, then moved over path (MOVEFILE_REPLACE_EXISTING):
// a reader sees the old file or the new one, never half of one.
bool write_file_atomic(const std::wstring& path, const void* data, std::size_t size);
// Each folder of path that is not there yet.
bool make_directories(const std::wstring& path);
// replay-*.mp4 in dir beyond the newest keep (by name, which starts with the
// date and time) are deleted, and replay-*.tmp left behind for an hour. Returns
// how many .mp4 were deleted.
unsigned prune_clips(const std::wstring& dir, unsigned keep);
// replay-YYYYMMDD-HHMMSS-mmm-camN.mp4 in local time (cam from 0, named from 1).
std::wstring clip_file_name(unsigned cam);
}  // namespace polaris_cam::replay
