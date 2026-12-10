import { useState } from 'react';
import type { SessionTrack } from '../../backend/src/api/types';
import { saveTracks } from '../api';
import './TrackListEditor.css';

export type TrackListEditorProps = {
    sessionId: number,
    folder: string,
    // all of the session's tracks, hidden ones included, as the API orders them
    tracks: SessionTrack[],
    onSaved: (tracks: SessionTrack[]) => void,
    onCancel: () => void,
};

type Row = { id: number, file: string, name: string, included: boolean };

// Edits which tracks are mixer channels, their names and their order, and
// saves them for everyone (the next uploaded session starts from this list).
export function TrackListEditor(props: TrackListEditorProps) {
    const [rows, setRows] = useState<Row[]>(() =>
        props.tracks.map(t => ({ id: t.id, file: t.file, name: t.name, included: !t.hidden })));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string|null>(null);

    const update = (i: number, patch: Partial<Row>) => {
        setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r));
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
    };

    const included = rows.filter(r => r.included).length;
    const blankName = rows.some(r => r.name.trim() === '');

    const save = async () => {
        setSaving(true);
        setError(null);
        try {
            const saved = await saveTracks(props.sessionId, {
                tracks: rows.map(r => ({ id: r.id, name: r.name.trim(), hidden: !r.included })),
            });
            props.onSaved(saved);
        } catch (e) {
            setError(e instanceof DOMException && e.name === 'TimeoutError'
                ? 'the server took too long to answer, try again'
                : e instanceof Error ? e.message : String(e));
            setSaving(false);
        }
    };

    return (
        <div className="trackListEditor">
            <h2>Track list for <code>{props.folder}</code></h2>
            <p className="note">
                Unticked tracks are left out of the mixer. Saved for everyone; sessions
                uploaded later start from this list.
            </p>

            {rows.length === 0
                ? <p className="warning">This session has no tracks.</p>
                : <table>
                    <thead>
                        <tr><th>Use</th><th>File</th><th>Name</th><th>Order</th></tr>
                    </thead>
                    <tbody>
                        {rows.map((r, i) =>
                            <tr key={r.id} className={r.included ? '' : 'excluded'}>
                                <td>
                                    <input type="checkbox" checked={r.included}
                                        aria-label={`Use ${r.file}`}
                                        onChange={e => update(i, { included: e.target.checked })} />
                                </td>
                                <td><code>{r.file}</code></td>
                                <td>
                                    <input type="text" value={r.name} maxLength={12}
                                        aria-label={`Name for ${r.file}`}
                                        onChange={e => update(i, { name: e.target.value })} />
                                </td>
                                <td className="order">
                                    <button type="button" aria-label={`Move ${r.file} up`} disabled={i === 0} onClick={() => move(i, -1)}>▲</button>
                                    <button type="button" aria-label={`Move ${r.file} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>▼</button>
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            {blankName && <p className="warning">Every track needs a name.</p>}
            {error && <p className="warning" role="alert">Couldn't save: {error}</p>}

            <div className="actions">
                <button type="button" onClick={props.onCancel} disabled={saving}>Cancel</button>
                <button type="button" className="primary" disabled={saving || included === 0 || blankName}
                    onClick={save}>
                    {saving ? 'Saving…' : `Save ${included} track${included === 1 ? '' : 's'}`}
                </button>
            </div>
        </div>
    );
}
