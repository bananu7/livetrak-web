import { describe, expect, it } from 'vitest';
import type { Song, SongDetail, SongNote, SongTake } from '../../backend/src/api/types';
import {
    formatClock, formatDay, formatLength, formatRange, sessionHref, sessionName, sortSongs, takeCountLabel, takeOf,
} from './songs';

const song = (id: number, title: string, regionCount = 0): Song => ({ id, title, notes: null, regionCount });

function take(regionId: number, extra: Partial<SongTake> = {}): SongTake {
    return {
        regionId, sessionId: 1, sessionFolder: '261206_104345', sessionTitle: null, recordedAt: null,
        startSeconds: 0, endSeconds: 60, bpm: null, source: 'auto', confirmed: false, ...extra,
    };
}

function note(id: number, regionId: number): SongNote {
    return {
        id, sessionId: 1, sessionFolder: '261206_104345', sessionTitle: null, recordedAt: null, regionId,
        atSeconds: null, authorId: null, authorName: null, body: 'x', createdAt: '', updatedAt: '',
    };
}

describe('songs', () => {
    it('sorts A–Z ignoring case and accents', () => {
        const sorted = sortSongs([song(1, 'zebra'), song(2, 'Éclair'), song(3, 'alpha'), song(4, 'Beta'), song(5, 'Alpha')]);
        expect(sorted.map(s => s.id)).toEqual([3, 5, 4, 2, 1]);
    });

    it('labels take counts', () => {
        expect(takeCountLabel(0)).toBe('no takes');
        expect(takeCountLabel(1)).toBe('1 take');
        expect(takeCountLabel(12)).toBe('12 takes');
    });

    it('formats times', () => {
        expect(formatClock(0)).toBe('0:00');
        expect(formatClock(65.9)).toBe('1:05');
        expect(formatClock(3723)).toBe('1:02:03');
        expect(formatClock(-3)).toBe('0:00');
        expect(formatRange(100, 300.5)).toBe('1:40–5:00');
        expect(formatLength(100.4, 300.6)).toBe('3:20');
    });

    it('formats days in local time', () => {
        expect(formatDay(null)).toBeNull();
        expect(formatDay('nonsense')).toBeNull();
        const d = new Date(2026, 11, 6, 10, 43);
        expect(formatDay(d.toISOString())).toBe('2026-12-06');
    });

    it('names sessions and finds takes', () => {
        expect(sessionName(take(1))).toBe('261206_104345');
        expect(sessionName(take(1, { sessionTitle: 'Friday' }))).toBe('Friday');
        const detail: SongDetail = { id: 1, title: 'A', notes: null, takes: [take(1), take(2, { startSeconds: 90 })], sessionNotes: [] };
        expect(takeOf(detail, note(1, 2))?.startSeconds).toBe(90);
        expect(takeOf(detail, note(1, 3))).toBeUndefined();
        expect(sessionHref(12)).toBe('#/session/12');
        expect(sessionHref(12, 0)).toBe('#/session/12');
        expect(sessionHref(12, 754.46)).toBe('#/session/12?t=754.5');
    });
});
