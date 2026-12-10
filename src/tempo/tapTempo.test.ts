import { describe, expect, it } from 'vitest';
import { addTap, TAP_KEEP, TAP_RESET_MS, tapBpm } from './tapTempo';

const tapAll = (times: number[]) => times.reduce(addTap, [] as number[]);

describe('tap tempo', () => {
    it('has no tempo before the second tap', () => {
        expect(tapBpm([])).toBeNull();
        expect(tapBpm(tapAll([1000]))).toBeNull();
        expect(tapBpm(tapAll([1000, 1500]))).toBe(120);
    });

    it('averages the taps, so one sloppy tap in the middle changes nothing', () => {
        expect(tapBpm(tapAll([0, 500, 1000, 1500, 2000]))).toBe(120);
        expect(tapBpm(tapAll([0, 500, 1080, 1500, 2000]))).toBe(120);
        expect(tapBpm(tapAll([0, 652, 1304, 1957, 2609]))).toBe(92);
    });

    it('starts over after a pause', () => {
        const taps = tapAll([0, 500, 1000, 1000 + TAP_RESET_MS + 1]);
        expect(taps).toEqual([1000 + TAP_RESET_MS + 1]);
        expect(tapBpm(taps)).toBeNull();
        // exactly the limit still counts (30 BPM)
        expect(tapBpm(tapAll([0, TAP_RESET_MS]))).toBe(30);
    });

    it('follows the latest taps when the tempo is corrected', () => {
        // 16 taps at 100 BPM, then 16 at 120
        const slow = Array.from({ length: 16 }, (_, i) => i * 600);
        const fast = Array.from({ length: 16 }, (_, i) => 9000 + 600 + i * 500);
        const taps = tapAll([...slow, ...fast]);
        expect(taps.length).toBe(TAP_KEEP);
        expect(tapBpm(taps)).toBe(120);
    });

    it('ignores a clock that goes backwards', () => {
        expect(addTap([1000, 1500], 1500)).toEqual([1500]);
        expect(addTap([1000, 1500], 900)).toEqual([900]);
    });

    it('does not change the taps it was given', () => {
        const taps = [0, 500];
        addTap(taps, 1000);
        expect(taps).toEqual([0, 500]);
    });
});
