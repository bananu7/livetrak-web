import { describe, expect, it } from 'vitest';
import { contentType, isServableName, parseRange } from './files.js';

describe('isServableName', () => {
    it.each([
        'TRACK01.m4a', 'TRACK09_10.m4a', 'TRACK1.wav', 'TRACK12.flac', 'TRACK02.mp3', 'TRACK03.ogg', 'TRACK04.aac',
        'TRACK01.peaks.dat', 'TRACK09_10.peaks-overview.dat', 'PRJDATA.ZDT',
    ])('allows %s', name => expect(isServableName(name)).toBe(true));

    it.each([
        '', 'tracks.json', 'TRACK01.m4a.bak', 'TRACK01.exe', '.TRACK01.m4a', 'TRACK01', 'TRACKxx.m4a',
        '../TRACK01.m4a', 'x/TRACK01.m4a', '/TRACK01.m4a', 'TRACK01.m4a/..', 'TRACK01.m4a\0', 'TRACK01.peaks.dat.m4a/x',
        'PRJDATA.ZDT ', 'TRACK01.m4a\n', 'TRACK1234.m4a',
    ])('rejects %j', name => expect(isServableName(name)).toBe(false));
});

describe('contentType', () => {
    it('maps audio extensions and falls back to octet-stream', () => {
        expect(contentType('TRACK01.m4a')).toBe('audio/mp4');
        expect(contentType('TRACK01.MP3')).toBe('audio/mpeg');
        expect(contentType('TRACK01.wav')).toBe('audio/wav');
        expect(contentType('TRACK01.peaks.dat')).toBe('application/octet-stream');
        expect(contentType('PRJDATA.ZDT')).toBe('application/octet-stream');
    });
});

describe('parseRange', () => {
    const size = 1000;

    it('parses the three single-range forms', () => {
        expect(parseRange('bytes=0-99', size)).toEqual({ start: 0, end: 99 });
        expect(parseRange('bytes=500-', size)).toEqual({ start: 500, end: 999 });
        expect(parseRange('bytes=-100', size)).toEqual({ start: 900, end: 999 });
    });

    it('clamps the end and an oversized suffix to the file', () => {
        expect(parseRange('bytes=900-5000', size)).toEqual({ start: 900, end: 999 });
        expect(parseRange('bytes=-5000', size)).toEqual({ start: 0, end: 999 });
        expect(parseRange('bytes=0-99999999999999999999999', size)).toEqual({ start: 0, end: 999 });
    });

    it('is lenient about unit case and whitespace', () => {
        expect(parseRange('Bytes = 1-2', size)).toEqual({ start: 1, end: 2 });
        expect(parseRange('bytes=1-2, ', size)).toEqual({ start: 1, end: 2 });
    });

    it('reports unsatisfiable ranges', () => {
        expect(parseRange('bytes=1000-', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=1000-2000', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=-0', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
        expect(parseRange('bytes=-5', 0)).toBe('unsatisfiable');
    });

    it('ignores headers it cannot parse', () => {
        for (const h of ['items=0-1', 'bytes', 'bytes=', 'bytes=-', 'bytes=a-b', 'bytes=5-1', 'bytes=0-1;2-3', 'bytes=1.5-2', 'bytes=0-1,x'])
            expect(parseRange(h, size), h).toBeNull();
        expect(parseRange('bytes=' + Array(51).fill('0-1').join(','), size)).toBeNull();
    });

    it('coalesces several ranges into one span, dropping unsatisfiable ones', () => {
        expect(parseRange('bytes=0-9,100-199', size)).toEqual({ start: 0, end: 199 });
        expect(parseRange('bytes=500-509,-10', size)).toEqual({ start: 500, end: 999 });
        expect(parseRange('bytes=2000-,10-19', size)).toEqual({ start: 10, end: 19 });
        expect(parseRange('bytes=2000-,3000-', size)).toBe('unsatisfiable');
    });
});
