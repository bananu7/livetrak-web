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
    // when an admin marked the session golden (checked by hand from end to end:
    // every song labelled, bounds right, no false regions); null if it isn't
    goldenAt: string | null,
    // all track rows, hidden ones included
    trackCount: number,
    // regions rejected as "not a song" aren't counted (or listed anywhere else)
    regionCount: number,
    noteCount: number,
    // distinct titles of the songs identified in the session's regions, A-Z
    songTitles: string[],
    // the longest track in seconds, from the analysis worker's peaks; null
    // until the worker has processed the session
    durationSeconds: number | null,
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
    // waveform peaks computed by the analysis worker are available from
    // /api/sessions/:id/tracks/:trackId/peaks/overview (and /full)
    hasPeaks: boolean,
    // named as a drum track ("Kick", "OH L", ...). The worker finds songs on the
    // drums, so a session is analysed only once one of its tracks is.
    drums: boolean,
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
    // beats per minute: 60 / the usual interval between the beats the analysis
    // worker tracked inside the region's bounds (the mean of those near the
    // median one); null if it found too few there (or hasn't analysed the session)
    bpm: number | null,
    // for a region labelled with a song: whether it is a full take of it; null
    // without a song
    takeType: TakeType | null,
    // the worker's stored song suggestion, for a region without a confirmed
    // song; null for a region that has one, and until the worker has looked
    // at the region (its identify-session job)
    suggestion: RegionSuggestion | null,
};

// What the analysis worker makes of a region that has no confirmed song. It is
// computed in the background and stored, so reading it costs nothing; it is
// only ever a suggestion: nothing labels a region but a person (PATCH
// /api/regions/:id, or the two POSTs below).
//
// - `known`: it sounds like the takes of `songId` (confidence >= minConfidence).
//   That means harmonically close, not "a take of it": the band talking a part
//   through, or one guitar trying the riff, scores like the song. `evidence`
//   is there to say so ("sounds like X, no drums for most of it").
// - `repeats-unnamed`: no known song, but it sounds like other unnamed regions:
//   `groupId`, and the other takes of the group in `groupTakes`.
// - `none`: neither.
export type SuggestionState = 'known' | 'repeats-unnamed' | 'none';

export type RegionSuggestion = {
    state: SuggestionState,
    // The best guess, also when it is below the threshold (state is then not
    // `known`); null with nothing to compare with (no tagged takes yet, or the
    // region is too short or silent).
    songId: number | null,
    songTitle: string | null,
    // 0..1, as measured: the median, over the region's windows, of the best
    // cosine to a window of a take of that song. In practice 0.93..1.
    confidence: number | null,
    // the threshold `known` was judged with
    minConfidence: number,
    // the next best songs, best first (at most two); score = their share of the votes
    runnersUp: { songId: number, songTitle: string, score: number }[],
    evidence: SuggestionEvidence,
    // set when state is `repeats-unnamed`. Numbers are stable while a group
    // keeps most of its takes, and never reused.
    groupId: number | null,
    // the other regions of the group, newest session first
    groupTakes: GroupTake[],
    // the region's bounds were changed since this was computed; a new one is on its way
    stale: boolean,
    // which rule made the guess, e.g. chroma-knn, and its version
    identifier: string,
    identifierVersion: number,
    computedAt: string,
};

// What else the worker knows about the region, to tell a take from something
// that only sounds like the song. Any of the numbers can be null (not known).
export type SuggestionEvidence = {
    // how many 10 s windows of the region the guess is made from; 0 = none
    windows: number,
    // the share of the windows' votes the guessed song got, 0..1
    voteShare: number | null,
    // the share of the region's windows whose own best song is the guessed one
    windowShare: number | null,
    // the share of the region during which the drums play (from the session's
    // beat map); null if the session has none
    drumsShare: number | null,
    // how many of the pitched tracks (guitars, bass, vocals: every track but the
    // drums and the aux input) are active in the region, of how many
    pitchedActive: number | null,
    pitchedTotal: number | null,
    // each of those tracks: its level in the region (median RMS, dB re full
    // scale), its loud level over the session (90th percentile), and whether the
    // first is within 12 dB of the second
    tracks: { file: string, name: string | null, levelDb: number | null, loudDb: number | null, active: boolean }[],
};

export type GroupTake = {
    regionId: number,
    sessionId: number,
    sessionFolder: string,
    sessionTitle: string | null,
    recordedAt: string | null,
    startSeconds: number,
    endSeconds: number,
};

