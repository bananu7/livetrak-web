import { describe, expect, it } from 'vitest';
import { intervalsBetween, intervalsBpm, MIN_WINDOWS, tempoWindows, tightness, WINDOW_BEATS } from './tightness.js';

// beat times from intervals, starting at `start`
const beatsOf = (intervals: number[], start = 0) => intervals.reduce((out, d) => [...out, out[out.length - 1] + d], [start]);
const steady = (bpm: number, count: number) => Array.from({ length: count }, () => 60 / bpm);
// every 8 beats the band is at 120, then at 117.65 BPM, and back
const wobbly = (count: number) => Array.from({ length: count }, (_, i) => Math.floor(i / WINDOW_BEATS) % 2 ? 0.51 : 0.5);

describe('intervalsBetween and intervalsBpm', () => {
    const beats = beatsOf(steady(120, 20));    // 0, 0.5, .. 10

    it('takes the beats from the start up to, not including, the end', () => {
        expect(intervalsBetween(beats, 0, 2.5)).toEqual([0.5, 0.5, 0.5, 0.5]);    // beats 0..2
        expect(intervalsBetween(beats, 0.1, 2.6)).toEqual([0.5, 0.5, 0.5, 0.5]);  // beats 0.5..2.5
        expect(intervalsBetween(beats, 20, 30)).toEqual([]);
        expect(intervalsBetween(Float64Array.from(beats), 9.5, 99)).toEqual([0.5]);
        expect(intervalsBetween([], 0, 10)).toEqual([]);
    });

    it('gives 60 / the usual interval, and nothing under five beats', () => {
        expect(intervalsBpm([0.5, 0.5, 0.5, 0.5])).toBe(120);
        expect(intervalsBpm([0.5, 0.5, 0.5])).toBeNull();
        expect(intervalsBpm([0.5, 0.5, 9, 0.5, 0.25])).toBe(120);    // a pause and a double-time tick don't count
        expect(intervalsBpm([0.7, 0.7, 0.7, 0.7, 0.7])).toBe(85.71);
        expect(intervalsBpm([0, 0, 0, 0])).toBeNull();
    });

    it('averages the intervals near the median one, so the steps beat times come in do not show', () => {
        // 132.5 BPM in steps of one 23 ms frame: every interval is 19 or 20 frames
        const frame = 512 / 22050;
        const stepped = Array.from({ length: 200 }, (_, i) => Math.round(i * 60 / 132.5 / frame) * frame);
        const intervals = intervalsBetween(stepped, 0, 1000);
        expect(new Set(intervals.map(d => Math.round(d / frame)))).toEqual(new Set([19, 20]));
        expect(intervalsBpm(intervals)).toBeCloseTo(132.5, 1);
        // a take that speeds up from 100 to 120 BPM reads as its average, not as one end
        const faster = Array.from({ length: 100 }, (_, i) => 60 / (100 + i / 5));
        expect(intervalsBpm(faster)).toBeCloseTo(109.5, 0);
        // nothing near the median (as many beats at 60 as at 120 BPM): the median itself
        expect(intervalsBpm([0.5, 0.5, 1, 1])).toBe(80);
    });
});

describe('tempoWindows', () => {
    it('measures the tempo over stretches of eight beats', () => {
        expect(tempoWindows(steady(120, 17))).toEqual([{ bpm: 120, run: 0 }, { bpm: 120, run: 0 }]);
        expect(tempoWindows(steady(120, 7))).toEqual([]);
        expect(tempoWindows([])).toEqual([]);
    });

    it('counts a skipped beat as two and a double-time tick as half', () => {
        // 8 beats' worth each: one skipped beat; then all of it at double time
        const skipped = [0.5, 0.5, 1, 0.5, 0.5, 0.5, 0.5];
        const doubled = Array.from({ length: 16 }, () => 0.25);
        expect(tempoWindows([...steady(120, 16), ...skipped, ...doubled]).map(w => w.bpm)).toEqual([120, 120, 120, 120]);
    });

    it('starts again after a pause', () => {
        const windows = tempoWindows([...steady(120, 20), 30, ...steady(120, 16)]);
        // the 4 beats before the pause are dropped, not carried over it
        expect(windows.map(w => w.run)).toEqual([0, 0, 1, 1]);
        expect(windows.every(w => w.bpm === 120)).toBe(true);
    });
});

