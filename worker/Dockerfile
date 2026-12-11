FROM python:3.12.16-slim-trixie

# ffmpeg decodes the recorder's m4a/AAC (and stray wav/mp3) for every analysis step.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    # numba (librosa) caches compiled functions; keep it somewhere writable
    NUMBA_CACHE_DIR=/tmp/numba \
    # One BLAS thread. numpy's OpenBLAS otherwise starts a thread per core, and
    # they spin while waiting for work: the job makes thousands of small numpy
    # calls a second next to ffmpeg, so the idle threads ate the pod's CPU limit
    # (measured in the pod on 10 min of one track: 17.6 s of CPU in Python and
    # 21.4 s wall, against 1.8 s and 9.2 s with one thread) and ffmpeg, which
    # does the real work, was throttled with them.
    OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --index-url https://pypi.org/simple --require-hashes -r requirements.txt

COPY livetrak_worker/ livetrak_worker/

RUN useradd --uid 1000 --no-create-home --shell /usr/sbin/nologin worker
USER 1000

CMD ["python", "-m", "livetrak_worker"]