// GET /api/region-groups: every group of unnamed regions that sound like the
// same song (two takes or more), largest first.
export type RegionGroup = { groupId: number, takes: GroupTake[] };

// GET /api/suggestions?limit=&offset=: the regions, in all sessions, whose
// suggestion is `known`, most confident first (then newest session), for the
// review page. `limit` is 1..200 (default 50); `total` counts them all.
export type SuggestedRegion = {
    regionId: number,
    sessionId: number,
    sessionFolder: string,
    sessionTitle: string | null,
    recordedAt: string | null,
    startSeconds: number,
    endSeconds: number,
    // as in RegionSuggestion; never null here, the state being `known`
    songId: number,
    songTitle: string,
    confidence: number,
    minConfidence: number,
    evidence: SuggestionEvidence,
    stale: boolean,
    computedAt: string,
};
export type SuggestedRegions = { total: number, suggestions: SuggestedRegion[] };

// POST /api/regions/:id/suggestion/accept (editor): "looks right". Labels the
// region with the suggested song, confirmed by the caller. `songId` is the
// suggestion the caller saw: 409 if the stored one is another song by now.
// Answers the region as PATCH /api/regions/:id does.
export type AcceptSuggestionInput = { songId: number };

// POST /api/region-groups/:id/name (editor): names a group. Give `songId` (an
// existing song) or `title` (a new one; 409 if a song has that title), and
// optionally `regionIds` to label only some of the group's takes (default:
// all). Each is labelled with the song and confirmed by the caller.
export type NameGroupInput = { songId?: number, title?: string, regionIds?: number[] };
export type NameGroupResult = { song: Song, regionIds: number[] };

// How much of its song a take is, judged by length alone (no audio analysis):
// - full: at least half the song's typical take length;
// - partial: shorter than that, but 30 s or more;
// - false-start: shorter than that and under 30 s.
// The typical length is the median of the song's confirmed takes, leaving out
// the short ones (backend/src/analysis/takeType.ts has the exact rule). It is
// worked out on every read, so it follows edits at once.
export type TakeType = 'full' | 'partial' | 'false-start';

// PUT, DELETE /api/sessions/:id/golden (admin)
export type SessionGolden = { id: number, goldenAt: string | null };

// GET /api/sessions/:id/rejected-regions: regions a person judged "not a song"
// (POST /api/regions/:id/reject). They are in no other response; they stay in
// the database as negative examples, and the worker won't propose them again.
// POST /api/regions/:id/restore brings one back as an ordinary region.
export type RejectedRegion = {
    id: number,
    startSeconds: number,
    endSeconds: number,
    source: 'auto' | 'manual',
    rejectedAt: string,
    rejectedBy: string | null,
    // null when that account was deleted
    rejectedByName: string | null,
};

