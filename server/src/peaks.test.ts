import { describe, expect, test } from 'vitest';
import { PeakAccumulator, S16leSplitter, decodeDat, encodeDat } from './peaks.js';

describe('PeakAccumulator', () => {
    test('min/max per pixel, scaled to 8 bits', () => {
        const acc = new PeakAccumulator(3);
        acc.push(Int16Array.from([0, 256, -512, 32767, -32768, 1000]));
        acc.push(Int16Array.from([-256]));  // partial last pixel
        const peaks = acc.finish(44100);
        expect(Array.from(peaks.data)).toEqual([-2, 1, -128, 127, -1, -1]);
        expect(peaks.samplesPerPixel).toBe(3);
        expect(peaks.sampleRate).toBe(44100);
    });

    test('pixels span push() boundaries', () => {
        const acc = new PeakAccumulator(4);
        acc.push(Int16Array.from([2560]));
        acc.push(Int16Array.from([-2560, 0]));
        acc.push(Int16Array.from([5120, 256]));
        expect(Array.from(acc.finish(48000).data)).toEqual([-10, 20, 1, 1]);
    });

    test('grows past the initial buffer', () => {
        const acc = new PeakAccumulator(1);
        acc.push(new Int16Array(5000).fill(256));
        expect(acc.finish(44100).data.length).toBe(10000);
    });

    test('empty input gives no pixels', () => {
        expect(new PeakAccumulator(10).finish(44100).data.length).toBe(0);
    });

    test('rejects bad samplesPerPixel', () => {
        expect(() => new PeakAccumulator(0)).toThrow();
    });
});

describe('encodeDat / decodeDat', () => {
    test('writes the audiowaveform v2 header and round-trips', () => {
        const peaks = { sampleRate: 44100, samplesPerPixel: 512, data: Int8Array.from([-3, 4, -128, 127]) };
        const bytes = encodeDat(peaks);
        const view = new DataView(bytes.buffer);
        expect(bytes.length).toBe(24 + 4);
        expect([view.getInt32(0, true), view.getUint32(4, true), view.getInt32(8, true),
            view.getInt32(12, true), view.getUint32(16, true), view.getInt32(20, true)])
            .toEqual([2, 1, 44100, 512, 2, 1]);
        const decoded = decodeDat(bytes);
        expect(decoded.channels).toBe(1);
        expect(Array.from(decoded.data)).toEqual([-3, 4, -128, 127]);
    });
});

describe('S16leSplitter', () => {
    test('reassembles samples split across chunks', () => {
        const pcm = new Uint8Array(new Int16Array([1, -2, 300, -32768]).buffer);
        const s = new S16leSplitter();
        const out = [
            ...s.split(pcm.subarray(0, 3)),
            ...s.split(pcm.subarray(3, 4)),
            ...s.split(pcm.subarray(4, 7)),
            ...s.split(pcm.subarray(7)),
        ];
        expect(out).toEqual([1, -2, 300, -32768]);
    });
});
