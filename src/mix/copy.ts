// Copying a mix saved in another session into the mixer. The backend matches
// its channels to this session's tracks by name and re-keys them by this
// session's track files; here it goes onto the mixer and into words.

import type { MixData, MixSource, MixSourceData, SessionTrack } from '../../backend/src/api/types';
import { recordedDate } from '../sessions/sessionList';
import { reverbOf } from './mix';

// The mixer after copying `copied` onto it. Channels the copied mix has take
// its settings, except solo: a copied solo would silence every other track
// without anyone having pressed it, so the solo buttons stay as they are.
// Channels it doesn't have stay as they are. Master and FX return (with the
// reverb; the default one if the mix was saved before the reverb controls)
// are the copied mix's.
export function mergeCopiedMix(current: MixData, copied: MixData): MixData {
    return {
        channels: Object.fromEntries(Object.entries(current.channels).map(([file, state]) => {
            const from = copied.channels[file];
            return [file, from ? { ...from, solo: state.solo } : state];
        })),
        master: copied.master,
        fxReturn: { ...copied.fxReturn, reverb: reverbOf(copied.fxReturn) },
    };
}

// What a copy did, as track names.
export type CopiedMix = {
    // channels that took the copied mix's settings
    applied: number,
    // channels of the mix that went nowhere: no track of that name here, or only a hidden one
    mixOnly: string[],
    // tracks here the mix had nothing for; they stay as they were
    sessionOnly: string[],
};

export function copiedMix(got: MixSourceData, tracks: SessionTrack[]): CopiedMix {
    const shown = new Map(tracks.filter(t => !t.hidden).map(t => [t.file, t]));
    const keys = Object.keys(got.data.channels);
    const hidden = keys.filter(k => !shown.has(k)).map(k => `${tracks.find(t => t.file === k)?.name ?? k} (hidden here)`);
    return {
        applied: keys.length - hidden.length,
        mixOnly: [...got.unmatched.mixOnly, ...hidden],
        sessionOnly: got.unmatched.sessionOnly,
    };
}

// "2026-12-06", or the session's title or folder
export function sourceSessionLabel(s: MixSource['session']): string {
    return s.title ?? recordedDate(s) ?? s.folder;
}

// "Paranoid", "verse 2 · Paranoid" (a mix named differently from its song)
export function sourceMixLabel(s: Pick<MixSource, 'name' | 'songTitle'>): string {
    return s.songTitle !== null && s.songTitle !== s.name ? `${s.name} · ${s.songTitle}` : s.name;
}

// "10 of 10 tracks"
export function matchedLabel(s: Pick<MixSource, 'matched' | 'total'>): string {
    return `${s.matched} of ${s.total} ${s.total === 1 ? 'track' : 'tracks'}`;
}

// The hover text of a source: what wouldn't carry over, both ways.
export function unmatchedHint(u: MixSource['unmatched']): string | undefined {
    const lines = [
        u.mixOnly.length > 0 ? `Not in this session: ${u.mixOnly.join(', ')}` : null,
        u.sessionOnly.length > 0 ? `Not in that mix (stay as they are): ${u.sessionOnly.join(', ')}` : null,
    ].filter(l => l !== null);
    return lines.length > 0 ? lines.join('\n') : undefined;
}

// The line shown after a copy.
export function copiedMixLines(source: MixSource, done: CopiedMix): { head: string, details: string[] } {
    return {
        head: `Copied "${sourceMixLabel(source)}" from ${sourceSessionLabel(source.session)} onto ${done.applied} ${done.applied === 1 ? 'track' : 'tracks'}, master and FX. Not saved.`,
        details: [
            done.mixOnly.length > 0 ? `Not in this session: ${done.mixOnly.join(', ')}.` : null,
            done.sessionOnly.length > 0 ? `Left as ${done.sessionOnly.length === 1 ? 'it was' : 'they were'}: ${done.sessionOnly.join(', ')}.` : null,
        ].filter(l => l !== null),
    };
}

// The picker's filter: every word somewhere in the session, mix or song name.
export function sourceMatchesFilter(s: MixSource, filter: string): boolean {
    const text = [s.session.title, recordedDate(s.session), s.session.folder, s.name, s.songTitle, s.authorName]
        .filter(x => x !== null).join(' ').toLowerCase();
    return filter.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
}
