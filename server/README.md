# livetrak peaks worker

Polls filebrowser for rehearsal folders (`YYMMDD_HHMMSS`) and uploads waveform
peak files next to every `TRACKxx` audio file that doesn't have them yet:

| File | Samples per pixel | Size for a 2 h track |
|---|---|---|
| `TRACK01.peaks.dat` | 1024 (~43 points/s) | ~0.6 MB |
| `TRACK01.peaks-overview.dat` | 16384 | ~40 KB |

The files use [audiowaveform's binary format](https://github.com/bbc/audiowaveform/blob/master/doc/DataFormat.md)
(version 2, 8-bit, mono mixdown, 44.1 kHz), readable with
[waveform-data.js](https://github.com/bbc/waveform-data.js).

## How it works

- Stateless: a track needs work if its peak files are missing from its folder.
- A folder is skipped until nothing in it has changed for `SETTLE_MINUTES`, so
  sessions still being uploaded are left alone.
- Newest sessions first, one track at a time. ffmpeg reads the track straight
  from filebrowser (range requests), and decoding streams, so memory stays flat.
- Uploads never overwrite: filebrowser answers 409 for existing files without
  `?override=true`, so the account only needs the **create** and **download**
  permissions.
- A track that fails to decode is skipped until its size changes or the worker restarts.

## Configuration

| Variable | Default | |
|---|---|---|
| `FILEBROWSER_URL` | required | e.g. `http://filebrowser.filebrowser.svc.cluster.local:8090/` |
| `FILEBROWSER_USERNAME` / `FILEBROWSER_PASSWORD` | required | create + download only |
| `POLL_INTERVAL_SECONDS` | 300 | |
| `SETTLE_MINUTES` | 15 | |
| `ONLY_FOLDERS` | | comma-separated folder names, for testing |
| `MAX_TRACKS_PER_RUN` | | cap per poll, for testing |
| `DRY_RUN_DIR` | | write peak files here instead of uploading |
| `RUN_ONCE` | | `1` = single pass, then exit |

## Development

```sh
npm run server:build
FILEBROWSER_URL=https://filebrowser.nova.banachewicz.pl/ \
FILEBROWSER_USERNAME=baitreader FILEBROWSER_PASSWORD=baitreader \
ONLY_FOLDERS=261206_104345 MAX_TRACKS_PER_RUN=1 DRY_RUN_DIR=/tmp/peaks RUN_ONCE=1 \
node server/dist/main.js
```

Requires `ffmpeg` on the PATH. The image is built from the repository root with
`docker build -f server/Dockerfile .` and published as `livetrak-peaks` on release tags.
