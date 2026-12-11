import { describe, expect, it } from 'vitest';
import type { NameGroupResult, RegionSuggestion, SessionRegion, Song, SuggestionEvidence } from '../../backend/src/api/types';
import {
    acceptOutcome, evidenceWords, listTitle, nameGroupButton, nameGroupInput, pickerSongs, previewTrack, repeatsSentence, scoreHint,
    shownSuggestion, suggestionMarker, takeLinkText, tracksHint, withNamed,
} from './suggestions';

const evidence = (e: Partial<SuggestionEvidence> = {}): SuggestionEvidence => ({
    windows: 20, voteShare: 0.8, windowShare: 0.9, drumsShare: null, pitchedActive: null, pitchedTotal: null, tracks: [], ...e,
});

const suggestion = (s: Partial<RegionSuggestion> = {}): RegionSuggestion => ({
    state: 'known', songId: 3, songTitle: 'Song A', confidence: 0.991, minConfidence: 0.984, runnersUp: [],
    evidence: evidence(), groupId: null, groupTakes: [], stale: false, identifier: 'chroma-knn', identifierVersion: 1,
    computedAt: '2026-01-05T10:00:00Z', ...s,
});

const take = (regionId: number) => ({
    regionId, sessionId: 9, sessionFolder: '260102_100000', sessionTitle: null, recordedAt: '2026-01-02T12:00:00Z',
    startSeconds: 50, endSeconds: 250,
});

const region = (r: Partial<SessionRegion> = {}): SessionRegion => ({
    id: 7, startSeconds: 100, endSeconds: 300, songId: null, songTitle: null, source: 'auto', confidence: null,
    confirmedBy: null, confirmedAt: null, bpm: null, takeType: null, suggestion: null, ...r,
});

describe('evidenceWords', () => {
    it('gives the measurements, and no warning for a band playing with drums', () => {
        expect(evidenceWords(evidence({ drumsShare: 0.634, pitchedActive: 4, pitchedTotal: 6 })))
            .toEqual({ warnings: [], details: ['drums in 63% of it', '4 of 6 instruments playing'] });
    });

    it('says first when the drums are mostly missing, or only one instrument plays', () => {
        expect(evidenceWords(evidence({ drumsShare: 0.12, pitchedActive: 1, pitchedTotal: 2 })))
            .toEqual({ warnings: ['mostly no drums', 'one instrument'], details: ['drums in 12% of it', '1 of 2 instruments playing'] });
        expect(evidenceWords(evidence({ drumsShare: 0.49 })).warnings).toEqual(['mostly no drums']);
        expect(evidenceWords(evidence({ drumsShare: 0.5 })).warnings).toEqual([]);
    });

    it('tells no drums from few, and no instrument from few', () => {
        expect(evidenceWords(evidence({ drumsShare: 0.01, pitchedActive: 0, pitchedTotal: 5 })))
            .toEqual({ warnings: ['no drums', 'no instrument playing'], details: ['drums in 1% of it', '0 of 5 instruments playing'] });
        expect(evidenceWords(evidence({ drumsShare: 0.9, pitchedActive: 2, pitchedTotal: 6 })).warnings).toEqual(['few instruments']);
        expect(evidenceWords(evidence({ drumsShare: 0.9, pitchedActive: 3, pitchedTotal: 6 })).warnings).toEqual([]);
    });

    it('does not call the only pitched track of a session "one instrument"', () => {
        expect(evidenceWords(evidence({ pitchedActive: 1, pitchedTotal: 1 })))
            .toEqual({ warnings: [], details: ['1 of 1 instrument playing'] });
    });

    it('says nothing about what was not measured', () => {
        expect(evidenceWords(evidence())).toEqual({ warnings: [], details: [] });
        expect(evidenceWords(evidence({ pitchedActive: 2, pitchedTotal: 0 }))).toEqual({ warnings: [], details: [] });
        // a share out of range is shown clamped
        expect(evidenceWords(evidence({ drumsShare: 1.2 })).details).toEqual(['drums in 100% of it']);
    });
});

