import { describe, expect, it } from 'vitest';
import { fakeZdt } from '../test/zdt.js';
import { parseZdtMarkers } from './zdt.js';

describe('parseZdtMarkers', () => {
    it('reads markers up to the first empty entry', () => {
        expect(parseZdtMarkers(fakeZdt([44100, 441000, 2646000]))).toEqual([44100, 441000, 2646000]);
        expect(parseZdtMarkers(fakeZdt([]))).toEqual([]);
    });

    it('reads at most 99 markers', () => {
        const many = Array.from({ length: 99 }, (_, i) => (i + 1) * 1000);
        expect(parseZdtMarkers(fakeZdt(many, 0x05D0 + 100 * 8))).toEqual(many);
    });

    it('tolerates short and garbage files', () => {
        expect(parseZdtMarkers(new Uint8Array(0))).toEqual([]);
        expect(parseZdtMarkers(new Uint8Array(100))).toEqual([]);
        // cut off in the middle of the second entry
        expect(parseZdtMarkers(fakeZdt([100, 200, 300], 0x05D0 + 12))).toEqual([100]);
        // a non-zero high word ends the list
        expect(parseZdtMarkers(fakeZdt([100, 200, 300], undefined, [0, 7]))).toEqual([100]);
    });

    it('works on a view into a larger buffer', () => {
        const inner = fakeZdt([500]);
        const outer = new Uint8Array(inner.length + 16);
        outer.set(inner, 16);
        expect(parseZdtMarkers(outer.subarray(16))).toEqual([500]);
    });
});
