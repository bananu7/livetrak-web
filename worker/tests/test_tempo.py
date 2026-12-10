"""Chunk planning for the beat map (pure), and stitching at the joins."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from livetrak_worker import tempo


def test_a_short_stretch_is_one_chunk() -> None:
    assert tempo.plan_chunks(10.0, 50.0) == [(10.0, 50.0, 10.0, 50.0)]
    # up to a chunk plus two overlaps: still one, no stub at the end
    assert tempo.plan_chunks(0.0, 79.0) == [(0.0, 79.0, 0.0, 79.0)]
    assert tempo.plan_chunks(5.0, 5.0) == []


def test_chunks_overlap_and_their_kept_parts_tile_the_stretch() -> None:
    chunks = tempo.plan_chunks(100.0, 400.0, chunk=60.0, overlap=10.0)
    assert chunks[0][:2] == (100.0, 160.0)
    assert chunks[1][0] == 150.0  # 10 s back into the previous one
    assert chunks[0][2] == 100.0 and chunks[-1][1] == chunks[-1][3] == 400.0
    for prev, nxt in zip(chunks, chunks[1:]):
        assert nxt[2] == prev[3]                 # kept parts meet exactly...
        assert prev[0] < nxt[2] < prev[1]        # ...inside the overlap
        assert nxt[0] < nxt[2]
    # no chunk longer than a chunk plus the tail it may absorb
    assert all(b - a <= 60.0 + 2 * 10.0 for a, b, _, _ in chunks)
    assert chunks[-1][1] - chunks[-1][0] >= 2 * 10.0


def test_stretches_are_tracked_separately_and_joined_in_order(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[float, float]] = []

    def fake_mix(paths, start, duration, should_stop=None):  # noqa: ANN001
        calls.append((start, duration))
        return np.zeros(int(duration * 10), dtype=np.float32)

    starts: list[float] = []

    def fake_estimate(y, sr=tempo.SAMPLE_RATE, start_bpm=tempo.DEFAULT_START_BPM):  # noqa: ANN001
        starts.append(start_bpm)
        # a beat every 0.5 s from the start of whatever was decoded
        return 100.0, np.arange(0, len(y) / 10, 0.5)

    monkeypatch.setattr(tempo, "mix_span", fake_mix)
    monkeypatch.setattr(tempo, "estimate", fake_estimate)
    checkpoints = 0

    def checkpoint() -> None:
        nonlocal checkpoints
        checkpoints += 1

    beats = tempo.beat_map([Path("x")], [(0.0, 100.0), (200.25, 230.25)], chunk_seconds=40, overlap_seconds=10,
                           checkpoint=checkpoint)
    assert calls == [(0.0, 40.0), (30.0, 40.0), (60.0, 40.0), (200.25, 30.0)]
    assert checkpoints == 4
    # the previous chunk's tempo seeds the next, but not across a gap
    assert starts == [tempo.DEFAULT_START_BPM, 100.0, 100.0, tempo.DEFAULT_START_BPM]
    # every beat once: no doubles at the joins, none in the gap
    assert beats == [*np.arange(0, 100, 0.5).tolist(), *np.arange(200.25, 230.25, 0.5).tolist()]