describe('tracksHint, scoreHint, previewTrack', () => {
    const tracks = [
        { file: 'TRACK05.m4a', name: 'Guitar', levelDb: -24, loudDb: -18, active: true },
        { file: 'TRACK06.m4a', name: 'Bass', levelDb: -20, loudDb: -17, active: true },
        { file: 'TRACK07.m4a', name: null, levelDb: -8, loudDb: -6, active: false },
    ];

    it('names who plays and who is quiet', () => {
        expect(tracksHint(evidence({ tracks }))).toBe('Playing: Guitar, Bass. Quiet: TRACK07.m4a.');
        expect(tracksHint(evidence())).toBeNull();
    });

    it('gives the score as measured, not as a percentage', () => {
        expect(scoreHint(suggestion())).toBe('Similarity 0.991; a song is suggested from 0.984 up.');
        expect(scoreHint(suggestion({ confidence: null }))).toBeNull();
    });

    it('previews the loudest track that plays, whatever is louder but not playing', () => {
        expect(previewTrack(evidence({ tracks }))).toEqual({ file: 'TRACK06.m4a', name: 'Bass' });
        expect(previewTrack(evidence({ tracks: tracks.map(t => ({ ...t, active: false })) }))).toEqual({ file: 'TRACK07.m4a', name: null });
        expect(previewTrack(evidence({ tracks: [{ ...tracks[0]!, levelDb: null }] }))).toEqual({ file: 'TRACK05.m4a', name: 'Guitar' });
        expect(previewTrack(evidence())).toBeNull();
    });
});

describe('shownSuggestion, listTitle, suggestionMarker', () => {
    const known = region({ suggestion: suggestion() });
    const repeats = region({ suggestion: suggestion({ state: 'repeats-unnamed', songId: null, songTitle: null, confidence: null, groupId: 5, groupTakes: [take(8), take(9)] }) });

    it('a known song is offered in words that are not a label', () => {
        expect(shownSuggestion(known)?.state).toBe('known');
        expect(listTitle(known)).toBe('Sounds like Song A');
        expect(suggestionMarker(known)).toEqual({ kind: 'known', label: '?', hint: 'Suggested: sounds like Song A. Not confirmed.' });
    });

    it('an unnamed repeat counts its takes, this one included', () => {
        expect(listTitle(repeats)).toBe('Unlabelled');
        expect(suggestionMarker(repeats)).toEqual({ kind: 'repeats', label: '×3', hint: 'Repeats in 2 other takes, not named yet.' });
        expect(repeatsSentence(1)).toBe('Repeats in 1 other take, not named yet');
    });

    it('nothing is shown for no match, no suggestion, or a region with a confirmed song', () => {
        for (const r of [
            region(),
            region({ suggestion: suggestion({ state: 'none', songId: 3, songTitle: 'Song A', confidence: 0.95 }) }),
            // a best guess below the threshold is not offered
            region({ suggestion: suggestion({ state: 'none' }) }),
            region({ songId: 4, songTitle: 'Song B', confirmedAt: '2026-01-01T10:00:00Z', confirmedBy: 'u', suggestion: suggestion() }),
            // a group that lost its other takes
            region({ suggestion: suggestion({ state: 'repeats-unnamed', groupId: 5, groupTakes: [] }) }),
        ]) {
            expect(shownSuggestion(r)).toBeNull();
            expect(suggestionMarker(r)).toBeNull();
        }
        expect(listTitle(region())).toBe('Unlabelled');
        expect(listTitle(region({ songTitle: 'Song B', songId: 4, suggestion: suggestion() }))).toBe('Song B');
    });

    it('links to a take by its day and time, or the session name without a date', () => {
        expect(takeLinkText(take(8))).toBe('2026-01-02 at 0:50');
        expect(takeLinkText({ ...take(8), recordedAt: null, sessionTitle: 'Loft' })).toBe('Loft at 0:50');
    });
});

