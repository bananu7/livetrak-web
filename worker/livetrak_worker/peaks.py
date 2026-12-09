"""Waveform peaks in BBC audiowaveform's binary format (version 2, 8-bit, mono).

A port of the old TypeScript worker (server/src/peaks.ts) that the player's
parser (src/peaks/peaks.ts) and waveform-data.js read. Output must stay
byte-for-byte identical to it; tests/test_peaks.py checks against vectors
produced by the TypeScript code itself.

Header, little-endian:
    int32  version            = 2
    uint32 flags              bit 0 set = 8-bit data
    int32  sample_rate
    int32  samples_per_pixel
    uint32 length             number of min/max pairs
    int32  channels           = 1
followed by `length` int8 (min, max) pairs.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

import numpy as np

HEADER = struct.Struct("<iIiiIi")
VERSION = 2
FLAG_8BIT = 1

# kind in the analysis table -> samples per pixel. The player loads the
# overview first (16x smaller) and the detailed one when zooming in.
RESOLUTIONS: dict[str, int] = {"peaks": 1024, "peaks-overview": 16384}


@dataclass(frozen=True)
class Peaks:
    sample_rate: int
    samples_per_pixel: int
    data: np.ndarray  # int8, interleaved [min0, max0, min1, max1, ...]

    @property
    def length(self) -> int:
        return len(self.data) // 2


class PeakAccumulator:
    """Running min/max over consecutive blocks of `samples_per_pixel` samples.

    Fed in arbitrary chunks (whatever the pipe delivers); a pixel may span
    chunk boundaries. Holds only the finished pixels plus the open one's
    running min/max, never the audio.
    """

    def __init__(self, samples_per_pixel: int) -> None:
        if samples_per_pixel < 1:
            raise ValueError(f"invalid samples_per_pixel {samples_per_pixel}")
        self.samples_per_pixel = samples_per_pixel
        self._min = 0
        self._max = 0
        self._count = 0
        self._parts: list[np.ndarray] = []  # int16 (min, max) rows of finished pixels

    def push(self, samples: np.ndarray) -> None:
        spp = self.samples_per_pixel
        s = np.asarray(samples, dtype=np.int16)
        if len(s) == 0:
            return
        # 1. top up the open pixel
        if self._count > 0:
            head = s[: spp - self._count]
            self._min = min(self._min, int(head.min()))
            self._max = max(self._max, int(head.max()))
            self._count += len(head)
            s = s[len(head):]
            if self._count == spp:
                self._close()
        # 2. whole pixels, vectorised
        whole = (len(s) // spp) * spp
        if whole:
            blocks = s[:whole].reshape(-1, spp)
            self._parts.append(np.stack([blocks.min(axis=1), blocks.max(axis=1)], axis=1))
            s = s[whole:]
        # 3. the rest opens a new pixel
        if len(s):
            self._min = int(s.min())
            self._max = int(s.max())
            self._count = len(s)

    def finish(self, sample_rate: int) -> Peaks:
        """Closes the last partial pixel (like the TS code) and returns the peaks."""
        if self._count > 0:
            self._close()
        pairs = np.concatenate(self._parts) if self._parts else np.zeros((0, 2), dtype=np.int16)
        # 16 -> 8 bit exactly like the TS `x >> 8` (arithmetic shift = floor
        # division by 256), same as audiowaveform's --bits 8.
        data = (pairs.astype(np.int16) >> 8).astype(np.int8).reshape(-1)
        return Peaks(sample_rate, self.samples_per_pixel, data)

    def _close(self) -> None:
        self._parts.append(np.array([[self._min, self._max]], dtype=np.int16))
        self._count = 0


def encode_dat(peaks: Peaks) -> bytes:
    return HEADER.pack(VERSION, FLAG_8BIT, peaks.sample_rate, peaks.samples_per_pixel, peaks.length, 1) \
        + peaks.data.astype(np.int8).tobytes()


def decode_dat(blob: bytes) -> Peaks:
    version, flags, sample_rate, spp, length, channels = HEADER.unpack_from(blob)
    if version != VERSION or not flags & FLAG_8BIT or channels != 1:
        raise ValueError(f"unsupported peaks: version={version} flags={flags} channels={channels}")
    data = np.frombuffer(blob, dtype=np.int8, count=length * 2, offset=HEADER.size)
    return Peaks(sample_rate, spp, data)
