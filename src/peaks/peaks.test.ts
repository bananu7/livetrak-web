import { describe, expect, test } from 'vitest';
import { fullPeaksFile, overviewPeaksFile, parsePeaks, peakColumns, peaksDuration, sessionDuration } from './peaks';

function datFile(data: number[], { sampleRate = 44100, spp = 16384, version = 2, flags = 1, channels = 1 } = {}): ArrayBuffer {
    const buf = new ArrayBuffer(24 + data.length);
    const v = new DataView(buf);
    v.setInt32(0, version, true);
    v.setUint32(4, flags, true);
    v.setInt32(8, sampleRate, true);
    v.setInt32(12, spp, true);
    v.setUint32(16, data.length / 2, true);
    v.setInt32(20, channels, true);
    new Int8Array(buf, 24).set(data);
    return buf;
}

describe('overviewPeaksFile', () => {
    test('replaces the extension', () => {
        expect(overviewPeaksFile('TRACK09_10.m4a')).toBe('TRACK09_10.peaks-overview.dat');
        expect(fullPeaksFile('TRACK09_10.m4a')).toBe('TRACK09_10.peaks.dat');
    });
});

describe('parsePeaks', () => {
    test('reads the worker format', () => {
        const p = parsePeaks(datFile([-3, 4, -128, 127], { spp: 1024 }))!;
        expect(p.samplesPerPixel).toBe(1024);
        expect(Array.from(p.data)).toEqual([-3, 4, -128, 127]);
    });

    test('rejects other variants and truncated files', () => {
        expect(parsePeaks(datFile([0, 0], { version: 1 }))).toBeNull();
        expect(parsePeaks(datFile([0, 0], { flags: 0 }))).toBeNull();
        expect(parsePeaks(datFile([0, 0, 0, 0], { channels: 2 }))).toBeNull();
        expect(parsePeaks(datFile([0, 0]).slice(0, 25))).toBeNull();
        expect(parsePeaks(new ArrayBuffer(4))).toBeNull();
    });
});

describe('peaksDuration', () => {
    test('pixels * samples per pixel / rate', () => {
        expect(peaksDuration(parsePeaks(datFile(new Array(20).fill(0), { sampleRate: 100, spp: 50 }))!)).toBe(5);
    });
});

describe('peakColumns', () => {
    // 1 peak per second: sampleRate 100, spp 100
    const p = parsePeaks(datFile([-1, 1, -2, 2, -3, 3, -4, 4], { sampleRate: 100, spp: 100 }))!;

    test('merges peaks into wider columns', () => {
        expect(peakColumns(p, 0, 4, 2)).toEqual([{ min: -2, max: 2 }, { min: -4, max: 4 }]);
    });

    test('a shorter track leaves the rest of the session empty', () => {
        expect(peakColumns(p, 0, 8, 4)).toEqual([{ min: -2, max: 2 }, { min: -4, max: 4 }, null, null]);
    });

    test('more columns than peaks repeats peaks instead of leaving gaps', () => {
        expect(peakColumns(p, 0, 4, 8).every(c => c !== null)).toBe(true);
    });

    test('a window inside the track shows just that part', () => {
        expect(peakColumns(p, 1, 3, 2)).toEqual([{ min: -2, max: 2 }, { min: -3, max: 3 }]);
    });

    test('a window reaching before the start or past the end is empty there', () => {
        expect(peakColumns(p, -2, 6, 4)).toEqual([null, { min: -2, max: 2 }, { min: -4, max: 4 }, null]);
    });

    test('degenerate sizes', () => {
        expect(peakColumns(p, 0, 4, 0)).toEqual([]);
        expect(peakColumns(p, 0, 0, 2)).toEqual([null, null]);
    });
});

describe('sessionDuration', () => {
    test('longest finite duration, or null', () => {
        expect(sessionDuration([10, NaN, Infinity, 30, 20])).toBe(30);
        expect(sessionDuration([])).toBeNull();
        expect(sessionDuration([NaN])).toBeNull();
    });
});
