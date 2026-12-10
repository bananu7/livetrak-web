import { useEffect, useState } from 'react'
import type { SongDetail, SongMetadata } from '../../backend/src/api/types'
import { ApiError, type Me, getSong, hasRole } from '../api'
import { formatBpm } from '../regions/regions'
import {
    countTakes, formatClock, formatDay, formatLength, formatRange, sessionHref, sessionName, shortTakesLabel, songByline,
    spotifyEmbedUrl, takeOf, takeTypeHint, takeTypeLabel, visibleTakes, youtubeEmbedUrl,
} from '../songs/songs'
import { SongAttachments } from './SongAttachments'
import { SongMetadataEditor } from './SongMetadataEditor'
import './Songs.css'

export type SongPageProps = {
    songId: number,
    // editors can fill in the original recording, its cover and links
    me: Me,
}

export function SongPage({ songId, me }: SongPageProps) {
    const canEdit = hasRole(me, 'editor');
    const [song, setSong] = useState<SongDetail|null>(null);
    const [error, setError] = useState<string|null>(null);
    const [editing, setEditing] = useState(false);
    // partial takes and false starts are listed only on request
    const [showShort, setShowShort] = useState(false);

    useEffect(() => {
        setSong(null);
        setError(null);
        setShowShort(false);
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

    // only the metadata fields: a Song from the edit API also has fields a SongDetail doesn't
    const setMetadata = (m: SongMetadata) => setSong(s => s && {
        ...s,
        artist: m.artist, release: m.release, year: m.year, mbRecordingId: m.mbRecordingId, mbReleaseId: m.mbReleaseId,
        coverUrl: m.coverUrl, spotifyUrl: m.spotifyUrl, youtubeUrl: m.youtubeUrl,
    });
    const byline = songByline(song);
    const spotify = spotifyEmbedUrl(song.spotifyUrl);
    const youtube = youtubeEmbedUrl(song.youtubeUrl);
    const counts = countTakes(song.takes);
    const shortTakes = shortTakesLabel(counts);

    return (
        <div className="songPage">
            <div className="songHead">
                {song.coverUrl && <img className="songCover" src={song.coverUrl} alt={song.release ? `Cover of ${song.release}` : 'Cover'} />}
                <div className="songHeadText">
                    <h2>{song.title}</h2>
                    {byline && <p className="songByline">{byline}</p>}
                    {song.mbRecordingId &&
                        <p className="songLinks"><a href={`https://musicbrainz.org/recording/${song.mbRecordingId}`} target="_blank" rel="noreferrer">MusicBrainz</a></p>}
                    {canEdit && !editing && <p><button onClick={() => setEditing(true)}>Edit details</button></p>}
                </div>
            </div>
            {canEdit && editing && <SongMetadataEditor song={song} onChange={setMetadata} onClose={() => setEditing(false)} />}
            {song.notes && <p className="songText">{song.notes}</p>}

            {(spotify || youtube) && <>
                <h3>Original recording</h3>
                <div className="songEmbeds">
                    {spotify &&
                        <iframe className="spotify" src={spotify} title="Spotify player" loading="lazy"
                            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                            allow="encrypted-media; clipboard-write" referrerPolicy="no-referrer" />}
                    {youtube &&
                        <iframe className="youtube" src={youtube} title="YouTube player" loading="lazy"
                            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation"
                            allow="encrypted-media; picture-in-picture; fullscreen" referrerPolicy="strict-origin-when-cross-origin" />}
                </div>
            </>}

            <SongAttachments songId={song.id} me={me} />

            <h3>Takes ({counts.fullTakes})</h3>
            {shortTakes &&
                <p className="takeFilter">
                    <label>
                        <input type="checkbox" checked={showShort} onChange={e => setShowShort(e.target.checked)} />
                        {' '}also show {shortTakes}
                    </label>
                    {song.typicalSeconds !== null && <> (a take usually runs {formatLength(0, song.typicalSeconds)})</>}
                </p>}
            {song.takes.length === 0 ? <p className="empty">No takes yet.</p> :
                <table>
                    <thead>
                        <tr><th>date</th><th>session</th><th>time</th><th>length</th><th>tempo</th><th></th></tr>
                    </thead>
                    <tbody>
                        {visibleTakes(song.takes, showShort).map(t =>
                            <tr key={t.regionId}>
                                <td>{formatDay(t.recordedAt) ?? '–'}</td>
                                <td><a href={sessionHref(t.sessionId, t.startSeconds)} title={`${t.sessionFolder}: play this take`}>{sessionName(t)}</a></td>
                                <td>{formatRange(t.startSeconds, t.endSeconds)}</td>
                                <td>{formatLength(t.startSeconds, t.endSeconds)}</td>
                                <td>{formatBpm(t.bpm) ?? '–'}</td>
                                <td>
                                    {takeTypeLabel(t.takeType) &&
                                        <span className="takeType" title={takeTypeHint(t.takeType) ?? undefined}>{takeTypeLabel(t.takeType)}</span>}
                                    {!t.confirmed && <span className="unconfirmed" title="the analysis worker's guess; nobody has confirmed it">unconfirmed</span>}
                                </td>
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
