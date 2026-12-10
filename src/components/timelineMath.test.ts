import { describe, expect, test } from 'vitest';
import { clamp, inView, songView, timeFromPointer, viewFraction } from './timelineMath';

describe('timeFromPointer', () => {
    const session = { start: 0, end: 3600 };

    test('maps position proportionally', () => {
        expect(timeFromPointer(150, 100, 200, session)).toBe(900);
    });

    test('clamps before the start of the track', () => {
        expect(timeFromPointer(50, 100, 200, session)).toBe(0);
    });

    test('clamps past the end of the track', () => {
        expect(timeFromPointer(1000, 100, 200, session)).toBe(3600);
    });

    test('handles zero-width track', () => {
        expect(timeFromPointer(150, 100, 0, session)).toBe(0);
    });
});

describe('timeFromPointer in a zoomed view', () => {
    const view = { start: 600, end: 800 };

    test('maps position within the view', () => {
        expect(timeFromPointer(150, 100, 200, view)).toBe(650);
    });

    test('clamps to the view, not the session', () => {
        expect(timeFromPointer(50, 100, 200, view)).toBe(600);
        expect(timeFromPointer(1000, 100, 200, view)).toBe(800);
    });
});

describe('songView', () => {
    test('pads the song on both sides', () => {
        expect(songView({ startSeconds: 100, endSeconds: 300 }, 3600)).toEqual({ start: 95, end: 305 });
    });

    test('stays inside the session', () => {
        expect(songView({ startSeconds: 2, endSeconds: 3598 }, 3600)).toEqual({ start: 0, end: 3600 });
    });

    test('a song past the known session length still gets a view', () => {
        const view = songView({ startSeconds: 4000, endSeconds: 4100 }, 3600);
        expect(view.end).toBeGreaterThan(view.start);
    });
});

describe('viewFraction', () => {
    const view = { start: 100, end: 300 };

    test('0 to 1 across the view, beyond it outside', () => {
        expect(viewFraction(100, view)).toBe(0);
        expect(viewFraction(150, view)).toBe(0.25);
        expect(viewFraction(300, view)).toBe(1);
        expect(viewFraction(50, view)).toBe(-0.25);
        expect(viewFraction(400, view)).toBe(1.5);
    });

    test('an empty view', () => {
        expect(viewFraction(5, { start: 5, end: 5 })).toBe(0);
    });

    test('inView includes the edges', () => {
        expect(inView(100, view)).toBe(true);
        expect(inView(300, view)).toBe(true);
        expect(inView(99.9, view)).toBe(false);
    });
});

describe('clamp', () => {
    test('clamps both ends', () => {
        expect(clamp(-1, 0, 10)).toBe(0);
        expect(clamp(11, 0, 10)).toBe(10);
        expect(clamp(5, 0, 10)).toBe(5);
    });
});
