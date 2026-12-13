// Client for the livetrak backend (backend/), served on the same origin under
// /api, so the session cookie goes along with every request (and with the
// <audio> elements' requests). Response types are shared with the backend.

import type {
    AcceptSuggestionInput, BulkRequest, BulkResponse, JobAction, JobActionResponse, JobsOverview, SessionJobRequest, SessionJobResponse, SessionWorkerDetail, MetadataSearch, MixInput, MixSource, MixSourceData, NameGroupInput, NameGroupResult, NoteInput, RegionGroup, RegionInput, RegionPatch, RegionTempo, RejectedRegion, SessionDetail, SessionGolden, SessionMix, SessionNote, SessionRegion, SessionSummary, SessionTrack,
    Song, SongAttachment, SongAttachmentPatch, SongDetail, SongInput, SongWithCoverSource, SuggestedRegions, TrackListPut, UploadBatch, UploadDeclaration,
} from '../backend/src/api/types';

export type Role = 'listener' | 'editor' | 'admin';

export type Me = {
    id: string,
    name: string,
    email: string,
    username: string | null,
    role: Role,
};

const RANK: Record<Role, number> = { listener: 0, editor: 1, admin: 2 };

export function hasRole(user: Me, role: Role): boolean {
    return RANK[user.role] >= RANK[role];
}

// Every write is bounded, so a request stuck in the browser's connection queue
// (or on a dead connection) surfaces as an error the page can show, instead of
// a button that stays busy forever. The writes are small JSON, so 15 s is
// already far more than a healthy one takes.
export const WRITE_TIMEOUT_MS = 15_000;
// for the calls that wait on something slower than the database (MusicBrainz,
// a cover download) or carry more (the whole track list)
const SAVE_TIMEOUT_MS = 30_000;
// a write that took this long is reported in the console, see reportSlow
export const SLOW_REQUEST_MS = 2_000;

export class ApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

// The request was given up on after `timeoutMs`. Whether the server got it,
// and did what it asked, is unknown.
export class ApiTimeoutError extends ApiError {
    constructor(readonly timeoutMs: number) {
        super(0, `The server didn't answer in ${Math.round(timeoutMs / 1000)} s. Check the connection and try again.`);
    }
}

type RequestOptions = RequestInit & {
    // Give up after this long. Default: WRITE_TIMEOUT_MS for writes (anything
    // but GET and HEAD), none for reads. null: never, for writes whose work on
    // the server has no useful upper bound.
    timeoutMs?: number | null,
};

// One console line for a write that was slow, or a request that timed out,
// with what tells a request queued in the browser from a slow server: over
// HTTP/1.1 the browser opens about 6 connections per host and every <audio>
// element still loading holds one, so enough of them can starve an API call;
// over h2 they share one connection, whose flow-control window the audio
// streams used to fill while the tracks played: the answer's headers came at
// once and its body waited (seen with ten tracks: 8 to 17 s). The tracks are
// now fetched in slices that leave the window room (streamUrl), so over h2
// such a line means a backend without the slices, or something else.
// `headers` is when the response's status and headers came, if they did: a
// request that got those and then timed out did reach the server and was
// answered, and it is the body that never arrived.
// Console only, nothing is sent anywhere.
function reportSlow(method: string, path: string, ms: number, outcome: string, headers: string) {
    let protocol = 'unknown';
    try {
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        protocol = nav?.nextHopProtocol || 'unknown';
    } catch {
        // no navigation timing here
    }
    const online = typeof navigator === 'undefined' ? 'unknown' : String(navigator.onLine);
    const audio = typeof document === 'undefined' ? 'unknown' : String(document.querySelectorAll('audio').length);
    console.warn(`[api] slow request: ${method} ${path.split('?')[0]} ${outcome} after ${Math.round(ms)} ms`
        + ` (response headers=${headers}, online=${online}, protocol=${protocol}, audio elements=${audio})`);
}

