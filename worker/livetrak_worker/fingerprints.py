"""Audio fingerprints: one vector per window of audio (`windows.Fingerprint`).

 - `chroma`: which pitch classes sound and which follow which. No model.
 - `chroma-ki`: the same made independent of key (a transposed take gives
   the same vector).
 - `mfcc`: timbre statistics, as a reference point: what it gets right, it
   gets right by sound rather than by song.
 - `clap`: CLAP audio embeddings (LAION's `larger_clap_music_and_speech`,
   exported to ONNX by Xenova), run with onnxruntime on the CPU.

The CLAP model is not in the repository or the image. `clap_model_path()`
names where it is expected, `download_clap_model()` fetches it from a pinned
revision, and nothing loads it before `verify_model` has checked its size and
SHA-256:

    python -m livetrak_worker.fingerprints --download-clap
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import urllib.request
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np

# --- chroma ----------------------------------------------------------------------------

CHROMA_SAMPLE_RATE = 22050
CHROMA_HOP = 2048          # 93 ms frames
CHROMA_LAG_SECONDS = 0.5   # "what follows what" is measured this far apart


def unit(x: np.ndarray, axis: int = -1) -> np.ndarray:
    """`x` scaled to length 1 along `axis`; zero stays zero."""
    norm = np.linalg.norm(x, axis=axis, keepdims=True)
    return x / np.maximum(norm, 1e-12)


def chroma_vector(chroma: np.ndarray, lag: int, key_invariant: bool = False) -> np.ndarray:
    """One window's chromagram (12, frames) as a vector.

    Two parts, each of length 1: the mean chroma (which notes), and the mean
    of `chroma[i, t] * chroma[j, t + lag]` (which notes follow which: chord
    changes, riffs), weighted the same.

    Transposing by `k` semitones rolls the first by `k` and the second by `k`
    along both axes. The key-invariant form keeps what such a roll cannot
    change: the magnitude of the Fourier transform along the roll (for the
    second part, taken along each diagonal `j - i = d`, which a roll maps
    onto itself).
    """
    frames = chroma.shape[1]
    lag = min(lag, max(frames - 1, 0))
    mean = chroma.mean(axis=1)
    follows = chroma[:, :frames - lag] @ chroma[:, lag:].T / max(frames - lag, 1)
    if key_invariant:
        # without the constant term: it only says how much sound there is
        mean = np.abs(np.fft.rfft(mean))[1:]
        idx = (np.arange(12)[:, None] + np.arange(12)[None, :]) % 12   # [i, d] -> j = i + d
        diagonals = follows[np.arange(12)[:, None], idx]               # [i, d]
        follows = np.abs(np.fft.rfft(diagonals, axis=0))[1:]           # (6, 12)
    return np.concatenate([unit(mean), unit(follows.ravel())]).astype(np.float32)


class ChromaFingerprint:
    sample_rate = CHROMA_SAMPLE_RATE
    def __init__(self, key_invariant: bool = False) -> None:
        self.key_invariant = key_invariant
        self.version = 2 if key_invariant else 1
        self.name = "chroma-ki" if key_invariant else "chroma"

    def embed(self, windows: np.ndarray) -> np.ndarray:
        import librosa

        lag = max(1, round(CHROMA_LAG_SECONDS * self.sample_rate / CHROMA_HOP))
        out = []
        for y in windows:
            chroma = librosa.feature.chroma_cqt(y=y, sr=self.sample_rate, hop_length=CHROMA_HOP)
            out.append(chroma_vector(chroma, lag, self.key_invariant))
        return np.stack(out)


# --- mfcc ------------------------------------------------------------------------------

class MfccFingerprint:
    """Mean and deviation over the window of MFCCs 1..19 (0, the level, left out)."""

    name = "mfcc"
    sample_rate = 22050
    version = 1

    def embed(self, windows: np.ndarray) -> np.ndarray:
        import librosa

        out = []
        for y in windows:
            m = librosa.feature.mfcc(y=y, sr=self.sample_rate, n_mfcc=20, hop_length=1024)[1:]
            out.append(np.concatenate([m.mean(axis=1), m.std(axis=1)]))
        return np.stack(out).astype(np.float32)


# --- CLAP: the model file -------------------------------------------------------------

CLAP_REPO = "Xenova/larger_clap_music_and_speech"
CLAP_REVISION = "e9fd5ac1dbf3280936a7fc3ec8a020453ff184db"
CLAP_FILE = "onnx/audio_model.onnx"
CLAP_BYTES = 281_749_092
CLAP_SHA256 = "3ecc72d27740e2a09ced20cf22fd6244122e5e506008763a0f368b3b4ff6eac8"
CLAP_URL = f"https://huggingface.co/{CLAP_REPO}/resolve/{CLAP_REVISION}/{CLAP_FILE}"


class ModelError(RuntimeError):
    """The model file is absent or is not the file that was pinned."""


def model_dir() -> Path:
    """`$LIVETRAK_MODEL_DIR`, or `livetrak-worker/models` under the user's cache."""
    if os.environ.get("LIVETRAK_MODEL_DIR"):
        return Path(os.environ["LIVETRAK_MODEL_DIR"]).expanduser()
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "livetrak-worker" / "models"


