import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SessionRegion } from '../../backend/src/api/types';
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

    // it's on the timeline bar, next to "Edit song"
    it('has no button to add a song', () => {
        const html = renderToStaticMarkup(<SessionBrowser {...props} regions={[region(1, null)]} />);
        expect(html).not.toContain('Add song at playhead');
        expect(html).not.toContain('<button class="btn"');
    });
});
