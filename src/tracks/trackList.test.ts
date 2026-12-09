import { describe, expect, test } from 'vitest';
import {
    defaultTrackName, findPreviousRehearsal, isStereoTrackFile, parseTrackList, proposeTrackList,
    rowsForEditing, rowsToTrackList, toTracksJson, trackFiles,
} from './trackList';

describe('isStereoTrackFile', () => {
    test('stereo pairs are stereo', () => {
        expect(isStereoTrackFile('TRACK09_10.m4a')).toBe(true);
        expect(isStereoTrackFile('TRACK11_12.WAV')).toBe(true);
    });

    test('single tracks and other files are not', () => {
        expect(isStereoTrackFile('TRACK01.m4a')).toBe(false);
        expect(isStereoTrackFile('TRACK09_10.peaks.dat')).toBe(false);
        expect(isStereoTrackFile('mix.m4a')).toBe(false);
    });
});

const CURRENT_FILES = [
    'PRJDATA.ZDT', 'TRACK01.m4a', 'TRACK02.m4a', 'TRACK03.m4a', 'TRACK04.m4a', 'TRACK05.m4a',
    'TRACK06.m4a', 'TRACK07.m4a', 'TRACK08.m4a', 'TRACK09_10.m4a', 'TRACK11_12.m4a',
];

describe('findPreviousRehearsal', () => {
    const folders = ['261115_105433', 'older', '261206_104345', 'nagrania', '261129_104535', '240317_105154'];

    test('picks the closest earlier rehearsal', () => {
        expect(findPreviousRehearsal(folders, '261206_104345')).toBe('261129_104535');
    });

    test('ignores non-rehearsal folders', () => {
        expect(findPreviousRehearsal(folders, '240317_105154')).toBeNull();
    });

    test('returns null for a non-rehearsal current folder', () => {
        expect(findPreviousRehearsal(folders, 'older')).toBeNull();
    });
});

describe('trackFiles / defaultTrackName', () => {
    test('keeps only track files in channel order', () => {
        const files = ['TRACK11_12.m4a', 'PRJDATA.ZDT', 'TRACK02.m4a', 'tracks.json', 'take.mp3', 'TRACK09_10.m4a', 'TRACK01.m4a'];
        expect(trackFiles(files)).toEqual(['TRACK01.m4a', 'TRACK02.m4a', 'TRACK09_10.m4a', 'TRACK11_12.m4a']);
    });

    test('names mono and stereo tracks by channel', () => {
        expect(defaultTrackName('TRACK01.m4a')).toBe('1');
        expect(defaultTrackName('TRACK09_10.m4a')).toBe('9/10');
        expect(defaultTrackName('TRACK11_12.WAV')).toBe('11/12');
    });
});

describe('proposeTrackList', () => {
    test('generates names without a template', () => {
        const rows = proposeTrackList(CURRENT_FILES, null);
        expect(rows.map(r => r.name)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9/10', '11/12']);
        expect(rows.every(r => r.included && !r.fromTemplate)).toBe(true);
    });

    test('applies a template to present files, drops missing, appends new', () => {
        const template = [
            { url: 'TRACK08.m4a', name: 'V' },          // reordered first
            { url: 'TRACK01.m4a', name: 'OHL' },
            { url: 'TRACK13.m4a', name: 'Gone' },       // not in this folder
            { url: 'TRACK09_10.m4a', name: 'Keys' },
        ];
        const files = ['TRACK01.m4a', 'TRACK03.m4a', 'TRACK08.m4a', 'TRACK09_10.m4a', 'TRACK11_12.m4a'];
        const rows = proposeTrackList(files, template);
        expect(rows.map(r => [r.url, r.name, r.fromTemplate])).toEqual([
            ['TRACK08.m4a', 'V', true],
            ['TRACK01.m4a', 'OHL', true],
            ['TRACK09_10.m4a', 'Keys', true],
            ['TRACK03.m4a', '3', false],
            ['TRACK11_12.m4a', '11/12', false],
        ]);
    });

    test('ignores duplicate template entries', () => {
        const rows = proposeTrackList(['TRACK01.m4a'], [{ url: 'TRACK01.m4a', name: 'a' }, { url: 'TRACK01.m4a', name: 'b' }]);
        expect(rows.map(r => r.name)).toEqual(['a']);
    });
});

describe('rowsForEditing', () => {
    test('keeps the current list and appends unlisted files unticked', () => {
        const rows = rowsForEditing(['TRACK01.m4a', 'TRACK02.m4a', 'TRACK03.m4a'], [
            { url: 'TRACK03.m4a', name: 'V' },
            { url: 'TRACK01.m4a', name: 'OHL' },
        ]);
        expect(rows.map(r => [r.url, r.name, r.included])).toEqual([
            ['TRACK03.m4a', 'V', true],
            ['TRACK01.m4a', 'OHL', true],
            ['TRACK02.m4a', '2', false],
        ]);
    });
});

describe('rowsToTrackList', () => {
    test('drops excluded rows and fills blank names', () => {
        const list = rowsToTrackList([
            { url: 'TRACK01.m4a', name: ' OHL ', included: true, fromTemplate: true },
            { url: 'TRACK02.m4a', name: 'OHR', included: false, fromTemplate: true },
            { url: 'TRACK09_10.m4a', name: '  ', included: true, fromTemplate: false },
        ]);
        expect(list).toEqual([{ url: 'TRACK01.m4a', name: 'OHL' }, { url: 'TRACK09_10.m4a', name: '9/10' }]);
    });
});

describe('toTracksJson / parseTrackList', () => {
    test('matches the hand-written layout and round-trips', () => {
        const list = [{ url: 'TRACK01.m4a', name: 'Git Ł' }, { url: 'TRACK09_10.m4a', name: 'say "hi"' }];
        const json = toTracksJson(list);
        expect(json).toBe(
            '[\n' +
            '    { "url": "TRACK01.m4a", "name": "Git Ł" },\n' +
            '    { "url": "TRACK09_10.m4a", "name": "say \\"hi\\"" }\n' +
            ']\n');
        expect(parseTrackList(JSON.parse(json))).toEqual(list);
    });

    test('rejects malformed content', () => {
        expect(parseTrackList({ url: 'x' })).toBeNull();
        expect(parseTrackList([{ url: 'x' }])).toBeNull();
        expect(parseTrackList([null])).toBeNull();
        expect(parseTrackList([])).toEqual([]);
    });
});