// (exported for its tests; the page uses the functions below)
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { timeoutMs: timeoutOption, signal: callerSignal, ...init } = options;
    const method = (init.method ?? 'GET').toUpperCase();
    const write = method !== 'GET' && method !== 'HEAD';
    const timeoutMs = timeoutOption === undefined ? (write ? WRITE_TIMEOUT_MS : null) : timeoutOption;

    const headers = new Headers(init.headers);
    if (init.body !== undefined)
        headers.set('content-type', 'application/json');

    // Our own controller rather than AbortSignal.timeout, to tell our timeout
    // from the caller's abort, and to pass the caller's signal on without
    // needing AbortSignal.any.
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs === null ? undefined : setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    const forward = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted)
        forward();
    else
        callerSignal?.addEventListener('abort', forward);

    const started = performance.now();
    let outcome = 'failed';
    let headersCame = 'none';
    try {
        const res = await fetch(path, { ...init, headers, credentials: 'same-origin', signal: controller.signal });
        outcome = `answered ${res.status}`;
        headersCame = `${res.status} at ${Math.round(performance.now() - started)} ms`;
        if (!res.ok) {
            let message = `${res.status} ${res.statusText}`;
            try {
                const body = await res.json();
                if (typeof body?.error === 'string')
                    message = body.error;
                else if (typeof body?.message === 'string')
                    message = body.message;
                if (Array.isArray(body?.details))
                    message += `: ${body.details.join('; ')}`;
            } catch {
                // not JSON
            }
            throw new ApiError(res.status, message);
        }
        if (res.status === 204)
            return undefined as T;
        return await res.json() as T;
    } catch (e) {
        // (the timeout can also fire while the body is being read)
        if (timedOut && timeoutMs !== null && !(e instanceof ApiError)) {
            outcome = 'timed out';
            throw new ApiTimeoutError(timeoutMs);
        }
        if (callerSignal?.aborted)
            outcome = 'aborted by the page';
        throw e;
    } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', forward);
        const ms = performance.now() - started;
        if (outcome === 'timed out' || (write && ms >= SLOW_REQUEST_MS))
            reportSlow(method, path, ms, outcome, headersCame);
    }
}

// The signed-in user, or null when signed out.
export async function getMe(): Promise<Me | null> {
    try {
        return await request<Me>('/api/me');
    } catch (e) {
        if (e instanceof ApiError && e.status === 401)
            return null;
        throw e;
    }
}

export async function signIn(username: string, password: string): Promise<void> {
    try {
        await request('/api/auth/sign-in/username', {
            method: 'POST',
            body: JSON.stringify({ username, password }),
        });
    } catch (e) {
        if (e instanceof ApiError && e.status === 401)
            throw new ApiError(401, 'Wrong username or password');
        if (e instanceof ApiError && e.status === 429)
            throw new ApiError(429, 'Too many attempts, wait a minute and try again');
        throw e;
    }
}

export async function signOut(): Promise<void> {
    await request('/api/auth/sign-out', { method: 'POST', body: '{}' });
}

export function listSessions(): Promise<SessionSummary[]> {
    return request('/api/sessions');
}

// `timeoutMs`: give up after that long, for a read a button waits on.
export function getSession(id: number, timeoutMs?: number): Promise<SessionDetail> {
    return request(`/api/sessions/${id}`, timeoutMs === undefined ? {} : { timeoutMs });
}

// --- songs and regions (writes need editor) ---------------------------------

export function listSongs(): Promise<Song[]> {
    return request('/api/songs');
}

// a song with its takes across sessions and the notes in them
export function getSong(id: number): Promise<SongDetail> {
    return request(`/api/songs/${id}`);
}

export function createSong(title: string): Promise<Song> {
    return request('/api/songs', { method: 'POST', body: JSON.stringify({ title } satisfies SongInput) });
}

