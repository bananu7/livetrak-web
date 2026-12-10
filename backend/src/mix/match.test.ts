import { describe, expect, it } from 'vitest';
import { foldName, matchByName, type NamedTrack } from './match.js';

const track = (file: string, name: string, position: number | null): NamedTrack => ({ file, name, position });

describe('foldName', () => {
    it('ignores case and the spaces around a name, nothing else', () => {
        expect(foldName('Git A')).toBe(foldName(' git a\t'));
        expect(foldName('Git A')).not.toBe(foldName('GitA'));
        expect(foldName('Git A')).not.toBe(foldName('Git  A'));
        expect(foldName('ŻANETA')).toBe(foldName('żaneta'));
    });
});

describe('matchByName', () => {
    it('goes by name, not order or file', () => {
        const source = [track('a.m4a', 'Kick', 0), track('b.m4a', 'Bass', 1)];
        const target = [track('b.m4a', 'kick', 1), track('a.m4a', 'BASS ', 0)];
        const m = matchByName(['a.m4a', 'b.m4a'], source, target);
        expect([...m.fileOf]).toEqual([['a.m4a', 'b.m4a'], ['b.m4a', 'a.m4a']]);
        expect(m.mixOnly).toEqual([]);
        expect(m.sessionOnly).toEqual([]);
    });

    it('only looks at the tracks the mix has channels for', () => {
        const source = [track('a.m4a', 'Kick', 0), track('b.m4a', 'Bass', 1)];
        const target = [track('x.m4a', 'Kick', 0), track('y.m4a', 'Bass', 1), track('z.m4a', 'Click', null)];
        const m = matchByName(['b.m4a'], source, target);
        expect([...m.fileOf]).toEqual([['b.m4a', 'y.m4a']]);
        // hidden tracks are not something a mix lacks
        expect(m.sessionOnly).toEqual(['Kick']);
    });

    it('reports a channel whose file is not a track any more under its file name', () => {
        const m = matchByName(['gone.m4a', 'a.m4a'], [track('a.m4a', 'Sax', 0)], [track('x.m4a', 'Kick', 0)]);
        expect(m.fileOf.size).toBe(0);
        expect(m.mixOnly).toEqual(['Sax', 'gone.m4a']);
    });

    it('gives each track here to one channel only', () => {
        const source = [track('a.m4a', 'Git', 1), track('b.m4a', 'Git', 0), track('c.m4a', 'Git', null)];
        const target = [track('x.m4a', 'Git', null), track('y.m4a', 'Git', 0)];
        const m = matchByName(['a.m4a', 'b.m4a', 'c.m4a'], source, target);
        expect([...m.fileOf]).toEqual([['b.m4a', 'y.m4a'], ['a.m4a', 'x.m4a']]);
        expect(m.mixOnly).toEqual(['Git']);
    });
});
