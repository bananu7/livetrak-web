import { useCallback, useEffect, useRef, useState } from 'react';
import type { NameGroupResult, RegionGroup, Song, SuggestedRegion } from '../../backend/src/api/types';
import {
    ApiError, WRITE_TIMEOUT_MS, acceptSuggestion, getSession, listRegionGroups, listSongs, listSuggestions, rejectRegion, restoreRegion, streamUrl,
} from '../api';
import { formatClock, formatDay, formatLength, formatRange, sessionHref, sessionName } from '../songs/songs';
import { STALE_HINT, acceptOutcome, previewTrack, scoreHint, takeDay } from '../suggestions/suggestions';
import { NameGroupForm } from './NameGroupForm';
import { Evidence } from './SuggestionEvidence';
import './Suggestions.css';

// how many suggestions are asked for at a time
const PAGE = 50;

// What became of a row on this page. A row that was dealt with stays where it
// is, greyed, so the list doesn't jump under the pointer.
type RowState = {
    busy?: boolean,
    error?: string,
    done?: 'accepted' | 'rejected' | 'changed',
    // for 'changed': what the server has instead
    message?: string,
};

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

// The review page, for editors: what the analysis suggests across all
// sessions, to accept or refuse one click at a time. Two lists: regions that
// sound like a song already named, and groups of unnamed regions that sound
// like each other. Nothing here is a fact until someone clicks: "sounds like"
// is often the band trying a song's parts, not a take of it.
export function SuggestionReview() {
    const [rows, setRows] = useState<SuggestedRegion[] | null>(null);
    // how many more the server has, after the ones listed
    const [left, setLeft] = useState(0);
    const [rowsError, setRowsError] = useState<string | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const [states, setStates] = useState<Record<number, RowState>>({});
    // the one row whose audio preview is open
    const [preview, setPreview] = useState<number | null>(null);

    const [groups, setGroups] = useState<RegionGroup[] | null>(null);
    const [groupsError, setGroupsError] = useState<string | null>(null);
    const [naming, setNaming] = useState<number | null>(null);
    const [groupNote, setGroupNote] = useState<{ text: string, songId?: number } | null>(null);

    // for the title field's list; the page never waits for them
    const [songs, setSongs] = useState<Song[]>([]);

    const loadRows = useCallback(() => {
        setRowsError(null);
        listSuggestions({ limit: PAGE }).then(
            page => { setRows(page.suggestions); setLeft(Math.max(0, page.total - page.suggestions.length)); },
            e => setRowsError(message(e)));
    }, []);

    const loadGroups = useCallback(() => {
        setGroupsError(null);
        listRegionGroups().then(setGroups, e => setGroupsError(message(e)));
    }, []);

    useEffect(() => {
        document.title = 'Review - livetrak-web';
        loadRows();
        loadGroups();
        listSongs().then(setSongs, e => console.error('Failed to load songs', e));
    }, [loadRows, loadGroups]);

    const setRow = (id: number, state: RowState) => setStates(all => ({ ...all, [id]: state }));
    const open = (rows ?? []).filter(r => states[r.regionId]?.done === undefined);
    const total = open.length + left;

    const more = async () => {
        setLoadingMore(true);
        setRowsError(null);
        try {
            // the rows dealt with here are no longer in the server's list, so they don't count
            const offset = open.length;
            const page = await listSuggestions({ limit: PAGE, offset });
            setRows(old => [...old ?? [], ...page.suggestions.filter(s => !(old ?? []).some(o => o.regionId === s.regionId))]);
            setLeft(Math.max(0, page.total - offset - page.suggestions.length));
        } catch (e) {
            setRowsError(message(e));
        } finally {
            setLoadingMore(false);
        }
    };

    // "Looks right". Refused (409, 404): the region is read again; it either
    // has the song already (an earlier click that timed out got through) or
    // the row says what changed.
    const accept = async (row: SuggestedRegion) => {
        setRow(row.regionId, { busy: true });
        try {
            try {
                await acceptSuggestion(row.regionId, row.songId);
            } catch (e) {
                if (!(e instanceof ApiError && (e.status === 409 || e.status === 404)))
                    throw e;
                const fresh = (await getSession(row.sessionId, WRITE_TIMEOUT_MS)).regions.find(r => r.id === row.regionId);
                const outcome = acceptOutcome(fresh, row.songId);
                if (!outcome.done) {
                    setRow(row.regionId, { done: 'changed', message: outcome.message });
                    return;
                }
            }
            setRow(row.regionId, { done: 'accepted' });
        } catch (e) {
            setRow(row.regionId, { error: message(e) });
        }
    };

    // "Not a song": hidden and kept as an example of what isn't one. Gone
    // already counts as done (a click that timed out here may have got through).
    const reject = async (row: SuggestedRegion) => {
        setRow(row.regionId, { busy: true });
        try {
            try {
                await rejectRegion(row.regionId);
            } catch (e) {
                if (!(e instanceof ApiError && e.status === 404))
                    throw e;
            }
            setRow(row.regionId, { done: 'rejected' });
            if (preview === row.regionId)
                setPreview(null);
        } catch (e) {
            setRow(row.regionId, { error: message(e) });
        }
    };

    const undoReject = async (row: SuggestedRegion) => {
        setRow(row.regionId, { busy: true, done: 'rejected' });
        try {
            await restoreRegion(row.regionId);
            setRow(row.regionId, {});
        } catch (e) {
            setRow(row.regionId, { done: 'rejected', error: message(e) });
        }
    };

    const onNamed = (named: NameGroupResult) => {
        setNaming(null);
        const n = named.regionIds.length;
        setGroupNote({ text: `Labelled ${n} ${n === 1 ? 'take' : 'takes'} "${named.song.title}".`, songId: named.song.id });
        setSongs(ss => [...ss.filter(s => s.id !== named.song.id), named.song]);
        // what is left of the group (the takes not ticked), from the server
        loadGroups();
    };

    return (
        <div className="reviewPage">
            <h2>Review suggestions</h2>
            <p className="reviewIntro">
                What the analysis hears in regions nobody has labelled. It goes by harmony, so it is often right about the
                song and wrong about the take: the band talking a part through, one guitar trying the riff or a jam on the
                chords sound like the song too. Nothing is labelled until you say so.
            </p>

            <h3>Suggested songs{rows !== null && total > 0 && <span className="count">{total}</span>}</h3>
            {rowsError && <p className="loadError">Couldn't load the suggestions: {rowsError} <button className="btn" onClick={rows === null ? loadRows : more}>Retry</button></p>}
            {rows === null && !rowsError && <p className="empty">Loading suggestions…</p>}
            {rows !== null && rows.length === 0 &&
                <p className="empty">No suggestions yet. They appear after a session is analysed.</p>}
            {rows !== null && rows.length > 0 &&
                <ul className="suggestionRows">
                    {rows.map(row => {
                        const state = states[row.regionId] ?? {};
                        const track = previewTrack(row.evidence);
                        const href = sessionHref(row.sessionId, row.startSeconds);
                        return (
                            <li key={row.regionId} className={state.done ? 'suggestionRow done' : 'suggestionRow'}>
                                <div className="what">
                                    <span className="soundsLike" title={scoreHint(row) ?? undefined}>
                                        Sounds like <a href={`#/song/${row.songId}`}>{row.songTitle}</a>
                                    </span>
                                    {row.stale && <span className="staleNote" title={STALE_HINT}>edges moved since, may be outdated</span>}
                                    <Evidence evidence={row.evidence} />
                                </div>
                                <div className="where">
                                    <a href={href} title={`${row.sessionFolder}: open this region in the player`}>
                                        {[formatDay(row.recordedAt), sessionName(row)].filter(Boolean).join(' · ')}
                                    </a>
                                    <span className="takeTimes">
                                        {formatRange(row.startSeconds, row.endSeconds)} · {formatLength(row.startSeconds, row.endSeconds)} long
                                    </span>
                                </div>
                                <div className="actions">
                                    {state.done === 'accepted' && <span className="outcome">Labelled “{row.songTitle}”</span>}
                                    {state.done === 'rejected' && <>
                                        <span className="outcome">Marked not a song</span>
                                        <button className="btn" disabled={state.busy} onClick={() => undoReject(row)}>Undo</button>
                                    </>}
                                    {state.done === 'changed' && <span className="outcome changed">{state.message}</span>}
                                    {!state.done && track &&
                                        <button className="btn" aria-pressed={preview === row.regionId}
                                            title={`Hear ${track.name ?? track.file} alone, from the start of the region`}
                                            onClick={() => setPreview(p => p === row.regionId ? null : row.regionId)}>
                                            {preview === row.regionId ? 'Stop' : 'Listen'}
                                        </button>}
                                    <a className="btn" href={href} title="Open this region in the player">Open</a>
                                    {!state.done && <>
                                        <button className="btn" disabled={state.busy} onClick={() => reject(row)}
                                            title="A jam, noodling, talking or tuning: hide it and don't suggest it again">Not a song</button>
                                        <button className="btn primary" disabled={state.busy} onClick={() => accept(row)}
                                            title={`Label this region "${row.songTitle}"`}>Looks right</button>
                                    </>}
                                </div>
                                {preview === row.regionId && track && !state.done &&
                                    <TakePreview key={row.regionId} src={streamUrl(row.sessionId, track.file)} name={track.name ?? track.file}
                                        startSeconds={row.startSeconds} endSeconds={row.endSeconds} />}
                                {state.error && <div className="rowError" role="alert">{state.error}</div>}
                            </li>
                        );
                    })}
                </ul>}
            {rows !== null && left > 0 &&
                <p className="moreRow">
                    <button className="btn" disabled={loadingMore} onClick={more}>{loadingMore ? 'Loading…' : `Show more (${left} left)`}</button>
                </p>}

            <h3>Unnamed repeats{groups !== null && groups.length > 0 && <span className="count">{groups.length}</span>}</h3>
            <p className="reviewIntro">
                Regions that sound like each other and like no song named so far: probably takes of one song that has no
                title yet. Name it once and untick the takes that don't belong.
            </p>
            {groupNote &&
                <p className="groupNote" role="status">
                    {groupNote.text}{groupNote.songId !== undefined && <> <a href={`#/song/${groupNote.songId}`}>Open the song</a></>}
                </p>}
            {groupsError && <p className="loadError">Couldn't load the groups: {groupsError} <button className="btn" onClick={loadGroups}>Retry</button></p>}
            {groups === null && !groupsError && <p className="empty">Loading groups…</p>}
            {groups !== null && groups.length === 0 &&
                <p className="empty">No unnamed repeats yet. They appear after a session is analysed.</p>}
            {(groups ?? []).map(g =>
                <section key={g.groupId} className="groupCard">
                    <header>
                        <strong>{g.takes.length} takes that sound alike</strong>
                        {naming !== g.groupId &&
                            <button className="btn primary" onClick={() => { setNaming(g.groupId); setGroupNote(null); }}>Name this song…</button>}
                    </header>
                    {naming === g.groupId
                        ? <NameGroupForm groupId={g.groupId} takes={g.takes} songs={songs}
                            onNamed={onNamed}
                            onChanged={text => { setNaming(null); setGroupNote({ text }); loadGroups(); }}
                            onCancel={() => setNaming(null)} />
                        : <ul className="groupTakes">
                            {g.takes.map(t =>
                                <li key={t.regionId}>
                                    <span className="takeInfo">
                                        <span className="takeDay">{takeDay(t)}</span>
                                        <span className="takeSession" title={t.sessionFolder}>{t.recordedAt !== null ? sessionName(t) : ''}</span>
                                        <span className="takeTimes">{formatRange(t.startSeconds, t.endSeconds)}</span>
                                        <span className="takeLength">{formatLength(t.startSeconds, t.endSeconds)}</span>
                                    </span>
                                    <span className="takeOpen">
                                        <a href={sessionHref(t.sessionId, t.startSeconds)} title="Open this take in the player">Open</a>
                                    </span>
                                </li>
                            )}
                        </ul>}
                </section>
            )}
        </div>
    );
}

// One track of the region, alone, from the region's start to its end: enough
// to tell a take from noodling without opening the session. One <audio> for
// the whole page (only the row being listened to has it), and nothing is
// fetched until it is asked for.
function TakePreview(props: { src: string, name: string, startSeconds: number, endSeconds: number }) {
    const ref = useRef<HTMLAudioElement>(null);
    const [failed, setFailed] = useState(false);

    // an <audio> taken out of the page keeps playing and loading: stop it for good
    useEffect(() => {
        const el = ref.current;
        return () => {
            if (!el)
                return;
            el.pause();
            el.removeAttribute('src');
            el.load();
        };
    }, []);

    return (
        <div className="takePreview">
            <span>{props.name} alone, from {formatClock(props.startSeconds)}</span>
            {/* #t= starts it at the region where the browser supports media fragments; the handlers do the same where it doesn't */}
            <audio ref={ref} controls autoPlay preload="auto" src={`${props.src}#t=${props.startSeconds},${props.endSeconds}`}
                onLoadedMetadata={e => {
                    if (e.currentTarget.currentTime < props.startSeconds)
                        e.currentTarget.currentTime = props.startSeconds;
                }}
                onTimeUpdate={e => {
                    if (e.currentTarget.currentTime >= props.endSeconds)
                        e.currentTarget.pause();
                }}
                onError={() => setFailed(true)} />
            {failed && <span className="rowError">Couldn't play it. Open the region in the player instead.</span>}
        </div>
    );
}