export function patchSong(id: number, body: Partial<SongInput>): Promise<Song> {
    return request(`/api/songs/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

// --- song metadata (editors) ----------------------------------------------------

// Candidates on MusicBrainz for a song's original recording. The backend
// queues these (one a second), so it can take a few seconds.
export function searchMetadata(title: string, artist: string): Promise<MetadataSearch> {
    const query = new URLSearchParams({ title });
    if (artist.trim() !== '')
        query.set('artist', artist);
    return request(`/api/metadata/search?${query}`, { timeoutMs: SAVE_TIMEOUT_MS });
}

// Has the backend look for the song's cover and cache it; 404 if there is none.
export function fetchSongCover(id: number): Promise<SongWithCoverSource> {
    return request(`/api/songs/${id}/cover`, { method: 'POST', timeoutMs: SAVE_TIMEOUT_MS });
}

export function deleteSongCover(id: number): Promise<void> {
    return request(`/api/songs/${id}/cover`, { method: 'DELETE' });
}

// --- song attachments: sheet music, tabs, charts (writes need editor) --------------

export function listSongAttachments(songId: number): Promise<SongAttachment[]> {
    return request(`/api/songs/${songId}/attachments`);
}

// One file as multipart/form-data. XMLHttpRequest rather than fetch, because
// only it reports upload progress. `onProgress` gets the bytes sent so far.
export function uploadSongAttachment(songId: number, file: File, onProgress: (sent: number, total: number) => void): Promise<SongAttachment> {
    return new Promise((resolve, reject) => {
        const form = new FormData();
        form.set('file', file);
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/songs/${songId}/attachments`);
        xhr.responseType = 'json';
        xhr.upload.onprogress = e => {
            if (e.lengthComputable)
                onProgress(e.loaded, e.total);
        };
        xhr.onload = () => {
            const body = xhr.response as (SongAttachment & { error?: unknown, details?: unknown }) | null;
            if (xhr.status >= 200 && xhr.status < 300 && body) {
                resolve(body);
                return;
            }
            let message = typeof body?.error === 'string' ? body.error : `${xhr.status} ${xhr.statusText}`;
            if (Array.isArray(body?.details))
                message += `: ${body.details.join('; ')}`;
            reject(new ApiError(xhr.status, message));
        };
        xhr.onerror = () => reject(new ApiError(0, 'the upload was interrupted'));
        xhr.onabort = () => reject(new ApiError(0, 'the upload was cancelled'));
        xhr.send(form);
    });
}

