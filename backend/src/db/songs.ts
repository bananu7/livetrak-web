// Songs as the API returns them (Song), shared by the routes that read and
// write them.

import type { Kysely } from 'kysely';
import type { Song, SongMetadata } from '../api/types.js';
import { coverPath } from '../metadata/covers.js';
import type { Database } from './schema.js';

export const SONG_METADATA_COLUMNS = [
    'songs.artist', 'songs.release', 'songs.year', 'songs.mbRecordingId', 'songs.mbReleaseId',
    'songs.coverFile', 'songs.spotifyUrl', 'songs.youtubeUrl',
] as const;

// every song with how many regions are labelled with it
export function songQuery(db: Kysely<Database>) {
    return db.selectFrom('songs')
        // a rejected region can't hold a song label (check constraint); said here too
        .leftJoin('regions', join => join.onRef('regions.songId', '=', 'songs.id').on('regions.rejectedAt', 'is', null))
        .select(['songs.id', 'songs.title', 'songs.notes', ...SONG_METADATA_COLUMNS])
        .select(eb => eb.fn.count<string>('regions.id').as('regionCount'))
        .groupBy('songs.id');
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
    };
}

type SongRow = MetadataRow & { title: string, notes: string | null, regionCount: string | number };

export function toSong(r: SongRow): Song {
    return { id: r.id, title: r.title, notes: r.notes, regionCount: Number(r.regionCount), ...songMetadata(r) };
}

export async function getSong(db: Kysely<Database>, id: number): Promise<Song | null> {
    const row = await songQuery(db).where('songs.id', '=', id).executeTakeFirst();
    return row ? toSong(row) : null;
}
