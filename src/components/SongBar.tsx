import { FormEvent, useEffect, useState } from 'react';
import type { SessionRegion, Song } from '../../backend/src/api/types';
import { createRegion, createSong, deleteRegion, patchRegion, rejectRegion } from '../api';
import { formatProjectTime } from '../zoom/formatProjectTime';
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

    useEffect(() => {
        setTitle(r.songTitle ?? '');
        setError(null);
    }, [r.id, r.songTitle]);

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
        run(async () => {
            const wanted = title.trim();
            let songId: number | null = null;
            if (wanted !== '') {
                let song = findSong(props.songs, wanted);
                if (!song) {
                    song = await createSong(wanted);
                    props.onSongCreated(song);
                }
                songId = song.id;
            }
            props.onRegionSaved(await patchRegion(r.id, { songId }));
        });
    };

    const confirm = () => run(async () => props.onRegionSaved(await patchRegion(r.id, { confirm: true })));

    // Two songs detected as one: end this one at the playhead and start a new,
    // unlabelled one there that runs to the old end.
    const split = () => {
        const at = Math.round(props.projectTime * 10) / 10;
        run(async () => {
            props.onRegionSaved(await patchRegion(r.id, { endSeconds: at }));
            const second = await createRegion(props.sessionId, { startSeconds: at, endSeconds: r.endSeconds });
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
            await deleteRegion(next.id);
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
            await rejectRegion(r.id);
            props.onRegionRejected(r);
        });
    };

    const remove = () => {
        if (!window.confirm(deletePrompt(r, formatProjectTime(r.startSeconds))))
            return;
        run(async () => {
            await deleteRegion(r.id);
            props.onRegionDeleted(r.id);
        });
    };

    const bounds = props.draft ?? r;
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
                    <button className="btn" disabled={busy || !canSplit(r, props.projectTime)} onClick={split}>Split at playhead</button>
                    <button className="btn" disabled={busy || !next} onClick={merge}>Merge with next</button>
                    <button className="btn" disabled={busy} onClick={reject}
                        title="A jam, noodling, talking or tuning: hide it and don't suggest it again">Not a song</button>
                    <button className="btn danger" disabled={busy} onClick={remove}
                        title="A region made by mistake: remove it for good">Delete</button>
                    {suggested && <button className="btn" disabled={busy} onClick={confirm}>Looks right</button>}
                    <button className="btn primary" disabled={busy} onClick={props.onDone}>Done</button>
                </>
                : <>
                    <span className="reviewState"><span className="unreviewedDot" />{suggested ? 'Suggested' : 'Not reviewed'}</span>
                    <strong className="songName">{regionLabel(r)}</strong>
                    {times}
                    <span className="spacer" />
                    <button className="btn" disabled={busy} onClick={props.onEdit}>Edit</button>
                    {suggested && <button className="btn primary" disabled={busy} onClick={confirm}>Looks right</button>}
                </>}
            {(error ?? props.dragError) && <div className="songBarError">{error ?? props.dragError}</div>}
        </div>
    );
}
