import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    ACCEPTED_EXTENSIONS, checkFileType, cleanupOrphanSongFiles, contentDisposition, defaultSongCoversDir, defaultSongFilesDir, newStoredName,
    readUpload, sanitizeFilename, storedPath, storeFile,
} from './songFiles.js';
import { createTestDb } from './test/db.js';

const bytes = (s: string) => new TextEncoder().encode(s);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0]);
const GP5 = new Uint8Array([24, ...bytes('FICHIER GUITAR PRO v5.00'), 0, 0]);
const MUSICXML = bytes('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE score-partwise PUBLIC "x" "y">\n<score-partwise version="4.0"></score-partwise>');
const SVG = bytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = bytes('<!doctype html><html><script>alert(document.cookie)</script></html>');

describe('the default directories', () => {
    // the volume's root isn't the backend's to write; the upload directory is
    it('are inside the upload directory', () => {
        expect(defaultSongFilesDir('/data/.livetrak-uploads')).toBe('/data/.livetrak-uploads/song-files');
        expect(defaultSongCoversDir('/data/.livetrak-uploads')).toBe('/data/.livetrak-uploads/song-covers');
    });

    it('are not names the staging cleanup removes (batch ids, all digits)', () => {
        for (const dir of [defaultSongFilesDir('/u'), defaultSongCoversDir('/u')])
            expect(/^\d+$/.test(dir.split('/').pop()!)).toBe(false);
    });
});

describe('checkFileType', () => {
    it.each([
        ['chart.pdf', bytes('%PDF-1.7\n'), 'application/pdf', 'pdf'],
        ['CHART.PDF', bytes('%PDF-1.7\n'), 'application/pdf', 'pdf'],
        ['riff.png', PNG, 'image/png', 'image'],
        ['setlist.jpg', JPEG, 'image/jpeg', 'image'],
        ['setlist.jpeg', JPEG, 'image/jpeg', 'image'],
        ['song.gp', ZIP, 'application/x-guitar-pro', 'guitar-pro'],
        ['song.gpx', bytes('BCFZxxxx'), 'application/x-guitar-pro', 'guitar-pro'],
        ['song.gp5', GP5, 'application/x-guitar-pro', 'guitar-pro'],
        ['song.gp4', new Uint8Array([24, ...bytes('FICHIER GUITAR PRO v4.06')]), 'application/x-guitar-pro', 'guitar-pro'],
        ['score.musicxml', MUSICXML, 'application/vnd.recordare.musicxml+xml', 'musicxml'],
        ['score.xml', MUSICXML, 'application/vnd.recordare.musicxml+xml', 'musicxml'],
        ['score.mxl', ZIP, 'application/vnd.recordare.musicxml', 'musicxml'],
        ['drums.mid', bytes('MThd\0\0\0\x06'), 'audio/midi', 'midi'],
        ['chords.txt', bytes('Am  F  C  G\nzażółć gęślą jaźń\n'), 'text/plain; charset=utf-8', 'text'],
        ['chords.chopro', bytes('{title: Song}\n[Am]la la'), 'text/plain; charset=utf-8', 'text'],
    ])('accepts %s', (name, content, mime, kind) => {
        const r = checkFileType(name, content);
        expect(r).toMatchObject({ ok: true, type: { mime, kind } });
    });

    it.each([
        ['an SVG', 'logo.svg', SVG],
        ['HTML', 'page.html', HTML],
        ['a script', 'x.js', bytes('alert(1)')],
        ['an executable', 'tool.exe', bytes('MZ')],
        ['no extension', 'README', bytes('hello')],
        ['a dotfile', '.pdf', bytes('%PDF-1.7')],
    ])('refuses %s by extension', (_what, name, content) => {
        expect(checkFileType(name, content).ok).toBe(false);
    });

    it.each([
        ['HTML named .pdf', 'chart.pdf', HTML],
        ['an SVG named .png', 'logo.png', SVG],
        ['an SVG named .xml', 'logo.xml', SVG],
        ['HTML named .xml', 'page.xml', bytes('<html><body>score-partwise</body></html>')],
        ['a PDF named .jpg', 'chart.jpg', bytes('%PDF-1.7')],
        ['text named .mid', 'a.mid', bytes('hello')],
        ['a zip named .gpx', 'a.gpx', ZIP],
        ['text named .gp5', 'a.gp5', bytes('FICHIER GUITAR PRO')],
        ['a PDF whose magic is not at the start', 'late.pdf', bytes('<script>alert(1)</script>%PDF-1.7')],
        ['a binary named .txt', 'a.txt', new Uint8Array([0x4d, 0x5a, 0x00, 0x01, 0xff])],
        ['invalid UTF-8 named .txt', 'a.txt', new Uint8Array([0x41, 0xff, 0xfe])],
    ])('refuses %s by content', (_what, name, content) => {
        const r = checkFileType(name, content);
        expect(r.ok).toBe(false);
        if (!r.ok)
            expect(r.error).toMatch(/content/);
    });

    it('takes a polyglot as the type its extension says, nothing else', () => {
        // a PDF with HTML after the header: still only ever a PDF to us
        const r = checkFileType('poly.pdf', bytes('%PDF-1.7\n<html><script>alert(1)</script></html>'));
        expect(r).toMatchObject({ ok: true, type: { mime: 'application/pdf' } });
        // HTML in a chord sheet is text
        expect(checkFileType('x.txt', HTML)).toMatchObject({ ok: true, type: { mime: 'text/plain; charset=utf-8', inline: false } });
    });

    it('lists no type a browser would run', () => {
        for (const ext of ['svg', 'html', 'htm', 'xhtml', 'js', 'mjs', 'css', 'swf'])
            expect(ACCEPTED_EXTENSIONS).not.toContain(ext);
    });
});

