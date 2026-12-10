import { describe, expect, it } from 'vitest';
import type { Song, SongTake } from '../../backend/src/api/types';
import {
    agoLabel, chartPoints, formatPercent, formatSigned, formatTempo, metricValue, niceTicks, NOT_PLAYED_DAYS, parseOriginalBpm,
    referenceLabel, scale, sessionMedians, songsOverview, timeDomain, timeTicks, valueDomain,
} from './stats';

const DAY = 86400e3;
// local noon, so the day is the same in any time zone the tests run in
const at = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12).getTime();
const iso = (year: number, month: number, day: number) => new Date(at(year, month, day)).toISOString();

let nextId = 1;
function take(sessionId: number, recordedAt: string | null, extra: Partial<SongTake> = {}): SongTake {
    return {
        regionId: nextId++, sessionId, sessionFolder: `folder-${sessionId}`, sessionTitle: null, recordedAt,
        startSeconds: 0, endSeconds: 200, bpm: 120, source: 'manual', confirmed: true, takeType: 'full',
        tempoPercent: 100, tempoFolded: null, tightness: { beatVariation: 1, drift: 0, startBpm: 120, endBpm: 120 }, ...extra,
    };
}

describe('chart points', () => {
    const takes = [
        // newest first, as the song page has them
        take(3, null, { tempoPercent: 99 }),
        take(2, iso(2026, 2, 14), { tempoPercent: 104, startSeconds: 900 }),
        take(2, iso(2026, 2, 14), { tempoPercent: 102, startSeconds: 100, tightness: null }),
        take(2, iso(2026, 2, 14), { tempoPercent: 110, takeType: 'false-start', startSeconds: 50, tightness: null }),
        take(1, iso(2026, 1, 10), { tempoPercent: 98, tightness: { beatVariation: 2.5, drift: -3, startBpm: 120, endBpm: 116.4 } }),
        take(1, iso(2026, 1, 10), { tempoPercent: null, bpm: null, takeType: 'partial', tightness: { beatVariation: 4, drift: 6, startBpm: 100, endBpm: 106 } }),
    ];

    it('reads the value of each metric off a take', () => {
        expect(metricValue(takes[4], 'tempo')).toBe(98);
        expect(metricValue(takes[4], 'variation')).toBe(2.5);
        expect(metricValue(takes[4], 'drift')).toBe(-3);
        expect(metricValue(takes[2], 'variation')).toBeNull();
        expect(metricValue(takes[5], 'tempo')).toBeNull();
    });

    it('draws full takes oldest first, and counts the ones without a date', () => {
        const { points, undated } = chartPoints(takes, 'tempo', false);
        expect(points.map(p => p.value)).toEqual([98, 102, 104]);
        expect(points.every(p => !p.short)).toBe(true);
        expect(points[0].time).toBe(at(2026, 1, 10));
        expect(undated).toBe(1);
    });

    it('adds partial takes and false starts when the filter asks, marked as short', () => {
        expect(chartPoints(takes, 'tempo', true).points.map(p => [p.value, p.short])).toEqual([[98, false], [110, true], [102, false], [104, false]]);
        expect(chartPoints(takes, 'drift', true).points.map(p => [p.value, p.short])).toEqual([[-3, false], [6, true], [0, false]]);
    });

    it('leaves out takes without a value: no tightness without a beat map', () => {
        expect(chartPoints(takes, 'variation', false).points.map(p => p.value)).toEqual([2.5, 1]);
        expect(chartPoints([], 'tempo', true)).toEqual({ points: [], undated: 0 });
    });

    it('takes the median per session for the progress line', () => {
        const { points } = chartPoints(takes, 'tempo', true);
        expect(sessionMedians(points)).toEqual([
            { sessionId: 1, time: at(2026, 1, 10), value: 98, takes: 1 },
            { sessionId: 2, time: at(2026, 2, 14), value: 104, takes: 3 },
        ]);
        expect(sessionMedians([])).toEqual([]);
    });
});

