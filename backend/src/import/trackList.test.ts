import { describe, expect, it } from 'vitest';
import {
    defaultTrackName, isRehearsalFolder, isStereoTrackFile, parseTrackList, proposeTrackList, trackChannel, trackFiles,
} from './trackList.js';

describe('track file rules', () => {
    it('recognises session folder names', () => {
        expect(isRehearsalFolder('261206_104345')).toBe(true);
        for (const name of ['older', 'nagrania', 'utwory', 'IMG_1234.heic', '261206_10434', '261206-104345', '.261206_104345'])
            expect(isRehearsalFolder(name)).toBe(false);
    });

    it('picks track files in channel order, ignoring peaks and others', () => {
        expect(trackFiles([
            'TRACK11_12.m4a', 'TRACK02.m4a', 'PRJDATA.ZDT', 'TRACK01.peaks.dat', 'TRACK01.peaks-overview.dat',
            'tracks.json', 'TRACK09_10.m4a', 'TRACK10.m4a', 'TRACK01.m4a', '._TRACK03.m4a',
        ])).toEqual(['TRACK01.m4a', 'TRACK02.m4a', 'TRACK09_10.m4a', 'TRACK10.m4a', 'TRACK11_12.m4a']);
    });

    it('detects stereo files, channels and default names', () => {
        expect(isStereoTrackFile('TRACK09_10.m4a')).toBe(true);
        expect(isStereoTrackFile('TRACK09.m4a')).toBe(false);
        expect(trackChannel('TRACK11_12.m4a')).toBe(11);
        expect(trackChannel('TRACK03.WAV')).toBe(3);
        expect(trackChannel('foo.m4a')).toBeNull();
        expect(defaultTrackName('TRACK01.m4a')).toBe('1');
        expect(defaultTrackName('TRACK09_10.m4a')).toBe('9/10');
    });

    it('proposes a list from a template', () => {
        const files = ['TRACK01.m4a', 'TRACK02.m4a', 'TRACK03.m4a', 'TRACK09_10.m4a'];
        expect(proposeTrackList(files, null).map(t => t.name)).toEqual(['1', '2', '3', '9/10']);
        expect(proposeTrackList(files, [
            { url: 'TRACK09_10.m4a', name: 'Keys' },
            { url: 'TRACK05.m4a', name: 'gone' },
            { url: 'TRACK01.m4a', name: 'Kick' },
        ])).toEqual([
            { url: 'TRACK09_10.m4a', name: 'Keys' },
            { url: 'TRACK01.m4a', name: 'Kick' },
            { url: 'TRACK02.m4a', name: '2' },
            { url: 'TRACK03.m4a', name: '3' },
        ]);
    });

    it('validates tracks.json content', () => {
        expect(parseTrackList([{ url: 'TRACK01.m4a', name: 'OHL' }])).toEqual([{ url: 'TRACK01.m4a', name: 'OHL' }]);
        expect(parseTrackList({ url: 'x' })).toBeNull();
        expect(parseTrackList([{ url: 'TRACK01.m4a' }])).toBeNull();
    });
});
