import { describe, expect, test } from 'vitest';
import { tempoAt, tempoCurve, tempoRange } from './tempoCurve';

// `count` beats `interval` seconds apart, from `start`
const steady = (start: number, interval: number, count: number) =>
    Array.from({ length: count }, (_, i) => start + i * interval);

describe('tempoCurve', () => {
    test('a steady beat is one flat run', () => {
        const curve = tempoCurve(steady(100, 0.5, 20));
        expect(curve).toHaveLength(1);
        expect(curve[0]).toHaveLength(20);
        expect(curve[0][0].time).toBe(100);
        for (const p of curve[0])
            expect(p.bpm).toBeCloseTo(120);
    });

    test('follows a tempo change', () => {
        const slow = steady(0, 0.6, 20);                       // 100 BPM
        const fast = steady(slow[19] + 0.5, 0.5, 20);          // 120 BPM
        const [run] = tempoCurve([...slow, ...fast]);
        expect(run[2].bpm).toBeCloseTo(100);
        expect(run[37].bpm).toBeCloseTo(120);
        expect(run[20].bpm).toBeGreaterThan(100);
        expect(run[20].bpm).toBeLessThan(120);
    });

    test('smooths out jitter in single beats', () => {
        // beats alternately 20 ms early and late: 130 or 111 BPM beat to beat
        const beats = steady(0, 0.5, 40).map((t, i) => t + (i % 2 ? 0.02 : -0.02));
        const [run] = tempoCurve(beats);
        for (const p of run.slice(4, -4))
            expect(Math.abs(p.bpm - 120)).toBeLessThan(2);
    });

    test('breaks the line at a pause', () => {
        const curve = tempoCurve([...steady(0, 0.5, 10), ...steady(20, 0.5, 10)]);
        expect(curve.map(run => run.length)).toEqual([10, 10]);
        expect(curve[1][0].time).toBe(20);
        expect(curve[0][9].bpm).toBeCloseTo(120);
    });

    test('too few beats, or none', () => {
        expect(tempoCurve([])).toEqual([]);
        expect(tempoCurve([1])).toEqual([]);
        expect(tempoCurve([1, 1])).toEqual([]);
    });
});

describe('tempoRange', () => {
    test('a steady tempo gets the minimum span around it', () => {
        const range = tempoRange(tempoCurve(steady(0, 0.5, 20)), 12)!;
        expect(range.min).toBeCloseTo(114);
        expect(range.max).toBeCloseTo(126);
    });

    test('a wide curve gets a margin', () => {
        const range = tempoRange([[{ time: 0, bpm: 100 }, { time: 1, bpm: 140 }]])!;
        expect(range.min).toBeCloseTo(96);
        expect(range.max).toBeCloseTo(144);
    });

    test('null without points', () => {
        expect(tempoRange([])).toBeNull();
    });
});

describe('tempoAt', () => {
    const curve = [
        [{ time: 0, bpm: 100 }, { time: 1, bpm: 110 }, { time: 2, bpm: 120 }],
        [{ time: 10, bpm: 90 }, { time: 11, bpm: 95 }],
    ];

    test('the nearest beat in the run', () => {
        expect(tempoAt(curve, 0)).toBe(100);
        expect(tempoAt(curve, 0.4)).toBe(100);
        expect(tempoAt(curve, 0.6)).toBe(110);
        expect(tempoAt(curve, 2)).toBe(120);
        expect(tempoAt(curve, 10.9)).toBe(95);
    });

    test('null between and outside runs', () => {
        expect(tempoAt(curve, 5)).toBeNull();
        expect(tempoAt(curve, -1)).toBeNull();
        expect(tempoAt(curve, 12)).toBeNull();
        expect(tempoAt([], 1)).toBeNull();
    });
});
