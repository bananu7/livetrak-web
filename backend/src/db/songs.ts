// Songs as the API returns them (Song), shared by the routes that read and
// write them.

import type { Kysely } from 'kysely';
import { songLengths, takeType } from '../analysis/takeType.js';
import type { Song, SongMetadata } from '../api/types.js';
import { coverPath } from '../metadata/covers.js';
import type { Database } from './schema.js';

export const SONG_METADATA_COLUMNS = [
    'songs.artist', 'songs.release', 'songs.year', 'songs.mbRecordingId', 'songs.mbReleaseId',
    'songs.coverFile', 'songs.spotifyUrl', 'songs.youtubeUrl', 'songs.originalBpm',
] as const;

// Every song with how many regions are labelled with it, in all and by take
// type, and in how many sessions and when last. Regions and sessions only: no
// analysis rows (beat maps) are read here, so the song list and the song
// dropdowns stay cheap.
export function songQuery(db: Kysely<Database>) {
    return db.selectFrom('songs')
        // a rejected region can't hold a song label (check constraint); said here too
        .leftJoin('regions', join => join.onRef('regions.songId', '=', 'songs.id').on('regions.rejectedAt', 'is', null))
        .leftJoin('sessions', 'sessions.id', 'regions.sessionId')
        .select(['songs.id', 'songs.title', 'songs.notes', 'songs.createdAt', ...SONG_METADATA_COLUMNS])
        .leftJoin(songLengths('lengths'), 'lengths.songId', 'songs.id')
        .select(eb => [
            eb.fn.count<string>('regions.id').as('regionCount'),
            // sessions with any region labelled with the song, and the latest of them
            eb.fn.count<string>('regions.sessionId').distinct().as('sessionCount'),
            eb.fn.max('sessions.recordedAt').as('lastPlayedAt'),
            // by take type (analysis/takeType.ts)
            eb.fn.count<string>('regions.id').filterWhere(takeType('regions', 'lengths'), '=', 'full').as('fullTakes'),
            eb.fn.count<string>('regions.id').filterWhere(takeType('regions', 'lengths'), '=', 'partial').as('partialTakes'),
            eb.fn.count<string>('regions.id').filterWhere(takeType('regions', 'lengths'), '=', 'false-start').as('falseStarts'),
        ])
        .groupBy(['songs.id', 'lengths.typicalSeconds']);
}

type MetadataRow = {
    id: number,
    artist: string | null,
    release: string | null,
    year: number | null,
    mbRecordingId: string | null,
    mbReleaseId: string | null,
    coverFile: string | null,
    spotifyUrl: string | null,
    youtubeUrl: string | null,
    originalBpm: number | null,
};

// The cover's URL carries the file's random name as a version, so a new cover
// has a new URL and the old one can be cached for good.
export function coverUrl(songId: number, coverFile: string | null): string | null {
    const cover = coverFile === null ? null : coverPath('', coverFile);
    return cover ? `/api/songs/${songId}/cover?v=${cover.version}` : null;
}

export function songMetadata(r: MetadataRow): SongMetadata {
    return {
        artist: r.artist,
        release: r.release,
        year: r.year,
        mbRecordingId: r.mbRecordingId,
        mbReleaseId: r.mbReleaseId,
        coverUrl: coverUrl(r.id, r.coverFile),
        spotifyUrl: r.spotifyUrl,
        youtubeUrl: r.youtubeUrl,
        originalBpm: r.originalBpm,
    };
}

type Count = string | number;
type SongRow = MetadataRow & {
    title: string, notes: string | null, createdAt: Date | string,
    sessionCount: Count, lastPlayedAt: Date | string | null,
    regionCount: Count, fullTakes: Count, partialTakes: Count, falseStarts: Count,
};

export function toSong(r: SongRow): Song {
    return {
        id: r.id, title: r.title, notes: r.notes,
        regionCount: Number(r.regionCount),
        fullTakes: Number(r.fullTakes), partialTakes: Number(r.partialTakes), falseStarts: Number(r.falseStarts),
        sessionCount: Number(r.sessionCount),
        lastPlayedAt: r.lastPlayedAt === null ? null : new Date(r.lastPlayedAt).toISOString(),
        createdAt: new Date(r.createdAt).toISOString(),
        ...songMetadata(r),
    };
}

export async function getSong(db: Kysely<Database>, id: number): Promise<Song | null> {
    const row = await songQuery(db).where('songs.id', '=', id).executeTakeFirst();
    return row ? toSong(row) : null;
}