// the uploader or an admin; a new filename must keep its extension
export function patchSongAttachment(id: number, body: SongAttachmentPatch): Promise<SongAttachment> {
    return request(`/api/song-attachments/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteSongAttachment(id: number): Promise<void> {
    return request(`/api/song-attachments/${id}`, { method: 'DELETE' });
}

export function createRegion(sessionId: number, body: RegionInput): Promise<SessionRegion> {
    return request(`/api/sessions/${sessionId}/regions`, { method: 'POST', body: JSON.stringify(body) });
}

// Any change to a worker's guess also confirms it, so the worker keeps it.
export function patchRegion(id: number, body: RegionPatch): Promise<SessionRegion> {
    return request(`/api/regions/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

// For a region made by mistake: it's gone, and the analysis may suggest that
// span again. For "this isn't a song", use rejectRegion.
export function deleteRegion(id: number): Promise<void> {
    return request(`/api/regions/${id}`, { method: 'DELETE' });
}

// "Not a song" (a jam, talking, tuning): hidden from the player but kept, so
// the analysis learns from it and doesn't suggest the same span again. Its
// song label goes, and its mix and notes are detached from it.
export function rejectRegion(id: number): Promise<void> {
    return request(`/api/regions/${id}/reject`, { method: 'POST', body: '{}' });
}

// a rejected region back as an ordinary, unlabelled one
export function restoreRegion(id: number): Promise<SessionRegion> {
    return request(`/api/regions/${id}/restore`, { method: 'POST', body: '{}' });
}

export function listRejectedRegions(sessionId: number): Promise<RejectedRegion[]> {
    return request(`/api/sessions/${sessionId}/rejected-regions`);
}

// --- song suggestions (writes need editor) ------------------------------------
//
// What the analysis makes of a region nobody labelled is part of every
// SessionRegion (`suggestion`). It is only a suggestion: these two writes are
// how a person turns one into a label.

// "Looks right": labels the region with the song suggested for it. `songId` is
// the suggestion the page showed; 409 if the stored one is another song by
// now, 404 if the region is gone or has a confirmed song already.
export function acceptSuggestion(regionId: number, songId: number): Promise<SessionRegion> {
    return request(`/api/regions/${regionId}/suggestion/accept`, {
        method: 'POST', body: JSON.stringify({ songId } satisfies AcceptSuggestionInput),
    });
}

// the regions, in all sessions, that sound like a known song; most confident first
export function listSuggestions(page: { limit?: number, offset?: number } = {}): Promise<SuggestedRegions> {
    const query = new URLSearchParams();
    if (page.limit !== undefined)
        query.set('limit', String(page.limit));
    if (page.offset)
        query.set('offset', String(page.offset));
    const q = query.toString();
    // (a timeout, like the other lists a page shows "Loading…" for: it ends in an error with Retry)
    return request(q === '' ? '/api/suggestions' : `/api/suggestions?${q}`, { timeoutMs: SAVE_TIMEOUT_MS });
}

// the groups of unnamed regions that sound like takes of one song, largest first
export function listRegionGroups(): Promise<RegionGroup[]> {
    return request('/api/region-groups', { timeoutMs: SAVE_TIMEOUT_MS });
}

// Names a group: labels its takes (or only `regionIds`) with an existing song
// (`songId`) or a new one (`title`; 409 if a song has that title).
export function nameRegionGroup(groupId: number, body: NameGroupInput): Promise<NameGroupResult> {
    return request(`/api/region-groups/${groupId}/name`, { method: 'POST', body: JSON.stringify(body) });
}

// Admins: mark a session as checked by hand from end to end (or take the mark back).
export function setSessionGolden(sessionId: number, golden: boolean): Promise<SessionGolden> {
    return request(`/api/sessions/${sessionId}/golden`, { method: golden ? 'PUT' : 'DELETE', body: '{}' });
}

// the beats the analysis worker tracked in a region; empty if it hasn't
export function getRegionTempo(id: number): Promise<RegionTempo> {
    return request(`/api/regions/${id}/tempo`);
}

// --- notes (writes need editor) -------------------------------------------------

export function createNote(sessionId: number, body: NoteInput): Promise<SessionNote> {
    return request(`/api/sessions/${sessionId}/notes`, { method: 'POST', body: JSON.stringify(body) });
}

// --- mixes (writes need editor) -------------------------------------------------

export function createMix(sessionId: number, body: MixInput): Promise<SessionMix> {
    return request(`/api/sessions/${sessionId}/mixes`, { method: 'POST', body: JSON.stringify(body) });
}

export function patchMix(id: number, body: Partial<MixInput>): Promise<SessionMix> {
    return request(`/api/mixes/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteMix(id: number): Promise<void> {
    return request(`/api/mixes/${id}`, { method: 'DELETE' });
}

// Mixes saved in other sessions that match this one's tracks by name, best
// match first; and one of them keyed by this session's track files. For any
// signed-in user: copying one only changes their own mixer.
// These two reads have a timeout, unlike the others: the picker waits on them
// with nothing else on screen, and usually while the tracks are playing, which
// is when an answer's body was held up behind the audio streams (measured
// over h2: the headers at once, the body 8 to 17 s later) before the tracks
// were fetched in slices (streamUrl). The timeout stays: a list that never
// comes, for whatever reason, ends as an error with Retry, not as "Loading
// mixes…" for good.
export function listMixSources(sessionId: number): Promise<MixSource[]> {
    return request(`/api/sessions/${sessionId}/mix-sources`, { timeoutMs: SAVE_TIMEOUT_MS });
}

export function getMixSource(sessionId: number, mixId: number): Promise<MixSourceData> {
    return request(`/api/sessions/${sessionId}/mix-sources/${mixId}`, { timeoutMs: SAVE_TIMEOUT_MS });
}

export function saveTracks(sessionId: number, body: TrackListPut): Promise<SessionTrack[]> {
    return request(`/api/sessions/${sessionId}/tracks`, {
        method: 'PUT',
        body: JSON.stringify(body),
        timeoutMs: SAVE_TIMEOUT_MS,
    });
}

// --- uploads (editors) ------------------------------------------------------
//
// The files themselves go through tus-js-client (components/Upload.tsx), not
// through here. The calls around them have no timeout: finishing moves and
// registers a whole session folder and aborting deletes one, which on a slow
// volume has no useful upper bound, and giving up early would only hide how
// it ended.

// the signed-in user's open upload batches, to resume after a reload
// (the backend answers { uploads }, not a bare list)
export async function listUploads(): Promise<UploadBatch[]> {
    const { uploads } = await request<{ uploads: UploadBatch[] }>('/api/uploads');
    return uploads;
}

export function declareUpload(body: UploadDeclaration): Promise<UploadBatch> {
    return request('/api/uploads', { method: 'POST', body: JSON.stringify(body), timeoutMs: null });
}

export function finishUpload(id: number): Promise<{ sessionId: number }> {
    return request(`/api/uploads/${id}/finish`, { method: 'POST', body: '{}', timeoutMs: null });
}

export function abortUpload(id: number): Promise<void> {
    return request(`/api/uploads/${id}`, { method: 'DELETE', timeoutMs: null });
}

// --- admin -----------------------------------------------------------------------

// the analysis job queue, for the worker debug page
export function getJobs(): Promise<JobsOverview> {
    return request('/api/admin/jobs');
}

// One session's analysis state, for the player (admins).
export function getSessionWorker(sessionId: number): Promise<SessionWorkerDetail> {
    return request(`/api/admin/sessions/${sessionId}/worker`, { timeoutMs: SAVE_TIMEOUT_MS });
}

// The worker's controls (admins). Each answers with what was done; read the
// overview again afterwards rather than working the new state out.
export function queueSessionJob(sessionId: number, body: SessionJobRequest): Promise<SessionJobResponse> {
    return request(`/api/admin/sessions/${sessionId}/jobs`, { method: 'POST', body: JSON.stringify(body) });
}

export function bulkJobs(body: BulkRequest): Promise<BulkResponse> {
    return request('/api/admin/jobs/bulk', { method: 'POST', body: JSON.stringify(body) });
}

export function actOnJob(jobId: number, action: JobAction): Promise<JobActionResponse> {
    return action === 'cancel'
        ? request(`/api/admin/jobs/${jobId}`, { method: 'DELETE' })
        : request(`/api/admin/jobs/${jobId}/${action}`, { method: 'POST', body: '{}' });
}

// URL of a file in the session folder (audio, peaks), for fetching it whole.
export function fileUrl(sessionId: number, name: string): string {
    return `/api/sessions/${sessionId}/files/${encodeURIComponent(name)}`;
}

// The same file as an <audio src>. ?stream=1 asks the backend to answer the
// element's range requests a slice at a time (backend/src/files.ts,
// DEFAULT_STREAM_RANGE_BYTES) instead of with the rest of the file: the element
// stops reading once it has buffered enough, and over h2 what it leaves unread
// of ten or more whole-file responses used up the connection's flow-control
// window, so that no other answer's body could get through while they played.
export function streamUrl(sessionId: number, name: string): string {
    return `${fileUrl(sessionId, name)}?stream=1`;
}