describe('sanitizeFilename', () => {
    it.each([
        ['chart.pdf', 'chart.pdf'],
        ['../../etc/passwd.pdf', 'passwd.pdf'],
        ['..\\..\\windows\\evil.pdf', 'evil.pdf'],
        ['/abs/path/tab.gp5', 'tab.gp5'],
        ['C:\\Users\\me\\tab.gp5', 'tab.gp5'],
        ['  spaced   out .txt ', 'spaced out .txt'],
        ['...hidden.pdf', 'hidden.pdf'],
        ['new\r\nline\0.pdf', 'newline.pdf'],
        ['rtl\u202egpj.pdf', 'rtlgpj.pdf'],
        ['Zażółć gęślą.pdf', 'Zażółć gęślą.pdf'],
    ])('%j -> %j', (raw, clean) => {
        expect(sanitizeFilename(raw)).toBe(clean);
    });

    it.each(['', '   ', '..', '/', 'noextension', '.pdf', 'dir/'])('refuses %j', raw => {
        expect(sanitizeFilename(raw)).toBeNull();
    });

    it('shortens long names but keeps the extension', () => {
        const name = sanitizeFilename(`${'a'.repeat(500)}.pdf`)!;
        expect(name.length).toBe(200);
        expect(name.endsWith('.pdf')).toBe(true);
    });
});

describe('contentDisposition', () => {
    it('quotes nothing a header could be broken with', () => {
        expect(contentDisposition('attachment', 'chart.pdf')).toBe(`attachment; filename="chart.pdf"; filename*=UTF-8''chart.pdf`);
        const tricky = contentDisposition('attachment', 'a"b\\c%d;e\'f (1).pdf');
        expect(tricky).toBe(`attachment; filename="a_b_c_d;e'f (1).pdf"; filename*=UTF-8''a%22b%5Cc%25d%3Be%27f%20%281%29.pdf`);
        const polish = contentDisposition('inline', 'Zażółć.pdf');
        expect(polish).toBe(`inline; filename="Za____.pdf"; filename*=UTF-8''Za%C5%BC%C3%B3%C5%82%C4%87.pdf`);
        // every header value stays plain ASCII
        expect(polish).toMatch(/^[\x20-\x7e]+$/);
    });
});

describe('stored names', () => {
    it('are random and never a path', () => {
        const a = newStoredName();
        expect(a).not.toBe(newStoredName());
        expect(storedPath('/srv/files', a)).toBe(`/srv/files/${a}`);
        for (const bad of ['../x', 'a/b', '', '..', 'chart.pdf', `${a}/..`, `${a}.part`, `/etc/passwd`])
            expect(storedPath('/srv/files', bad)).toBeNull();
    });
});

function multipart(file: File | null, fields: Record<string, string> = {}, headers: Record<string, string> = {}): Request {
    const form = new FormData();
    if (file)
        form.set('file', file);
    for (const [k, v] of Object.entries(fields))
        form.set(k, v);
    return new Request('http://localhost/x', { method: 'POST', body: form, headers });
}

