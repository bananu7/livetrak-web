import type { SessionRegion, Song } from '../../backend/src/api/types';
import { ApiError, createSong, listSongs, patchRegion } from '../api';
import { findSong } from './regions';

// Labels a region with the song of that title, making the song first if there
// is none; an empty title takes the label off. Two requests for a new title,
// and either can fail, so it has to be safe to run again: a song made by a
// failed attempt is used, not made a second time.
export async function labelRegion(p: {
    regionId: number,
    title: string,
    // the songs the page knows of
    songs: Song[],
    // a song the page didn't know of: add it to `songs` for the next call
    onSongCreated: (song: Song) => void,
}): Promise<SessionRegion> {
    const wanted = p.title.trim();
    let songId: number | null = null;
    if (wanted !== '') {
        let song = findSong(p.songs, wanted);
        if (!song) {
            song = await createOrFind(wanted);
            p.onSongCreated(song);
        }
        songId = song.id;
    }
    return patchRegion(p.regionId, { songId });
}

// "A song with that title exists" (409) for a title the page doesn't have
// means the server got it since the list was loaded: from someone else, or
// from an earlier request of ours that timed out here after it got through.
async function createOrFind(title: string): Promise<Song> {
    try {
        return await createSong(title);
    } catch (e) {
        if (!(e instanceof ApiError && e.status === 409))
            throw e;
        const existing = findSong(await listSongs(), title);
        if (!existing)
            throw e;
        return existing;
    }
}