// GET /api/regions/:id/tempo: the beats inside the region, from the session's
// beat map (the worker tracks every beat of a session once, so this follows
// the region's bounds as they are edited). Empty when the worker hasn't
// analysed the session, or nobody plays in the region.
export type RegionTempo = {
    bpm: number | null,
    // beat times in seconds from the session start, ascending
    beats: number[],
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
    // pinned in the session timeline: during playback the latest snapshot at or
    // before the playhead applies; null = saved but not placed
    atSeconds: number | null,
    dataVersion: number,
    // MixData (below) for dataVersion 1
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
export type SessionDetail = Omit<SessionSummary, 'trackCount' | 'regionCount' | 'noteCount' | 'songTitles' | 'durationSeconds'> & {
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

// --- Mixes (format version 1) ------------------------------------------------
// Values are physical, not knob positions. Session mixes key `channels` by
// track file (TRACK09_10.m4a); templates key them by track name ("Keys").

export type MidFrequency = 100 | 140 | 200 | 250 | 315 | 500 | 800 | 1000 | 1300 | 2000 | 3000 | 5000 | 8000;

export type ChannelState = {
    volumeDb: number,          // -120..24 (the fader spans -40..+10 today)
    mute: boolean,
    solo: boolean,
    pan: number,               // -1..1
    fxSend: number,            // 0..1
    eq: {
        bypass: boolean,
        lowCut: boolean,
        highDb: number,        // -24..24
        midDb: number,
        midFrequency: MidFrequency,
        lowDb: number,
    },
};

export type BusState = { volumeDb: number, mute: boolean };

// Optional: older mixes lack it and play with the defaults (2 s, 10 ms).
export type ReverbState = {
    decayS: number,            // 0.1..10
    preDelayMs: number,        // 0..500
};

export type FxReturnState = BusState & { reverb?: ReverbState };

export type MixData = {
    channels: Record<string, ChannelState>,
    master: BusState,
    fxReturn: FxReturnState,
};

// GET /api/mix-templates -> MixTemplate[]
export type MixTemplate = {
    id: number,
    name: string,
    authorId: string | null,
    authorName: string | null,
    data: MixData,
    createdAt: string,
    updatedAt: string,
};

// --- Mixes of other sessions -------------------------------------------------
// A mix saved in another session can be loaded into this session's mixer:
// channels go by track name (trimmed, case ignored), whatever the tracks'
// order and files. Reading only; nothing is saved.

// what didn't carry over, as track names
export type MixSourceUnmatched = {
    // channels of the mix with no track of that name in this session
    mixOnly: string[],
    // visible tracks of this session the mix has nothing for
    sessionOnly: string[],
};

// GET /api/sessions/:id/mix-sources -> MixSource[]: the mixes of other
// sessions with at least one channel for a track of this one. Mixes with every
// channel matched first, then by the source session's date and the mix's last
// change, newest first.
export type MixSource = {
    id: number,
    name: string,
    session: { id: number, folder: string, title: string | null, recordedAt: string | null },
    // for a song's mix
    songTitle: string | null,
    authorName: string | null,
    updatedAt: string,
    // channels of the mix with a track of the same name here, out of all its channels
    matched: number,
    total: number,
    unmatched: MixSourceUnmatched,
};

// GET /api/sessions/:id/mix-sources/:mixId: that mix with its channels keyed
// by this session's track files; the ones without a track here are left out.
export type MixSourceData = {
    data: MixData,
    unmatched: MixSourceUnmatched,
};

// --- Edit API request bodies (editor role) -------------------------------------

// PATCH /api/sessions/:id
export type SessionPatch = { title: string | null };

// PUT /api/sessions/:id/tracks: every track of the session exactly once, in
// mixer order; hidden ones are kept (by id) but get no position.
export type TrackListPut = { tracks: { id: number, name: string, hidden: boolean }[] };

// GET /api/songs -> Song[]
export type Song = {
    id: number,
    title: string,
    notes: string | null,
    // every region labelled with the song: fullTakes + partialTakes + falseStarts
    regionCount: number,
    // by take type (TakeType); a song's play count is its full takes
    fullTakes: number,
    partialTakes: number,
    falseStarts: number,
    // sessions with any region labelled with the song (full take or not)
    sessionCount: number,
    // the recorded date of the latest of those sessions; null if it was never
    // played, or only in sessions without a date
    lastPlayedAt: string | null,
    // when the song was added to the list
    createdAt: string,
} & SongMetadata;
// The original recording of a song. An editor fills it in, usually by picking
// a MusicBrainz match (GET /api/metadata/search); nothing is set automatically.
export type SongMetadata = {
    artist: string | null,
    release: string | null,
    year: number | null,
    // MusicBrainz ids of the recording and the release picked for it
    mbRecordingId: string | null,
    mbReleaseId: string | null,
    // the cached cover image (GET /api/songs/:id/cover, with a version in the
    // query so it can be cached for good); null if the song has none
    coverUrl: string | null,
    // https://open.spotify.com/track/<id> (or /album/<id>), https://www.youtube.com/watch?v=<id>
    spotifyUrl: string | null,
    youtubeUrl: string | null,
    // its tempo, typed in by an editor (20..400, 2 decimals); nothing looks it up
    originalBpm: number | null,
};
// GET /api/songs/:id: a song with every take of it and the notes left on them.
// A take is a region labelled with the song.
export type SongTake = {
    regionId: number,
    sessionId: number,
    sessionFolder: string,
    sessionTitle: string | null,
    // the session's recorded date; null if its folder name didn't parse
    recordedAt: string | null,
    startSeconds: number,
    endSeconds: number,
    bpm: number | null,
    source: 'auto' | 'manual',
    // someone confirmed the region (a worker guess nobody checked is false)
    confirmed: boolean,
    takeType: TakeType,
    // `bpm` as a percentage of the song's tempo reference (SongStats.tempoReference),
    // 1 decimal: 104 = 4% faster. Null without a bpm or a reference.
    tempoPercent: number | null,
    // The beat tracker sometimes locks onto half or double the tempo. A take
    // more than 1.5 times the reference is compared at half its bpm
    // ('halved'), one under two thirds of it at double ('doubled'); `bpm`
    // itself is left as measured.
    tempoFolded: 'halved' | 'doubled' | null,
    // how steadily it was played; null in a session without a beat map, and
    // for a take too short to tell (under about 50 beats)
    tightness: TakeTightness | null,
};
// How tight a take is, from the session beat map's beats inside it. The tempo
// is measured over stretches of 8 beats (single beat intervals are too coarse:
// beat times come in 12 or 23 ms steps); see backend/src/analysis/tightness.ts.
export type TakeTightness = {
    // Beat variation: the typical (median) change in tempo from one 8-beat
    // stretch to the next, in percent of the take's tempo. Lower is steadier.
    beatVariation: number,
    // Drift: the tempo of the last third of the take against the first third,
    // in percent. +3 = ended 3% faster than it started.
    drift: number,
    // the tempo of the first and of the last third, BPM
    startBpm: number,
    endBpm: number,
};
// What the takes' tempo is compared to: the original recording's BPM if the
// song has one ('original'), else the median BPM of its confirmed full takes
// ('confirmed-median', over `takes` of them).
export type TempoReference =
    | { source: 'original', bpm: number }
    | { source: 'confirmed-median', bpm: number, takes: number };
// One session the song was touched in: any region labelled with it counts.
export type SongSession = {
    sessionId: number,
    sessionFolder: string,
    sessionTitle: string | null,
    recordedAt: string | null,
    fullTakes: number,
    partialTakes: number,
    falseStarts: number,
};
export type SongStats = {
    // recorded dates of the earliest and the latest session it was touched in;
    // null if it has no takes in a session with a date
    firstPlayed: string | null,
    lastPlayed: string | null,
    // sessions with any region labelled with the song, dated or not
    sessionCount: number,
    fullTakes: number,
    partialTakes: number,
    falseStarts: number,
    // those sessions, oldest first, the ones without a date last
    sessions: SongSession[],
    // null when there is neither an original BPM nor a confirmed full take with a tempo
    tempoReference: TempoReference | null,
};
// A note in one of the song's takes: attached to the take's region, or
// unattached with `atSeconds` inside the take (start <= at < end).
export type SongNote = {
    id: number,
    sessionId: number,
    sessionFolder: string,
    sessionTitle: string | null,
    recordedAt: string | null,
    // the take (region) the note belongs to
    regionId: number,
    atSeconds: number | null,
    authorId: string | null,
    authorName: string | null,
    body: string,
    createdAt: string,
    updatedAt: string,
};
export type SongDetail = SongMetadata & {
    id: number,
    title: string,
    notes: string | null,
    // the song's typical take length, which takes are measured against
    // (TakeType); null while it has no takes
    typicalSeconds: number | null,
    // every take, full or not; newest session first (undated last), then by start
    takes: SongTake[],
    // worked out from the takes on every read; nothing of it is stored
    stats: SongStats,
    // in take order, then by time in the take, then oldest first
    sessionNotes: SongNote[],
};
// GET /api/songs/:id/attachments -> SongAttachment[], oldest first.
// Sheet music, tabs and charts attached to a song.
export type SongAttachmentKind = 'pdf' | 'image' | 'guitar-pro' | 'musicxml' | 'midi' | 'text';
export type SongAttachment = {
    id: number,
    songId: number,
    // the name it downloads as
    filename: string,
    // set by the server from the file's type, never by the uploader
    mimeType: string,
    kind: SongAttachmentKind,
    size: number,
    // e.g. "Guitar tab"
    label: string | null,
    // e.g. "Bass"
    instrument: string | null,
    uploadedBy: string | null,
    // null when the uploader's account was deleted
    uploaderName: string | null,
    createdAt: string,
    // GET this to download it (Content-Disposition: attachment)
    downloadUrl: string,
    // PDFs and images only: GET this to show it in an <iframe> / <img>; null for the rest
    inlineUrl: string | null,
};
// PATCH /api/song-attachments/:id (uploader or admin). A new filename must
// keep the file's extension.
export type SongAttachmentPatch = { filename?: string, label?: string | null, instrument?: string | null };

// POST /api/songs, PATCH /api/songs/:id (partial)
// The metadata fields: null clears one; links are checked and normalised
// (400 unless they are a Spotify track/album or a YouTube video link).
export type SongInput = { title: string, notes?: string | null } & Partial<Omit<SongMetadata, 'coverUrl'>>;

// GET /api/metadata/search?title=…&artist=… (editor) -> { candidates }: recordings
// on MusicBrainz for the editor to pick from, best match first. Saving a pick
// is a PATCH /api/songs/:id with these values.
export type MetadataCandidate = {
    recordingId: string,
    title: string,
    artist: string,
    // the release shown for it: an official one if there is any, the earliest first
    releaseId: string | null,
    release: string | null,
    // of the recording's first release
    year: number | null,
    // MusicBrainz's match score, 0..100
    score: number,
};
export type MetadataSearch = { candidates: MetadataCandidate[] };
// POST /api/songs/:id/cover (editor) -> the song with its new cover, and where it came from
export type CoverSource = 'coverartarchive' | 'deezer' | 'itunes';
export type SongWithCoverSource = Song & { coverSource: CoverSource };

// POST /api/sessions/:id/regions; PATCH /api/regions/:id (partial, plus `confirm`)
export type RegionInput = { startSeconds: number, endSeconds: number, songId?: number | null };
export type RegionPatch = Partial<RegionInput> & { confirm?: boolean };

// POST /api/sessions/:id/notes; PATCH /api/notes/:id (partial)
export type NoteInput = { body: string, atSeconds?: number | null, regionId?: number | null };

// POST /api/sessions/:id/mixes; PATCH /api/mixes/:id (partial; templates take name and data only)
export type MixInput = {
    name: string,
    data: MixData,
    atSeconds?: number | null,
    songId?: number | null,
    regionId?: number | null,
};

// POST /api/mixes/:id/template -> MixTemplate (+ unmatched)
export type SaveAsTemplate = { name: string };
// POST /api/sessions/:id/mixes/from-template -> SessionMix (+ unmatched)
export type ApplyTemplate = { templateId: number, name?: string, atSeconds?: number | null };
// channel keys that had no counterpart (no track with that name/file)
export type WithUnmatched<T> = T & { unmatched: string[] };

// POST /api/uploads, GET /api/uploads/:id; GET /api/uploads -> { uploads: UploadBatch[] }
// (the user's open batches). Sizes are bytes; `received` is what's on disk.
export type UploadFileProgress = { id: number, name: string, size: number, received: number, uploadUrl: string };
export type UploadBatch = {
    id: number,
    folder: string,
    status: 'open' | 'finished' | 'aborted',
    sessionId: number | null,
    createdAt: string,
    updatedAt: string,
    files: UploadFileProgress[],
};
// POST /api/uploads body
export type UploadDeclaration = { folder: string, files: { name: string, size: number }[] };

// GET /api/admin/jobs (admin): the analysis queue, for the worker debug page.
export type JobStatus = 'queued' | 'running' | 'done' | 'failed';
export type JobInfo = {
    id: number,
    type: string,
    status: JobStatus,
    payload: unknown,
    // from payload.sessionId, when the job is about a session that still exists
    sessionId: number | null,
    sessionFolder: string | null,
    priority: number,
    attempts: number,
    maxAttempts: number,
    // null: held (run_after = 'infinity'), not claimed until someone releases it
    runAfter: string | null,
    lockedBy: string | null,
    // refreshed by the worker's heartbeat while it runs the job
    lockedAt: string | null,
    lastError: string | null,
    createdAt: string,
    updatedAt: string,
    finishedAt: string | null,
};

// The two job types the controls queue.
export type SessionJobType = 'analyze-session' | 'identify-session';
// queued: the worker takes it when its turn comes; held: run_after = 'infinity',
// never taken until released; waiting: run_after is a time still to come (a
// retry after a failure, or the pause after an edit); failed: out of attempts.
export type SessionJobState = 'queued' | 'held' | 'waiting' | 'running' | 'failed';
export type SessionJob = {
    id: number,
    type: SessionJobType,
    state: SessionJobState,
    attempts: number,
    maxAttempts: number,
    // of the last failed attempt, also on a job that is queued again
    lastError: string | null,
    // the worker's heartbeat, while running
    lockedAt: string | null,
};
export type SessionWorkerState = {
    id: number,
    folder: string,
    title: string | null,
    recordedAt: string | null,
    trackCount: number,
    // tracks whose name says drums (analysis/drums.ts); 0: analysis is not queued unless asked for
    drumTracks: number,
    // the worker's analysis-run row. `current`: written by the version of the
    // analysis the worker has now (WorkerVersions.run)
    analysis: { version: number, at: string, current: boolean } | null,
    beats: { version: number, current: boolean } | null,
    // when the session's fingerprints were stored (identify-session)
    fingerprints: { at: string } | null,
    regions: {
        // takes: confirmed by a person, with a song
        confirmed: number,
        // not rejected and without a confirmed song: what suggestions are made for
        open: number,
        // open ones the worker suggests a known song for
        suggested: number,
    },
    // per type at most one: the running job, else the queued one, else the
    // last one if it failed
    jobs: SessionJob[],
};
// What the worker writes now: constants in analysis/control.ts, kept in step
// with worker/livetrak_worker/jobs.py (RUN_VERSION, BEATS_VERSION) by a test.
export type WorkerVersions = { run: number, beats: number };

// What a bulk run would do right now, by session. `queue` + `release` is how
// many sessions it starts work for.
export type BulkPlan = {
    // new jobs
    queue: number,
    // held (or waiting) jobs of those sessions, made ready instead of queueing a second one
    release: number,
    alreadyQueued: number,
    running: number,
    // analysis only: no drum track named (not queued unless withoutDrums)
    noDrums: number,
    // identification only: no region to suggest for or learn from
    noRegions: number,
    // nothing to do: outside what the run is for (analysed already, has fingerprints…)
    done: number,
};
// unanalysed: no analysis-run row; outdated: analysed by an older version of
// the analysis or of the beat map (or without one); all: every session
export type AnalyzeScope = 'unanalysed' | 'outdated' | 'all';
// missing: no fingerprints stored; all: every session with a region
export type IdentifyScope = 'missing' | 'all';

export type JobsOverview = {
    // server clock, to age lockedAt / runAfter without trusting the browser's
    now: string,
    // `held`: how many of the queued ones are held
    counts: { type: string, status: JobStatus, count: number, held: number }[],
    // run_after of the job that has been ready the longest, null if none is
    // ready: old while nothing runs means no worker is taking jobs
    oldestReadyAt: string | null,
    // every running job, the queue in claim order with held jobs last (capped), the most recently finished (capped)
    running: JobInfo[],
    queued: JobInfo[],
    finished: JobInfo[],
    versions: WorkerVersions,
    // every session, newest folder first
    sessions: SessionWorkerState[],
    plans: {
        analyze: Record<AnalyzeScope, BulkPlan>,
        // the same, with sessions that have no drum track named counted in
        analyzeWithoutDrums: Record<AnalyzeScope, BulkPlan>,
        identify: Record<IdentifyScope, BulkPlan>,
    },
};

// GET /api/admin/sessions/:id/worker: one session's row of the overview, for the player.
export type SessionWorkerDetail = { now: string, versions: WorkerVersions, session: SessionWorkerState };

// POST /api/admin/sessions/:id/jobs
export type SessionJobRequest = {
    type: SessionJobType,
    // analyze-session: also when the session is analysed already;
    // identify-session: also when it has fingerprints already
    force?: boolean,
    // analyze-session: also when no drum track is named
    withoutDrums?: boolean,
};
// released: the session's held or waiting job was made ready (and put first)
// instead of queueing a second one. From `already queued` on: nothing was changed.
export type SessionJobResult = 'queued' | 'released' | 'already queued' | 'running'
    | 'no drums' | 'already analysed' | 'already identified';
export type SessionJobResponse = { result: SessionJobResult, jobId: number | null };

// POST /api/admin/jobs/bulk
export type BulkRequest =
    // held jobs become ready: all, of one type, or the first `limit` in the order the worker would take them
    | { action: 'release', type?: string, limit?: number }
    // queued jobs that aren't running become held: all, or of one type
    | { action: 'hold', type?: string }
    | { action: 'analyze', scope: AnalyzeScope, withoutDrums?: boolean }
    | { action: 'identify', scope: IdentifyScope };
export type BulkResponse =
    | { action: 'release', released: number }
    | { action: 'hold', held: number }
    | ({ action: 'analyze' | 'identify' } & BulkPlan);

// POST /api/admin/jobs/:id/release | hold | retry, DELETE /api/admin/jobs/:id
export type JobAction = 'release' | 'hold' | 'retry' | 'cancel';
export type JobActionResponse = { id: number, result: 'released' | 'held' | 'queued again' | 'cancelled' };
