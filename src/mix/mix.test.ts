import { describe, expect, it } from 'vitest';
import type { MixData, SessionMix } from '../../backend/src/api/types';
import {
    DEFAULT_CHANNEL, DEFAULT_REVERB, dbToFader, decaySToKnob, defaultMix, eqDbToKnob, faderToDb, fitMix, knobToDecayS,
    knobToEqDb, knobToPreDelayMs, nextSongMix, preDelayMsToKnob, regionMixes, sameMix,
} from './mix';

function mix(id: number, regionId: number | null, data: MixData, updatedAt = '2026-12-10T10:00:00Z'): SessionMix {
    return {
        id, name: `mix ${id}`, authorId: null, authorName: null, songId: null, regionId, atSeconds: null,
        dataVersion: 1, data, createdAt: updatedAt, updatedAt,
    };
}

const loud = (files: string[]): MixData => {
    const m = defaultMix(files);
    return { ...m, channels: Object.fromEntries(files.map(f => [f, { ...DEFAULT_CHANNEL, volumeDb: 6 }])) };
};

describe('mix', () => {
    it('makes a default mixer for the tracks', () => {
        const m = defaultMix(['A.m4a', 'B.m4a']);
        expect(Object.keys(m.channels)).toEqual(['A.m4a', 'B.m4a']);
        expect(m.channels['A.m4a'].volumeDb).toBe(0);
        expect(m.master).toEqual({ volumeDb: 0, mute: false });
    });

    it('fits a mix to the tracks shown now', () => {
        const saved = loud(['A.m4a', 'GONE.m4a']);
        const free = { ...defaultMix(['B.m4a']), channels: { 'B.m4a': { ...DEFAULT_CHANNEL, mute: true } } };
        const fitted = fitMix(saved, ['A.m4a', 'B.m4a', 'C.m4a'], free);
        expect(Object.keys(fitted.channels)).toEqual(['A.m4a', 'B.m4a', 'C.m4a']);
        expect(fitted.channels['A.m4a'].volumeDb).toBe(6);
        expect(fitted.channels['B.m4a'].mute).toBe(true);
        expect(fitted.channels['C.m4a']).toEqual(DEFAULT_CHANNEL);
    });

    it('gives mixes saved before the reverb controls the default reverb', () => {
        const old: MixData = { ...defaultMix(['A.m4a']), fxReturn: { volumeDb: -3, mute: false } };
        expect(fitMix(old, ['A.m4a']).fxReturn).toEqual({ volumeDb: -3, mute: false, reverb: DEFAULT_REVERB });
        const own = { ...old, fxReturn: { ...old.fxReturn, reverb: { decayS: 5, preDelayMs: 50 } } };
        expect(fitMix(own, ['A.m4a']).fxReturn.reverb).toEqual({ decayS: 5, preDelayMs: 50 });
    });

    it('compares mixes regardless of key order', () => {
        const a = defaultMix(['A.m4a', 'B.m4a']);
        const b: MixData = { fxReturn: a.fxReturn, master: { mute: false, volumeDb: 0 }, channels: { 'B.m4a': DEFAULT_CHANNEL, 'A.m4a': DEFAULT_CHANNEL } };
        expect(sameMix(a, b)).toBe(true);
        expect(sameMix(a, { ...a, master: { volumeDb: -1, mute: false } })).toBe(false);
    });

    it('converts knob positions', () => {
        expect(faderToDb(80)).toBe(0);
        expect(faderToDb(0)).toBe(-40);
        expect(dbToFader(-6)).toBe(68);
        expect(dbToFader(-120)).toBe(0);
        expect(dbToFader(24)).toBe(100);
        expect(knobToEqDb(0.5)).toBe(7.5);
        expect(eqDbToKnob(7.5)).toBe(0.5);
        expect(eqDbToKnob(24)).toBe(1);
        expect(knobToDecayS(0)).toBe(0.2);
        expect(knobToDecayS(1)).toBe(8);
        expect(knobToDecayS(decaySToKnob(2))).toBe(2);
        expect(decaySToKnob(20)).toBe(1);
        expect(knobToPreDelayMs(0.05)).toBe(10);
        expect(preDelayMsToKnob(10)).toBe(0.05);
        expect(preDelayMsToKnob(500)).toBe(1);
    });

    it('picks the newest mix of each region', () => {
        const d = defaultMix([]);
        const map = regionMixes([
            mix(1, 10, d, '2026-12-10T10:00:00Z'),
            mix(2, 10, d, '2026-12-10T11:00:00Z'),
            mix(3, null, d),
            { ...mix(4, 20, d), dataVersion: 2 },
        ]);
        expect([...map.keys()]).toEqual([10]);
        expect(map.get(10)?.id).toBe(2);
    });

    describe('song mix to play', () => {
        const files = ['A.m4a'];
        const free = defaultMix(files);
        const mixes = regionMixes([mix(1, 10, loud(files)), mix(2, 20, loud(files))]);

        it('is none outside songs, in songs without a mix, or when turned off', () => {
            expect(nextSongMix(null, null, true, mixes, files, free)).toBeNull();
            expect(nextSongMix(null, 30, true, mixes, files, free)).toBeNull();
            expect(nextSongMix(null, 10, false, mixes, files, free)).toBeNull();
        });

        it("starts from a song's saved mix", () => {
            const s = nextSongMix(null, 10, true, mixes, files, free);
            expect(s).toMatchObject({ regionId: 10, mixId: 1 });
            expect(s?.current.channels['A.m4a'].volumeDb).toBe(6);
            expect(s?.current).toBe(s?.saved);
        });

        it('keeps unsaved changes within the song, and drops them in the next one', () => {
            const s = nextSongMix(null, 10, true, mixes, files, free)!;
            const changed = { ...s, current: defaultMix(files) };
            expect(nextSongMix(changed, 10, true, mixes, files, free)).toBe(changed);
            const next = nextSongMix(changed, 20, true, mixes, files, free);
            expect(next).toMatchObject({ regionId: 20, mixId: 2 });
            expect(next?.current.channels['A.m4a'].volumeDb).toBe(6);
        });

        it('reloads when the region gets a different mix', () => {
            const s = nextSongMix(null, 10, true, mixes, files, free)!;
            const replaced = regionMixes([mix(5, 10, free)]);
            expect(nextSongMix(s, 10, true, replaced, files, free)).toMatchObject({ mixId: 5 });
        });
    });
});
