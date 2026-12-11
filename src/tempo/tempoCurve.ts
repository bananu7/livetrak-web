// The tempo line of a song: how the tempo moves through it, from the beat
// times the analysis worker tracked.

export type TempoPoint = { time: number, bpm: number };

// Beats averaged over for each point. Beat times are quantised to the
// tracker's frames (12 or 23 ms), so the tempo between two neighbouring beats
// jitters by several BPM; over 8 beats that is well under one.
export const TEMPO_WINDOW_BEATS = 8;

// A pause this many times longer than the usual beat is a break in the
// playing, not a slow beat: the line stops there and starts again after it.
const GAP_FACTOR = 2.5;

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The tempo at each beat, averaged over the `windowBeats` around it (fewer at
// the edges). One array of points per unbroken run of beats; `beats` are
// ascending times in seconds.
export function tempoCurve(beats: number[], windowBeats: number = TEMPO_WINDOW_BEATS): TempoPoint[][] {
    if (beats.length < 2)
        return [];
    const intervals = beats.slice(1).map((b, i) => b - beats[i]);
    const usual = median(intervals.filter(d => d > 0));
    if (!(usual > 0))
        return [];

    const runs: number[][] = [[beats[0]]];
    for (let i = 1; i < beats.length; i++) {
        const d = intervals[i - 1];
        if (d <= 0)
            continue; // a repeated beat
        if (d > usual * GAP_FACTOR)
            runs.push([]);
        runs[runs.length - 1].push(beats[i]);
    }

    const half = Math.max(1, Math.floor(windowBeats / 2));
    const segments: TempoPoint[][] = [];
    for (const run of runs) {
        if (run.length < 2)
            continue;
        segments.push(run.map((time, i) => {
            const lo = Math.max(0, i - half);
            const hi = Math.min(run.length - 1, i + half);
            return { time, bpm: 60 * (hi - lo) / (run[hi] - run[lo]) };
        }));
    }
    return segments;
}

// The BPM range for the line's vertical axis: what the curve covers plus a
// margin, and never less than `minSpan` so that a steady tempo draws as a
// flat line instead of magnified wobble. Null without points.
export function tempoRange(segments: TempoPoint[][], minSpan: number = 12): { min: number, max: number } | null {
    let min = Infinity, max = -Infinity;
    for (const segment of segments)
        for (const p of segment) {
            if (p.bpm < min) min = p.bpm;
            if (p.bpm > max) max = p.bpm;
        }
    if (min > max)
        return null;
    const span = Math.max((max - min) * 1.2, minSpan);
    const mid = (min + max) / 2;
    return { min: mid - span / 2, max: mid + span / 2 };
}

// The tempo at `time`: that of the nearest beat in the run it falls in, or
// null between runs and outside them.
export function tempoAt(segments: TempoPoint[][], time: number): number | null {
    for (const segment of segments) {
        if (time < segment[0].time || time > segment[segment.length - 1].time)
            continue;
        let lo = 0, hi = segment.length - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (segment[mid].time <= time) lo = mid; else hi = mid;
        }
        return (time - segment[lo].time <= segment[hi].time - time ? segment[lo] : segment[hi]).bpm;
    }
    return null;
}