describe('axes', () => {
    it('picks round ticks that cover the values', () => {
        expect(niceTicks(96, 108)).toEqual([95, 100, 105, 110]);
        expect(niceTicks(0, 2)).toEqual([0, 0.5, 1, 1.5, 2]);
        expect(niceTicks(-3.2, 5.9)).toEqual([-5, -2.5, 0, 2.5, 5, 7.5]);
        expect(niceTicks(0, 37)).toEqual([0, 10, 20, 30, 40]);
        expect(niceTicks(5, 5)).toEqual([5]);
    });

    it('keeps the reference value in view and never zooms in past the least span', () => {
        expect(valueDomain([104, 108], 100, 10)).toEqual([100, 110]);
        expect(valueDomain([96, 99], 100, 10)).toEqual([90, 100]);
        expect(valueDomain([99, 101], 100, 10)).toEqual([95, 105]);
        expect(valueDomain([80, 125], 100, 10)).toEqual([80, 125]);
        // a magnitude starts at zero and grows upward
        expect(valueDomain([0.4, 0.9], 0, 2)).toEqual([0, 2]);
        expect(valueDomain([], 0, 2)).toEqual([0, 2]);
    });

    it('gives the dates some air, and a single date a day each way', () => {
        expect(timeDomain([])).toBeNull();
        expect(timeDomain([at(2026, 1, 10)])).toEqual([at(2026, 1, 10) - DAY, at(2026, 1, 10) + DAY]);
        const [min, max] = timeDomain([at(2026, 1, 1), at(2026, 1, 26)])!;
        expect(min).toBe(at(2026, 1, 1) - DAY);
        expect(max).toBe(at(2026, 1, 26) + DAY);
    });

    it('labels days, months or years, whichever fits', () => {
        expect(timeTicks(at(2026, 1, 9), at(2026, 1, 11)).map(t => t.label)).toEqual(['10 Jan', '11 Jan']);
        expect(timeTicks(at(2026, 1, 1), at(2026, 2, 1)).map(t => t.label)).toEqual(['2 Jan', '9 Jan', '16 Jan', '23 Jan', '30 Jan']);
        expect(timeTicks(at(2025, 11, 20), at(2026, 3, 10)).map(t => t.label)).toEqual(['Dec 2025', 'Jan 2026', 'Feb 2026', 'Mar 2026']);
        expect(timeTicks(at(2025, 1, 20), at(2026, 12, 10)).map(t => t.label)).toEqual(['Jul 2025', 'Jan 2026', 'Jul 2026']);
        expect(timeTicks(at(2019, 6, 1), at(2026, 6, 1)).map(t => t.label)).toEqual(['2020', '2022', '2024', '2026']);
        // ticks sit at local midnight on the day they name
        const [tick] = timeTicks(at(2026, 1, 9), at(2026, 1, 10));
        expect(new Date(tick.time).getHours()).toBe(0);
        expect(new Date(tick.time).getDate()).toBe(10);
        expect(timeTicks(at(2026, 1, 1), at(2028, 1, 1)).length).toBeLessThanOrEqual(6);
    });

    it('scales values to pixels', () => {
        const y = scale([90, 110], [200, 0]);
        expect([y(90), y(100), y(110)]).toEqual([200, 100, 0]);
        expect(scale([5, 5], [0, 100])(5)).toBe(50);
    });
});

