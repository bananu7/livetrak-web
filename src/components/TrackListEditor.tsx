import { useMemo, useState } from 'react';
import { TrackMeta, TrackRow, rowsToTrackList, toTracksJson } from '../tracks/trackList';
import { TrackListSource } from '../tracks/resolveTrackList';
import { folderWebUrl } from '../filebrowser';
import './TrackListEditor.css';

export type TrackListEditorProps = {
    folder: string,
    rows: TrackRow[],
    source: TrackListSource,
    // the folder already has a tracks.json (which may be invalid)
    hasTracksJson: boolean,
    invalidOwnFile: boolean,
    onConfirm: (tracks: TrackMeta[]) => void,
    // only offered when there is a list to go back to
    onCancel?: () => void,
};

function SourceNote(props: { source: TrackListSource }) {
    const s = props.source;
    switch (s.kind) {
        case 'previous':
            return <>Names taken from the <code>tracks.json</code> of the previous rehearsal, <code>{s.folder}</code>.</>;
        case 'generated':
            return s.previous
                ? <>The previous rehearsal, <code>{s.previous}</code>, has no <code>tracks.json</code>, so names were generated from the track files.</>
                : <>No previous rehearsal to copy from, so names were generated from the track files.</>;
        case 'current':
            return <>Editing the track list currently loaded.</>;
    }
}

export function TrackListEditor(props: TrackListEditorProps) {
    const [rows, setRows] = useState<TrackRow[]>(props.rows);
    const [copied, setCopied] = useState(false);

    const tracks = useMemo(() => rowsToTrackList(rows), [rows]);
    const json = useMemo(() => toTracksJson(tracks), [tracks]);

    const update = (i: number, patch: Partial<TrackRow>) => {
        setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r));
        setCopied(false);
    };

    const move = (i: number, delta: number) => {
        setRows(rs => {
            const j = i + delta;
            if (j < 0 || j >= rs.length)
                return rs;
            const next = [...rs];
            [next[i], next[j]] = [next[j], next[i]];
            return next;
        });
        setCopied(false);
    };

    const download = () => {
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = 'tracks.json';
        a.click();
        URL.revokeObjectURL(url);
    };

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(json);
            setCopied(true);
        } catch {
            setCopied(false);
        }
    };

    return (
        <div className="trackListEditor">
            <h2>Track list for <code>{props.folder}</code></h2>

            {props.invalidOwnFile &&
                <p className="warning">This folder's <code>tracks.json</code> couldn't be read, so it was ignored.</p>
            }
            <p className="note"><SourceNote source={props.source} /> Check the names, then load.</p>

            {rows.length === 0
                ? <p className="warning">There are no <code>TRACKxx</code> audio files in this folder.</p>
                : <table>
                    <thead>
                        <tr><th>Use</th><th>File</th><th>Name</th><th>Order</th></tr>
                    </thead>
                    <tbody>
                        {rows.map((r, i) =>
                            <tr key={r.url} className={r.included ? '' : 'excluded'}>
                                <td>
                                    <input type="checkbox" checked={r.included}
                                        aria-label={`Use ${r.url}`}
                                        onChange={e => update(i, { included: e.target.checked })} />
                                </td>
                                <td><code>{r.url}</code>{!r.fromTemplate && props.source.kind === 'previous' && <span className="badge">new</span>}</td>
                                <td>
                                    <input type="text" value={r.name} maxLength={12}
                                        aria-label={`Name for ${r.url}`}
                                        disabled={!r.included}
                                        onChange={e => update(i, { name: e.target.value })} />
                                </td>
                                <td className="order">
                                    <button type="button" aria-label={`Move ${r.url} up`} disabled={i === 0} onClick={() => move(i, -1)}>▲</button>
                                    <button type="button" aria-label={`Move ${r.url} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>▼</button>
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            <div className="actions">
                {props.onCancel && <button type="button" onClick={props.onCancel}>Cancel</button>}
                <button type="button" className="primary" disabled={tracks.length === 0}
                    onClick={() => props.onConfirm(tracks)}>
                    Load {tracks.length} track{tracks.length === 1 ? '' : 's'}
                </button>
            </div>

            <div className="share">
                <p>
                    This list only applies to this session. To keep it for everyone,
                    save <code>tracks.json</code> and upload it to
                    the <a href={folderWebUrl(props.folder)} target="_blank" rel="noreferrer"><code>{props.folder}</code> folder</a>
                    {props.hasTracksJson ? <>, replacing the existing file</> : null}.
                    The next rehearsal will then suggest the same names.
                </p>
                <div className="actions">
                    <button type="button" disabled={tracks.length === 0} onClick={download}>Download tracks.json</button>
                    <button type="button" disabled={tracks.length === 0} onClick={copy}>{copied ? 'Copied' : 'Copy JSON'}</button>
                </div>
                <pre>{json}</pre>
            </div>
        </div>
    );
}
