// What the metadata routes need to call out: our User-Agent, and the queue
// that keeps us to MusicBrainz's limit of one request a second.

import { createLimiter, type FetchFn, type Outbound } from './outbound.js';

export type Metadata = {
    outbound: Outbound,
    // runs MusicBrainz calls one at a time, spaced out
    musicbrainz: <T>(task: () => Promise<T>) => Promise<T>,
};

export type MetadataOptions = {
    // who MusicBrainz can reach about this client: a URL or an email address.
    // Their API rules ask for it in the User-Agent.
    contact: string,
    // for tests
    fetch?: FetchFn,
    minIntervalMs?: number,
};

// a little over a second: their limit is an average of one request per second per client
const MUSICBRAINZ_INTERVAL_MS = 1100;

export function userAgent(contact: string): string {
    return `livetrak-web/1.0 ( ${contact} )`;
}

export function createMetadata(opts: MetadataOptions): Metadata {
    return {
        outbound: {
            fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
            userAgent: userAgent(opts.contact),
        },
        musicbrainz: createLimiter(opts.minIntervalMs ?? MUSICBRAINZ_INTERVAL_MS),
    };
}
