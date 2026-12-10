import { useEffect, useState } from 'react'
import type { SongDetail } from '../../backend/src/api/types'
import { ApiError, type Me, getSong } from '../api'
import { formatBpm } from '../regions/regions'
import { formatClock, formatDay, formatLength, formatRange, sessionHref, sessionName, takeOf } from '../songs/songs'
import { SongAttachments } from './SongAttachments'
import './Songs.css'

export type SongPageProps = {
    songId: number,
    me: Me,
}

export function SongPage({ songId, me }: SongPageProps) {
    const [song, setSong] = useState<SongDetail|null>(null);
    const [error, setError] = useState<string|null>(null);

    useEffect(() => {
        setSong(null);
        setError(null);
        getSong(songId)
            .then(setSong)
            .catch(e => setError(e instanceof ApiError && e.status === 404 ? 'no such song'
                : e instanceof Error ? e.message : String(e)));
    }, [songId]);

    useEffect(() => {
        if (song)
            document.title = `${song.title} - livetrak-web`;
    }, [song]);

    if (error)
        return <p className="loadError">Couldn't load the song: {error}</p>;
    if (!song)
        return <span>Loading song...</span>;

    return (
        <div className="songPage">
            <h2>{song.title}</h2>
            {song.notes && <p className="songText">{song.notes}</p>}

            <SongAttachments songId={song.id} me={me} />

            <h3>Takes ({song.takes.length})</h3>
            {song.takes.length === 0 ? <p className="empty">No takes yet.</p> :
                <table>
                    <thead>
                        <tr><th>date</th><th>session</th><th>time</th><th>length</th><th>tempo</th><th></th></tr>
                    </thead>
                    <tbody>
                        {song.takes.map(t =>
                            <tr key={t.regionId}>
                                <td>{formatDay(t.recordedAt) ?? '–'}</td>
                                <td><a href={sessionHref(t.sessionId, t.startSeconds)} title={`${t.sessionFolder}: play this take`}>{sessionName(t)}</a></td>
                                <td>{formatRange(t.startSeconds, t.endSeconds)}</td>
                                <td>{formatLength(t.startSeconds, t.endSeconds)}</td>
                                <td>{formatBpm(t.bpm) ?? '–'}</td>
                                <td>{!t.confirmed && <span className="unconfirmed" title="the analysis worker's guess; nobody has confirmed it">unconfirmed</span>}</td>
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            <h3>Notes for this song</h3>
            {song.sessionNotes.length === 0 ? <p className="empty">No notes yet.</p> :
                <ul className="songNotes">
                    {song.sessionNotes.map(n => {
                        const take = takeOf(song, n);
                        return (
                            <li key={n.id}>
                                <p className="noteBody">{n.body}</p>
                                <p className="noteMeta">
                                    {n.authorName ?? 'deleted user'}
                                    {' · '}
                                    <a href={sessionHref(n.sessionId, n.atSeconds ?? take?.startSeconds)} title={n.sessionFolder}>
                                        {[formatDay(n.recordedAt), sessionName(n)].filter(Boolean).join(' ')}
                                    </a>
                                    {n.atSeconds !== null && <> · at {formatClock(n.atSeconds)}</>}
                                    {take && <> · take {formatRange(take.startSeconds, take.endSeconds)}</>}
                                </p>
                            </li>
                        );
                    })}
                </ul>
            }
        </div>
    );
}
