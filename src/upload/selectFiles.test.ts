import { describe, expect, it } from 'vitest';
import type { UploadBatch } from '../../backend/src/api/types';
import { matchBatch, selectFiles } from './selectFiles';

const f = (path: string, size = 100) => ({ name: path.split('/').pop()!, size, webkitRelativePath: path });

describe('selectFiles', () => {
    it('takes the folder name and the files the backend accepts', () => {
        const s = selectFiles([
            f('261206_104345/TRACK02.m4a'),
            f('261206_104345/TRACK01.m4a'),
            f('261206_104345/TRACK09_10.m4a'),
            f('261206_104345/PRJDATA.ZDT'),
            f('261206_104345/tracks.json'),
            f('261206_104345/.DS_Store'),
            f('261206_104345/TRACK01.peaks.dat'),
            f('261206_104345/sub/TRACK03.m4a'),
            f('261206_104345/TRACK04.m4a', 0),
        ]);
        expect(s.folder).toBe('261206_104345');
        expect(s.files.map(x => x.name)).toEqual(['TRACK01.m4a', 'TRACK02.m4a', 'TRACK09_10.m4a', 'PRJDATA.ZDT', 'tracks.json']);
        expect(s.ignored).toEqual([
            { name: '.DS_Store', reason: 'not a track or project file' },
            { name: 'TRACK01.peaks.dat', reason: 'not a track or project file' },
            { name: '261206_104345/sub/TRACK03.m4a', reason: 'in a subfolder' },
            { name: 'TRACK04.m4a', reason: 'empty' },
        ]);
    });

    it('prefers a compressed file over the WAV of the same track, and lowercases extensions', () => {
        const s = selectFiles([
            f('261206_104345/TRACK01.WAV', 1000),
            f('261206_104345/TRACK01.m4a'),
            f('261206_104345/TRACK02.WAV', 1000),
        ]);
        expect(s.files.map(x => [x.name, x.file.name])).toEqual([['TRACK01.m4a', 'TRACK01.m4a'], ['TRACK02.wav', 'TRACK02.WAV']]);
        expect(s.ignored).toEqual([{ name: 'TRACK01.WAV', reason: 'TRACK01.m4a is sent instead' }]);
    });

    it('has no folder name for other folder names', () => {
        expect(selectFiles([f('rehearsal/TRACK01.m4a')]).folder).toBeNull();
    });
});

describe('matchBatch', () => {
    const batch: UploadBatch = {
        id: 7, folder: '261206_104345', status: 'open', sessionId: null, createdAt: '', updatedAt: '',
        files: [
            { id: 1, name: 'PRJDATA.ZDT', size: 10, received: 10, uploadUrl: '/api/uploads/tus/1' },
            { id: 2, name: 'TRACK01.m4a', size: 100, received: 40, uploadUrl: '/api/uploads/tus/2' },
        ],
    };

    it('pairs the picked files with the batch files', () => {
        const s = selectFiles([f('261206_104345/TRACK01.m4a', 100), f('261206_104345/PRJDATA.ZDT', 10)]);
        expect(matchBatch(batch, s)?.map(p => [p.name, p.received, p.uploadUrl])).toEqual([
            ['PRJDATA.ZDT', 10, '/api/uploads/tus/1'],
            ['TRACK01.m4a', 40, '/api/uploads/tus/2'],
        ]);
    });

    it('refuses a different set of files', () => {
        expect(matchBatch(batch, selectFiles([f('261206_104345/TRACK01.m4a', 101), f('261206_104345/PRJDATA.ZDT', 10)]))).toBeNull();
        expect(matchBatch(batch, selectFiles([f('261206_104345/TRACK01.m4a', 100)]))).toBeNull();
    });
});
