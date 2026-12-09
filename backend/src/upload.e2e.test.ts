// End to end across phases: upload a session (2e) with the real importer (2c),
// then read it back through the session API (2d). The unit tests of each part
// stub the others; this checks they fit together.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './test/app.js';
import { fakeZdt } from './test/zdt.js';

describe('upload → import → read', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('turns an uploaded folder into a playable session', async () => {
        const folder = '261213_104500';
        const files: Record<string, Uint8Array> = {
            'TRACK01.m4a': new Uint8Array(3000).fill(1),
            'TRACK09_10.m4a': new Uint8Array(5000).fill(2),
            'PRJDATA.ZDT': fakeZdt([44100 * 30]),
            'tracks.json': new TextEncoder().encode(JSON.stringify([
                { url: 'TRACK09_10.m4a', name: 'Keys' },
                { url: 'TRACK01.m4a', name: 'Kick' },
            ])),
        };

        const created = await t.request('/api/uploads', {
            as: 'editor',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folder, files: Object.entries(files).map(([name, b]) => ({ name, size: b.length })) }),
        });
        expect(created.status).toBe(201);
        const batch = await created.json() as { id: number, files: { name: string, uploadUrl: string }[] };

        for (const f of batch.files) {
            const res = await t.request(f.uploadUrl, {
                as: 'editor',
                method: 'PATCH',
                headers: {
                    'tus-resumable': '1.0.0',
                    'upload-offset': '0',
                    'content-type': 'application/offset+octet-stream',
                },
                body: files[f.name],
            });
            expect(res.status, f.name).toBe(204);
        }

        const finished = await t.request(`/api/uploads/${batch.id}/finish`, { as: 'editor', method: 'POST' });
        expect(finished.status).toBe(200);
        const { sessionId } = await finished.json() as { sessionId: number };

        // the folder is in place, byte for byte
        expect(new Uint8Array(await readFile(join(t.deps.sessionRoot, folder, 'TRACK09_10.m4a')))).toEqual(files['TRACK09_10.m4a']);

        // imported with the uploaded tracks.json and markers, and analysis queued
        const detail = await t.request(`/api/sessions/${sessionId}`, { as: 'listener' });
        expect(detail.status).toBe(200);
        const body = await detail.json() as {
            folder: string, recordedAt: string,
            tracks: { file: string, name: string, position: number | null, channelCount: number }[],
            markers: { positionSeconds: number }[],
        };
        expect(body.folder).toBe(folder);
        expect(body.recordedAt).toBe('2026-12-13T09:45:00.000Z');
        expect(body.tracks.map(tr => [tr.file, tr.name, tr.position, tr.channelCount])).toEqual([
            ['TRACK09_10.m4a', 'Keys', 0, 2],
            ['TRACK01.m4a', 'Kick', 1, 1],
        ]);
        expect(body.markers.map(m => m.positionSeconds)).toEqual([30]);

        const jobs = await t.db.selectFrom('jobs').select(['type', 'payload']).execute();
        expect(jobs).toEqual([{ type: 'analyze-session', payload: { sessionId } }]);

        // and it streams
        const audio = await t.request(`/api/sessions/${sessionId}/files/TRACK01.m4a`, { as: 'listener', headers: { range: 'bytes=0-9' } });
        expect(audio.status).toBe(206);
        expect((await audio.arrayBuffer()).byteLength).toBe(10);
    });
});