describe('tightness', () => {
    it('is zero variation and zero drift for a metronome', () => {
        expect(tightness(steady(120, 240))).toEqual({ beatVariation: 0, drift: 0, startBpm: 120, endBpm: 120 });
    });

    it('needs about fifty beats', () => {
        expect(tightness(steady(120, WINDOW_BEATS * MIN_WINDOWS - 1))).toBeNull();
        expect(tightness(steady(120, WINDOW_BEATS * MIN_WINDOWS))).not.toBeNull();
        expect(tightness([])).toBeNull();
    });

    it('reports how much the tempo moves between neighbouring stretches', () => {
        // 120 <-> 117.65 BPM: a step of 2.35 BPM every time, 1.98% of the 118.8 in between
        const t = tightness(wobbly(240))!;
        expect(t.beatVariation).toBe(1.98);
        expect(t.drift).toBe(0);
    });

    it('calls a steady speeding-up drift, not unsteadiness', () => {
        // 120 -> 126 BPM in a straight line over 240 beats
        const t = tightness(Array.from({ length: 240 }, (_, i) => 60 / (120 + 6 * i / 239)))!;
        expect(t.drift).toBeGreaterThan(3);
        expect(t.drift).toBeLessThan(4);
        expect(t.startBpm).toBeCloseTo(120.9, 0);
        expect(t.endBpm).toBeCloseTo(125.1, 0);
        expect(t.beatVariation).toBeLessThan(0.25);
        // slowing down is negative
        expect(tightness(Array.from({ length: 240 }, (_, i) => 60 / (126 - 6 * i / 239)))!.drift).toBeLessThan(-3);
    });

    it("isn't moved by the odd interval at the worker's chunk joins", () => {
        // one interval a minute (every 120th at 120 BPM) is off by a third of a beat
        const joined = (base: number[]) => base.map((d, i) => i % 120 === 60 ? d * 1.3 : d);
        expect(tightness(joined(steady(120, 480)))).toEqual({ beatVariation: 0, drift: 0, startBpm: 120, endBpm: 120 });
        // a band whose tempo wanders by a couple of percent (variation 1.8%): four joins move it by about 0.1
        const wandering = Array.from({ length: 480 }, (_, i) => 0.5 * (1 + 0.02 * Math.sin(i * 0.37) + 0.01 * Math.sin(i * 0.05)));
        const clean = tightness(wandering)!, withJoins = tightness(joined(wandering))!;
        expect(clean.beatVariation).toBeGreaterThan(1.5);
        expect(Math.abs(withJoins.beatVariation - clean.beatVariation)).toBeLessThan(0.15);
        expect(Math.abs(withJoins.drift - clean.drift)).toBeLessThan(0.1);
        // and a short one (a beat placed early) does no more
        const early = steady(120, 480).flatMap((d, i) => i % 120 === 60 ? [d * 0.3, d] : [d]);
        expect(tightness(early)).toEqual({ beatVariation: 0, drift: 0, startBpm: 120, endBpm: 120 });
    });

    it("isn't moved by halved and doubled beats", () => {
        const base = wobbly(240);
        // beats 40-80: every other beat skipped; beats 120-160: two ticks per beat
        const folded = base.flatMap((d, i) =>
            i >= 40 && i < 80 ? (i % 2 ? [] : [d + base[i + 1]])
            : i >= 120 && i < 160 ? [d / 2, d / 2]
            : [d]);
        expect(folded.length).not.toBe(base.length);
        expect(tightness(folded)).toEqual(tightness(base));
    });

    it('ignores a pause in the middle of a take', () => {
        expect(tightness([...steady(120, 100), 20, ...steady(120, 100)])).toEqual({ beatVariation: 0, drift: 0, startBpm: 120, endBpm: 120 });
    });

    it("stays low for a metronome whose beats are rounded to the tracker's 23 ms frames", () => {
        // 125 BPM: 480 ms a beat, about 20.7 frames, so single intervals come out as 20 or 21 frames (±2.4%)
        const hop = 512 / 22050;
        const beats = Array.from({ length: 400 }, (_, i) => Math.round(i * 0.48 / hop) * hop);
        const t = tightness(intervalsBetween(beats, 0, 1000))!;
        expect(t.beatVariation).toBeLessThan(0.7);
        expect(Math.abs(t.drift)).toBeLessThan(0.3);
        expect(t.startBpm).toBeCloseTo(125, 0);
    });
});
