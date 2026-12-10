// Waveform peaks written by the peaks worker (server/): audiowaveform's binary
// format, version 2, 8-bit, one channel. Next to each track:
//   TRACK01.peaks.dat           1024 samples per pixel
//   TRACK01.peaks-overview.dat  16384 samples per pixel

export type Peaks = {
    sampleRate: number,
    samplesPerPixel: number,
    // interleaved [min0, max0, min1, max1, ...], -128..127
    data: Int8Array,
};

const HEADER_BYTES = 24;

export function overviewPeaksFile(track: string): string {
    return track.replace(/\.[^.]+$/, '') + '.peaks-overview.dat';
}

export function fullPeaksFile(track: string): string {
    return track.replace(/\.[^.]+$/, '') + '.peaks.dat';
}

// Returns null for anything that isn't a v2, 8-bit, mono peaks file.
export function parsePeaks(buffer: ArrayBuffer): Peaks | null {
    if (buffer.byteLength < HEADER_BYTES)
        return null;
    const view = new DataView(buffer);
    const version = view.getInt32(0, true);
    const flags = view.getUint32(4, true);
    const sampleRate = view.getInt32(8, true);
    const samplesPerPixel = view.getInt32(12, true);
    const length = view.getUint32(16, true);
    const channels = view.getInt32(20, true);
    if (version !== 2 || (flags & 1) !== 1 || channels !== 1 || sampleRate <= 0 || samplesPerPixel <= 0)
        return null;
    if (buffer.byteLength < HEADER_BYTES + length * 2)
        return null;
    return { sampleRate, samplesPerPixel, data: new Int8Array(buffer, HEADER_BYTES, length * 2) };
}

export function peaksDuration(p: Peaks): number {
    return (p.data.length / 2) * p.samplesPerPixel / p.sampleRate;
}

// Reduces peaks to `width` pixel columns covering [start, end) seconds of the
// session. Columns before the start or past the end of the track are null.
export function peakColumns(p: Peaks, start: number, end: number, width: number): ({ min: number, max: number } | null)[] {
    const out: ({ min: number, max: number } | null)[] = new Array(width).fill(null);
    const span = end - start;
    if (width <= 0 || !(span > 0))
        return out;
    const pixels = p.data.length / 2;
    const peaksPerSecond = p.sampleRate / p.samplesPerPixel;
    for (let x = 0; x < width; x++) {
        const from = Math.floor((start + x / width * span) * peaksPerSecond);
        // always cover at least one peak, so zoomed-in columns aren't empty
        const to = Math.max(from + 1, Math.floor((start + (x + 1) / width * span) * peaksPerSecond));
        if (from >= pixels)
            break;
        if (to <= 0)
            continue;
        let min = 127, max = -128;
        for (let i = Math.max(0, from); i < Math.min(to, pixels); i++) {
            const lo = p.data[i * 2], hi = p.data[i * 2 + 1];
            if (lo < min) min = lo;
            if (hi > max) max = hi;
        }
        out[x] = { min, max };
    }
    return out;
}

// Session length: the longest known track. Sources are peak files and audio
// metadata; returns null while nothing is known.
export function sessionDuration(durations: Iterable<number>): number | null {
    let longest = 0;
    for (const d of durations)
        if (Number.isFinite(d) && d > longest)
            longest = d;
    return longest > 0 ? longest : null;
}
