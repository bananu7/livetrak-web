// Which tracks are drums, by name: the analysis worker's rule
// (worker/livetrak_worker/segment.py, is_drum_track), kept in step with it.
// The worker finds songs on the drums, so a session with no drum track
// named isn't analysed until an editor names them.

import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

const DRUM_TOKEN = /^(kick|snare|sn|bd|oh|ovh|overheads?|toms?|hh|hats?|hihat|drums?|perc|percussion)[lr]?\d*[lr]?$/;
// long, unambiguous words that may also appear glued to others ("drumkit", "kickin")
const DRUM_WORDS = ['kick', 'snare', 'drum', 'overhead', 'hihat'];

export function isDrumTrack(name: string): boolean {
    const lower = name.toLowerCase();
    if (DRUM_WORDS.some(w => lower.includes(w)))
        return true;
    return lower.split(/[^a-z0-9]+/).some(t => t !== '' && DRUM_TOKEN.test(t));
}

// The session's drum tracks (by id, hidden ones included: the worker analyses
// every track).
export async function drumTrackIds(db: Kysely<Database>, sessionId: number): Promise<number[]> {
    const tracks = await db.selectFrom('tracks').select(['id', 'name']).where('sessionId', '=', sessionId).orderBy('id').execute();
    return tracks.filter(t => isDrumTrack(t.name)).map(t => t.id);
}
