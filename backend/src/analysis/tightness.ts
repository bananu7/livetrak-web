// How tight a take is, read off the session beat map (analysis/beats.ts):
// beat variation (how much the tempo wobbles) and drift (the tempo at the end
// against the start). Pure functions over a sorted list of beat times; nothing
// is stored.
//
// Why not the spread of the beat intervals themselves: beat times come out of
// the tracker in steps of one analysis frame (~23 ms in beat maps of version
// 1, half that since), so at 120 BPM every interval is 500 ms give or take a
// whole 23 ms step, i.e. ±4.6% of pure rounding. Instead the tempo is measured over stretches of WINDOW_BEATS (8)
// beats, where the same rounding is well under 1%, and three things that are
// not the band's doing are kept out:
//
// - Halved and doubled beats. The tracker may skip a beat (an interval twice
//   as long) or tick twice per beat for a while (intervals half as long).
//   Every interval is compared with the take's usual (median) interval and
//   counted as the whole number of beats, or the fraction of one, it is
//   nearest to: 2 for a skipped beat, 1/2 for a double-time tick. A stretch is
//   8 beats' worth of them, so its tempo comes out the same either way. (A
//   take tracked at double time from start to end has no usual interval to
//   give that away: its stretches are 4 real beats long, nothing worse.)
// - Pauses. An interval over PAUSE_FACTOR (4.5) beats is a break in the
//   playing: the stretch under way is dropped and a new one starts after it.
// - The odd interval at the joins between the worker's 60-second chunks (about
//   one a minute), and any other one-off glitch. It lands in one stretch, so
//   it touches two neighbouring differences out of about thirty a minute; the
//   numbers below are medians and ignore it.
//
// The two numbers:
//
// - beatVariation: the median absolute difference in tempo between
//   neighbouring stretches, in percent of the take's tempo. "From one two-bar
//   stretch to the next the tempo typically moves by this much." Differences
//   between neighbours, not the spread around the average, so that a take
//   that steadily speeds up is not called unsteady: that is drift.
// - drift: the median tempo of the last third of the stretches against the
//   median of the first third, in percent; positive = sped up.
//
// A take needs MIN_WINDOWS (6) stretches, about 50 beats, for either.

import type { TakeTightness } from '../api/types.js';
import { MIN_BEATS, USUAL_WITHIN } from './beats.js';

// beats per stretch the tempo is measured over (the player's tempo line uses the same)
export const WINDOW_BEATS = 8;
// stretches a take needs before anything is said about it
export const MIN_WINDOWS = 6;
// an interval longer than this many usual beats is a pause
export const PAUSE_FACTOR = 4.5;

export type Beats = ArrayLike<number>;

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

// Index of the first beat at or after `time` (beats ascending).
function lowerBound(beats: Beats, time: number): number {
    let lo = 0, hi = beats.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (beats[mid] < time) lo = mid + 1; else hi = mid;
    }
    return lo;
}

// The intervals between the beats inside [start, end), in order.
export function intervalsBetween(beats: Beats, startSeconds: number, endSeconds: number): number[] {
    const lo = lowerBound(beats, startSeconds), hi = lowerBound(beats, endSeconds);
    const out: number[] = [];
    for (let i = lo + 1; i < hi; i++)
        out.push(beats[i] - beats[i - 1]);
    return out;
}

// A region's BPM from the beat map: 60 / the usual interval, 2 decimals; null
// under MIN_BEATS beats. The usual interval is the mean of those within
// USUAL_WITHIN of the median one. Not the median itself: beat times come in
// steps of one analysis frame, so at 136 BPM every interval is 441 ms give or
// take a step, the median is one of the two or three values the steps allow,
// and the BPM came out as 129.3, 136.1 or 143.5 and nothing in between. The
// mean of the same intervals is not stuck on those steps. The median still
// picks which intervals count, so a pause, a skipped beat (twice as long) or
// a double-time tick (half as long) is left out as before, and a region
// spanning two songs still reads as the one with more beats.
//
// The same rule as regionBpm()'s SQL in beats.ts, for when the beats are
// already in memory (routes/songStats.test.ts holds the two together).
export function intervalsBpm(intervals: number[]): number | null {
    if (intervals.length < MIN_BEATS - 1)
        return null;
    const middle = median(intervals);
    let sum = 0, count = 0;
    for (const d of intervals) {
        if (Math.abs(d - middle) <= USUAL_WITHIN * middle) {
            sum += d;
            count++;
        }
    }
    // none that near (as many beats at one tempo as at twice it): the median it is
    const usual = count > 0 ? sum / count : middle;
    return usual > 0 ? round2(60 / usual) : null;
}

export type TempoWindow = {
    bpm: number,
    // stretches with the same run number have no pause between them
    run: number,
};

// The tempo of each stretch of WINDOW_BEATS beats, in order (see the top of the file).
export function tempoWindows(intervals: number[]): TempoWindow[] {
    const positive = intervals.filter(d => d > 0);
    if (positive.length === 0)
        return [];
    const usual = median(positive);
    const windows: TempoWindow[] = [];
    let run = 0, units = 0, seconds = 0;
    for (const d of positive) {
        const ratio = d / usual;
        if (ratio > PAUSE_FACTOR) {
            run++;
            units = 0;
            seconds = 0;
            continue;
        }
        // how many beats this interval stands for: 2, 3.. for skipped beats,
        // 1/2, 1/3, 1/4 for double-time ticks; a sliver shorter than that
        // counts for its own length, which leaves the tempo as it is
        const beats = ratio >= 1.5 ? Math.round(ratio)
            : ratio >= 0.75 ? 1
            : ratio >= 0.2 ? 1 / Math.round(1 / ratio)
            : ratio;
        units += beats;
        seconds += d;
        if (units >= WINDOW_BEATS - 1e-9) {
            windows.push({ bpm: 60 * units / seconds, run });
            units = 0;
            seconds = 0;
        }
    }
    return windows;
}

// Beat variation and drift of the take whose beat intervals these are; null
// when it is too short to tell.
export function tightness(intervals: number[]): TakeTightness | null {
    const windows = tempoWindows(intervals);
    if (windows.length < MIN_WINDOWS)
        return null;
    const steps: number[] = [];
    for (let i = 1; i < windows.length; i++)
        if (windows[i].run === windows[i - 1].run)
            steps.push(Math.abs(windows[i].bpm - windows[i - 1].bpm));
    if (steps.length < MIN_WINDOWS - 2)
        return null;
    const tempo = median(windows.map(w => w.bpm));
    const third = Math.floor(windows.length / 3);
    const startBpm = median(windows.slice(0, third).map(w => w.bpm));
    const endBpm = median(windows.slice(-third).map(w => w.bpm));
    return {
        beatVariation: round2(median(steps) / tempo * 100),
        drift: round2((endBpm / startBpm - 1) * 100),
        startBpm: round2(startBpm),
        endBpm: round2(endBpm),
    };
}
