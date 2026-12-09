import { useEffect, useState } from 'react'
import type { SessionSummary } from '../../backend/src/api/types'
import { listSessions } from '../api'
import './FolderList.css'

export type SessionListProps = {
    pickSession: (id: number) => void,
}

// "2026-12-06 10:43" in the browser's time zone; the folder name if undated
function sessionLabel(s: SessionSummary): string {
    if (!s.recordedAt)
        return s.folder;
    const d = new Date(s.recordedAt);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SessionList(props: SessionListProps) {
    const [sessions, setSessions] = useState<SessionSummary[]|null>(null);
    const [error, setError] = useState<string|null>(null);

    useEffect(() => {
        listSessions()
            .then(setSessions)
            .catch(e => setError(e instanceof Error ? e.message : String(e)));
    }, []);

    if (error)
        return <p className="loadError">Couldn't load sessions: {error}</p>;
    if (!sessions)
        return <span>Loading sessions...</span>;

    // newest first, as the API returns them
    return (
        <ul className="folderList">
            {sessions.map(s =>
                <li onClick={() => props.pickSession(s.id)} key={s.id} title={s.folder}>
                    {sessionLabel(s)}
                    {s.title && <> · <strong>{s.title}</strong></>}
                    {s.songTitles.length > 0 && <span className="songs"> · {s.songTitles.join(', ')}</span>}
                </li>
            )}
        </ul>
    );
}
