"""Window features: a session's audio as fixed-hop windows, one embedding each.

Like the beat map, the windows cover the whole session timeline and know
nothing of regions: window `i` starts at `i * hop_seconds` from the session
start. A region's windows are then a lookup (`SessionWindows.inside`), so
moving a region's bounds needs no audio.

What is embedded is one mono mix of some of the session's tracks
(`mix_tracks`), decoded by ffmpeg at the fingerprint's sample rate and
streamed hop by hop: memory is one window per track being read, however long
the session. Windows whose mix is quieter than `silence_db` are skipped: they
get no embedding (`valid` is false and their vector is zero).

`embed_session` keeps the result on disk like `evaluate.FeatureCache` keeps
the loudness envelopes, keyed by the track files (name, size, modification
time), the fingerprint and the window parameters.
"""

from __future__ import annotations

import dataclasses
import hashlib
import itertools
import json
import logging
import os
import re
import time
from collections import deque
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np

from .audio import stream_pcm
from .db import Track
from .segment import is_drum_track

log = logging.getLogger(__name__)

# Bump when the windows of a session would come out differently (the mix, the
# silence rule, the layout of the cache entry).
WINDOWS_VERSION = 1

MIXES = ("pitched", "all")
# The recorder's stereo input for a computer: the original recording played
# along to, not the band. Never part of a fingerprint.
_AUX_TOKENS = {"aux", "pc", "playback", "click"}


@dataclass(frozen=True)
class WindowParams:
    window_seconds: float = 10.0
    hop_seconds: float = 5.0
    # "pitched": guitars, bass, vocals (every track that is neither a drum nor
    # the aux input); "all": the drums too.
    mix: str = "pitched"
    # A window whose mix has an RMS below this (dB re full scale) is skipped.
    silence_db: float = -50.0

    def __post_init__(self) -> None:
        if self.mix not in MIXES:
            raise ValueError(f"mix {self.mix!r}: expected one of {', '.join(MIXES)}")
        ratio = self.window_seconds / self.hop_seconds
        if self.hop_seconds <= 0 or ratio < 1 or abs(ratio - round(ratio)) > 1e-9:
            raise ValueError("window_seconds must be a whole multiple of hop_seconds")

    @property
    def hops_per_window(self) -> int:
        return round(self.window_seconds / self.hop_seconds)


class Fingerprint(Protocol):
    """Turns windows of audio into one vector each."""

    name: str
    sample_rate: int
    version: int

    def embed(self, windows: np.ndarray) -> np.ndarray:
        """`windows`: (n, samples) float32 in -1..1 -> (n, dimensions) float32."""
        ...


def is_aux_track(name: str) -> bool:
    return any(t in _AUX_TOKENS for t in re.split(r"[^a-z0-9]+", name.lower()) if t)


def mix_tracks(tracks: Sequence[Track], mix: str) -> list[Track]:
    """The tracks that go into the fingerprint's mix, in the order given."""
    out = [t for t in tracks if not is_aux_track(t.name)]
    if mix == "pitched":
        out = [t for t in out if not is_drum_track(t.name)]
    return out


