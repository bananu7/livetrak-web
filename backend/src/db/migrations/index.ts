import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_initial.js';
import * as m0002 from './0002_uploads.js';
import * as m0003 from './0003_mix_snapshots.js';
import * as m0004 from './0004_usernames.js';
import * as m0005 from './0005_golden_rejected.js';
import * as m0006 from './0006_song_metadata.js';
import * as m0007 from './0007_song_attachments.js';
import * as m0008 from './0008_song_original_bpm.js';
import * as m0009 from './0009_song_suggestions.js';

// Listed explicitly (not read from the directory) so the compiled output needs
// no file-system lookups. Names sort in apply order; never rename or edit a
// migration once it has run in the cluster — add a new one.
export const migrations: Record<string, Migration> = {
    '0001_initial': m0001,
    '0002_uploads': m0002,
    '0003_mix_snapshots': m0003,
    '0004_usernames': m0004,
    '0005_golden_rejected': m0005,
    '0006_song_metadata': m0006,
    '0007_song_attachments': m0007,
    '0008_song_original_bpm': m0008,
    '0009_song_suggestions': m0009,
};