def clap_model_path() -> Path:
    return model_dir() / f"larger_clap_music_and_speech-{CLAP_REVISION[:12]}" / "audio_model.onnx"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def verify_model(path: Path, size: int = CLAP_BYTES, sha256: str = CLAP_SHA256) -> Path:
    """`path` if it is the pinned file (size, then SHA-256); `ModelError` if not."""
    if not path.is_file():
        raise ModelError(f"model file not found: {path} (python -m livetrak_worker.fingerprints --download-clap)")
    actual = path.stat().st_size
    if actual != size:
        raise ModelError(f"{path}: {actual} bytes, expected {size}; refusing to load it")
    digest = sha256_file(path)
    if digest != sha256:
        raise ModelError(f"{path}: sha256 {digest}, expected {sha256}; refusing to load it")
    return path


def download_clap_model(path: Path | None = None) -> Path:
    """Fetches the pinned file to `path` (default `clap_model_path()`) unless
    it is already there and verifies; a download that doesn't verify is deleted."""
    path = path or clap_model_path()
    try:
        return verify_model(path)
    except ModelError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}.part")
    try:
        with urllib.request.urlopen(CLAP_URL, timeout=60) as response, open(tmp, "wb") as f:
            while chunk := response.read(1 << 20):
                f.write(chunk)
        verify_model(tmp)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return path


# --- CLAP: the input features -----------------------------------------------------------
#
# Reimplements transformers' ClapFeatureExtractor for this model's
# preprocessor_config.json (same pinned revision), and nothing else of it:
# truncation "rand_trunc" (so the Slaney mel filters with Slaney
# normalisation; "fusion" would use HTK filters and four stacked mels),
# padding "repeatpad". Validated against the reference: see the README.

CLAP_SAMPLE_RATE = 48000
CLAP_MAX_SAMPLES = 480_000     # 10 s: nb_max_samples
CLAP_N_FFT = 1024              # fft_window_size
CLAP_HOP = 480                 # hop_length
CLAP_MELS = 64                 # feature_size
CLAP_FMIN, CLAP_FMAX = 50.0, 14000.0
CLAP_FRAMES = CLAP_MAX_SAMPLES // CLAP_HOP + 1   # 1001


def _slaney_hz_to_mel(hz: np.ndarray) -> np.ndarray:
    hz = np.asarray(hz, dtype=np.float64)
    mel = 3.0 * hz / 200.0
    log_region = hz >= 1000.0
    return np.where(log_region, 15.0 + np.log(np.maximum(hz, 1e-10) / 1000.0) * (27.0 / np.log(6.4)), mel)


def _slaney_mel_to_hz(mel: np.ndarray) -> np.ndarray:
    mel = np.asarray(mel, dtype=np.float64)
    return np.where(mel >= 15.0, 1000.0 * np.exp(np.log(6.4) / 27.0 * (mel - 15.0)), 200.0 * mel / 3.0)


