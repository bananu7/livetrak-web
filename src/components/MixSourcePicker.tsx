import { useCallback, useEffect, useState } from 'react';
import type { MixSource } from '../../backend/src/api/types';
import { listMixSources } from '../api';
import { matchedLabel, sourceMatchesFilter, sourceMixLabel, sourceSessionLabel, unmatchedHint } from '../mix/copy';
import { shortDate } from '../player/playerState';
import { recordedDate } from '../sessions/sessionList';

export type MixSourcesState =
    | { status: 'loading' }
    | { status: 'error', message: string }
    | { status: 'ready', sources: MixSource[] };

// a filter box once the list is longer than a glance
const FILTER_FROM = 8;

export type MixSourcePickerProps = {
    sessionId: number,
    // copies the mix onto the mixer; the picker shows the error if it can't
    onPick: (source: MixSource) => Promise<void>,
    onClose: () => void,
};

// Picks a mix saved in another session to copy onto the mixer. In the Mixes
// tab, in place of its list; the mixes are fetched when it opens, so the
// player never waits for them.
export function MixSourcePicker(props: MixSourcePickerProps) {
    const { sessionId, onPick } = props;
    const [state, setState] = useState<MixSourcesState>({ status: 'loading' });
    const [attempt, setAttempt] = useState(0);
    const [filter, setFilter] = useState('');
    const [pickingId, setPickingId] = useState<number | null>(null);
    const [pickError, setPickError] = useState<string | null>(null);

    useEffect(() => {
        let stale = false;
        setState({ status: 'loading' });
        listMixSources(sessionId).then(
            sources => { if (!stale) setState({ status: 'ready', sources }); },
            e => { if (!stale) setState({ status: 'error', message: e instanceof Error ? e.message : String(e) }); });
        return () => { stale = true; };
    }, [sessionId, attempt]);

    const pick = useCallback(async (source: MixSource) => {
        setPickingId(source.id);
        setPickError(null);
        try {
            await onPick(source);
        } catch (e) {
            setPickError(e instanceof Error ? e.message : String(e));
        } finally {
            setPickingId(null);
        }
    }, [onPick]);

    return <MixSourceList state={state} filter={filter} pickingId={pickingId} pickError={pickError}
        onFilter={setFilter} onPick={pick} onRetry={() => setAttempt(n => n + 1)} onClose={props.onClose} />;
}

export type MixSourceListProps = {
    state: MixSourcesState,
    filter: string,
    // the mix being fetched
    pickingId: number | null,
    pickError: string | null,
    onFilter: (filter: string) => void,
    onPick: (source: MixSource) => void,
    onRetry: () => void,
    onClose: () => void,
};

export function MixSourceList(props: MixSourceListProps) {
    const { state } = props;
    const sources = state.status === 'ready' ? state.sources : [];
    const shown = sources.filter(s => sourceMatchesFilter(s, props.filter));
    return (
        <div className="mixPicker" onKeyDown={e => { if (e.key === 'Escape') props.onClose(); }}>
            <div className="pickerHead">
                <span>Copy mix from another session</span>
                <button className="btn" onClick={props.onClose}>Cancel</button>
            </div>
            {sources.length > FILTER_FROM &&
                <input className="pickerFilter" type="search" value={props.filter} placeholder="Filter by session, song or mix"
                    aria-label="Filter the mixes" onChange={e => props.onFilter(e.target.value)} />}
            <div className="list" aria-busy={state.status === 'loading'}>
                {state.status === 'loading' && <p className="empty">Loading mixes…</p>}
                {state.status === 'error' &&
                    <p className="empty" role="alert">
                        Couldn't load the mixes: {state.message}{' '}
                        <button className="btn" onClick={props.onRetry}>Retry</button>
                    </p>}
                {state.status === 'ready' && sources.length === 0 &&
                    <p className="empty">No mixes in other sessions match these track names.</p>}
                {sources.length > 0 && shown.length === 0 && <p className="empty">No mix matches "{props.filter.trim()}".</p>}
                {shown.map(s => <SourceRow key={s.id} source={s} busy={props.pickingId !== null} picking={props.pickingId === s.id} onPick={props.onPick} />)}
            </div>
            {props.pickError && <div className="browserError" role="alert">Couldn't copy the mix: {props.pickError}</div>}
            <p className="pickerHint">
                Tracks are matched by name. The mix is loaded into the mixer and nothing is saved; solo buttons stay as they are.
            </p>
        </div>
    );
}

function SourceRow(props: { source: MixSource, busy: boolean, picking: boolean, onPick: (source: MixSource) => void }) {
    const s = props.source;
    const session = sourceSessionLabel(s.session);
    const date = recordedDate(s.session);
    return (
        <button type="button" className="sourceRow" disabled={props.busy} title={unmatchedHint(s.unmatched)} onClick={() => props.onPick(s)}>
            <span className="sourceTitle">
                <span>{session}{date !== null && date !== session && <span className="sourceDate">{date}</span>}</span>
                <span className={s.matched === s.total ? 'sourceMatch' : 'sourceMatch partial'}>{props.picking ? 'Copying…' : matchedLabel(s)}</span>
            </span>
            <span className="mixMeta">{sourceMixLabel(s)} · {s.authorName ?? 'Someone'}, {shortDate(s.updatedAt)}</span>
            {s.unmatched.mixOnly.length > 0 && <span className="sourceMissing">Not in this session: {s.unmatched.mixOnly.join(', ')}</span>}
        </button>
    );
}
