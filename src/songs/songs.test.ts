import { describe, expect, it } from 'vitest';
import type { MetadataCandidate, Song, SongDetail, SongMetadata, SongNote, SongTake } from '../../backend/src/api/types';
import {
    candidateLine, candidatePatch, formatClock, formatDay, formatLength, formatRange, sessionHref, sessionName, songByline,
    countTakes, shortTakesLabel, sortSongs, spotifyEmbedUrl, takeCountLabel, takeOf, takeTypeHint, takeTypeLabel, visibleTakes, youtubeEmbedUrl,
} from './songs';

const NO_METADATA: SongMetadata = {
    artist: null, release: null, year: null, mbRecordingId: null, mbReleaseId: null,
    coverUrl: null, spotifyUrl: null, youtubeUrl: null, originalBpm: null,
};

const song = (id: number, title: string, regionCount = 0): Song =>
    ({
        id, title, notes: null, regionCount, fullTakes: regionCount, partialTakes: 0, falseStarts: 0,
        sessionCount: 0, lastPlayedAt: null, createdAt: '2026-01-01T00:00:00.000Z', ...NO_METADATA,
    });

function take(regionId: number, extra: Partial<SongTake> = {}): SongTake {
    return {
        regionId, sessionId: 1, sessionFolder: '261206_104345', sessionTitle: null, recordedAt: null,
        startSeconds: 0, endSeconds: 60, bpm: null, source: 'auto', confirmed: false, takeType: 'full',
        tempoPercent: null, tempoFolded: null, tightness: null, ...extra,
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

    it('badges only the takes that are not full', () => {
        expect(takeTypeLabel('full')).toBeNull();
        expect(takeTypeLabel(null)).toBeNull();     // a region without a song
        expect(takeTypeLabel('partial')).toBe('partial');
        expect(takeTypeLabel('false-start')).toBe('false start');
        expect(takeTypeHint('full')).toBeNull();
        expect(takeTypeHint(null)).toBeNull();
        expect(takeTypeHint('partial')).toMatch(/half/);
        expect(takeTypeHint('false-start')).toMatch(/30 seconds/);
    });

    it('lists full takes unless asked for the short ones too', () => {
        const takes = [take(1), take(2, { takeType: 'false-start' }), take(3, { takeType: 'partial' }), take(4), take(5, { takeType: 'false-start' })];
        expect(visibleTakes(takes, false).map(t => t.regionId)).toEqual([1, 4]);
        expect(visibleTakes(takes, true)).toEqual(takes);
        expect(countTakes(takes)).toEqual({ fullTakes: 2, partialTakes: 1, falseStarts: 2 });
        expect(countTakes([])).toEqual({ fullTakes: 0, partialTakes: 0, falseStarts: 0 });
    });

    it('sums up the takes that are not full', () => {
        expect(shortTakesLabel({ partialTakes: 0, falseStarts: 0 })).toBeNull();
        expect(shortTakesLabel({ partialTakes: 2, falseStarts: 0 })).toBe('2 partial');
        expect(shortTakesLabel({ partialTakes: 0, falseStarts: 1 })).toBe('1 false start');
        expect(shortTakesLabel({ partialTakes: 1, falseStarts: 3 })).toBe('1 partial, 3 false starts');
        // a Song from the list has the same counts
        expect(shortTakesLabel({ ...song(1, 'Alpha', 4), partialTakes: 1 })).toBe('1 partial');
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
        const detail: SongDetail = {
            ...NO_METADATA, id: 1, title: 'A', notes: null, typicalSeconds: 60, takes: [take(1), take(2, { startSeconds: 90 })], sessionNotes: [],
            stats: { firstPlayed: null, lastPlayed: null, sessionCount: 1, fullTakes: 2, partialTakes: 0, falseStarts: 0, sessions: [], tempoReference: null },
        };
        expect(takeOf(detail, note(1, 2))?.startSeconds).toBe(90);
        expect(takeOf(detail, note(1, 3))).toBeUndefined();
        expect(sessionHref(12)).toBe('#/session/12');
        expect(sessionHref(12, 0)).toBe('#/session/12');
        expect(sessionHref(12, 754.46)).toBe('#/session/12?t=754.5');
    });
});

describe('songByline', () => {
    it('joins what is known of artist, release and year', () => {
        expect(songByline({ artist: 'Black Sabbath', release: 'Paranoid', year: 1970 })).toBe('Black Sabbath · Paranoid (1970)');
        expect(songByline({ artist: 'Black Sabbath', release: null, year: 1970 })).toBe('Black Sabbath · 1970');
        expect(songByline({ artist: null, release: 'Paranoid', year: null })).toBe('Paranoid');
        expect(songByline({ artist: 'Black Sabbath', release: null, year: null })).toBe('Black Sabbath');
        expect(songByline(NO_METADATA)).toBeNull();
    });
});

describe('embed URLs', () => {
    it('are built from the stored form of the links', () => {
        expect(spotifyEmbedUrl('https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV'))
            .toBe('https://open.spotify.com/embed/track/1jzDzZWeSDBg5fhNc3tczV');
        expect(spotifyEmbedUrl('https://open.spotify.com/album/6r7LZXAVueS5DqdrvXJJK7'))
            .toBe('https://open.spotify.com/embed/album/6r7LZXAVueS5DqdrvXJJK7');
        expect(youtubeEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'))
            .toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
    });

    it('are null for anything else, so nothing else gets framed', () => {
        for (const bad of [null, '', 'https://evil.example/', 'javascript:alert(1)',
            'https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV?si=x', 'https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV/../../x',
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ&autoplay=1', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ"onload="x'] ) {
            expect(spotifyEmbedUrl(bad), String(bad)).toBeNull();
            expect(youtubeEmbedUrl(bad), String(bad)).toBeNull();
        }
    });
});

describe('MusicBrainz candidates', () => {
    const candidate: MetadataCandidate = {
        recordingId: '32c7dd3a-eecf-4a5c-8d84-b66a1b71707c', title: 'Paranoid', artist: 'Black Sabbath',
        releaseId: 'b3f77052-8b22-4e50-84fe-c5e803fdc407', release: 'Axe Attack', year: 1980, score: 100,
    };

    it('are listed by artist, release and year', () => {
        expect(candidateLine(candidate)).toBe('Black Sabbath · Axe Attack (1980)');
        expect(candidateLine({ ...candidate, release: null, releaseId: null, year: null })).toBe('Black Sabbath');
    });

    it('set the artist, release, year and ids when picked, never the title', () => {
        expect(candidatePatch(candidate)).toEqual({
            artist: 'Black Sabbath', release: 'Axe Attack', year: 1980,
            mbRecordingId: '32c7dd3a-eecf-4a5c-8d84-b66a1b71707c', mbReleaseId: 'b3f77052-8b22-4e50-84fe-c5e803fdc407',
        });
    });
});
