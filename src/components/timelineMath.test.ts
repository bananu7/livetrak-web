import { describe, expect, test } from 'vitest';
import { clamp, timeFromPointer } from './timelineMath';

describe('timeFromPointer', () => {
    test('maps position proportionally', () => {
        expect(timeFromPointer(150, 100, 200, 3600)).toBe(900);
    });

    test('clamps before the start of the track', () => {
        expect(timeFromPointer(50, 100, 200, 3600)).toBe(0);
    });

    test('clamps past the end of the track', () => {
        expect(timeFromPointer(1000, 100, 200, 3600)).toBe(3600);
    });

    test('handles zero-width track', () => {
        expect(timeFromPointer(150, 100, 0, 3600)).toBe(0);
    });
});

describe('clamp', () => {
    test('clamps both ends', () => {
        expect(clamp(-1, 0, 10)).toBe(0);
        expect(clamp(11, 0, 10)).toBe(10);
        expect(clamp(5, 0, 10)).toBe(5);
    });
});
