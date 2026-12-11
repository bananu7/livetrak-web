import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RegionSuggestion, SessionRegion, Song } from '../../backend/src/api/types';
import { SongBar, SongBarProps } from './SongBar';

const suggestion = (s: Partial<RegionSuggestion> = {}): RegionSuggestion => ({
    state: 'known', songId: 3, songTitle: 'Song A', confidence: 0.991, minConfidence: 0.984,
    runnersUp: [{ songId: 2, songTitle: 'Song B', score: 0.2 }],
    evidence: { windows: 20, voteShare: 0.8, windowShare: 0.9, drumsShare: 0.63, pitchedActive: 4, pitchedTotal: 6, tracks: [] },
    groupId: null, groupTakes: [], stale: false, identifier: 'chroma-knn', identifierVersion: 1, computedAt: '2026-01-05T10:00:00Z', ...s,
});

const region = (r: Partial<SessionRegion> = {}): SessionRegion => ({
    id: 7, startSeconds: 100, endSeconds: 300, songId: null, songTitle: null, source: 'auto', confidence: null,
    confirmedBy: null, confirmedAt: null, bpm: null, takeType: null, suggestion: null, ...r,
});

const songs = [{ id: 1, title: 'Song C' }, { id: 2, title: 'Song B' }, { id: 3, title: 'Song A' }] as Song[];

const props = (r: SessionRegion, more: Partial<SongBarProps> = {}): SongBarProps => ({
    sessionId: 1, session: { sessionFolder: '260103_100000', sessionTitle: null, recordedAt: '2026-01-03T12:00:00Z' },
    region: r, regions: [r], songs, editing: false, draft: null, dragError: null, savingEdge: false,
    onSaveEdge: () => {}, onDiscardEdge: () => {}, projectTime: 0, onEdit: () => {}, onDone: () => {}, onSelect: () => {},
    onRegionSaved: () => {}, onRegionDeleted: () => {}, onRegionRejected: () => {}, onSongCreated: () => {},
    onGroupNamed: () => {}, onRefreshRegion: async () => undefined, ...more,
});

const render = (r: SessionRegion, more: Partial<SongBarProps> = {}) => renderToStaticMarkup(<SongBar {...props(r, more)} />);
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1]);

describe('SongBar with a suggestion', () => {
    it('offers a known song in words, with one click to accept and one to refuse', () => {
        const html = render(region({ suggestion: suggestion() }));
        expect(html).toContain('Sounds like <strong>Song A</strong>');
        expect(html).toContain('<span class="evidenceDetails">drums in 63% of it · 4 of 6 instruments playing</span>');
        expect(html).not.toContain('evidenceWarning');
        expect(buttons(html)).toEqual(['Edit', 'Not a song', 'Looks right']);
        // not as the region's title
        expect(html).not.toContain('<strong class="songName">');
        expect(html).not.toContain('may be outdated');
    });

    it('says first when it is mostly without drums, or one instrument', () => {
        const html = render(region({
            suggestion: suggestion({ evidence: { ...suggestion().evidence, drumsShare: 0.12, pitchedActive: 1, pitchedTotal: 2 } }),
        }));
        expect(html).toContain('<b class="evidenceWarning">mostly no drums</b><b class="evidenceWarning">one instrument</b>'
            + '<span class="evidenceDetails">drums in 12% of it · 1 of 2 instruments playing</span>');
    });

    it('marks a suggestion made for other edges, and still lets it be accepted', () => {
        const html = render(region({ suggestion: suggestion({ stale: true }) }));
        expect(html).toContain('edges moved since, may be outdated');
        expect(buttons(html)).toContain('Looks right');
    });

    it('lists the other takes of an unnamed repeat as links, and offers to name the song', () => {
        const take = (regionId: number, sessionId: number, startSeconds: number) => ({
            regionId, sessionId, sessionFolder: '260102_100000', sessionTitle: null, recordedAt: '2026-01-02T12:00:00Z',
            startSeconds, endSeconds: startSeconds + 200,
        });
        const html = render(region({
            suggestion: suggestion({ state: 'repeats-unnamed', songId: null, songTitle: null, confidence: null, groupId: 5, groupTakes: [take(8, 9, 50), take(9, 1, 900.25)] }),
        }));
        expect(html).toContain('Repeats in 2 other takes, not named yet');
        expect(html).toContain('<a href="#/session/9?t=50" title="260102_100000: open this take">2026-01-02 at 0:50</a>');
        expect(html).toContain('href="#/session/1?t=900.3"');
        expect(buttons(html)).toEqual(['Edit', 'Not a song', 'Name this song…']);
        expect(html).not.toContain('Sounds like');
    });

    it('shows nothing of a suggestion that says nothing', () => {
        for (const s of [null, suggestion({ state: 'none' }), suggestion({ state: 'none', songId: null, songTitle: null })]) {
            const html = render(region({ suggestion: s }));
            expect(html).toContain('Not reviewed');
            expect(html).toContain('<strong class="songName">Unlabelled</strong>');
            expect(html).not.toContain('songBarSuggestion');
            expect(buttons(html)).toEqual(['Edit']);
        }
    });

    it('keeps the suggestion in view while editing, and offers its song and runners-up first in the title list', () => {
        const html = render(region({ suggestion: suggestion() }), { editing: true });
        expect(html).toContain('Sounds like <strong>Song A</strong>');
        expect(html).toContain('<option value="Song A"></option><option value="Song B"></option><option value="Song C"></option>');
        // (the first is the title form's own button, for the empty title)
        expect(buttons(html)).toEqual(['Clear title', 'Split at playhead', 'Merge with next', 'Not a song', 'Delete', 'Done', 'Looks right']);
    });

    it('renders the title list from the songs it has, also when none are loaded yet', () => {
        const html = render(region({ suggestion: suggestion() }), { editing: true, songs: [] });
        expect(html).toContain('<datalist id="songTitles"></datalist>');
        expect(html).toContain('Sounds like <strong>Song A</strong>');
    });

    it('leaves a region that already carries an unconfirmed label as it was', () => {
        const html = render(region({ songId: 3, songTitle: 'Song A', suggestion: suggestion() }));
        expect(html).toContain('<strong class="songName">Song A</strong>');
        expect(buttons(html)).toEqual(['Edit', 'Looks right']);
    });
});
