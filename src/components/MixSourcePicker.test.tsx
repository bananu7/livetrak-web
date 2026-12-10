import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MixSource } from '../../backend/src/api/types';
import { MixSourceList, MixSourceListProps, MixSourcePicker } from './MixSourcePicker';

const source = (id: number, over: Partial<MixSource> = {}): MixSource => ({
    id, name: `mix ${id}`, session: { id: 2, folder: '261206_104345', title: null, recordedAt: '2026-12-06T10:43:45' },
    songTitle: null, authorName: 'Ann', updatedAt: '2026-12-07T10:00:00', matched: 10, total: 10,
    unmatched: { mixOnly: [], sessionOnly: [] }, ...over,
});

const props: MixSourceListProps = {
    state: { status: 'ready', sources: [] }, filter: '', pickingId: null, pickError: null,
    onFilter: () => {}, onPick: () => {}, onRetry: () => {}, onClose: () => {},
};

const render = (over: Partial<MixSourceListProps>) => renderToStaticMarkup(<MixSourceList {...props} {...over} />);
const text = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');

describe('MixSourcePicker', () => {
    it('opens loading, before any mix has arrived', () => {
        const html = renderToStaticMarkup(<MixSourcePicker sessionId={1} onPick={async () => {}} onClose={() => {}} />);
        expect(html).toContain('Loading mixes…');
        expect(html).toContain('aria-busy="true"');
        expect(html).not.toContain('sourceRow');
    });

    it('says so when no mix matches the track names', () => {
        const html = render({});
        expect(html).toContain('No mixes in other sessions match these track names.');
        expect(html).not.toContain('type="search"');
    });

    it('shows a failed load in place, with a way to try again', () => {
        const html = render({ state: { status: 'error', message: '503 Service Unavailable' } });
        expect(html).toContain('role="alert"');
        expect(html).toContain('Couldn&#x27;t load the mixes: 503 Service Unavailable');
        expect(html).toContain('>Retry</button>');
    });

    it('lists a mix with its session, name, author and how many tracks match', () => {
        const html = render({ state: { status: 'ready', sources: [source(1, { name: 'Song 1', songTitle: 'Paranoid' })] } });
        expect(text(html)).toContain('|2026-12-06|10 of 10 tracks|Song 1 · Paranoid · Ann, 7 Dec|');
        expect(html).toContain('<span class="sourceMatch">10 of 10 tracks</span>');
        expect(html).not.toContain('Not in this session');
        expect(html).not.toContain('title=');
    });

    it('shows a titled session with its date', () => {
        const html = render({ state: { status: 'ready', sources: [source(1, { session: { id: 2, folder: 'f', title: 'Sunday', recordedAt: '2026-12-06T10:43:45' } })] } });
        expect(text(html)).toContain('|Sunday|2026-12-06|10 of 10 tracks|');
    });

    it('marks a partial match and names the tracks that are missing here', () => {
        const partial = source(2, { matched: 8, total: 10, unmatched: { mixOnly: ['Keys', 'Sax'], sessionOnly: ['Bass'] } });
        const html = render({ state: { status: 'ready', sources: [partial] } });
        expect(html).toContain('<span class="sourceMatch partial">8 of 10 tracks</span>');
        expect(html).toContain('<span class="sourceMissing">Not in this session: Keys, Sax</span>');
        // both directions on hover
        expect(html).toContain('title="Not in this session: Keys, Sax\nNot in that mix (stay as they are): Bass"');
    });

    it('offers a filter for a long list and says when it leaves nothing', () => {
        const sources = Array.from({ length: 9 }, (_, i) => source(i + 1, { name: i === 3 ? 'War Pigs' : `mix ${i + 1}` }));
        const all = render({ state: { status: 'ready', sources } });
        expect(all).toContain('type="search"');
        expect(all.match(/class="sourceRow"/g)).toHaveLength(9);
        const some = render({ state: { status: 'ready', sources }, filter: 'pigs' });
        expect(some.match(/class="sourceRow"/g)).toHaveLength(1);
        expect(render({ state: { status: 'ready', sources }, filter: 'zzz' })).toContain('No mix matches &quot;zzz&quot;.');
    });

    it('holds the list while a mix is being copied, and shows why one could not be', () => {
        const sources = [source(1), source(2)];
        const busy = render({ state: { status: 'ready', sources }, pickingId: 2 });
        expect(busy.match(/<button type="button" class="sourceRow" disabled=""/g)).toHaveLength(2);
        expect(text(busy)).toContain('|Copying…|');
        const failed = render({ state: { status: 'ready', sources }, pickError: 'the stored mix is not in the current format' });
        expect(failed).toContain('Couldn&#x27;t copy the mix: the stored mix is not in the current format');
        expect(failed).not.toContain('disabled');
    });

    it('says that nothing is saved and that solo stays', () => {
        expect(render({})).toContain('nothing is saved; solo buttons stay as they are');
    });
});
