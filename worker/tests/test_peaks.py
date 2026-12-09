from pathlib import Path

import numpy as np
import pytest

from livetrak_worker.peaks import RESOLUTIONS, PeakAccumulator, Peaks, decode_dat, encode_dat

from .golden_input import golden_input

DATA = Path(__file__).parent / "data"


def peaks_of(samples: list[int], spp: int, chunks: list[int] | None = None) -> list[int]:
    acc = PeakAccumulator(spp)
    arr = np.array(samples, dtype=np.int16)
    if chunks is None:
        acc.push(arr)
    else:
        i = 0
        for n in chunks:
            acc.push(arr[i:i + n])
            i += n
    return acc.finish(44100).data.tolist()


# The same cases as server/src/peaks.test.ts
def test_min_max_per_pixel_scaled_to_8_bits() -> None:
    assert peaks_of([0, 256, -512, 32767, -32768, 1000, -256], 3, [6, 1]) == [-2, 1, -128, 127, -1, -1]


def test_pixels_span_push_boundaries() -> None:
    assert peaks_of([2560, -2560, 0, 5120, 256], 4, [1, 2, 2]) == [-10, 20, 1, 1]


def test_shift_floors_negative_values_like_js() -> None:
    # JS `-1 >> 8` is -1 and `-257 >> 8` is -2: floor, not truncation
    assert peaks_of([-1, 255, -257, 256], 2) == [-1, 0, -2, 1]


def test_empty_input_gives_no_pixels() -> None:
    assert PeakAccumulator(10).finish(44100).length == 0


def test_rejects_bad_samples_per_pixel() -> None:
    with pytest.raises(ValueError):
        PeakAccumulator(0)


def test_header_and_round_trip() -> None:
    blob = encode_dat(Peaks(44100, 512, np.array([-3, 4, -128, 127], dtype=np.int8)))
    assert len(blob) == 24 + 4
    assert list(np.frombuffer(blob[:24], dtype="<i4")) == [2, 1, 44100, 512, 2, 1]
    back = decode_dat(blob)
    assert (back.sample_rate, back.samples_per_pixel, back.data.tolist()) == (44100, 512, [-3, 4, -128, 127])


@pytest.mark.parametrize("spp", sorted(RESOLUTIONS.values()))
@pytest.mark.parametrize("chunk", [2048, 4097 // 2, 100_000])
def test_matches_typescript_byte_for_byte(spp: int, chunk: int) -> None:
    """golden_*.dat were written by server/src/peaks.ts (see tests/golden_input.py)."""
    samples = golden_input()
    acc = PeakAccumulator(spp)
    for i in range(0, len(samples), chunk):
        acc.push(samples[i:i + chunk])
    blob = encode_dat(acc.finish(44100))
    assert blob == (DATA / f"golden_{spp}.dat").read_bytes()
    assert decode_dat(blob).length == -(-len(samples) // spp)  # ceil: last partial pixel included
