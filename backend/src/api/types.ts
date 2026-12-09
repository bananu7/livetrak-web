// Response shapes of the read API. Plain types with no runtime imports, so the
// player can import this file directly. Timestamps are ISO 8601 strings.

export type ApiError = { error: string };

// GET /api/sessions -> SessionSummary[]
export type SessionSummary = {
    id: number,
    // folder name under the session root, e.g. 261206_104345
    folder: string,
    // from the folder name; null if it didn't parse
    recordedAt: string | null,
    title: string | null,
    // all track rows, hidden ones included
    trackCount: number,
    regionCount: number,
    noteCount: number,
    // distinct titles of the songs identified in the session's regions, A-Z
    songTitles: string[],
};

export type SessionTrack = {
    id: number,
    // file name inside the session folder; fetch it from /api/sessions/:id/files/:file
    file: string,
    // first recorder channel (9 for TRACK09_10); null if the file name doesn't say
    channel: number | null,
    channelCount: 1 | 2,
    name: string,
    // mixer order; null for tracks not shown in the mixer
    position: number | null,
    // position === null; such tracks come last in the list
    hidden: boolean,
};

export type SessionMarker = {
    id: number,
    markerIndex: number,
    positionSeconds: number,
    label: string | null,
};

export type SessionRegion = {
    id: number,
    startSeconds: number,
    endSeconds: number,
    songId: number | null,
    songTitle: string | null,
    source: 'auto' | 'manual',
    confidence: number | null,
    confirmedBy: string | null,
    confirmedAt: string | null,
};

export type SessionNote = {
    id: number,
    regionId: number | null,
    atSeconds: number | null,
    authorId: string | null,
    // null when the author's account was deleted
    authorName: string | null,
    body: string,
    createdAt: string,
    updatedAt: string,
};

export type SessionMix = {
    id: number,
    name: string,
    authorId: string | null,
    authorName: string | null,
    songId: number | null,
    regionId: number | null,
    dataVersion: number,
    // shape given by dataVersion
    data: unknown,
    createdAt: string,
    updatedAt: string,
};

// A file in the session folder that /api/sessions/:id/files/:name serves.
export type SessionFile = {
    name: string,
    size: number,
};

// GET /api/sessions/:id
export type SessionDetail = Omit<SessionSummary, 'trackCount' | 'regionCount' | 'noteCount' | 'songTitles'> & {
    // ordered by position; hidden tracks last, by file name
    tracks: SessionTrack[],
    markers: SessionMarker[],
    // ordered by start
    regions: SessionRegion[],
    // oldest first
    notes: SessionNote[],
    // newest first
    mixes: SessionMix[],
    // servable files present in the folder (audio, peaks, PRJDATA.ZDT), by name;
    // empty if the folder is missing. Use it to tell whether peaks exist.
    files: SessionFile[],
};
