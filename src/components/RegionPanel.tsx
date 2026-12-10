import { FormEvent, useEffect, useState } from 'react';
import type { SessionRegion, Song } from '../../backend/src/api/types';
import { createRegion, createSong, deleteRegion, patchRegion } from '../api';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { canSplit, findSong, formatBpm, nextRegion, regionAt, isUnreviewed, newRegionBounds, regionLabel } from '../regions/regions';
import './RegionPanel.css';

export type RegionPanelProps = {
    sessionId: number,
    regions: SessionRegion[],
    selected: SessionRegion | null,
    canEdit: boolean,
    // all songs, for labelling; editors only
    songs: Song[],
    projectTime: number,
    projectLength: number,
    // whether the timeline shows just the selected region
    zoomed: boolean,
    onZoom: (zoomed: boolean) => void,
    onSelect: (id: number | null) => void,
    onSeek: (time: number) => void,
    onRegionSaved: (region: SessionRegion) => void,
    onRegionDeleted: (id: number) => void,
    onSongCreated: (song: Song) => void,
    // the selected region's song mix
    songMix: {
        // null: none saved
        saved: { authorName: string | null, updatedAt: string } | null,
        // the mixer is on it now
        playing: boolean,
        // ...with changes not saved yet
        modified: boolean,
    },
    songMixesOn: boolean,
    onSongMixesOn: (on: boolean) => void,
    onSaveSongMix: (region: SessionRegion) => Promise<void>,
    onRemoveSongMix: (region: SessionRegion) => Promise<void>,
    onRevertSongMix: () => void,
};

