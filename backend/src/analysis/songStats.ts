// A song's stats, worked out from its takes on every read: when and how often
// it was played, and what its takes' tempo is compared to. Pure functions over
// the rows the song page already has; nothing is stored.
//
// What counts:
// - a take is a region labelled with the song; rejected regions hold no song
//   and never get here;
// - a session "touched" the song if it has any take of it, full or not: that
//   is what first/last played, the session count and the timeline go by;
// - takes are counted by type (analysis/takeType.ts), and the play count is
//   the full ones.

import type { SongSession, SongStats, SongTake, TempoReference } from '../api/types.js';

// a take this many times the reference (or more) is compared at half its bpm...
export const HALVE_ABOVE = 1.5;
// ...and one at this share of it (or less) at double
export const DOUBLE_BELOW = 2 / 3;

type Take = Pick<SongTake, 'sessionId' | 'sessionFolder' | 'sessionTitle' | 'recordedAt' | 'bpm' | 'confirmed' | 'takeType'>;

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// What the takes' tempo is compared to: the original recording's BPM when the
// editor has typed one in, else the median BPM of the song's confirmed full
// takes (unconfirmed ones are the worker's guesses and may be another song).
export function tempoReference(originalBpm: number | null, takes: Take[]): TempoReference | null {
    if (originalBpm !== null && originalBpm > 0)
        return { source: 'original', bpm: originalBpm };
    const bpms = takes
        .filter(t => t.confirmed && t.takeType === 'full' && t.bpm !== null && t.bpm > 0)
        .map(t => t.bpm as number);
    if (bpms.length === 0)
        return null;
    return { source: 'confirmed-median', bpm: Math.round(median(bpms) * 100) / 100, takes: bpms.length };
}

// A take's tempo as a percentage of the reference (1 decimal). A take tracked
// at double or half time is folded back first, and says so.
export function tempoPercent(bpm: number | null, reference: TempoReference | null): Pick<SongTake, 'tempoPercent' | 'tempoFolded'> {
    if (bpm === null || !(bpm > 0) || reference === null)
        return { tempoPercent: null, tempoFolded: null };
    const ratio = bpm / reference.bpm;
    const tempoFolded = ratio >= HALVE_ABOVE ? 'halved' : ratio <= DOUBLE_BELOW ? 'doubled' : null;
    const folded = tempoFolded === 'halved' ? ratio / 2 : tempoFolded === 'doubled' ? ratio * 2 : ratio;
    return { tempoPercent: Math.round(folded * 1000) / 10, tempoFolded };
}

export function songStats(takes: Take[], reference: TempoReference | null): SongStats {
    const bySession = new Map<number, SongSession>();
    for (const t of takes) {
        let s = bySession.get(t.sessionId);
        if (!s) {
            s = {
                sessionId: t.sessionId, sessionFolder: t.sessionFolder, sessionTitle: t.sessionTitle, recordedAt: t.recordedAt,
                fullTakes: 0, partialTakes: 0, falseStarts: 0,
            };
            bySession.set(t.sessionId, s);
        }
        if (t.takeType === 'full') s.fullTakes++;
        else if (t.takeType === 'partial') s.partialTakes++;
        else s.falseStarts++;
    }
    const sessions = [...bySession.values()].sort((a, b) =>
        a.recordedAt === null || b.recordedAt === null
            ? (a.recordedAt === null ? 1 : 0) - (b.recordedAt === null ? 1 : 0) || a.sessionFolder.localeCompare(b.sessionFolder)
            : a.recordedAt.localeCompare(b.recordedAt) || a.sessionFolder.localeCompare(b.sessionFolder));
    const dated = sessions.filter(s => s.recordedAt !== null);
    const sum = (key: 'fullTakes' | 'partialTakes' | 'falseStarts') => sessions.reduce((n, s) => n + s[key], 0);
    return {
        firstPlayed: dated[0]?.recordedAt ?? null,
        lastPlayed: dated[dated.length - 1]?.recordedAt ?? null,
        sessionCount: sessions.length,
        fullTakes: sum('fullTakes'),
        partialTakes: sum('partialTakes'),
        falseStarts: sum('falseStarts'),
        sessions,
        tempoReference: reference,
    };
}
