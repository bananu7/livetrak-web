import { describe, expect, it } from 'vitest';
import type { SessionNote, SessionRegion } from '../../backend/src/api/types';
import { MIN_SONG_SECONDS, dragEdge, edgeLimits, editView, followPlayhead, noteInput, notesList, playheadLeft, shortDate } from './playerState';

const region = (id: number, startSeconds: number, endSeconds: number): SessionRegion => ({
    id, startSeconds, endSeconds, songId: null, songTitle: null, source: 'auto',
    confidence: null, confirmedBy: null, confirmedAt: null, bpm: null, takeType: null, suggestion: null,
});

const note = (id: number, atSeconds: number | null, regionId: number | null): SessionNote => ({
    id, regionId, atSeconds, authorId: 'u', authorName: 'kuba', body: `note ${id}`,
    createdAt: '2026-11-15T10:00:00Z', updatedAt: '2026-11-15T10:00:00Z',
});

describe('edgeLimits', () => {
    const regions = [region(1, 100, 200), region(2, 300, 400), region(3, 500, 600)];

    it('stops at the neighbouring songs', () => {
        expect(edgeLimits(regions, regions[1], 1000)).toEqual({ minStart: 200, maxEnd: 500 });
    });

    it('runs to the session ends without neighbours', () => {
        expect(edgeLimits(regions, regions[0], 1000)).toEqual({ minStart: 0, maxEnd: 300 });
        expect(edgeLimits(regions, regions[2], 1000)).toEqual({ minStart: 400, maxEnd: 1000 });
    });

    it('never cuts a song that runs past the known length', () => {
        expect(edgeLimits([region(1, 100, 1200)], region(1, 100, 1200), 1000).maxEnd).toBe(1200);
    });
});

describe('dragEdge', () => {
    const limits = { minStart: 50, maxEnd: 500 };
    const bounds = { startSeconds: 100, endSeconds: 200 };

    it('moves one edge and rounds to a tenth', () => {
        expect(dragEdge(bounds, 'start', 80.04, limits)).toEqual({ startSeconds: 80, endSeconds: 200 });
        expect(dragEdge(bounds, 'end', 250.06, limits)).toEqual({ startSeconds: 100, endSeconds: 250.1 });
    });

    it('stops at the limits', () => {
        expect(dragEdge(bounds, 'start', 0, limits).startSeconds).toBe(50);
        expect(dragEdge(bounds, 'end', 900, limits).endSeconds).toBe(500);
    });

    it('keeps the minimum length', () => {
        expect(dragEdge(bounds, 'start', 199, limits).startSeconds).toBe(200 - MIN_SONG_SECONDS);
        expect(dragEdge(bounds, 'end', 101, limits).endSeconds).toBe(100 + MIN_SONG_SECONDS);
    });
});

describe('editView', () => {
    it('leaves at least 20 s around a short song', () => {
        expect(editView({ startSeconds: 100, endSeconds: 160 }, 1000)).toEqual({ start: 80, end: 180 });
    });

    it('leaves 15% around a long one', () => {
        expect(editView({ startSeconds: 1000, endSeconds: 1400 }, 3000)).toEqual({ start: 940, end: 1460 });
    });
});

describe('followPlayhead', () => {
    const regions = [region(1, 100, 200), region(2, 300, 400)];
    const view = { start: 95, end: 205 };

    it('keeps the view while the playhead is in it', () => {
        expect(followPlayhead(view, 150, regions)).toEqual({ kind: 'keep' });
        expect(followPlayhead(undefined, 350, regions)).toEqual({ kind: 'keep' });
    });

    it('moves to the song the playhead is in', () => {
        expect(followPlayhead(view, 310, regions)).toEqual({ kind: 'select', regionId: 2 });
    });

    it('goes out to the whole session between songs', () => {
        expect(followPlayhead(view, 250, regions)).toEqual({ kind: 'whole' });
    });
});

describe('playheadLeft', () => {
    const stopped = { time: 150, playing: false, regionId: 1 };

    it('is false while the playhead stays where it was', () => {
        expect(playheadLeft(stopped, stopped)).toBe(false);
    });

    it('is true once a stopped playhead is put somewhere else', () => {
        expect(playheadLeft(stopped, { ...stopped, time: 160 })).toBe(true);
    });

    it('is false while playing on inside the same song, and on the tick that starts or stops it', () => {
        const playing = { time: 150, playing: true, regionId: 1 };
        expect(playheadLeft(playing, { ...playing, time: 150.1 })).toBe(false);
        expect(playheadLeft(stopped, { ...playing, time: 150.1 })).toBe(false);
        expect(playheadLeft(playing, { ...stopped, time: 150.2 })).toBe(false);
    });

    it('is true in another song or in a gap, playing or not', () => {
        const playing = { time: 199.9, playing: true, regionId: 1 };
        expect(playheadLeft(playing, { ...playing, time: 200, regionId: null })).toBe(true);
        expect(playheadLeft(playing, { ...playing, time: 300, regionId: 2 })).toBe(true);
        expect(playheadLeft({ ...stopped, regionId: null }, { ...stopped, regionId: 1 })).toBe(true);
    });
});

describe('notesList', () => {
    const regions = [region(1, 100, 200)];

    it('puts session notes first, then notes and markers by time', () => {
        const items = notesList([note(1, 150, null), note(2, null, null), note(3, null, 1)], [50, 150], regions);
        expect(items.map(i => i.key)).toEqual(['n2', 'm0', 'n3', 'n1', 'm1']);
    });

    it('places a song note at its song start', () => {
        const [item] = notesList([note(3, null, 1)], [], regions);
        expect(item).toMatchObject({ kind: 'note', time: 100, region: { id: 1 } });
    });
});

describe('noteInput', () => {
    const playing = region(1, 100, 200);

    it('attaches to the playhead, the song or the session', () => {
        expect(noteInput('time', 123.456, playing)).toEqual({ atSeconds: 123.5, regionId: null });
        expect(noteInput('song', 123, playing)).toEqual({ atSeconds: null, regionId: 1 });
        expect(noteInput('session', 123, playing)).toEqual({ atSeconds: null, regionId: null });
    });

    it('falls back to the session for a song note outside songs', () => {
        expect(noteInput('song', 50, null)).toEqual({ atSeconds: null, regionId: null });
    });
});

describe('shortDate', () => {
    const now = new Date('2026-12-10T12:00:00');

    it('leaves the year out for this year', () => {
        expect(shortDate('2026-11-15T12:00:00', now)).toBe('15 Nov');
        expect(shortDate('2025-11-15T12:00:00', now)).toBe('15 Nov 2025');
    });
});
