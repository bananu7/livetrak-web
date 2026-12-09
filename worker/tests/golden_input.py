"""Deterministic PCM used for the golden peaks vectors.

tests/data/golden_{1024,16384}.dat were produced by feeding exactly these
samples (as s16le bytes, in 4097-byte chunks) through the old TypeScript
worker's PeakAccumulator + encodeDat (server/src/peaks.ts). A plain LCG keeps
the input independent of numpy's RNG implementation.

Regenerate (needs the repo checkout and Node 22+):
    python tests/golden_input.py /tmp/golden.s16le
    node --experimental-transform-types make_golden.mts server/src/peaks.ts /tmp/golden.s16le tests/data
"""

from __future__ import annotations

import sys

import numpy as np

N_SAMPLES = 300_001  # odd, and not a multiple of either resolution: exercises the partial last pixel


def golden_input() -> np.ndarray:
    out = np.empty(N_SAMPLES, dtype=np.int16)
    x = 12345
    for i in range(N_SAMPLES):
        x = (x * 6364136223846793005 + 1442695040888963407) & 0xFFFF_FFFF_FFFF_FFFF
        v = (x >> 48) - 32768  # full int16 range
        # a slow envelope so pixels differ in loudness, quiet stretches included
        env = (i // 20_000) % 4
        out[i] = v >> (env * 3)
    out[1000] = -32768
    out[1001] = 32767
    return out


if __name__ == "__main__":
    golden_input().astype("<i2").tofile(sys.argv[1])