def _blocks(chunks: Iterator[np.ndarray], n: int) -> Iterator[np.ndarray]:
    """int16 chunks of any length -> float32 blocks of exactly `n` samples
    (the last one shorter, if the stream doesn't end on a block)."""
    pending: list[np.ndarray] = []
    have = 0
    for chunk in chunks:
        pending.append(chunk)
        have += len(chunk)
        if have < n:
            continue
        data = np.concatenate(pending)
        whole = (have // n) * n
        for i in range(0, whole, n):
            yield data[i:i + n].astype(np.float32) / 32768.0
        pending, have = ([data[whole:]], have - whole) if have > whole else ([], 0)
    if have:
        yield np.concatenate(pending).astype(np.float32) / 32768.0


def mix_blocks(paths: Sequence[Path], sample_rate: int, block_samples: int,
               should_stop: Callable[[], bool] | None = None,
               track_power: list[np.ndarray] | None = None) -> Iterator[np.ndarray]:
    """The sum of the files' mono signals, `block_samples` at a time. A file
    that ends early counts as silence from there on. With `track_power`, each
    block also appends each file's own mean square there (one number per
    file, in the order of `paths`)."""
    # every file has its own ffmpeg, read in step: nothing is buffered beyond a block per file
    readers = [_blocks(stream_pcm(p, sample_rate, should_stop=should_stop), block_samples) for p in paths]
    try:
        for parts in itertools.zip_longest(*readers):
            out = np.zeros(block_samples, dtype=np.float32)
            longest = 0
            power = np.zeros(len(parts))
            for i, part in enumerate(parts):
                if part is not None:
                    out[:len(part)] += part
                    longest = max(longest, len(part))
                    if track_power is not None:
                        power[i] = np.sum(np.square(part, dtype=np.float64)) / block_samples
            if track_power is not None:
                track_power.append(power)
            yield out[:longest]
    finally:
        for r in readers:
            r.close()


def stream_windows(blocks: Iterator[np.ndarray], hop_samples: int, hops_per_window: int) -> Iterator[np.ndarray]:
    """Hop-sized blocks -> overlapping windows of `hops_per_window` blocks,
    one per hop, in order. A trailing stretch shorter than a window is dropped."""
    recent: deque[np.ndarray] = deque(maxlen=hops_per_window)
    for block in blocks:
        if len(block) < hop_samples:
            break
        recent.append(block)
        if len(recent) == hops_per_window:
            yield np.concatenate(recent)


def rms_db(windows: np.ndarray) -> np.ndarray:
    power = np.mean(np.square(windows, dtype=np.float64), axis=-1)
    return 10.0 * np.log10(np.maximum(power, 1e-12))


@dataclass(frozen=True)
class SessionWindows:
    """A session's windows. Window `i` covers `starts[i]` to `starts[i] +
    window_seconds`. `vectors[i]` is its embedding; all zero where `valid[i]`
    is false (the window was silent and skipped)."""

    fingerprint: str
    params: WindowParams
    vectors: np.ndarray   # (n, dimensions) float32
    level_db: np.ndarray  # (n,) RMS of the mix, dB re full scale
    valid: np.ndarray     # (n,) bool
    seconds: float = 0.0  # what computing them took (0 when unknown)
    # (files, n): each mixed file's own RMS in each window, dB re full scale,
    # in the order the files were mixed; None when it wasn't kept (the cache)
    track_level_db: np.ndarray | None = None

    @property
    def starts(self) -> np.ndarray:
        return np.arange(len(self.vectors)) * self.params.hop_seconds

    def inside(self, start: float, end: float) -> np.ndarray:
        """Indices of the embedded windows that lie wholly inside [start, end];
        for a span shorter than a window, the ones whose middle is inside it."""
        s = self.starts
        w = self.params.window_seconds
        whole = (s >= start - 1e-9) & (s + w <= end + 1e-9)
        if not (whole & self.valid).any():
            mid = s + w / 2
            whole = (mid >= start) & (mid <= end)
        return np.flatnonzero(whole & self.valid)

    def spanning(self, start: float, end: float) -> np.ndarray:
        """Like `inside`, with the skipped (silent) windows too."""
        s = self.starts
        w = self.params.window_seconds
        whole = (s >= start - 1e-9) & (s + w <= end + 1e-9)
        if not whole.any():
            mid = s + w / 2
            whole = (mid >= start) & (mid <= end)
        return np.flatnonzero(whole)


def embed_windows(blocks: Iterator[np.ndarray], fingerprint: Fingerprint, params: WindowParams,
                  batch: int = 8) -> SessionWindows:
    """Embeds a stream of hop-sized blocks of the mix (`mix_blocks`)."""
    hop = round(params.hop_seconds * fingerprint.sample_rate)
    vectors: list[np.ndarray] = []
    levels: list[np.ndarray] = []
    valid: list[np.ndarray] = []
    dims = 0

    def flush(pending: list[np.ndarray]) -> None:
        nonlocal dims
        x = np.stack(pending)
        level = rms_db(x)
        loud = level >= params.silence_db
        out = None
        if loud.any():
            emb = np.asarray(fingerprint.embed(x[loud]), dtype=np.float32)
            dims = emb.shape[1]
            out = np.zeros((len(x), dims), dtype=np.float32)
            out[loud] = emb
        vectors.append(out)  # type: ignore[arg-type]
        levels.append(level)
        valid.append(loud)

    started = time.monotonic()
    pending: list[np.ndarray] = []
    for window in stream_windows(blocks, hop, params.hops_per_window):
        pending.append(window)
        if len(pending) == batch:
            flush(pending)
            pending = []
    if pending:
        flush(pending)
    n = sum(len(v) for v in valid)
    full = np.zeros((n, dims), dtype=np.float32)
    at = 0
    for v, ok in zip(vectors, valid):
        if v is not None:
            full[at:at + len(ok)] = v
        at += len(ok)
    return SessionWindows(
        fingerprint=fingerprint.name, params=params, vectors=full,
        level_db=np.concatenate(levels).astype(np.float32) if levels else np.zeros(0, np.float32),
        valid=np.concatenate(valid) if valid else np.zeros(0, bool),
        seconds=time.monotonic() - started,
    )


def cache_key(paths: Sequence[Path], fingerprint: Fingerprint, params: WindowParams) -> str:
    files = []
    for p in paths:
        st = p.stat()
        files.append({"file": p.name, "size": st.st_size, "mtime_ns": st.st_mtime_ns})
    return json.dumps({
        "files": files, "fingerprint": fingerprint.name, "fingerprint_version": fingerprint.version,
        "sample_rate": fingerprint.sample_rate, "windows_version": WINDOWS_VERSION,
        "window_seconds": params.window_seconds, "hop_seconds": params.hop_seconds,
        "mix": params.mix, "silence_db": params.silence_db,
    }, sort_keys=True)


def _load(entry: Path, key: str, fingerprint: str, params: WindowParams) -> SessionWindows | None:
    try:
        with np.load(entry, allow_pickle=False) as z:
            if str(z["key"]) != key:
                return None
            return SessionWindows(fingerprint, params, np.asarray(z["vectors"]), np.asarray(z["level_db"]),
                                  np.asarray(z["valid"]), float(z["seconds"]))
    except (OSError, ValueError, KeyError, EOFError):
        return None  # absent or damaged: compute it again


def _save(entry: Path, key: str, w: SessionWindows) -> None:
    entry.parent.mkdir(parents=True, exist_ok=True)
    tmp = entry.with_name(entry.name + f".{os.getpid()}.tmp")
    with open(tmp, "wb") as f:
        np.savez(f, key=np.array(key), vectors=w.vectors, level_db=w.level_db, valid=w.valid,
                 seconds=np.array(w.seconds))
    os.replace(tmp, entry)


def session_paths(folder: Path, tracks: Sequence[Track], params: WindowParams) -> list[Path]:
    """The track files of the fingerprint's mix that are there, in mix order."""
    return [folder / t.file for t in mix_tracks(tracks, params.mix) if (folder / t.file).is_file()]


def window_levels(track_power: Sequence[np.ndarray], windows: int, hops_per_window: int, files: int) -> np.ndarray:
    """Per-hop mean squares of each file (`mix_blocks`) -> (files, windows) dB:
    a window's level is the mean over its hops."""
    hops = windows + hops_per_window - 1 if windows else 0
    power = np.stack(track_power[:hops]) if hops else np.zeros((0, files))
    total = np.concatenate([np.zeros((1, files)), np.cumsum(power, axis=0)])
    mean = (total[hops_per_window:] - total[:-hops_per_window]) / hops_per_window if windows else np.zeros((0, files))
    return (10.0 * np.log10(np.maximum(mean, 1e-12))).T.astype(np.float32)


def _checkpointed(blocks: Iterator[np.ndarray], checkpoint: Callable[[], None], every: int) -> Iterator[np.ndarray]:
    for i, block in enumerate(blocks):
        if i % every == 0:
            checkpoint()
        yield block


def embed_paths(paths: Sequence[Path], fingerprint: Fingerprint, params: WindowParams = WindowParams(),
                should_stop: Callable[[], bool] | None = None,
                checkpoint: Callable[[], None] | None = None) -> SessionWindows:
    """The windows of the mix of `paths`, with each file's own level per
    window. `checkpoint` is called about once a minute of audio."""
    hop = round(params.hop_seconds * fingerprint.sample_rate)
    power: list[np.ndarray] = []
    blocks = mix_blocks(paths, fingerprint.sample_rate, hop, should_stop, power)
    if checkpoint is not None:
        blocks = _checkpointed(blocks, checkpoint, max(1, round(60 / params.hop_seconds)))
    out = embed_windows(blocks, fingerprint, params)
    levels = window_levels(power, len(out.valid), params.hops_per_window, len(paths))
    return dataclasses.replace(out, track_level_db=levels)


def embed_session(folder: Path, tracks: Sequence[Track], fingerprint: Fingerprint,
                  params: WindowParams = WindowParams(), cache_dir: Path | None = None,
                  should_stop: Callable[[], bool] | None = None) -> SessionWindows:
    """The windows of the session in `folder`, from the cache under
    `cache_dir` when the track files, fingerprint and parameters are the same
    as when the entry was written. Track files that aren't there are left out,
    as the job leaves them out."""
    paths = session_paths(folder, tracks, params)
    if not paths:
        raise FileNotFoundError(f"no track files to fingerprint under {folder} (mix {params.mix!r})")
    key = cache_key(paths, fingerprint, params)
    entry = None
    if cache_dir is not None:
        digest = hashlib.sha256(key.encode()).hexdigest()[:16]
        entry = cache_dir / folder.name / f"windows-{fingerprint.name}-{digest}.npz"
        cached = _load(entry, key, fingerprint.name, params)
        if cached is not None:
            return cached
    out = embed_paths(paths, fingerprint, params, should_stop)
    log.info("%s: %d windows (%d embedded) with %s in %.1f s", folder.name, len(out.valid), int(out.valid.sum()),
             fingerprint.name, out.seconds)
    if entry is not None:
        _save(entry, key, out)
    return out

