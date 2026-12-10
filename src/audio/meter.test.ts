import { describe, expect, test } from 'vitest'
import { STEREO_SIDE_OFFSET_DB, meterHeight } from './meter'

// What an analyser with the default window (-100 to -30 dB) reports for a bin at this level.
function byteForDb(db: number): number {
    return Math.max(0, Math.min(255, Math.floor(255 / 70 * (db + 100))));
}

// A spectrum of 1024 bins: `filled` of them at `db`, the rest empty.
function spectrum(db: number, filled = 1024): Uint8Array {
    const bins = new Uint8Array(1024);
    bins.fill(byteForDb(db), 0, filled);
    return bins;
}

// The meter as it was before this module: the RMS of the bins, at most 100.
function plainRms(bins: Uint8Array): number {
    let sum = 0;
    for (const b of bins)
        sum += b * b;
    return Math.min(Math.sqrt(sum / bins.length), 100);
}

describe('meterHeight', () => {
    test('a mono meter is the RMS of the bins', () => {
        const bins = Uint8Array.from({ length: 1024 }, (_, i) => (i * 37) % 120);
        expect(meterHeight(bins)).toBe(plainRms(bins));
        expect(meterHeight(spectrum(-80))).toBe(72);
        expect(meterHeight(spectrum(-60, 256))).toBe(72.5);
    })

    test('silence is 0, for mono and for a stereo side', () => {
        expect(meterHeight(new Uint8Array(1024))).toBe(0);
        expect(meterHeight(new Uint8Array(1024), STEREO_SIDE_OFFSET_DB)).toBe(0);
    })

    test('a loud signal stops at 100', () => {
        expect(meterHeight(spectrum(-30))).toBe(100);
        expect(meterHeight(spectrum(-30), STEREO_SIDE_OFFSET_DB)).toBe(100);
    })

    test('the stereo offset is 3.01 dB', () => {
        expect(STEREO_SIDE_OFFSET_DB).toBeCloseTo(3.0103, 4);
    })

    test('the sides of a wide stereo pair read what one bar reads for their downmix', () => {
        // Sides with nothing in common: the downmix (L + R) / 2 is 3.01 dB under either.
        for (const sideDb of [-85, -77.3, -70, -62.5]) {
            for (const filled of [1024, 300, 20]) {
                const side = meterHeight(spectrum(sideDb, filled), STEREO_SIDE_OFFSET_DB);
                const oneBar = meterHeight(spectrum(sideDb - STEREO_SIDE_OFFSET_DB, filled));
                // the bytes are whole numbers, so the two can be up to one byte step apart
                expect(Math.abs(side - oneBar)).toBeLessThanOrEqual(1);
            }
        }
    })

    test('two identical sides each read lower than one bar fed either of them', () => {
        const bins = spectrum(-75, 400);
        const side = meterHeight(bins, STEREO_SIDE_OFFSET_DB);
        const oneBar = meterHeight(bins);
        expect(side).toBeLessThan(oneBar);
        // 3.01 dB is 11 byte steps, over the 400 bins of 1024 that hold anything
        expect(oneBar - side).toBeCloseTo(3.0103 * 255 / 70 * Math.sqrt(400 / 1024), 5);
    })

    test('a signal on one side only shows on that side only', () => {
        const left = meterHeight(spectrum(-70, 500), STEREO_SIDE_OFFSET_DB);
        const right = meterHeight(new Uint8Array(1024), STEREO_SIDE_OFFSET_DB);
        expect(left).toBeGreaterThan(50);
        expect(right).toBe(0);
    })

    test('bins within the offset of the floor count as empty', () => {
        // -98 dB is 7 byte steps above the floor, less than the offset's 11
        expect(meterHeight(spectrum(-98))).toBe(7);
        expect(meterHeight(spectrum(-98), STEREO_SIDE_OFFSET_DB)).toBe(0);
    })
})
