import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RegionSuggestion, SessionRegion } from '../../backend/src/api/types';
import { SessionBrowser, SessionBrowserProps } from './SessionBrowser';

const region = (id: number, confirmedAt: string | null): SessionRegion => ({
    id, startSeconds: id * 100, endSeconds: id * 100 + 60, songId: null, songTitle: null, source: 'auto',
    confidence: null, confirmedBy: confirmedAt && 'u', confirmedAt, bpm: null, takeType: null, suggestion: null,
});

const props: SessionBrowserProps = {
    regions: [], markers: [], notes: [], mixesByRegion: new Map(), selectedRegionId: null,
    playing: null, projectTime: 0, canEdit: true, noDrums: false, songMix: null, rejected: [],
    onSelectRegion: () => {}, onSeek: () => {}, onRevertMix: () => {}, onUseMix: () => {},
    sessionId: 1, onCopyMix: async () => ({ applied: 0, mixOnly: [], sessionOnly: [] }),
    onSaveMix: async () => {}, onRemoveMix: async () => {}, onAddNote: async () => {}, onRestoreRegion: async () => {},
};

describe('SessionBrowser, Songs tab', () => {
    it('counts the songs not reviewed under the list', () => {
        const regions = [region(1, null), region(2, '2026-11-15T10:00:00Z'), region(3, null)];
        const html = renderToStaticMarkup(<SessionBrowser {...props} regions={regions} />);
        expect(html).toContain('<div class="foot"><span>2 not reviewed</span></div>');
    });

    it('has no bar under the list when every song is reviewed, for editors too', () => {
        const html = renderToStaticMarkup(<SessionBrowser {...props} regions={[region(1, '2026-11-15T10:00:00Z')]} />);
        expect(html).not.toContain('class="foot"');
        expect(html).not.toContain('not reviewed');
    });

    it('marks what the analysis suggests: "?" for a known song, the number of takes for an unnamed repeat', () => {
        const suggestion = (s: Partial<RegionSuggestion>): RegionSuggestion => ({
            state: 'known', songId: 3, songTitle: 'Song A', confidence: 0.99, minConfidence: 0.984, runnersUp: [],
            evidence: { windows: 20, voteShare: null, windowShare: null, drumsShare: null, pitchedActive: null, pitchedTotal: null, tracks: [] },
            groupId: null, groupTakes: [], stale: false, identifier: 'chroma-knn', identifierVersion: 1, computedAt: '2026-01-05T10:00:00Z', ...s,
        });
        const other = { regionId: 9, sessionId: 2, sessionFolder: '260102_100000', sessionTitle: null, recordedAt: null, startSeconds: 0, endSeconds: 100 };
        const regions = [
            { ...region(1, null), suggestion: suggestion({}) },
            { ...region(2, null), suggestion: suggestion({ state: 'repeats-unnamed', songId: null, songTitle: null, groupId: 5, groupTakes: [other] }) },
            { ...region(3, null), suggestion: suggestion({ state: 'none' }) },
        ];
        // listeners see them too
        const html = renderToStaticMarkup(<SessionBrowser {...props} canEdit={false} regions={regions} />);
        expect(html).toContain('<span class="title muted">Sounds like Song A</span>');
        expect(html).toContain('<span class="suggestionMark known" title="Suggested: sounds like Song A. Not confirmed.">?</span>');
        expect(html).toContain('<span class="suggestionMark repeats" title="Repeats in 1 other take, not named yet.">×2</span>');
        expect(html.match(/suggestionMark/g)).toHaveLength(2);
        expect(html.match(/<span class="title muted">Unlabelled<\/span>/g)).toHaveLength(2);
        expect(html).toContain('<div class="foot"><span>3 not reviewed, 2 with a suggestion</span></div>');
    });

    // it's on the timeline bar, next to "Edit song"
    it('has no button to add a song', () => {
        const html = renderToStaticMarkup(<SessionBrowser {...props} regions={[region(1, null)]} />);
        expect(html).not.toContain('Add song at playhead');
        expect(html).not.toContain('<button class="btn"');
    });
});