def clap_mel_filters() -> np.ndarray:
    """(513, 64): triangles on the Slaney mel scale between 50 Hz and 14 kHz,
    each scaled by 2 / its width in Hz (Slaney normalisation)."""
    bins = np.linspace(0.0, CLAP_SAMPLE_RATE / 2, CLAP_N_FFT // 2 + 1)
    edges = _slaney_mel_to_hz(np.linspace(_slaney_hz_to_mel(np.array(CLAP_FMIN)),
                                          _slaney_hz_to_mel(np.array(CLAP_FMAX)), CLAP_MELS + 2))
    widths = np.diff(edges)
    slopes = edges[None, :] - bins[:, None]
    down = -slopes[:, :-2] / widths[:-1]
    up = slopes[:, 2:] / widths[1:]
    filters = np.maximum(0.0, np.minimum(down, up))
    return filters * (2.0 / (edges[2:] - edges[:-2]))


def clap_pad(wave: np.ndarray) -> np.ndarray:
    """"repeatpad": a short input is repeated a whole number of times, then
    zero-padded to 10 s. A longer one is refused: the reference crops it at
    random, and a fingerprint must not depend on chance."""
    n = len(wave)
    if n > CLAP_MAX_SAMPLES:
        raise ValueError(f"CLAP takes at most {CLAP_MAX_SAMPLES} samples (10 s at 48 kHz), got {n}")
    if n == 0:
        raise ValueError("CLAP needs at least one sample")
    if n < CLAP_MAX_SAMPLES:
        wave = np.tile(wave, CLAP_MAX_SAMPLES // n)
        wave = np.pad(wave, (0, CLAP_MAX_SAMPLES - len(wave)))
    return wave


_MEL: np.ndarray | None = None


def clap_features(windows: np.ndarray) -> np.ndarray:
    """(n, samples <= 480000) at 48 kHz -> (n, 1, 1001, 64) float32 log-mel in dB.

    Periodic Hann window of 1024, hop 480, frames centred with reflect
    padding; power spectrum; Slaney mel; `10 * log10(max(x, 1e-10))`, no
    clipping of the range (top_db is null).
    """
    global _MEL
    if _MEL is None:
        _MEL = clap_mel_filters()
    window = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(CLAP_N_FFT) / CLAP_N_FFT)
    out = np.empty((len(windows), 1, CLAP_FRAMES, CLAP_MELS), dtype=np.float32)
    starts = np.arange(CLAP_FRAMES) * CLAP_HOP
    for i, wave in enumerate(windows):
        padded = np.pad(clap_pad(np.asarray(wave, dtype=np.float64)), CLAP_N_FFT // 2, mode="reflect")
        frames = padded[starts[:, None] + np.arange(CLAP_N_FFT)[None, :]] * window
        power = np.abs(np.fft.rfft(frames, axis=1)) ** 2
        mel = np.maximum(power @ _MEL, 1e-10)
        out[i, 0] = 10.0 * np.log10(mel)
    return out


# --- CLAP: the model -----------------------------------------------------------------------

class ClapFingerprint:
    """512 numbers per window: the model's projected audio embedding
    (`audio_embeds`), as the graph gives it: not scaled to length 1, which
    is left to whoever compares them."""

    name = "clap"
    sample_rate = CLAP_SAMPLE_RATE
    version = 1

    def __init__(self, model: Path | None = None, threads: int | None = None) -> None:
        self.model = model or clap_model_path()
        self.threads = threads
        self._session: Any = None

    def session(self) -> Any:
        if self._session is None:
            verify_model(self.model)
            try:
                import onnxruntime as ort
            except ImportError as e:
                raise ModelError("onnxruntime is not installed: it is the `clap` extra (requirements-dev.txt has it)") from e
            options = ort.SessionOptions()
            if self.threads:
                options.intra_op_num_threads = self.threads
            self._session = ort.InferenceSession(str(self.model), options, providers=["CPUExecutionProvider"])
        return self._session

    def embed(self, windows: np.ndarray) -> np.ndarray:
        session = self.session()
        features = clap_features(windows)
        # one window at a time: the graph's memory grows with the batch, the speed doesn't
        out = [session.run(["audio_embeds"], {"input_features": features[i:i + 1]})[0] for i in range(len(features))]
        return np.concatenate(out).astype(np.float32)


FINGERPRINTS = {
    "chroma": lambda: ChromaFingerprint(),
    "chroma-ki": lambda: ChromaFingerprint(key_invariant=True),
    "mfcc": lambda: MfccFingerprint(),
    "clap": lambda: ClapFingerprint(),
}


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m livetrak_worker.fingerprints")
    ap.add_argument("--download-clap", action="store_true",
                    help=f"fetch the CLAP model to {clap_model_path()} and verify it")
    ap.add_argument("--verify-clap", action="store_true", help="check the model file that is there")
    args = ap.parse_args(argv)
    try:
        if args.download_clap:
            print(download_clap_model())
        elif args.verify_clap:
            print(verify_model(clap_model_path()))
        else:
            ap.print_help()
    except ModelError as e:
        print(e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
