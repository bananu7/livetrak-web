import { FormEvent, useEffect, useState } from 'react';
import type { GroupTake, NameGroupResult, SessionRegion, Song } from '../../backend/src/api/types';
import { ApiError, acceptSuggestion, createRegion, deleteRegion, patchRegion, rejectRegion } from '../api';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { labelRegion } from '../regions/labelRegion';
import { canSplit, deletePrompt, findSong, isUnreviewed, nextRegion, regionLabel, rejectPrompt } from '../regions/regions';
import { acceptOutcome, pickerSongs, repeatsSentence, scoreHint, shownSuggestion, STALE_HINT, takeLinkText } from '../suggestions/suggestions';
import { sessionHref } from '../songs/songs';
import type { Bounds } from '../player/playerState';
import { NameGroupForm } from './NameGroupForm';
import { Evidence } from './SuggestionEvidence';
import './SongBar.css';

export type SongBarProps = {
    sessionId: number,
    // this session, as the takes of a group are listed (GroupTake)
    session: Pick<GroupTake, 'sessionFolder' | 'sessionTitle' | 'recordedAt'>,
    region: SessionRegion,
    regions: SessionRegion[],
    // all songs, for the title field's suggestions
    songs: Song[],
    editing: boolean,
    // the edges while one is being dragged on the timeline
    draft: Bounds | null,
    // saving a dragged edge failed
    dragError: string | null,
    // a dragged edge is being saved; a draft with dragError and no save in flight failed and is unsaved
    savingEdge: boolean,
    onSaveEdge: () => void,
    onDiscardEdge: () => void,
    projectTime: number,
    onEdit: () => void,
    onDone: () => void,
    onSelect: (id: number | null) => void,
    onRegionSaved: (region: SessionRegion) => void,
    onRegionDeleted: (id: number) => void,
    // marked "not a song": hidden, but kept on the server
    onRegionRejected: (region: SessionRegion) => void,
    onSongCreated: (song: Song) => void,
    // a group of unnamed takes was named: some of this session's regions carry the song now
    onGroupNamed: (result: NameGroupResult) => void,
    // Reads the region again from the server and puts it in the session;
    // undefined if it is gone (it is then taken out of the session).
    onRefreshRegion: (id: number) => Promise<SessionRegion | undefined>,
};

