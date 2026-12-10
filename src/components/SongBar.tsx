import { FormEvent, useEffect, useState } from 'react';
import type { SessionRegion, Song } from '../../backend/src/api/types';
import { ApiError, createRegion, deleteRegion, patchRegion, rejectRegion } from '../api';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { labelRegion } from '../regions/labelRegion';
import { canSplit, deletePrompt, findSong, isUnreviewed, nextRegion, regionLabel, rejectPrompt } from '../regions/regions';
import type { Bounds } from '../player/playerState';
import './SongBar.css';

export type SongBarProps = {
    sessionId: number,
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
};

// Under the timeline, for editors, only when a song needs something: a guess
// to review, or edit mode (title, split, merge, not a song, delete; the edges are dragged
// on the timeline).
export function SongBar(props: SongBarProps) {
    const r = props.region;
    const [title, setTitle] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // a split whose first half was saved and whose second wasn't, to finish on a retry
    const [halfSplit, setHalfSplit] = useState<{ regionId: number, at: number, endSeconds: number } | null>(null);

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
    const reject = () => {
        if (!window.confirm(rejectPrompt(r, formatProjectTime(r.startSeconds))))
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
                            {props.songs.map(s => <option key={s.id} value={s.title} />)}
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
                    <button className="btn" disabled={busy || edgeBusy} onClick={reject}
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
                    <span className="reviewState"><span className="unreviewedDot" />{suggested ? 'Suggested' : 'Not reviewed'}</span>
                    <strong className="songName">{regionLabel(r)}</strong>
                    {times}
                    <span className="spacer" />
                    <button className="btn" disabled={busy} onClick={props.onEdit}>Edit</button>
                    {suggested && <button className="btn primary" disabled={busy} onClick={confirm}>Looks right</button>}
                </>}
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