describe('words', () => {
    it('formats percentages, changes and tempos', () => {
        expect(formatPercent(104.2)).toBe('104.2%');
        expect(formatPercent(100)).toBe('100%');
        expect(formatPercent(0.456, 2)).toBe('0.46%');
        expect(formatPercent(null)).toBeNull();
        expect(formatSigned(3.14)).toBe('+3.1%');
        expect(formatSigned(-2)).toBe('−2%');
        expect(formatSigned(0.04)).toBe('0%');
        expect(formatSigned(-0.04)).toBe('0%');
        expect(formatSigned(null)).toBeNull();
        expect(formatTempo(120)).toBe('120 BPM');
        expect(formatTempo(117.46)).toBe('117.5 BPM');
    });

    it('says which tempo reference is in use', () => {
        expect(referenceLabel({ source: 'original', bpm: 120 })).toBe('the original recording (120 BPM)');
        expect(referenceLabel({ source: 'confirmed-median', bpm: 117.5, takes: 6 })).toBe("the median of this song's 6 confirmed full takes (117.5 BPM)");
        expect(referenceLabel({ source: 'confirmed-median', bpm: 98, takes: 1 })).toBe("the median of this song's one confirmed full take (98 BPM)");
        expect(referenceLabel(null)).toBeNull();
    });

    it('says how long ago', () => {
        const now = at(2026, 12, 10);
        expect(agoLabel(now, now)).toBe('today');
        expect(agoLabel(now - DAY, now)).toBe('yesterday');
        expect(agoLabel(now - 13 * DAY, now)).toBe('13 days ago');
        expect(agoLabel(now - 61 * DAY, now)).toBe('8 weeks ago');
        expect(agoLabel(now - 200 * DAY, now)).toBe('6 months ago');
        expect(agoLabel(now - 800 * DAY, now)).toBe('2 years ago');
        expect(agoLabel(now + DAY, now)).toBe('today');
    });

    it('reads the original BPM the editor typed', () => {
        expect(parseOriginalBpm('120')).toBe(120);
        expect(parseOriginalBpm(' 117.456 ')).toBe(117.46);
        expect(parseOriginalBpm('92,5')).toBe(92.5);
        expect(parseOriginalBpm('')).toBeNull();
        expect(parseOriginalBpm('  ')).toBeNull();
        for (const bad of ['fast', '12', '401', '-120', '1e2', '120 bpm'])
            expect(parseOriginalBpm(bad), bad).toBeUndefined();
        expect(parseOriginalBpm('20')).toBe(20);
        expect(parseOriginalBpm('400')).toBe(400);
    });
});

describe('songs overview', () => {
    const now = at(2026, 12, 10);
    const song = (id: number, title: string, fullTakes: number, lastPlayedDaysAgo: number | null, addedDaysAgo: number): Song => ({
        id, title, notes: null, regionCount: fullTakes, fullTakes, partialTakes: 0, falseStarts: 0,
        sessionCount: Math.min(fullTakes, 3), lastPlayedAt: lastPlayedDaysAgo === null ? null : new Date(now - lastPlayedDaysAgo * DAY).toISOString(),
        createdAt: new Date(now - addedDaysAgo * DAY).toISOString(),
        artist: null, release: null, year: null, mbRecordingId: null, mbReleaseId: null, coverUrl: null, spotifyUrl: null, youtubeUrl: null, originalBpm: null,
    });
    const songs = [
        song(1, 'Alpha', 12, 3, 400),
        song(2, 'Beta', 30, 90, 300),
        song(3, 'Gamma', 0, null, 2),          // added, never played
        song(4, 'Delta', 12, NOT_PLAYED_DAYS, 200),
        song(5, 'Epsilon', 1, 200, 5),
        song(6, 'Zeta', 0, 61, 100),           // only false starts, two months ago
    ];

    it('ranks the most played by full takes, leaving out songs never played in full', () => {
        expect(songsOverview(songs, now).mostPlayed.map(s => s.title)).toEqual(['Beta', 'Alpha', 'Delta', 'Epsilon']);
        expect(songsOverview(songs, now, 2).mostPlayed.map(s => s.title)).toEqual(['Beta', 'Alpha']);
    });

    it('lists the newest songs first', () => {
        expect(songsOverview(songs, now, 3).recentlyAdded.map(s => s.title)).toEqual(['Gamma', 'Epsilon', 'Zeta']);
    });

    it('lists songs last played over two months ago, longest ago first', () => {
        // Delta was played exactly at the limit: not yet "a while". Gamma was never played at all.
        expect(songsOverview(songs, now).notPlayedLately.map(s => s.title)).toEqual(['Epsilon', 'Beta', 'Zeta']);
    });

    it('is empty for no songs, and leaves the list as it was', () => {
        expect(songsOverview([], now)).toEqual({ mostPlayed: [], recentlyAdded: [], notPlayedLately: [] });
        const before = songs.map(s => s.id);
        songsOverview(songs, now);
        expect(songs.map(s => s.id)).toEqual(before);
    });
});
