import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '../../backend/src/api/types'
import { formatLength, groupByYear, matchesFilter, recordedDate, UNDATED } from './sessionList'

function session(id: number, recordedAt: string | null, songTitles: string[] = []): SessionSummary {
    return {
        id, folder: `folder${id}`, recordedAt, title: null, goldenAt: null,
        trackCount: 0, regionCount: 0, noteCount: 0, songTitles, durationSeconds: null,
    };
}

describe('formatLength', () => {
    it('writes hours and minutes', () => {
        expect(formatLength(110 * 60)).toBe('1h50m');
        expect(formatLength(65 * 60)).toBe('1h05m');
        expect(formatLength(3 * 3600)).toBe('3h00m');
    });

    it('writes minutes alone under an hour, rounded', () => {
        expect(formatLength(45 * 60 + 20)).toBe('45m');
        expect(formatLength(59 * 60 + 40)).toBe('1h00m');
        expect(formatLength(10)).toBe('0m');
    });

    it('shows a dash when unknown', () => {
        expect(formatLength(null)).toBe('—');
        expect(formatLength(NaN)).toBe('—');
        expect(formatLength(-1)).toBe('—');
    });
});

describe('recordedDate', () => {
    it('formats the local date, or null if undated', () => {
        const local = new Date(2026, 11, 6, 10, 43).toISOString();
        expect(recordedDate(session(1, local))).toBe('2026-12-06');
        expect(recordedDate(session(1, null))).toBeNull();
    });
});

describe('groupByYear', () => {
    it('groups by local year in the given order, undated last', () => {
        const list = [
            session(1, new Date(2026, 11, 6).toISOString()),
            session(2, null),
            session(3, new Date(2026, 0, 2).toISOString()),
            session(4, new Date(2025, 5, 1).toISOString()),
        ];
        expect(groupByYear(list).map(g => [g.year, g.sessions.map(s => s.id)])).toEqual([
            ['2026', [1, 3]],
            ['2025', [4]],
            [UNDATED, [2]],
        ]);
    });

    it('returns no groups for no sessions', () => {
        expect(groupByYear([])).toEqual([]);
    });
});

describe('matchesFilter', () => {
    const s = session(7, null, ['Low Tide', 'Static']);

    it('matches song titles and the folder, ignoring case', () => {
        expect(matchesFilter(s, 'low')).toBe(true);
        expect(matchesFilter(s, ' STATIC ')).toBe(true);
        expect(matchesFilter(s, 'folder7')).toBe(true);
        expect(matchesFilter(s, 'glass')).toBe(false);
    });

    it('matches everything when blank', () => {
        expect(matchesFilter(s, '  ')).toBe(true);
    });
});