describe('readUpload', () => {
    it('reads the file and the text fields', async () => {
        const r = await readUpload(multipart(new File([bytes('%PDF-1.7')], 'chart.pdf', { type: 'text/html' }), { label: 'Chart', instrument: 'Bass' }));
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.file.filename).toBe('chart.pdf');
            expect(new TextDecoder().decode(r.file.bytes)).toBe('%PDF-1.7');
            expect(r.file).toMatchObject({ label: 'Chart', instrument: 'Bass' });
        }
    });

    it('refuses other body types, a missing file and an empty one', async () => {
        const json = new Request('http://localhost/x', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        expect(await readUpload(json)).toMatchObject({ ok: false, status: 415 });
        expect(await readUpload(multipart(null, { label: 'x' }))).toMatchObject({ ok: false, status: 400 });
        expect(await readUpload(multipart(new File([], 'empty.pdf')))).toMatchObject({ ok: false, status: 400 });
        const garbage = new Request('http://localhost/x', {
            method: 'POST', body: 'not multipart at all', headers: { 'content-type': 'multipart/form-data; boundary=xyz' },
        });
        expect(await readUpload(garbage)).toMatchObject({ ok: false, status: 400 });
    });

    it('refuses a declared size over the limit without reading the body', async () => {
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); } });
        const req = new Request('http://localhost/x', {
            method: 'POST', body, duplex: 'half',
            headers: { 'content-type': 'multipart/form-data; boundary=xyz', 'content-length': String(10 * 1024 * 1024) },
        } as RequestInit);
        expect(await readUpload(req, 1024 * 1024)).toMatchObject({ ok: false, status: 413 });
        expect(pulled).toBeLessThanOrEqual(1);
    });

    it('cuts off a body that runs past the limit, whatever it declared', async () => {
        // an endless body with no Content-Length: must stop soon after the limit
        const limit = 256 * 1024;
        let sent = 0;
        const head = bytes('--xyz\r\ncontent-disposition: form-data; name="file"; filename="big.pdf"\r\n\r\n%PDF-');
        const body = new ReadableStream<Uint8Array>({
            pull(c) {
                const chunk = sent === 0 ? head : new Uint8Array(64 * 1024).fill(0x41);
                sent += chunk.byteLength;
                c.enqueue(chunk);
            },
        });
        const req = new Request('http://localhost/x', {
            method: 'POST', body, duplex: 'half', headers: { 'content-type': 'multipart/form-data; boundary=xyz' },
        } as RequestInit);
        expect(await readUpload(req, limit)).toMatchObject({ ok: false, status: 413 });
        expect(sent).toBeLessThan(limit * 3);
    });

    it('refuses a file over the limit that fits the body allowance', async () => {
        const r = await readUpload(multipart(new File([new Uint8Array(2000)], 'a.pdf')), 1000);
        expect(r).toMatchObject({ ok: false, status: 413 });
    });
});

describe('cleanupOrphanSongFiles', () => {
    it('removes old files no row points at, and nothing else', async () => {
        const db = await createTestDb();
        const dir = await mkdtemp(join(tmpdir(), 'livetrak-songfiles-'));
        try {
            const song = await db.insertInto('songs').values({ title: 'S', notes: null }).returning('id').executeTakeFirstOrThrow();
            const kept = newStoredName(), orphan = newStoredName(), fresh = newStoredName(), part = newStoredName();
            for (const name of [kept, orphan, fresh])
                await storeFile(dir, name, bytes('%PDF-1.7'));
            await writeFile(join(dir, `${part}.part`), 'half');
            await writeFile(join(dir, 'README'), 'not ours');
            await db.insertInto('songAttachments').values({
                songId: song.id, filename: 'a.pdf', storedName: kept, mimeType: 'application/pdf', size: 8,
                label: null, instrument: null, uploadedBy: null,
            }).execute();
            const old = new Date(Date.now() - 2 * 3600_000);
            for (const name of [kept, orphan, `${part}.part`, 'README'])
                await utimes(join(dir, name), old, old);

            expect(await cleanupOrphanSongFiles(db, dir)).toBe(2);
            expect((await readdir(dir)).sort()).toEqual([kept, fresh, 'README'].sort());
            expect(await cleanupOrphanSongFiles(db, join(dir, 'missing'))).toBe(0);
        } finally {
            await db.destroy();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
