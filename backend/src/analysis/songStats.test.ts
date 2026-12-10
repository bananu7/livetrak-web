import { describe, expect, it } from 'vitest';
import type { SongTake, TakeType } from '../api/types.js';
import { songStats, tempoPercent, tempoReference } from './songStats.js';

type Take = Parameters<typeof songStats>[0][number];

const take = (sessionId: number, recordedAt: string | null, takeType: TakeType, bpm: number | null = null, confirmed = true): Take => ({
    sessionId, sessionFolder: `folder-${sessionId}`, sessionTitle: sessionId === 2 ? 'Friday' : null, recordedAt, bpm, confirmed, takeType,
});

describe('tempoReference', () => {
    const takes = [
        take(1, '2026-01-10T18:00:00.000Z', 'full', 100),
        take(2, '2026-02-14T18:00:00.000Z', 'full', 104),
        take(2, '2026-02-14T18:00:00.000Z', 'full', 131, false),          // the worker's guess
        take(3, '2026-03-01T18:00:00.000Z', 'partial', 140),
        take(3, '2026-03-01T18:00:00.000Z', 'full', null),                // no tempo measured
        take(4, '2026-03-08T18:00:00.000Z', 'full', 109),
    ];

    it("is the original recording's BPM when the song has one", () => {
        expect(tempoReference(96, takes)).toEqual({ source: 'original', bpm: 96 });
    });

    it('falls back to the median BPM of the confirmed full takes', () => {
        expect(tempoReference(null, takes)).toEqual({ source: 'confirmed-median', bpm: 104, takes: 3 });
        expect(tempoReference(null, takes.slice(0, 2))).toEqual({ source: 'confirmed-median', bpm: 102, takes: 2 });
    });

    it('is null when neither is there', () => {
        expect(tempoReference(null, [])).toBeNull();
        expect(tempoReference(null, [take(1, null, 'full', 120, false), take(1, null, 'false-start', 120)])).toBeNull();
    });
});

describe('tempoPercent', () => {
    const reference = { source: 'original', bpm: 120 } as const;
    const percent = (bpm: number | null): Pick<SongTake, 'tempoPercent' | 'tempoFolded'> => tempoPercent(bpm, reference);

    it('is the take against the reference, to one decimal', () => {
        expect(percent(120)).toEqual({ tempoPercent: 100, tempoFolded: null });
        expect(percent(124.8)).toEqual({ tempoPercent: 104, tempoFolded: null });
        expect(percent(113.33)).toEqual({ tempoPercent: 94.4, tempoFolded: null });
    });

    it('folds a take tracked at double or half time back, and says so', () => {
        expect(percent(244)).toEqual({ tempoPercent: 101.7, tempoFolded: 'halved' });
        expect(percent(59)).toEqual({ tempoPercent: 98.3, tempoFolded: 'doubled' });
        // a band really playing a third faster or slower is left alone
        expect(percent(160)).toEqual({ tempoPercent: 133.3, tempoFolded: null });
        expect(percent(90)).toEqual({ tempoPercent: 75, tempoFolded: null });
    });

    it('is null without a tempo or a reference', () => {
        expect(percent(null)).toEqual({ tempoPercent: null, tempoFolded: null });
        expect(tempoPercent(120, null)).toEqual({ tempoPercent: null, tempoFolded: null });
    });
});

describe('songStats', () => {
    it('is empty for a song nobody played', () => {
        expect(songStats([], null)).toEqual({
            firstPlayed: null, lastPlayed: null, sessionCount: 0, fullTakes: 0, partialTakes: 0, falseStarts: 0,
            sessions: [], tempoReference: null,
        });
    });

    it('counts takes by type and sessions by any take in them', () => {
        const stats = songStats([
            // newest first, as the song page has them
            take(3, null, 'full'),
            take(2, '2026-02-14T18:00:00.000Z', 'false-start'),
            take(2, '2026-02-14T18:00:00.000Z', 'full'),
            take(2, '2026-02-14T18:00:00.000Z', 'full'),
            take(5, '2026-01-20T18:00:00.000Z', 'false-start'),
            take(1, '2026-01-10T18:00:00.000Z', 'partial'),
        ], null);
        expect(stats).toMatchObject({
            // a session with only a false start still touched the song
            firstPlayed: '2026-01-10T18:00:00.000Z', lastPlayed: '2026-02-14T18:00:00.000Z',
            sessionCount: 4, fullTakes: 3, partialTakes: 1, falseStarts: 2,
        });
        // oldest first, the undated one last
        expect(stats.sessions.map(s => [s.sessionId, s.fullTakes, s.partialTakes, s.falseStarts])).toEqual([
            [1, 0, 1, 0], [5, 0, 0, 1], [2, 2, 0, 1], [3, 1, 0, 0],
        ]);
        expect(stats.sessions[2]).toEqual({
            sessionId: 2, sessionFolder: 'folder-2', sessionTitle: 'Friday', recordedAt: '2026-02-14T18:00:00.000Z',
            fullTakes: 2, partialTakes: 0, falseStarts: 1,
        });
    });

    it('has no dates when every session is undated', () => {
        expect(songStats([take(1, null, 'full')], null)).toMatchObject({ firstPlayed: null, lastPlayed: null, sessionCount: 1 });
    });
});
