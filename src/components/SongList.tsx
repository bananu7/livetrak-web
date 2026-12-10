import { useEffect, useState } from 'react'
import type { Song } from '../../backend/src/api/types'
import { listSongs } from '../api'
import { formatDay, shortTakesLabel, sortSongs, takeCountLabel } from '../songs/songs'
import { agoLabel, songsOverview } from '../songs/stats'
import './FolderList.css'
import './Songs.css'

export type SongListProps = {
    pickSong: (id: number) => void,
}

export function SongList(props: SongListProps) {
    const [songs, setSongs] = useState<Song[]|null>(null);
    const [error, setError] = useState<string|null>(null);

    useEffect(() => {
        document.title = 'Songs - livetrak-web';
        listSongs()
            .then(s => setSongs(sortSongs(s)))
            .catch(e => setError(e instanceof Error ? e.message : String(e)));
    }, []);

    if (error)
        return <p className="loadError">Couldn't load songs: {error}</p>;
    if (!songs)
        return <span>Loading songs...</span>;
    if (songs.length === 0)
        return <p className="empty">No songs yet. Label a region in a session to add one.</p>;

    const now = Date.now();
    const overview = songsOverview(songs, now);
    const column = (title: string, list: Song[], value: (s: Song) => string, empty: string) =>
        <section>
            <h3>{title}</h3>
            {list.length === 0 ? <p className="empty">{empty}</p> :
                <ol>
                    {list.map(s =>
                        <li key={s.id}>
                            <a href={`#/song/${s.id}`}>{s.title}</a>
                            <span>{value(s)}</span>
                        </li>
                    )}
                </ol>}
        </section>;

    return (<>
        <div className="songsOverview">
            {column('Most played', overview.mostPlayed, s => takeCountLabel(s.fullTakes), 'No full takes yet.')}
            {column('Recently added', overview.recentlyAdded, s => formatDay(s.createdAt) ?? '', 'No songs yet.')}
            {column('Not played for a while', overview.notPlayedLately,
                s => s.lastPlayedAt === null ? '' : agoLabel(new Date(s.lastPlayedAt).getTime(), now),
                'Everything was played in the last two months.')}
        </div>
        <ul className="folderList songList">
            {songs.map(s =>
                <li onClick={() => props.pickSong(s.id)} key={s.id}>
                    {s.coverUrl
                        ? <img className="songCover" src={s.coverUrl} alt="" loading="lazy" />
                        : <span className="songCover none" />}
                    <span className="songNames">
                        <strong>{s.title}</strong>
                        {s.artist && <span className="songArtist">{s.artist}</span>}
                    </span>
                    <span className="takeCount" title={shortTakesLabel(s) ? `full takes; also ${shortTakesLabel(s)}` : undefined}>{takeCountLabel(s.fullTakes)}</span>
                </li>
            )}
        </ul>
    </>);
}