describe('pickerSongs', () => {
    const songs = [{ id: 1, title: 'A' }, { id: 2, title: 'B' }, { id: 3, title: 'C' }, { id: 4, title: 'D' }];

    it('puts the suggested song and its runners-up first, best first', () => {
        const s = suggestion({ songId: 3, runnersUp: [{ songId: 4, songTitle: 'D', score: 0.2 }, { songId: 1, songTitle: 'A', score: 0.1 }] });
        expect(pickerSongs(songs, s).map(x => x.title)).toEqual(['C', 'D', 'A', 'B']);
    });

    it('leaves the list alone without a suggestion, and skips songs it does not have', () => {
        expect(pickerSongs(songs, null)).toBe(songs);
        expect(pickerSongs(songs, suggestion({ songId: null, runnersUp: [{ songId: 99, songTitle: 'gone', score: 0.1 }] })).map(x => x.title))
            .toEqual(['A', 'B', 'C', 'D']);
        // nothing loaded yet: nothing to offer, and nothing waited for
        expect(pickerSongs([], suggestion())).toEqual([]);
    });
});

describe('nameGroupInput, nameGroupButton', () => {
    const songs = [{ id: 3, title: 'Song A' }];

    it('sends a new title for the whole group', () => {
        expect(nameGroupInput(' New one ', songs, [7, 8, 9], [7, 8, 9])).toEqual({ title: 'New one' });
        expect(nameGroupButton('New one', songs, 3)).toBe('Name 3 takes');
    });

    it('sends the existing song for a title the page knows, whatever the case', () => {
        expect(nameGroupInput('song a', songs, [7, 8, 9], [7, 8, 9])).toEqual({ songId: 3 });
        expect(nameGroupButton('song a', songs, 1)).toBe('Label 1 take');
    });

    it('lists the takes only when some are left out, in the group\'s order', () => {
        expect(nameGroupInput('New one', songs, [9, 7], [7, 8, 9])).toEqual({ title: 'New one', regionIds: [7, 9] });
        // a tick for a take that isn't in the group is not sent
        expect(nameGroupInput('New one', songs, [7, 8, 9, 99], [7, 8, 9])).toEqual({ title: 'New one' });
    });

    it('has nothing to send without a title or without a take', () => {
        expect(nameGroupInput('  ', songs, [7], [7, 8])).toBeNull();
        expect(nameGroupInput('New one', songs, [], [7, 8])).toBeNull();
    });
});

describe('withNamed', () => {
    it('labels the regions the server labelled, and only those', () => {
        const named = { song: { id: 12, title: 'Song D' } as Song, regionIds: [7] } satisfies NameGroupResult;
        const regions = [region({ suggestion: suggestion() }), region({ id: 8, suggestion: suggestion() })];
        const [first, second] = withNamed(regions, named, 'u1', '2026-01-06T10:00:00Z');
        expect(first).toMatchObject({ id: 7, songId: 12, songTitle: 'Song D', confirmedBy: 'u1', confirmedAt: '2026-01-06T10:00:00Z', suggestion: null });
        expect(second).toBe(regions[1]);
    });
});

describe('acceptOutcome', () => {
    it('is done when the region carries the song, confirmed: the click that timed out got through', () => {
        expect(acceptOutcome(region({ songId: 3, songTitle: 'Song A', confirmedAt: '2026-01-06T10:00:00Z', confirmedBy: 'u1' }), 3)).toEqual({ done: true });
    });

    it('says what changed otherwise', () => {
        expect(acceptOutcome(undefined, 3)).toEqual({ done: false, message: 'This region is gone: it was marked not a song, or deleted, meanwhile.' });
        expect(acceptOutcome(region({ songId: 4, songTitle: 'Song B', confirmedAt: '2026-01-06T10:00:00Z', confirmedBy: 'u2' }), 3))
            .toEqual({ done: false, message: 'Someone labelled this "Song B" meanwhile.' });
        expect(acceptOutcome(region({ suggestion: suggestion({ songId: 4, songTitle: 'Song B' }) }), 3))
            .toEqual({ done: false, message: 'The suggestion changed to "Song B" meanwhile. Have a listen before accepting it.' });
        expect(acceptOutcome(region({ suggestion: suggestion({ state: 'none' }) }), 3))
            .toEqual({ done: false, message: 'The suggestion was withdrawn meanwhile: the analysis no longer hears that song here.' });
        expect(acceptOutcome(region(), 3).done).toBe(false);
        // an unconfirmed label with that song is not an accepted suggestion
        expect(acceptOutcome(region({ songId: 3, songTitle: 'Song A', suggestion: suggestion() }), 3).done).toBe(false);
    });
});
