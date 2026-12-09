import { describe, expect, test } from 'vitest';
import { LEVELS, peakFileName, planFolder, rehearsalFoldersNewestFirst } from './plan.js';
import type { Entry } from './filebrowser.js';

const file = (name: string, modified = '2026-12-06T10:00:00Z', size = 1000): Entry => ({ name, isDir: false, size, modified });
const dir = (name: string): Entry => ({ name, isDir: true, size: 0, modified: '2026-01-01T00:00:00Z' });
const NOW = new Date('2026-12-09T12:00:00Z');
const SETTLE = 15 * 60 * 1000;

describe('peakFileName', () => {
    test('replaces the audio extension', () => {
        expect(peakFileName('TRACK09_10.m4a', LEVELS[0])).toBe('TRACK09_10.peaks.dat');
        expect(peakFileName('TRACK01.m4a', LEVELS[1])).toBe('TRACK01.peaks-overview.dat');
    });
});

describe('planFolder', () => {
    test('lists tracks missing any level, ignoring non-track files', () => {
        const plan = planFolder([
            file('PRJDATA.ZDT'), file('tracks.json'), file('take.mp3'),
            file('TRACK01.m4a'), file('TRACK01.peaks.dat'), file('TRACK01.peaks-overview.dat'),
            file('TRACK02.m4a'), file('TRACK02.peaks.dat'),
            file('TRACK09_10.m4a'),
        ], NOW, SETTLE);
        expect(plan.kind).toBe('work');
        if (plan.kind !== 'work') return;
        expect(plan.jobs.map(j => [j.track, j.missing.map(l => l.suffix)])).toEqual([
            ['TRACK02.m4a', ['.peaks-overview.dat']],
            ['TRACK09_10.m4a', ['.peaks.dat', '.peaks-overview.dat']],
        ]);
    });

    test('done when every track has all levels', () => {
        expect(planFolder([file('TRACK01.m4a'), file('TRACK01.peaks.dat'), file('TRACK01.peaks-overview.dat')], NOW, SETTLE))
            .toEqual({ kind: 'done' });
    });

    test('waits while files are still changing', () => {
        const plan = planFolder([file('TRACK01.m4a'), file('TRACK02.m4a', '2026-12-09T11:50:00Z')], NOW, SETTLE);
        expect(plan).toEqual({ kind: 'unsettled', newestModified: '2026-12-09T11:50:00.000Z' });
    });

    test('skips empty (still uploading) track files', () => {
        expect(planFolder([file('TRACK01.m4a', undefined, 0)], NOW, SETTLE)).toEqual({ kind: 'done' });
    });
});

describe('rehearsalFoldersNewestFirst', () => {
    test('only YYMMDD_HHMMSS folders, newest first', () => {
        expect(rehearsalFoldersNewestFirst([dir('older'), dir('260517_094557'), file('x.heic'), dir('261206_104345'), dir('nagrania')]))
            .toEqual(['261206_104345', '260517_094557']);
    });
});
