// Polaris Cam: when a preview may take the bridge's next picture, and the rate its label shows.
// Copyright (C) 2026 Polaris. GPL-3.0-only, like the Taxi Cam sources it is built with.
//
// A camera's picture is copied out of one of the bridge's three shared textures, and that slot stays
// named (FeedStatus::reading, so the bridge does not write it) until an event query ended after the
// copies says the GPU has done them (copies_done). Only then is the next picture taken.
//
// The query is read with no flags. 0.3.13 and before read it with D3D11_ASYNC_GETDATA_DONOTFLUSH,
// trusting the Flush right after its End. On NVIDIA's driver that is not enough: the copies were done
// within milliseconds (a staging copy made with them could be mapped 22 ms later), but the query's
// End stayed in the driver's command buffer, and a DONOTFLUSH read never sends it. Nothing else was
// sent meanwhile, since the next picture waits for that very query, so the query read "not yet" until
// the driver sent its buffer of its own accord: on an RTX 5060 Ti about every 4 s with nothing else
// drawing, and about every 1.1 s in the 12/19 run. The preview stood still, then jumped to the newest
// picture, and the label read 0, then 17 at 15 fps (the pictures of about 1.1 s in one reading).
// A read without the flag sends an End still waiting there; the query is then done by the next pass
// (15 to 31 ms measured on the same card, with a 20 fps GPU load or without one).
#pragma once
#include <d3d11.h>
#include <cstdint>

namespace polaris_cam::preview {

// GetData's flags for the copies' event query: none, so that a read sends the query's End.
inline constexpr UINT CopiesDoneFlags = 0;

// Whether the copies before the query's End are done. No query (it could not be made): done.
// S_FALSE is "still copying"; a failure (a removed device) does not hold the slot.
inline bool copies_done(ID3D11DeviceContext* context, ID3D11Query* copied) {
  if (!copied || !context)
    return true;
  return context->GetData(copied, nullptr, 0, CopiesDoneFlags) != S_FALSE;
}

// The rate a camera's label shows: the pictures the bridge announced between two readings, a second or
// more apart, over the time between them. 0 for the first reading (no time yet) and after the count
// started again (new textures).
inline double label_rate(std::uint64_t frames, std::uint64_t counted, std::uint64_t elapsed_ms) {
  if (!elapsed_ms || frames < counted)
    return 0;
  return static_cast<double>(frames - counted) * 1000.0 / static_cast<double>(elapsed_ms);
}

}  // namespace polaris_cam::preview
