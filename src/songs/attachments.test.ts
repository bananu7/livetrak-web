import { describe, expect, it } from 'vitest';
import type { SongAttachment } from '../../backend/src/api/types';
import type { Me } from '../api';
import {
    ACCEPT, MAX_ATTACHMENT_BYTES, canEditAttachment, extensionOf, formatBytes, kindName, percent, splitFilename,
    uploadProblem, upsertAttachment,
} from './attachments';

const me = (role: Me['role'], id = 'u1'): Me => ({ id, name: 'N', email: 'n@example.com', username: 'n', role });

function attachment(id: number, over: Partial<SongAttachment> = {}): SongAttachment {
    return {
        id, songId: 1, filename: `f${id}.pdf`, mimeType: 'application/pdf', kind: 'pdf', size: 1000, label: null, instrument: null,
        uploadedBy: 'u1', uploaderName: 'N', createdAt: '2026-12-10T10:00:00.000Z',
        downloadUrl: `/api/song-attachments/${id}/file`, inlineUrl: `/api/song-attachments/${id}/inline`, ...over,
    };
}

describe('uploadProblem', () => {
    it('lets accepted types through, whatever the case', () => {
        for (const name of ['chart.pdf', 'CHART.PDF', 'tab.gp5', 'song.gp', 'score.musicxml', 'score.mxl', 'drums.mid', 'riff.png', 'photo.JPEG', 'chords.txt'])
            expect(uploadProblem({ name, size: 1000 }), name).toBeNull();
    });

    it('names what is wrong', () => {
        expect(uploadProblem({ name: 'logo.svg', size: 10 })).toBe(".svg files aren't accepted");
        expect(uploadProblem({ name: 'page.html', size: 10 })).toBe(".html files aren't accepted");
        expect(uploadProblem({ name: 'README', size: 10 })).toBe('it has no file extension');
        expect(uploadProblem({ name: '.pdf', size: 10 })).toBe('it has no file extension');
        expect(uploadProblem({ name: 'a.pdf', size: 0 })).toBe('it is empty');
        expect(uploadProblem({ name: 'a.pdf', size: MAX_ATTACHMENT_BYTES + 1 })).toBe('it is larger than 50 MB');
        expect(uploadProblem({ name: 'a.pdf', size: MAX_ATTACHMENT_BYTES })).toBeNull();
    });

    it('offers the same types in the file picker', () => {
        expect(ACCEPT.split(',')).toContain('.gp5');
        expect(ACCEPT).not.toMatch(/svg|html/);
    });
});

describe('formatting', () => {
    it('formats sizes', () => {
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(2048)).toBe('2 kB');
        expect(formatBytes(1.5 * 1024 ** 2)).toBe('1.5 MB');
        expect(formatBytes(50 * 1024 ** 2)).toBe('50 MB');
    });

    it('names kinds', () => {
        expect(kindName('guitar-pro')).toBe('Guitar Pro');
        expect(kindName('pdf')).toBe('PDF');
    });

    it('splits a file name at its extension', () => {
        expect(splitFilename('Final chart.v2.pdf')).toEqual({ stem: 'Final chart.v2', ext: '.pdf' });
        expect(splitFilename('noext')).toEqual({ stem: 'noext', ext: '' });
        expect(extensionOf('A.B.GP5')).toBe('gp5');
    });

    it('reports progress as a whole percentage', () => {
        expect(percent(0, 1000)).toBe(0);
        expect(percent(999, 1000)).toBe(99);
        expect(percent(1000, 1000)).toBe(100);
        expect(percent(5, 0)).toBe(0);
        expect(percent(2000, 1000)).toBe(100);
    });
});

describe('canEditAttachment', () => {
    it('is the uploader while an editor, or any admin', () => {
        expect(canEditAttachment(me('editor'), attachment(1))).toBe(true);
        expect(canEditAttachment(me('editor', 'u2'), attachment(1))).toBe(false);
        expect(canEditAttachment(me('admin', 'u2'), attachment(1))).toBe(true);
        expect(canEditAttachment(me('listener'), attachment(1))).toBe(false);
        expect(canEditAttachment(me('editor'), attachment(1, { uploadedBy: null }))).toBe(false);
    });
});

describe('upsertAttachment', () => {
    it('appends a new one and replaces a changed one in place', () => {
        const list = [attachment(1), attachment(2)];
        expect(upsertAttachment(list, attachment(3)).map(a => a.id)).toEqual([1, 2, 3]);
        const renamed = upsertAttachment(list, attachment(1, { filename: 'new.pdf' }));
        expect(renamed.map(a => a.filename)).toEqual(['new.pdf', 'f2.pdf']);
        expect(list[0].filename).toBe('f1.pdf');
    });
});
