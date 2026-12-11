// Kysely types for the tables created in migrations/. Columns are camelCase
// here; the CamelCasePlugin maps them to the snake_case names in the database.
// Keep in step with the migrations: src/db/schema.test.ts checks every table
// and column listed here exists.

import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

// Set by the database on insert; never written by the app afterwards.
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
// Defaults on insert; the app sets it on every update.
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
type Timestamp = ColumnType<Date, Date | string, Date | string>;

export type Role = 'admin' | 'editor' | 'listener';
export const ROLES: readonly Role[] = ['admin', 'editor', 'listener'];

// --- auth (Better Auth owns writes to these) ---

export interface UsersTable {
    id: string;
    name: string;
    email: string;
    // lowercase, set for every account made by the users script
    username: string | null;
    emailVerified: Generated<boolean>;
    image: string | null;
    role: Generated<Role>;
    banned: Generated<boolean | null>;
    banReason: string | null;
    banExpires: Timestamp | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface AuthSessionsTable {
    id: string;
    userId: string;
    token: string;
    expiresAt: Timestamp;
    ipAddress: string | null;
    userAgent: string | null;
    impersonatedBy: string | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface AuthAccountsTable {
    id: string;
    userId: string;
    accountId: string;
    providerId: string;
    accessToken: string | null;
    refreshToken: string | null;
    idToken: string | null;
    accessTokenExpiresAt: Timestamp | null;
    refreshTokenExpiresAt: Timestamp | null;
    scope: string | null;
    password: string | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface AuthVerificationsTable {
    id: string;
    identifier: string;
    value: string;
    expiresAt: Timestamp;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

// --- rehearsal data ---

export interface SessionsTable {
    id: Generated<number>;
    folder: string;
    recordedAt: Timestamp | null;
    title: string | null;
    // an admin checked the whole session by hand: ground truth for the analysis
    goldenAt: Timestamp | null;
    goldenBy: string | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface TracksTable {
    id: Generated<number>;
    sessionId: number;
    file: string;
    channel: number | null;
    channelCount: Generated<1 | 2>;
    name: string;
    position: number | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface MarkersTable {
    id: Generated<number>;
    sessionId: number;
    markerIndex: number;
    positionSeconds: number;
    label: string | null;
}

export interface SongsTable {
    id: Generated<number>;
    title: string;
    notes: string | null;
    // the original recording, picked by an editor (migration 0006)
    artist: string | null;
    release: string | null;
    year: number | null;
    mbRecordingId: string | null;
    mbReleaseId: string | null;
    // cached cover: file name inside the covers directory, and its MIME type
    coverFile: string | null;
    coverMime: string | null;
    spotifyUrl: string | null;
    youtubeUrl: string | null;
    // tempo of the original recording, typed in by an editor (migration 0008)
    originalBpm: number | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface SongAttachmentsTable {
    id: Generated<number>;
    songId: number;
    filename: string;
    // file name inside SONG_FILES_DIR; random, set once
    storedName: ColumnType<string, string, never>;
    // from the server's whitelist (src/songFiles.ts)
    mimeType: ColumnType<string, string, never>;
    // bigint: pg returns it as a string, read it through Number()
    size: ColumnType<string | number, number, never>;
    label: string | null;
    instrument: string | null;
    uploadedBy: string | null;
    createdAt: CreatedAt;
}

export type RegionSource = 'auto' | 'manual';

export interface RegionsTable {
    id: Generated<number>;
    sessionId: number;
    startSeconds: number;
    endSeconds: number;
    songId: number | null;
    source: RegionSource;
    confidence: number | null;
    confirmedBy: string | null;
    confirmedAt: Timestamp | null;
    // judged "not a song" by a person: hidden from the player, kept as a negative example
    rejectedBy: string | null;
    rejectedAt: Timestamp | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface NotesTable {
    id: Generated<number>;
    sessionId: number;
    regionId: number | null;
    atSeconds: number | null;
    authorId: string | null;
    body: string;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface MixesTable {
    id: Generated<number>;
    // null for templates (channels keyed by track name, reusable in any session)
    sessionId: number | null;
    name: string;
    authorId: string | null;
    songId: number | null;
    regionId: number | null;
    // pinned in the session timeline: applies from here until the next snapshot
    atSeconds: number | null;
    // shape depends on dataVersion (src/mix/format.ts); validated by the API layer
    data: ColumnType<unknown, string, string>;
    dataVersion: Generated<number>;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
}

export interface AnalysisTable {
    id: Generated<number>;
    sessionId: number;
    trackId: number | null;
    regionId: number | null;
    kind: string;
    version: Generated<number>;
    data: ColumnType<unknown, string | null, string | null>;
    blob: Uint8Array | null;
    createdAt: CreatedAt;
}

// A session's audio fingerprints: one vector per window of the whole session
// (window i starts at i * params.hopSeconds), packed. Written by the worker's
// identify-session job (migration 0009).
export interface SessionFingerprintsTable {
    sessionId: number;
    kind: string;
    version: number;
    params: ColumnType<unknown, string, string>;
    source: ColumnType<unknown, string, string>;
    dimensions: number;
    windowCount: number;
    // float32 little endian, windowCount x dimensions
    vectors: Uint8Array;
    // float32 little endian, one per window
    levelDb: Uint8Array;
    // one byte per window: 1 = fingerprinted, 0 = skipped as silent
    valid: Uint8Array;
    // float32 little endian, windowCount per file of `source`
    trackLevelDb: Uint8Array;
    seconds: number | null;
    computedAt: ColumnType<Date, Date | string | undefined, Date | string>;
}

// The worker's song guess for a region without a confirmed song (migration
// 0009). Known = songId set and confidence >= minConfidence.
export interface RegionSuggestionsTable {
    regionId: number;
    songId: number | null;
    confidence: number | null;
    minConfidence: number;
    // [{ songId, score }], best first
    candidates: ColumnType<unknown, string | undefined, string>;
    windowCount: number;
    // see SuggestionEvidence in api/types.ts
    evidence: ColumnType<unknown, string | undefined, string>;
    startSeconds: number;
    endSeconds: number;
    groupId: number | null;
    groupedAt: Timestamp | null;
    identifier: string;
    identifierVersion: number;
    thresholdsVersion: number;
    trainingAsOf: Timestamp;
    computedAt: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface JobsTable {
    id: Generated<number>;
    type: string;
    payload: ColumnType<unknown, string | undefined, string>;
    status: Generated<JobStatus>;
    priority: Generated<number>;
    attempts: Generated<number>;
    maxAttempts: Generated<number>;
    runAfter: ColumnType<Date, Date | string | undefined, Date | string>;
    dedupeKey: string | null;
    lockedBy: string | null;
    lockedAt: Timestamp | null;
    lastError: string | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
    finishedAt: Timestamp | null;
}

export type UploadStatus = 'open' | 'finished' | 'aborted';

export interface UploadsTable {
    id: Generated<number>;
    folder: string;
    createdBy: string;
    status: Generated<UploadStatus>;
    sessionId: number | null;
    createdAt: CreatedAt;
    updatedAt: UpdatedAt;
    finishedAt: Timestamp | null;
}

// bigint columns: pg returns int8 as a string, so read them through Number()
type Bytes = ColumnType<string | number, number | undefined, number>;

export interface UploadFilesTable {
    id: Generated<number>;
    uploadId: number;
    name: string;
    size: Bytes;
    received: Bytes;
    updatedAt: UpdatedAt;
}

export interface Database {
    users: UsersTable;
    authSessions: AuthSessionsTable;
    authAccounts: AuthAccountsTable;
    authVerifications: AuthVerificationsTable;
    sessions: SessionsTable;
    tracks: TracksTable;
    markers: MarkersTable;
    songs: SongsTable;
    songAttachments: SongAttachmentsTable;
    regions: RegionsTable;
    notes: NotesTable;
    mixes: MixesTable;
    analysis: AnalysisTable;
    sessionFingerprints: SessionFingerprintsTable;
    regionSuggestions: RegionSuggestionsTable;
    jobs: JobsTable;
    uploads: UploadsTable;
    uploadFiles: UploadFilesTable;
}

export type Session = Selectable<SessionsTable>;
export type NewSession = Insertable<SessionsTable>;
export type Track = Selectable<TracksTable>;
export type NewTrack = Insertable<TracksTable>;
export type TrackUpdate = Updateable<TracksTable>;
export type Marker = Selectable<MarkersTable>;
export type Song = Selectable<SongsTable>;
export type Region = Selectable<RegionsTable>;
export type Note = Selectable<NotesTable>;
export type Mix = Selectable<MixesTable>;
export type Job = Selectable<JobsTable>;
export type Upload = Selectable<UploadsTable>;
export type UploadFile = Selectable<UploadFilesTable>;
