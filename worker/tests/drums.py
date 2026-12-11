"""Synthetic drums with a known tempo, for the beat tracker's tests.

A kick, a snare and a hi-hat as short bursts, laid on a grid of eighth notes.
A pattern is a list of bars; a bar is (its length in eighths, {eighth: "k" |
"s"}), and the hat ticks on every `hat`-th eighth of a bar (0: no hat).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

import numpy as np

from livetrak_worker.tempo import SAMPLE_RATE

Bar = tuple[int, dict[int, str]]

# kick on one and three, snare on two and four
FOUR_FOUR: Bar = (8, {0: "k", 2: "s", 4: "k", 6: "s"})
# the same with the last eighth cut off
SEVEN_EIGHT: Bar = (7, {0: "k", 2: "s", 4: "k", 5: "s"})


def _hit(kind: str, rng: np.random.Generator) -> np.ndarray:
    if kind == "k":
        t = np.arange(int(0.12 * SAMPLE_RATE)) / SAMPLE_RATE
        return np.sin(2 * np.pi * (55 + 60 * np.exp(-t * 40)) * t) * np.exp(-t * 30)
    if kind == "s":
        t = np.arange(int(0.10 * SAMPLE_RATE)) / SAMPLE_RATE
        return (0.7 * rng.standard_normal(len(t)) + 0.4 * np.sin(2 * np.pi * 190 * t)) * np.exp(-t * 35)
    t = np.arange(int(0.03 * SAMPLE_RATE)) / SAMPLE_RATE
    return 0.35 * np.diff(rng.standard_normal(len(t)), prepend=0.0) * np.exp(-t * 150)


def steady(eighths_per_minute: float) -> Callable[[float], float]:
    return lambda t: eighths_per_minute


def speeding_up(start: float, end: float, seconds: float) -> Callable[[float], float]:
    return lambda t: start + (end - start) * min(1.0, t / seconds)


def play(seconds: float, eighths_per_minute: Callable[[float], float], bars: Sequence[Bar],
         hat: int = 1) -> tuple[np.ndarray, np.ndarray]:
    """(audio at SAMPLE_RATE, the time of every eighth note)."""
    rng = np.random.default_rng(0)
    grid = [0.5]
    while grid[-1] < seconds:
        grid.append(grid[-1] + 60.0 / eighths_per_minute(grid[-1]))
    grid = grid[:-1]
    phrase: list[tuple[int, str | None]] = []   # (eighth of its bar, kick or snare)
    for length, hits in bars:
        phrase += [(i, hits.get(i)) for i in range(length)]
    y = np.zeros(int((seconds + 1) * SAMPLE_RATE), dtype=np.float32)
    for n, t in enumerate(grid):
        in_bar, drum = phrase[n % len(phrase)]
        for kind in ([drum] if drum else []) + (["h"] if hat and in_bar % hat == 0 else []):
            h = _hit(kind, rng)
            a = int(t * SAMPLE_RATE)
            y[a:a + len(h)] += h.astype(np.float32)
    return y, np.array(grid)
