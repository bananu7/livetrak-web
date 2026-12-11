import type { NameGroupInput, NameGroupResult } from '../../backend/src/api/types';
import { ApiError, listSongs, nameRegionGroup } from '../api';
import { findSong } from '../regions/regions';

// The group isn't what the page showed any more: it was named meanwhile (by
// someone else, or by an earlier click of ours that timed out here after it
// got through), or its takes changed. The page reads it again.
export class GroupChangedError extends Error {
    constructor() {
        super('These takes were named or changed meanwhile. The list was loaded again.');
    }
}

// Names a group of unnamed takes. Safe to run again after a failure:
// - "a song with that title exists" (409) for a title the page took for a new
//   one means the page's song list was behind (still loading, someone added
//   the song, or our own earlier attempt made it): the takes go to that song.
// - a group that is gone (404), or takes that are no longer in it (400), is
//   GroupChangedError.
export async function nameGroup(groupId: number, input: NameGroupInput): Promise<NameGroupResult> {
    try {
        try {
            return await nameRegionGroup(groupId, input);
        } catch (e) {
            if (!(e instanceof ApiError && e.status === 409 && input.title !== undefined))
                throw e;
            const existing = findSong(await listSongs(), input.title);
            if (!existing)
                throw e;
            const { title: _, ...rest } = input;
            return await nameRegionGroup(groupId, { ...rest, songId: existing.id });
        }
    } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 400 && e.message.includes('not in this group')))
            throw new GroupChangedError();
        throw e;
    }
}
