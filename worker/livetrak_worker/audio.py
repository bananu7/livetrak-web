"""Streaming audio decode through ffmpeg.

Sessions are 1-3 hours per track and the pod has ~2 GiB of RAM, so audio is
never decoded into one array at full rate: ffmpeg writes raw PCM to a pipe and
callers consume it chunk by chunk. Only bounded spans (tempo analysis, capped
to a few minutes) are ever collected in memory.
"""

from __future__ import annotations

import subprocess
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path

import numpy as np

# Recordings are 44.1 kHz; peaks are decoded at this rate so every peak file
# shares one time base (the player's marker code assumes it too).
PEAKS_SAMPLE_RATE = 44100

# ~0.4 s of mono s16 at 44.1 kHz per read: small enough to stay cheap in RAM,
# large enough that numpy's per-call overhead doesn't matter.
CHUNK_BYTES = 1 << 15


class DecodeError(RuntimeError):
    pass


class Interrupted(Exception):
    """Raised when the worker was asked to stop in the middle of a job."""


def ffmpeg_args(path: Path, sample_rate: int, start: float | None = None, duration: float | None = None) -> list[str]:
    args = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error"]
    # -ss/-t before -i: input seeking. Fast, and since ffmpeg 2.1 still
    # sample-accurate when decoding (accurate_seek is on by default).
    if start is not None and start > 0:
        args += ["-ss", f"{start:.3f}"]
    if duration is not None:
        args += ["-t", f"{duration:.3f}"]
    args += [
        "-i", str(path),
        "-vn", "-ac", "1", "-ar", str(sample_rate),
        "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1",
    ]
    return args


def stream_pcm(
    path: Path,
    sample_rate: int,
    *,
    start: float | None = None,
    duration: float | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> Iterator[np.ndarray]:
    """Yields mono int16 chunks of `path` resampled to `sample_rate`.

    ffmpeg downmixes to mono and resamples, so all tracks (mono, the
    recorder's stereo pairs, wav/mp3 strays) look the same here. stderr goes
    to a temp file rather than a pipe so a chatty ffmpeg can't deadlock us.
    """
    with tempfile.TemporaryFile() as err:
        # start_new_session: a Ctrl-C / SIGTERM is for the worker to handle
        # (release the job); it must not kill ffmpeg behind our back.
        proc = subprocess.Popen(
            ffmpeg_args(path, sample_rate, start, duration),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err,
            start_new_session=True,
        )
        assert proc.stdout is not None
        carry = b""
        try:
            while True:
                if should_stop is not None and should_stop():
                    raise Interrupted()
                data = proc.stdout.read(CHUNK_BYTES)
                if not data:
                    break
                data = carry + data
                even = len(data) & ~1
                carry = data[even:]
                if even:
                    yield np.frombuffer(data[:even], dtype="<i2")
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.stdout.close()
            code = proc.wait()
        if code != 0:
            err.seek(0)
            tail = err.read()[-2000:].decode("utf-8", "replace").strip()
            raise DecodeError(f"ffmpeg exited with {code} for {path.name}: {tail}")


def decode_span(path: Path, sample_rate: int, start: float, duration: float,
                should_stop: Callable[[], bool] | None = None) -> np.ndarray:
    """Decodes [start, start+duration) to a float32 array in -1..1.

    Only for bounded spans: memory is duration * sample_rate * 4 bytes
    (5 min at 22.05 kHz = 26 MB).
    """
    chunks = list(stream_pcm(path, sample_rate, start=start, duration=duration, should_stop=should_stop))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0
