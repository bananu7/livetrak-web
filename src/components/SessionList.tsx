import { useEffect, useMemo, useState } from 'react'
import type { SessionSummary } from '../../backend/src/api/types'
import { listSessions } from '../api'
import { sessionHash } from '../sessionLink'
import { formatLength, groupByYear, matchesFilter, recordedDate } from '../sessions/sessionList'
import './SessionList.css'

export type SessionListProps = {
    pickSession: (id: number) => void,
}

const plural = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

export function SessionList(props: SessionListProps) {
    const [sessions, setSessions] = useState<SessionSummary[]|null>(null);
    const [error, setError] = useState<string|null>(null);
    const [filter, setFilter] = useState('');

    useEffect(() => {
        listSessions()
            .then(setSessions)
            .catch(e => setError(e instanceof Error ? e.message : String(e)));
    }, []);

    const groups = useMemo(
        () => groupByYear((sessions ?? []).filter(s => matchesFilter(s, filter))),
        [sessions, filter]);

    let body;
    if (error)
        body = <p className="loadError">Couldn't load sessions: {error}</p>;
    else if (!sessions)
        body = <p className="empty">Loading sessions...</p>;
    else if (sessions.length === 0)
        body = <p className="empty">No sessions yet.</p>;
    else if (groups.length === 0)
        body = <p className="empty">No sessions match that filter.</p>;
    else
        body = (
            <table className="sessionTable">
                <thead>
                    <tr><th>Recorded</th><th className="n len">Length</th><th>Songs</th><th className="n">Tracks</th><th aria-hidden="true"></th></tr>
                </thead>
                {groups.map(g =>
                    <tbody key={g.year}>
                        <tr className="year">
                            <th colSpan={5} scope="rowgroup">{g.year}<span>{plural(g.sessions.length)}</span></th>
                        </tr>
                        {g.sessions.map(s => {
                            const date = recordedDate(s);
                            return (
                                <tr key={s.id} tabIndex={0} title={s.folder}
                                    onClick={() => props.pickSession(s.id)}
                                    onKeyDown={e => { if (e.key === 'Enter') props.pickSession(s.id); }}>
                                    <td className="date">
                                        <a href={sessionHash(s.id)} tabIndex={-1}>
                                            {date ?? <span className="undated">{s.folder}</span>}
                                        </a>
                                        {s.goldenAt !== null &&
                                            <span className="goldenMark" title="Checked by hand from end to end: every song labelled, with the right bounds">golden</span>}
                                    </td>
                                    <td className="n len">{formatLength(s.durationSeconds)}</td>
                                    <td className="songs">
                                        {s.songTitles.length > 0
                                            ? <div className="chips">{s.songTitles.map(t => <span className="chip" key={t}>{t}</span>)}</div>
                                            : <span className="noSongs">No songs tagged</span>}
                                    </td>
                                    <td className={'n tracks' + (s.trackCount ? '' : ' zero')}>{s.trackCount}</td>
                                    <td className="go" aria-hidden="true">›</td>
                                </tr>
                            );
                        })}
                    </tbody>
                )}
            </table>
        );

    return (
        <section className="sessionList">
            <div className="toolbar">
                <h1>Sessions{sessions && sessions.length > 0 && <span className="count">{sessions.length}</span>}</h1>
                <label className="search">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                        <circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" strokeLinecap="round" />
                    </svg>
                    <input type="search" placeholder="Filter by song" aria-label="Filter sessions by song"
                        value={filter} onChange={e => setFilter(e.target.value)} />
                </label>
            </div>
            <div className="sessionCard">{body}</div>
        </section>
    );
}