// Under the timeline, for editors, only when a song needs something: a guess
// to review, or edit mode (title, split, merge, not a song, delete; the edges are dragged
// on the timeline).
//
// A region nobody labelled may come with the analysis's suggestion: "sounds
// like <song>", or "repeats in N other takes". It is only ever offered: one
// click accepts it, one click says "not a song", and what is known about who
// plays in the region is spelled out next to it, because audio that sounds
// like a song is often the band trying its parts and not a take.
export function SongBar(props: SongBarProps) {
    const r = props.region;
    const [title, setTitle] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // a split whose first half was saved and whose second wasn't, to finish on a retry
    const [halfSplit, setHalfSplit] = useState<{ regionId: number, at: number, endSeconds: number } | null>(null);
    // the "Name this song…" form of a group of unnamed takes is open
    const [naming, setNaming] = useState(false);
    // what changed on the server when a suggestion couldn't be accepted or a group named
    const [notice, setNotice] = useState<string | null>(null);

    useEffect(() => {
        setNaming(false);
        setNotice(null);
    }, [r.id]);

    useEffect(() => {
        setTitle(r.songTitle ?? '');
        setError(null);
    }, [r.id, r.songTitle]);

    // A failed action leaves the bar as it was (the typed title included) with
    // the error under it, and the same button tries again. So every action
    // below has to be safe to repeat after failing half way.
    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    const saveLabel = (e: FormEvent) => {
        e.preventDefault();
        run(async () => props.onRegionSaved(await labelRegion({
            regionId: r.id, title, songs: props.songs, onSongCreated: props.onSongCreated,
        })));
    };

    // "Gone already" counts as done: a delete that timed out here may have
    // happened on the server, and the retry then finds nothing.
    const unlessGone = async (action: Promise<void>) => {
        try {
            await action;
        } catch (e) {
            if (!(e instanceof ApiError && e.status === 404))
                throw e;
        }
    };

    const confirm = () => run(async () => props.onRegionSaved(await patchRegion(r.id, { confirm: true })));

    // The suggestion, for a region without a label of its own.
    const offer = r.songTitle === null ? shownSuggestion(r) : null;
    const known = offer?.state === 'known' ? offer : null;
    const repeats = offer?.state === 'repeats-unnamed' ? offer : null;

    // "Looks right" on a suggestion. Refused (the suggestion is another song by
    // now, or the region has a song or is gone): the region is read again, and
    // either it carries the song already (an earlier click that timed out here
    // got through) or a line says what changed.
    const accept = () => {
        if (!known || known.songId === null)
            return;
        const songId = known.songId;
        setNotice(null);
        run(async () => {
            try {
                props.onRegionSaved(await acceptSuggestion(r.id, songId));
            } catch (e) {
                if (!(e instanceof ApiError && (e.status === 409 || e.status === 404)))
                    throw e;
                const outcome = acceptOutcome(await props.onRefreshRegion(r.id), songId);
                if (!outcome.done)
                    setNotice(outcome.message);
            }
        });
    };

    const groupTakes: GroupTake[] = repeats
        ? [{ regionId: r.id, sessionId: props.sessionId, ...props.session, startSeconds: r.startSeconds, endSeconds: r.endSeconds },
            ...repeats.groupTakes]
        : [];

    // Two songs detected as one: end this one at the playhead and start a new,
    // unlabelled one there that runs to the old end.
    // If the second request fails, this region already ends at the playhead:
    // the retry only adds the missing half, up to the end remembered here
    // (unless the region's end was moved since).
    const pendingSplit = halfSplit?.regionId === r.id && halfSplit.at === r.endSeconds ? halfSplit : null;
    const split = () => {
        const at = pendingSplit?.at ?? Math.round(props.projectTime * 10) / 10;
        const endSeconds = pendingSplit?.endSeconds ?? r.endSeconds;
        run(async () => {
            if (!pendingSplit) {
                props.onRegionSaved(await patchRegion(r.id, { endSeconds: at }));
                setHalfSplit({ regionId: r.id, at, endSeconds });
            }
            const second = await createRegion(props.sessionId, { startSeconds: at, endSeconds });
            setHalfSplit(null);
            props.onRegionSaved(second);
            props.onSelect(second.id);
        });
    };

    // One song detected as two: stretch this one over the next and drop that.
    // A label on either survives (this one's if both have one).
    const next = nextRegion(props.regions, r);
    const merge = () => {
        if (!next)
            return;
        run(async () => {
            const songId = r.songId ?? next.songId;
            props.onRegionSaved(await patchRegion(r.id, {
                endSeconds: Math.max(r.endSeconds, next.endSeconds),
                ...(songId !== r.songId ? { songId } : {}),
            }));
            await unlessGone(deleteRegion(next.id));
            props.onRegionDeleted(next.id);
            props.onSelect(r.id);
        });
    };

    // Two ways out for a region. "Not a song" keeps it, hidden, as an example
    // of what isn't one (a jam, talking, tuning), so it isn't suggested again;
    // "Delete" is for a region that was a mistake, and leaves no trace.
    const reject = (ask = true) => {
        if (ask && !window.confirm(rejectPrompt(r, formatProjectTime(r.startSeconds))))
            return;
        run(async () => {
            await unlessGone(rejectRegion(r.id));
            props.onRegionRejected(r);
        });
    };

    const remove = () => {
        if (!window.confirm(deletePrompt(r, formatProjectTime(r.startSeconds))))
            return;
        run(async () => {
            await unlessGone(deleteRegion(r.id));
            props.onRegionDeleted(r.id);
        });
    };

    const bounds = props.draft ?? r;
    // dragged edges that didn't reach the server: nothing else until they are saved or dropped
    const unsavedEdge = props.draft !== null && props.dragError !== null && !props.savingEdge;
    const edgeBusy = props.savingEdge || unsavedEdge;
    const times = <span className="songTimes">{formatProjectTime(bounds.startSeconds)} – {formatProjectTime(bounds.endSeconds)}</span>;
    // a worker's guess with a song on it can be accepted as it is
    const suggested = isUnreviewed(r) && r.songTitle !== null;

    return (
        <div className={props.editing ? 'songBar editing' : 'songBar'}>
            {props.editing
                ? <>
                    <form className="songTitleForm" onSubmit={saveLabel}>
                        <input
                            id="songTitle"
                            list="songTitles"
                            value={title}
                            placeholder="Song title"
                            onChange={e => setTitle(e.target.value)}
                            disabled={busy}
                        />
                        <datalist id="songTitles">
                            {pickerSongs(props.songs, r.suggestion).map(s => <option key={s.id} value={s.title} />)}
                        </datalist>
                        <button type="submit" className="btn" disabled={busy || title.trim() === (r.songTitle ?? '')}>
                            {title.trim() === '' ? 'Clear title' : findSong(props.songs, title) ? 'Label' : 'New song'}
                        </button>
                    </form>
                    {times}
                    <span className="spacer" />
                    <button className="btn" disabled={busy || edgeBusy || !(pendingSplit || canSplit(r, props.projectTime))} onClick={split}>
                        {pendingSplit ? 'Finish the split' : 'Split at playhead'}
                    </button>
                    <button className="btn" disabled={busy || edgeBusy || !next} onClick={merge}>Merge with next</button>
                    <button className="btn" disabled={busy || edgeBusy} onClick={() => reject()}
                        title="A jam, noodling, talking or tuning: hide it and don't suggest it again">Not a song</button>
                    <button className="btn danger" disabled={busy || edgeBusy} onClick={remove}
                        title="A region made by mistake: remove it for good">Delete</button>
                    {suggested && <button className="btn" disabled={busy || edgeBusy} onClick={confirm}>Looks right</button>}
                    <button className="btn primary" disabled={busy || edgeBusy} onClick={props.onDone}
                        title={unsavedEdge ? 'The new edges are not saved yet: save them again or discard the change' : undefined}>
                        {props.savingEdge ? 'Saving…' : 'Done'}
                    </button>
                </>
                : <>
                    <span className="reviewState" title={offer?.stale ? STALE_HINT : undefined}>
                        <span className="unreviewedDot" />
                        {known ? 'Suggestion' : suggested ? 'Suggested' : 'Not reviewed'}
                    </span>
                    {known
                        ? <span className="songName" title={scoreHint(known) ?? undefined}>Sounds like <strong>{known.songTitle}</strong></span>
                        : repeats
                            ? <span className="songName">{repeatsSentence(repeats.groupTakes.length)}</span>
                            : <strong className="songName">{regionLabel(r)}</strong>}
                    {times}
                    <span className="spacer" />
                    <button className="btn" disabled={busy} onClick={props.onEdit}>Edit</button>
                    {/* one click, no question: it comes back from "Not songs" in the Songs tab */}
                    {offer && <button className="btn" disabled={busy} onClick={() => reject(false)}
                        title="A jam, noodling, talking or tuning: hide it and don't suggest it again. It can be brought back from the Songs tab.">Not a song</button>}
                    {suggested && <button className="btn primary" disabled={busy} onClick={confirm}>Looks right</button>}
                    {known && <button className="btn primary" disabled={busy} onClick={accept}
                        title={`Label this region "${known.songTitle}"`}>Looks right</button>}
                    {repeats && <button className="btn primary" disabled={busy || naming} onClick={() => setNaming(true)}
                        title="Give these takes a song title">Name this song…</button>}
                </>}
            {offer &&
                <div className="songBarSuggestion">
                    {props.editing && known &&
                        <span title={scoreHint(known) ?? undefined}>Sounds like <strong>{known.songTitle}</strong></span>}
                    {props.editing && repeats && <span>{repeatsSentence(repeats.groupTakes.length)}</span>}
                    {known && <Evidence evidence={known.evidence} />}
                    {repeats && !naming &&
                        <span className="groupLinks">
                            {repeats.groupTakes.map(t =>
                                <a key={t.regionId} href={sessionHref(t.sessionId, t.startSeconds)}
                                    title={`${t.sessionTitle ?? t.sessionFolder}: open this take`}>{takeLinkText(t)}</a>)}
                        </span>}
                    {offer.stale && <span className="staleNote" title={STALE_HINT}>edges moved since, may be outdated</span>}
                    {props.editing && known &&
                        <button className="btn" disabled={busy || edgeBusy} onClick={accept}
                            title={`Label this region "${known.songTitle}"`}>Looks right</button>}
                    {props.editing && repeats && !naming &&
                        <button className="btn" disabled={busy || edgeBusy} onClick={() => setNaming(true)}>Name this song…</button>}
                </div>}
            {repeats && repeats.groupId !== null && naming &&
                <NameGroupForm
                    groupId={repeats.groupId}
                    takes={groupTakes}
                    hereRegionId={r.id}
                    songs={props.songs}
                    onNamed={result => { setNaming(false); props.onGroupNamed(result); }}
                    onChanged={message => { setNaming(false); setNotice(message); props.onRefreshRegion(r.id).catch(() => { /* the bar keeps what it has */ }); }}
                    onCancel={() => setNaming(false)}
                />}
            {notice && <div className="songBarError" role="status"><span>{notice}</span></div>}
            {(error ?? props.dragError) && <div className="songBarError">
                <span>{error ?? props.dragError}</span>
                {unsavedEdge && error === null && <>
                    <button className="btn" onClick={props.onSaveEdge}>Save again</button>
                    <button className="btn" onClick={props.onDiscardEdge}>Discard the change</button>
                </>}
            </div>}
        </div>
    );
}
