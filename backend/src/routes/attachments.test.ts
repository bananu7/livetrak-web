import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SongAttachment } from '../api/types.js';
import type { Role } from '../db/schema.js';
import { createTestApp, TEST_BASE_URL, type TestApp } from '../test/app.js';

const bytes = (s: string) => new TextEncoder().encode(s);
const PDF = bytes('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const HTML = bytes('<!doctype html><html><script>alert(document.cookie)</script></html>');
const SVG = bytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe('song attachments', () => {
    let t: TestApp;
    let songId: number;
    let filesDir: string;

    beforeAll(async () => {
        t = await createTestApp();
        filesDir = t.deps.songFilesDir!;
        songId = (await t.db.insertInto('songs').values({ title: 'Alpha', notes: null }).returning('id').executeTakeFirstOrThrow()).id;
    });
    afterAll(async () => { await t.close(); });

    const stored = () => readdir(filesDir).catch(() => [] as string[]);

    function form(content: Uint8Array, name: string, fields: Record<string, string> = {}, type = 'application/octet-stream'): FormData {
        const f = new FormData();
        f.set('file', new File([content], name, { type }));
        for (const [k, v] of Object.entries(fields))
            f.set(k, v);
        return f;
    }

    const post = (body: FormData, as: Role = 'editor', id = songId) =>
        t.request(`/api/songs/${id}/attachments`, { method: 'POST', body, as });

    async function upload(content: Uint8Array, name: string, fields: Record<string, string> = {}, as: Role = 'editor'): Promise<SongAttachment> {
        const res = await post(form(content, name, fields), as);
        expect(res.status, await res.clone().text()).toBe(201);
        return await res.json() as SongAttachment;
    }

    const patch = (id: number, body: unknown, as: Role) => t.request(`/api/song-attachments/${id}`, {
        method: 'PATCH', as, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    it('needs a sign-in to read and the editor role to upload', async () => {
        expect((await t.request(`/api/songs/${songId}/attachments`)).status).toBe(401);
        expect((await t.request('/api/song-attachments/1/file')).status).toBe(401);
        expect((await t.request('/api/song-attachments/1/inline')).status).toBe(401);
        expect((await t.request(`/api/songs/${songId}/attachments`, { method: 'POST', body: form(PDF, 'a.pdf') })).status).toBe(401);
        expect((await post(form(PDF, 'a.pdf'), 'listener')).status).toBe(403);
        expect((await t.request('/api/song-attachments/1', { method: 'DELETE', as: 'listener' })).status).toBe(403);
        expect(await stored()).toEqual([]);
    });

    it('answers 404 for an unknown song and 400 for a bad id', async () => {
        expect((await t.request('/api/songs/99999/attachments', { as: 'listener' })).status).toBe(404);
        expect((await t.request('/api/songs/abc/attachments', { as: 'listener' })).status).toBe(400);
        expect((await post(form(PDF, 'a.pdf'), 'editor', 99999)).status).toBe(404);
        expect((await t.request('/api/song-attachments/99999/file', { as: 'listener' })).status).toBe(404);
        expect((await t.request('/api/song-attachments/x/file', { as: 'listener' })).status).toBe(400);
        expect(await stored()).toEqual([]);
    });

    it('stores an upload under a random name, outside the session root, with our MIME type', async () => {
        // the browser claims text/html; we don't care
        const res = await post(form(PDF, 'Alpha chart.pdf', { label: ' Lead sheet ', instrument: 'Guitar' }, 'text/html'));
        expect(res.status).toBe(201);
        const a = await res.json() as SongAttachment;
        expect(a).toMatchObject({
            songId, filename: 'Alpha chart.pdf', mimeType: 'application/pdf', kind: 'pdf', size: PDF.byteLength,
            label: 'Lead sheet', instrument: 'Guitar', uploaderName: 'editor',
            downloadUrl: `/api/song-attachments/${a.id}/file`, inlineUrl: `/api/song-attachments/${a.id}/inline`,
        });
        expect(Date.parse(a.createdAt)).not.toBeNaN();

        const row = await t.db.selectFrom('songAttachments').selectAll().where('id', '=', a.id).executeTakeFirstOrThrow();
        expect(row.storedName).toMatch(/^[0-9a-f-]{36}$/);
        expect(row.storedName).not.toContain('Alpha');
        expect(await stored()).toEqual([row.storedName]);
        expect(new Uint8Array(await readFile(join(filesDir, row.storedName)))).toEqual(PDF);
        expect(filesDir.startsWith(t.deps.sessionRoot)).toBe(false);

        const list = await (await t.request(`/api/songs/${songId}/attachments`, { as: 'listener' })).json() as SongAttachment[];
        expect(list.map(x => x.id)).toEqual([a.id]);
    });

    it('downloads as an attachment, locked down', async () => {
        const a = await upload(PDF, 'Zażółć "x".pdf');
        const res = await t.request(a.downloadUrl, { as: 'listener' });
        expect(res.status).toBe(200);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('content-disposition')).toBe(
            `attachment; filename="Za____ _x_.pdf"; filename*=UTF-8''Za%C5%BC%C3%B3%C5%82%C4%87%20%22x%22.pdf`);
        const csp = res.headers.get('content-security-policy')!;
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain('sandbox');
        expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
        expect(res.headers.get('cache-control')).toBe('private, no-cache');

        const head = await t.request(a.downloadUrl, { method: 'HEAD', as: 'listener' });
        expect(head.status).toBe(200);
        expect(head.headers.get('content-length')).toBe(String(PDF.byteLength));
        expect(head.headers.get('content-disposition')).toMatch(/^attachment;/);

        const range = await t.request(a.downloadUrl, { as: 'listener', headers: { range: 'bytes=0-4' } });
        expect(range.status).toBe(206);
        expect(await range.text()).toBe('%PDF-');
        expect(range.headers.get('content-type')).toBe('application/pdf');

        const cached = await t.request(a.downloadUrl, { as: 'listener', headers: { 'if-none-match': res.headers.get('etag')! } });
        expect(cached.status).toBe(304);
        expect(cached.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('shows only PDFs and images inline, under a CSP that allows nothing', async () => {
        const pdf = await upload(PDF, 'chart.pdf');
        const png = await upload(PNG, 'riff.png');
        const txt = await upload(bytes('Am F C G'), 'chords.txt');
        expect(txt.inlineUrl).toBeNull();
        expect(txt).toMatchObject({ kind: 'text', mimeType: 'text/plain; charset=utf-8' });

        const p = await t.request(pdf.inlineUrl!, { as: 'listener' });
        expect(p.status).toBe(200);
        expect(p.headers.get('content-type')).toBe('application/pdf');
        expect(p.headers.get('content-disposition')).toMatch(/^inline; filename="chart.pdf"/);
        expect(p.headers.get('x-content-type-options')).toBe('nosniff');
        expect(p.headers.get('content-security-policy')).toBe("default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");

        const i = await t.request(png.inlineUrl!, { as: 'listener' });
        expect(i.status).toBe(200);
        expect(i.headers.get('content-type')).toBe('image/png');
        expect(i.headers.get('content-security-policy')).toMatch(/default-src 'none'.*sandbox/);

        expect((await t.request(`/api/song-attachments/${txt.id}/inline`, { as: 'listener' })).status).toBe(404);
    });

    it('refuses types a browser could run, by name and by content', async () => {
        const before = await stored();
        for (const [content, name] of [
            [SVG, 'logo.svg'], [HTML, 'page.html'], [HTML, 'page.htm'], [bytes('alert(1)'), 'x.js'],
            // right extension, wrong content
            [HTML, 'chart.pdf'], [SVG, 'logo.png'], [SVG, 'score.xml'], [HTML, 'score.musicxml'],
            [bytes('<script>alert(1)</script>%PDF-1.7'), 'late.pdf'],
            // no usable name
            [PDF, 'noextension'],
        ] as const) {
            const res = await post(form(content, name, {}, 'application/pdf'));
            expect([400, 415], name).toContain(res.status);
            expect((await res.json() as { error: string }).error, name).toBeTruthy();
        }
        expect(await stored()).toEqual(before);
    });

    it('serves HTML uploaded as a chord sheet as plain text, never inline', async () => {
        const a = await upload(HTML, 'evil.txt');
        expect(a.inlineUrl).toBeNull();
        const res = await t.request(a.downloadUrl, { as: 'listener' });
        expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('content-security-policy')).toContain('sandbox');
    });

    it('serves a PDF/HTML polyglot only as a PDF', async () => {
        const a = await upload(bytes('%PDF-1.7\n<html><script>alert(1)</script></html>'), 'poly.pdf');
        for (const url of [a.downloadUrl, a.inlineUrl!]) {
            const res = await t.request(url, { as: 'listener' });
            expect(res.headers.get('content-type')).toBe('application/pdf');
            expect(res.headers.get('x-content-type-options')).toBe('nosniff');
            expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
        }
    });

    it('keeps path tricks in the file name out of the file system', async () => {
        const before = new Set(await stored());
        const a = await upload(PDF, '../../../etc/passwd.pdf');
        const b = await upload(PDF, '..\\..\\evil.pdf');
        expect(a.filename).toBe('passwd.pdf');
        expect(b.filename).toBe('evil.pdf');
        const added = (await stored()).filter(n => !before.has(n));
        expect(added).toHaveLength(2);
        for (const name of added)
            expect(name).toMatch(/^[0-9a-f-]{36}$/);
        // nothing appeared next to or above the directory
        expect((await readdir(t.dir)).sort()).toEqual(['.song-files']);

        // a row pointing elsewhere (only possible by editing the database) is not served
        const row = await t.db.insertInto('songAttachments').values({
            songId, filename: 'x.pdf', storedName: '../../etc/passwd', mimeType: 'application/pdf', size: 1,
            label: null, instrument: null, uploadedBy: null,
        }).returning('id').executeTakeFirstOrThrow();
        expect((await t.request(`/api/song-attachments/${row.id}/file`, { as: 'listener' })).status).toBe(404);
        // nor is one with a MIME type that isn't on the whitelist
        const odd = await t.db.insertInto('songAttachments').values({
            songId, filename: 'x.html', storedName: added[0]!.replace(/^./, c => (c === '0' ? '1' : '0')), mimeType: 'text/html', size: 1,
            label: null, instrument: null, uploadedBy: null,
        }).returning('id').executeTakeFirstOrThrow();
        expect((await t.request(`/api/song-attachments/${odd.id}/file`, { as: 'listener' })).status).toBe(404);
        await t.db.deleteFrom('songAttachments').where('id', 'in', [row.id, odd.id]).execute();
    });

    it('refuses writes that do not come from our own origin', async () => {
        const before = await stored();
        const cookie = await t.cookie('editor');
        const url = `${TEST_BASE_URL}/api/songs/${songId}/attachments`;
        // a form on another site, and a request with no Origin at all
        const cross = await t.app.request(url, { method: 'POST', body: form(PDF, 'a.pdf'), headers: { cookie, origin: 'https://evil.example' } });
        expect(cross.status).toBe(403);
        const none = await t.app.request(url, { method: 'POST', body: form(PDF, 'a.pdf'), headers: { cookie } });
        expect(none.status).toBe(403);
        const sub = await t.app.request(url, { method: 'POST', body: form(PDF, 'a.pdf'), headers: { cookie, origin: 'http://evil.localhost:8080' } });
        expect(sub.status).toBe(403);
        expect(await stored()).toEqual(before);

        const a = await upload(PDF, 'mine.pdf');
        const del = await t.app.request(`${TEST_BASE_URL}/api/song-attachments/${a.id}`, { method: 'DELETE', headers: { cookie, origin: 'https://evil.example' } });
        expect(del.status).toBe(403);
        const ren = await t.app.request(`${TEST_BASE_URL}/api/song-attachments/${a.id}`, {
            method: 'PATCH', body: '{"label":"x"}', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        });
        expect(ren.status).toBe(403);
        expect((await t.request(a.downloadUrl, { as: 'listener' })).status).toBe(200);
    });

    it('refuses an upload over the size limit', async () => {
        const before = await stored();
        const res = await post(form(PDF, 'big.pdf'), 'editor');
        expect(res.status).toBe(201);
        const declared = await t.request(`/api/songs/${songId}/attachments`, {
            method: 'POST', as: 'editor', body: form(PDF, 'big.pdf'), headers: { 'content-length': String(60 * 1024 * 1024) },
        });
        expect(declared.status).toBe(413);
        expect((await declared.json() as { error: string }).error).toMatch(/50 MB/);
        expect(await stored()).toHaveLength(before.length + 1);
    });

    it('validates the label and instrument', async () => {
        const res = await post(form(PDF, 'a.pdf', { label: 'x'.repeat(101) }));
        expect(res.status).toBe(400);
        expect((await res.json() as { details: string[] }).details.join()).toMatch(/label/);
        const blank = await upload(PDF, 'a.pdf', { label: '   ', instrument: '' });
        expect(blank).toMatchObject({ label: null, instrument: null });
    });

    it('lets the uploader or an admin rename and relabel, nobody else', async () => {
        const mine = await upload(PDF, 'draft.pdf', {}, 'editor');
        const admins = await upload(PDF, 'admin.pdf', {}, 'admin');

        // an editor who isn't the uploader
        expect((await patch(admins.id, { label: 'x' }, 'editor')).status).toBe(403);
        expect((await patch(mine.id, { label: 'x' }, 'listener')).status).toBe(403);

        const res = await patch(mine.id, { filename: '  ../Final chart.PDF ', label: 'Chart', instrument: 'Bass' }, 'editor');
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ id: mine.id, filename: 'Final chart.PDF', label: 'Chart', instrument: 'Bass', mimeType: 'application/pdf' });
        const cleared = await patch(mine.id, { label: null }, 'admin');
        expect(await cleared.json()).toMatchObject({ filename: 'Final chart.PDF', label: null, instrument: 'Bass' });
        const dl = await t.request(mine.downloadUrl, { as: 'listener' });
        expect(dl.headers.get('content-disposition')).toMatch(/filename="Final chart.PDF"/);

        // the type was checked for this extension: it can't be renamed into another
        for (const filename of ['chart.html', 'chart.svg', 'chart.txt', 'chart', '', 'chart.pdf.html']) {
            const bad = await patch(mine.id, { filename }, 'editor');
            expect(bad.status, filename).toBe(400);
        }
        expect((await patch(mine.id, { mimeType: 'text/html' }, 'editor')).status).toBe(400);
        expect((await patch(mine.id, { storedName: 'x' }, 'admin')).status).toBe(400);
        expect((await patch(99999, { label: 'x' }, 'admin')).status).toBe(404);
        const after = await t.db.selectFrom('songAttachments').select(['filename', 'mimeType']).where('id', '=', mine.id).executeTakeFirstOrThrow();
        expect(after).toEqual({ filename: 'Final chart.PDF', mimeType: 'application/pdf' });
    });

    it('deletes the row and the file, for the uploader or an admin', async () => {
        const mine = await upload(PDF, 'gone.pdf', {}, 'editor');
        const admins = await upload(PDF, 'admin.pdf', {}, 'admin');
        const name = async (id: number) => (await t.db.selectFrom('songAttachments').select('storedName').where('id', '=', id).executeTakeFirstOrThrow()).storedName;
        const mineStored = await name(mine.id);
        const adminStored = await name(admins.id);

        expect((await t.request(`/api/song-attachments/${admins.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(403);
        expect(await stored()).toContain(adminStored);

        expect((await t.request(`/api/song-attachments/${mine.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(204);
        expect(await stored()).not.toContain(mineStored);
        expect((await t.request(mine.downloadUrl, { as: 'listener' })).status).toBe(404);
        expect((await t.request(`/api/song-attachments/${mine.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(404);

        // an admin may delete anyone's
        const other = await upload(PDF, 'editors.pdf', {}, 'editor');
        expect((await t.request(`/api/song-attachments/${other.id}`, { method: 'DELETE', as: 'admin' })).status).toBe(204);
    });

    it("drops a deleted song's attachments", async () => {
        const song = await t.db.insertInto('songs').values({ title: 'Short-lived', notes: null }).returning('id').executeTakeFirstOrThrow();
        const res = await post(form(PDF, 'a.pdf'), 'editor', song.id);
        const a = await res.json() as SongAttachment;
        await t.db.deleteFrom('songs').where('id', '=', song.id).execute();
        expect((await t.request(a.downloadUrl, { as: 'listener' })).status).toBe(404);
        expect((await t.request(`/api/songs/${song.id}/attachments`, { as: 'listener' })).status).toBe(404);
    });
});
