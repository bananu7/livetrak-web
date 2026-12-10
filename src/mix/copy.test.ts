import { describe, expect, it } from 'vitest';
import type { ChannelState, MixData, MixSource, SessionTrack } from '../../backend/src/api/types';
import { copiedMix, copiedMixLines, matchedLabel, mergeCopiedMix, sourceMatchesFilter, sourceMixLabel, sourceSessionLabel, unmatchedHint } from './copy';
import { DEFAULT_CHANNEL, DEFAULT_REVERB, sameMix } from './mix';

const ch = (over: Partial<ChannelState> = {}): ChannelState => ({ ...DEFAULT_CHANNEL, ...over });

const current: MixData = {
    channels: {
        'A.m4a': ch({ volumeDb: -3, solo: true }),
        'B.m4a': ch({ pan: 0.5, mute: true }),
        'C.m4a': ch({ fxSend: 0.2, eq: { ...DEFAULT_CHANNEL.eq, lowCut: true } }),
    },
    master: { volumeDb: -1, mute: false },
    fxReturn: { volumeDb: -6, mute: false, reverb: { decayS: 4, preDelayMs: 30 } },
};

const copied: MixData = {
    channels: {
        'A.m4a': ch({ volumeDb: 4, pan: -1, eq: { ...DEFAULT_CHANNEL.eq, midDb: 6, midFrequency: 2000 } }),
        'B.m4a': ch({ volumeDb: -12, solo: true }),
        'HIDDEN.m4a': ch({ volumeDb: 9 }),
    },
    master: { volumeDb: -8, mute: true },
    fxReturn: { volumeDb: -20, mute: true, reverb: { decayS: 1.5, preDelayMs: 0 } },
};

const track = (file: string, name: string, hidden = false): SessionTrack => ({
    id: 1, file, channel: null, channelCount: 1, name, position: hidden ? null : 0, hidden, hasPeaks: false, drums: false,
});

const source = (over: Partial<MixSource> = {}): MixSource => ({
    id: 7, name: 'decent', session: { id: 2, folder: '261206_104345', title: null, recordedAt: '2026-12-06T10:43:45' },
    songTitle: null, authorName: 'Ann', updatedAt: '2026-12-07T10:00:00Z', matched: 2, total: 2,
    unmatched: { mixOnly: [], sessionOnly: [] }, ...over,
});

describe('mergeCopiedMix', () => {
    const merged = mergeCopiedMix(current, copied);

    it('gives the matched channels the copied settings', () => {
        expect(merged.channels['A.m4a']).toEqual({ ...copied.channels['A.m4a'], solo: true });
        expect(merged.channels['B.m4a']).toMatchObject({ volumeDb: -12, pan: 0, mute: false });
    });

    it('keeps the channels the mix has nothing for, and adds none', () => {
        expect(merged.channels['C.m4a']).toBe(current.channels['C.m4a']);
        expect(Object.keys(merged.channels)).toEqual(['A.m4a', 'B.m4a', 'C.m4a']);
    });

    it('keeps every solo button as it was, and takes the mutes', () => {
        expect(Object.values(merged.channels).map(c => c.solo)).toEqual([true, false, false]);
        const muted = mergeCopiedMix(current, { ...copied, channels: { 'A.m4a': ch({ mute: true }) } });
        expect(muted.channels['A.m4a']).toMatchObject({ mute: true, solo: true });
    });

    it('takes master and FX return, reverb included', () => {
        expect(merged.master).toEqual({ volumeDb: -8, mute: true });
        expect(merged.fxReturn).toEqual({ volumeDb: -20, mute: true, reverb: { decayS: 1.5, preDelayMs: 0 } });
    });

    it('uses the default reverb for a mix saved without one, as that mix plays', () => {
        const old = mergeCopiedMix(current, { ...copied, fxReturn: { volumeDb: -2, mute: false } });
        expect(old.fxReturn).toEqual({ volumeDb: -2, mute: false, reverb: DEFAULT_REVERB });
    });

    it('changes nothing in the mixes it was given, and differs from the mixer it started from', () => {
        expect(current.channels['A.m4a'].volumeDb).toBe(-3);
        expect(copied.channels['B.m4a'].solo).toBe(true);
        expect(sameMix(merged, current)).toBe(false);
        // copying the same mix again changes nothing more
        expect(sameMix(mergeCopiedMix(merged, copied), merged)).toBe(true);
    });
});

describe('copiedMix', () => {
    it('counts the channels on the mixer and names what went nowhere', () => {
        const got = { data: copied, unmatched: { mixOnly: ['Sax'], sessionOnly: ['Bass'] } };
        const tracks = [track('A.m4a', 'Kick'), track('B.m4a', 'Vox'), track('C.m4a', 'Bass'), track('HIDDEN.m4a', 'Click', true)];
        expect(copiedMix(got, tracks)).toEqual({ applied: 2, mixOnly: ['Sax', 'Click (hidden here)'], sessionOnly: ['Bass'] });
    });
});

describe('labels', () => {
    it('names the source session by title, else date, else folder', () => {
        expect(sourceSessionLabel({ id: 1, folder: 'f', title: 'Sunday', recordedAt: '2026-12-06T10:43:45' })).toBe('Sunday');
        expect(sourceSessionLabel({ id: 1, folder: 'f', title: null, recordedAt: '2026-12-06T10:43:45' })).toBe('2026-12-06');
        expect(sourceSessionLabel({ id: 1, folder: 'f', title: null, recordedAt: null })).toBe('f');
    });

    it('names the mix, with its song when that says more', () => {
        expect(sourceMixLabel({ name: 'Paranoid', songTitle: 'Paranoid' })).toBe('Paranoid');
        expect(sourceMixLabel({ name: 'verse', songTitle: 'Paranoid' })).toBe('verse · Paranoid');
        expect(sourceMixLabel({ name: 'base', songTitle: null })).toBe('base');
    });

    it('counts the matching tracks', () => {
        expect(matchedLabel({ matched: 10, total: 10 })).toBe('10 of 10 tracks');
        expect(matchedLabel({ matched: 1, total: 1 })).toBe('1 of 1 track');
    });

    it('says what would not carry over, both ways', () => {
        expect(unmatchedHint({ mixOnly: [], sessionOnly: [] })).toBeUndefined();
        expect(unmatchedHint({ mixOnly: ['Keys', 'Sax'], sessionOnly: ['Bass'] }))
            .toBe('Not in this session: Keys, Sax\nNot in that mix (stay as they are): Bass');
    });

    it('sums up a copy', () => {
        expect(copiedMixLines(source(), { applied: 10, mixOnly: [], sessionOnly: [] })).toEqual({
            head: 'Copied "decent" from 2026-12-06 onto 10 tracks, master and FX. Not saved.',
            details: [],
        });
        expect(copiedMixLines(source({ name: 'Song 3', songTitle: 'Iron Man' }), { applied: 1, mixOnly: ['Keys', 'Sax'], sessionOnly: ['Bass'] })).toEqual({
            head: 'Copied "Song 3 · Iron Man" from 2026-12-06 onto 1 track, master and FX. Not saved.',
            details: ['Not in this session: Keys, Sax.', 'Left as it was: Bass.'],
        });
    });

    it('filters by words in the session, mix and song names', () => {
        const s = source({ name: 'Song 3', songTitle: 'Iron Man' });
        expect(sourceMatchesFilter(s, '')).toBe(true);
        expect(sourceMatchesFilter(s, ' iron 2026-12 ')).toBe(true);
        expect(sourceMatchesFilter(s, 'paranoid')).toBe(false);
    });
});
