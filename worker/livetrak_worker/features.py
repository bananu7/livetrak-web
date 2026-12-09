"""Per-track features computed in the same streaming pass as the peaks.

Decoding AAC is the expensive part of the whole job, so each track is decoded
once (mono, 44.1 kHz) and every consumer is fed from that one stream: the two
peak resolutions and the loudness envelope used for song segmentation.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import PEAKS_SAMPLE_RATE, stream_pcm
from .peaks import RESOLUTIONS, PeakAccumulator, Peaks

# Loudness frame for segmentation. Songs are minutes long and their edges only
# need to be right to about a second, so half-second frames are plenty
# (a 3 h track is 21,600 floats).
FRAME_SECONDS = 0.5


class RmsAccumulator:
    """Running RMS over fixed frames of `frame_samples`, chunk-boundary safe."""

    def __init__(self, frame_samples: int) -> None:
        self.frame_samples = frame_samples
        self._sumsq = 0.0
        self._count = 0
        self._parts: list[np.ndarray] = []

    def push(self, samples: np.ndarray) -> None:
        n = self.frame_samples
        x = np.asarray(samples, dtype=np.float64) / 32768.0
        if self._count:
            head = x[: n - self._count]
            self._sumsq += float(np.dot(head, head))
            self._count += len(head)
            x = x[len(head):]
            if self._count == n:
                self._parts.append(np.array([np.sqrt(self._sumsq / n)]))
                self._sumsq, self._count = 0.0, 0
        whole = (len(x) // n) * n
        if whole:
            blocks = x[:whole].reshape(-1, n)
            self._parts.append(np.sqrt(np.einsum("ij,ij->i", blocks, blocks) / n))
            x = x[whole:]
        if len(x):
            self._sumsq = float(np.dot(x, x))
            self._count = len(x)

    def finish(self) -> np.ndarray:
        """RMS per frame (float32, 0..1 full scale); a trailing partial frame counts on its own samples."""
        if self._count:
            self._parts.append(np.array([np.sqrt(self._sumsq / self._count)]))
            self._sumsq, self._count = 0.0, 0
        return np.concatenate(self._parts).astype(np.float32) if self._parts else np.zeros(0, np.float32)


@dataclass
class TrackFeatures:
    peaks: dict[str, Peaks]  # analysis kind -> peaks
    rms: np.ndarray          # per FRAME_SECONDS frame
    duration: float          # seconds


def analyse_track(path: Path, should_stop: Callable[[], bool] | None = None) -> TrackFeatures:
    """One decode of the whole track -> both peak resolutions + loudness envelope."""
    accs = {kind: PeakAccumulator(spp) for kind, spp in RESOLUTIONS.items()}
    rms = RmsAccumulator(int(FRAME_SECONDS * PEAKS_SAMPLE_RATE))
    total = 0
    for chunk in stream_pcm(path, PEAKS_SAMPLE_RATE, should_stop=should_stop):
        for acc in accs.values():
            acc.push(chunk)
        rms.push(chunk)
        total += len(chunk)
    return TrackFeatures(
        peaks={kind: acc.finish(PEAKS_SAMPLE_RATE) for kind, acc in accs.items()},
        rms=rms.finish(),
        duration=total / PEAKS_SAMPLE_RATE,
    )