// Details of the selected song region and, for editors, the tools to review it:
// label it, move its edges to the playhead, confirm or delete it, or add one.
export function RegionPanel(props: RegionPanelProps) {
    const r = props.selected;
    const [title, setTitle] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        setTitle(r?.songTitle ?? '');
        setError(null);
    }, [r?.id, r?.songTitle]);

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

    const patch = (id: number, body: Parameters<typeof patchRegion>[1]) =>
        run(async () => props.onRegionSaved(await patchRegion(id, body)));

    const saveLabel = (e: FormEvent) => {
        e.preventDefault();
        if (!r)
            return;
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

    const addRegion = () => {
        const bounds = newRegionBounds(props.regions, props.projectTime, props.projectLength);
        if (!bounds) {
            const inside = regionAt(props.regions, props.projectTime);
            setError(inside
                ? `The playhead is inside "${regionLabel(inside)}": move it to a gap, or select that region and split it`
                : 'No room for a region here');
            return;
        }
        run(async () => {
            const created = await createRegion(props.sessionId, bounds);
            props.onRegionSaved(created);
            props.onSelect(created.id);
        });
    };

    // Two songs detected as one: end this region at the playhead and start a
    // new, unlabelled one there that runs to the old end.
    const split = () => {
        if (!r)
            return;
        const at = round(props.projectTime);
        run(async () => {
            props.onRegionSaved(await patchRegion(r.id, { endSeconds: at }));
            const second = await createRegion(props.sessionId, { startSeconds: at, endSeconds: r.endSeconds });
            props.onRegionSaved(second);
            props.onSelect(second.id);
        });
    };

    // One song detected as two: stretch this region over the next one and
    // drop that. A label on either survives (this one's if both have one).
    const next = r ? nextRegion(props.regions, r) : null;
    const merge = () => {
        if (!r || !next)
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

    const remove = () => {
        if (!r || !window.confirm(`Delete the region "${regionLabel(r)}" (${formatProjectTime(r.startSeconds)})?`))
            return;
        run(async () => {
            await deleteRegion(r.id);
            props.onRegionDeleted(r.id);
        });
    };

    const removeMix = () => {
        if (!r || !window.confirm(`Remove the mix saved for "${regionLabel(r)}"?`))
            return;
        run(() => props.onRemoveSongMix(r));
    };

    const t = props.projectTime;
    const mix = props.songMix;
    const unreviewed = props.regions.filter(isUnreviewed).length;

    return (
        <div className="regionPanel">
            <div className="regionSummary">
                {props.regions.length === 0
                    ? <span>No song regions yet{props.canEdit ? '' : ' - they appear once the session is analysed'}.</span>
                    : <span>{props.regions.length} regions{unreviewed > 0 && `, ${unreviewed} not reviewed`}</span>}
                {props.canEdit && <button disabled={busy} onClick={addRegion}>Add region at playhead</button>}
                <label className="songMixesToggle" title="Switch the mixer to each song's saved mix while it plays">
                    <input type="checkbox" checked={props.songMixesOn} onChange={e => props.onSongMixesOn(e.target.checked)} />
                    Song mixes
                </label>
            </div>

            {r &&
                <div className="regionDetail">
                    <div className="regionHeader">
                        <strong>{regionLabel(r)}</strong>
                        <span className="regionTimes">{formatProjectTime(r.startSeconds)} – {formatProjectTime(r.endSeconds)}</span>
                        {formatBpm(r.bpm) && <span className="regionTempo">{formatBpm(r.bpm)}</span>}
                        <span className={isUnreviewed(r) ? 'regionStatus unreviewed' : 'regionStatus'}>
                            {isUnreviewed(r) ? 'detected, not reviewed' : r.source === 'auto' ? 'detected, reviewed' : 'added by hand'}
                        </span>
                        <button onClick={() => props.onSeek(r.startSeconds)}>Play from start</button>
                        <button
                            onClick={() => props.onZoom(!props.zoomed)}
                            aria-pressed={props.zoomed}
                            title={props.zoomed
                                ? 'Show the whole session in the timeline again'
                                : 'Show just this song in the timeline, with its tempo'}
                        >{props.zoomed ? 'Show whole session' : 'Zoom to song'}</button>
                        <button className="close" title="Close" onClick={() => props.onSelect(null)}>✕</button>
                    </div>

                    <div className="regionMix">
                        <span>
                            {mix.saved
                                ? <>Song mix saved{mix.saved.authorName && ` by ${mix.saved.authorName}`}, {new Date(mix.saved.updatedAt).toLocaleDateString()}
                                    {mix.playing ? (mix.modified ? ' - playing, with unsaved changes' : ' - playing') : props.songMixesOn ? '' : ' - song mixes are off'}</>
                                : 'No song mix: the mixer stays as it is for this song'}
                        </span>
                        {props.canEdit && (!mix.saved || mix.modified || !mix.playing) &&
                            <button disabled={busy} onClick={() => run(() => props.onSaveSongMix(r))}
                                title="Everyone hears this song with the mixer as it is now">
                                {mix.saved ? 'Update song mix' : 'Save mixer as song mix'}
                            </button>}
                        {mix.modified &&
                            <button disabled={busy} onClick={props.onRevertSongMix} title="Back to the saved song mix">Revert</button>}
                        {props.canEdit && mix.saved &&
                            <button disabled={busy} className="danger" onClick={removeMix}>Remove mix</button>}
                    </div>

                    {props.canEdit &&
                        <div className="regionTools">
                            <form onSubmit={saveLabel}>
                                <input
                                    list="regionSongs"
                                    value={title}
                                    placeholder="Song title"
                                    onChange={e => setTitle(e.target.value)}
                                    disabled={busy}
                                />
                                <datalist id="regionSongs">
                                    {props.songs.map(s => <option key={s.id} value={s.title} />)}
                                </datalist>
                                <button type="submit" disabled={busy || title.trim() === (r.songTitle ?? '')}>
                                    {busy ? 'Saving…' : title.trim() === '' ? (r.songTitle ? 'Clear label' : 'Label') : findSong(props.songs, title) ? 'Label' : 'New song'}
                                </button>
                            </form>
                            <button disabled={busy || !canSplit(r, t)} onClick={split}
                                title="Two songs in one: end this region at the playhead and start a new one">Split at {formatProjectTime(t)}</button>
                            <button disabled={busy || t >= r.endSeconds || round(t) === r.startSeconds} onClick={() => patch(r.id, { startSeconds: round(t) })}
                                title="Move the start to the playhead">Start ← {formatProjectTime(t)}</button>
                            <button disabled={busy || t <= r.startSeconds || round(t) === r.endSeconds} onClick={() => patch(r.id, { endSeconds: round(t) })}
                                title="Move the end to the playhead">End ← {formatProjectTime(t)}</button>
                            {next &&
                                <button disabled={busy} onClick={merge}
                                    title={`One song, not two: extend this region over "${regionLabel(next)}" (${formatProjectTime(next.startSeconds)})`}>Merge with next</button>}
                            {isUnreviewed(r) &&
                                <button disabled={busy} onClick={() => patch(r.id, { confirm: true })}>Looks right</button>}
                            <button disabled={busy} className="danger" onClick={remove}>Delete</button>
                        </div>
                    }
                </div>
            }
            {error && <div className="regionError">{error}</div>}
        </div>
    );
}

function round(seconds: number): number {
    return Math.round(seconds * 10) / 10;
}
