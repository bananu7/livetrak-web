// Registers a session folder in the database. The importer CLI (src/cli/import.ts)
// calls it for every folder under the session root; the upload flow (2e) calls
// it once a finished upload has been moved into place.
//
// After import the DB owns the track assignments (names, order): a folder that
// is already registered is never touched again, whatever its tracks.json says.

import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Kysely } from 'kysely';
import type { Database, NewTrack } from '../db/schema.js';
import { folderRecordedAt } from './recordedAt.js';
import {
    defaultTrackName, isRehearsalFolder, isStereoTrackFile, parseTrackList, proposeTrackList,
    trackChannel, trackFiles, type TrackMeta,
} from './trackList.js';
import { parseZdtMarkers, ZDT_SAMPLE_RATE } from './zdt.js';

export type ImportResult =
    | { kind: 'created', sessionId: number, tracks: number, markers: number }
    // already in the database: nothing changed (the DB owns its track assignments)
    | { kind: 'existing', sessionId: number }
    // not a session folder (wrong name, no track files)
    | { kind: 'skipped', reason: string };

// Idempotent. `folder` is a direct child of `sessionRoot`, e.g. 261206_104345.
// Pass a transaction to run inside it (the dry run does); otherwise the insert
// gets its own transaction.
export async function importSession(db: Kysely<Database>, sessionRoot: string, folder: string): Promise<ImportResult> {
    if (!isRehearsalFolder(folder))
        return { kind: 'skipped', reason: 'not a session folder name' };

    // cheap check first: on a re-scan almost everything is already there
    const known = await findSession(db, folder);
    if (known !== undefined)
        return { kind: 'existing', sessionId: known };

    const dir = path.join(sessionRoot, folder);
    let entries: Dirent[];
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
        if (isFsError(e, 'ENOENT') || isFsError(e, 'ENOTDIR'))
            return { kind: 'skipped', reason: 'not a directory' };
        throw e;
    }
    const files = trackFiles(entries.filter(e => e.isFile()).map(e => e.name));
    if (files.length === 0)
        return { kind: 'skipped', reason: 'no track files' };

    const ownList = await readOwnTrackList(dir, files);
    const markers = await readMarkers(dir);

    const write = async (trx: Kysely<Database>): Promise<ImportResult> => {
        // The unique folder constraint settles a race with another importer: the
        // loser's insert waits for the winner's commit, then does nothing.
        const inserted = await trx.insertInto('sessions')
            .values({ folder, recordedAt: folderRecordedAt(folder) })
            .onConflict(oc => oc.column('folder').doNothing())
            .returning('id')
            .executeTakeFirst();
        if (!inserted) {
            const id = await findSession(trx, folder);
            if (id === undefined)
                throw new Error(`session ${folder} conflicted on insert but is not there`);
            return { kind: 'existing', sessionId: id };
        }
        const sessionId = inserted.id;

        const list = ownList ?? proposeTrackList(files, await previousTrackList(trx, folder));
        const tracks = trackRows(sessionId, files, list);
        await trx.insertInto('tracks').values(tracks).execute();

        if (markers.length > 0) {
            await trx.insertInto('markers')
                .values(markers.map((samples, i) => ({
                    sessionId,
                    markerIndex: i,
                    positionSeconds: samples / ZDT_SAMPLE_RATE,
                    label: null,
                })))
                .execute();
        }
        return { kind: 'created', sessionId, tracks: tracks.length, markers: markers.length };
    };

    return db.isTransaction ? write(db) : db.transaction().execute(write);
}

async function findSession(db: Kysely<Database>, folder: string): Promise<number | undefined> {
    const row = await db.selectFrom('sessions').select('id').where('folder', '=', folder).executeTakeFirst();
    return row?.id;
}

// The folder's own tracks.json, limited to files that exist. Null if missing,
// invalid, or naming none of the files (then it says nothing useful).
async function readOwnTrackList(dir: string, files: string[]): Promise<TrackMeta[] | null> {
    let list: TrackMeta[] | null;
    try {
        list = parseTrackList(JSON.parse(await readFile(path.join(dir, 'tracks.json'), 'utf8')));
    } catch {
        return null;
    }
    if (!list)
        return null;
    const present = new Set(files);
    const seen = new Set<string>();
    const result: TrackMeta[] = [];
    for (const t of list) {
        if (!present.has(t.url) || seen.has(t.url))
            continue;
        seen.add(t.url);
        // blank names: as the player's editor saves them
        result.push({ url: t.url, name: t.name.trim() || defaultTrackName(t.url) });
    }
    return result.length > 0 ? result : null;
}

// Marker sample positions; none if the project file is missing or unreadable.
async function readMarkers(dir: string): Promise<number[]> {
    try {
        return parseZdtMarkers(await readFile(path.join(dir, 'PRJDATA.ZDT')));
    } catch {
        return [];
    }
}

// The visible tracks of the closest earlier session in the DB, in mixer
// order, as a template. Folder names sort chronologically.
async function previousTrackList(db: Kysely<Database>, folder: string): Promise<TrackMeta[] | null> {
    const prev = await db.selectFrom('sessions')
        .select('id')
        .where('folder', '<', folder)
        .where('folder', '~', '^[0-9]{6}_[0-9]{6}$')
        .orderBy('folder', 'desc')
        .limit(1)
        .executeTakeFirst();
    if (!prev)
        return null;
    const tracks = await db.selectFrom('tracks')
        .select(['file', 'name'])
        .where('sessionId', '=', prev.id)
        .where('position', 'is not', null)
        .orderBy('position')
        .execute();
    return tracks.map(t => ({ url: t.file, name: t.name }));
}

// One row per track file: listed ones get their list position, the rest are
// stored hidden (position null) under a default name so they can be enabled later.
function trackRows(sessionId: number, files: string[], list: TrackMeta[]): NewTrack[] {
    const listed = new Map(list.map((t, i) => [t.url, { name: t.name, position: i }]));
    return files.map(file => {
        const entry = listed.get(file);
        return {
            sessionId,
            file,
            channel: trackChannel(file),
            channelCount: isStereoTrackFile(file) ? 2 : 1,
            name: entry?.name ?? defaultTrackName(file),
            position: entry?.position ?? null,
        };
    });
}

function isFsError(e: unknown, code: string): boolean {
    return e instanceof Error && (e as NodeJS.ErrnoException).code === code;
}
