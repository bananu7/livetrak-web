import { FormEvent, useState } from 'react'
import type { MetadataCandidate, SongDetail, SongInput, SongMetadata } from '../../backend/src/api/types'
import { ApiError, deleteSongCover, fetchSongCover, patchSong, searchMetadata } from '../api'
import { candidateLine, candidatePatch } from '../songs/songs'
import { parseOriginalBpm } from '../songs/stats'
import { addTap, tapBpm } from '../tempo/tapTempo'

export type SongMetadataEditorProps = {
    song: SongDetail,
    // the song's metadata after a save, a pick or a cover change
    onChange: (metadata: SongMetadata) => void,
    onClose: () => void,
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

// The editor's form on a song page: the original recording (found on
// MusicBrainz and picked by hand, or typed in), its cover, and links to it.
// Nothing is looked up until the editor presses a button.
export function SongMetadataEditor({ song, onChange, onClose }: SongMetadataEditorProps) {
    const [artist, setArtist] = useState(song.artist ?? '');
    const [release, setRelease] = useState(song.release ?? '');
    const [year, setYear] = useState(song.year === null ? '' : String(song.year));
    const [spotifyUrl, setSpotifyUrl] = useState(song.spotifyUrl ?? '');
    const [youtubeUrl, setYoutubeUrl] = useState(song.youtubeUrl ?? '');
    const [originalBpm, setOriginalBpm] = useState(song.originalBpm === null ? '' : String(song.originalBpm));
    // times of the taps on the "Tap" button (tempo/tapTempo.ts)
    const [taps, setTaps] = useState<number[]>([]);

    const [searchTitle, setSearchTitle] = useState(song.title);
    const [searchArtist, setSearchArtist] = useState(song.artist ?? '');
    const [candidates, setCandidates] = useState<MetadataCandidate[] | null>(null);

    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [info, setInfo] = useState<string | null>(null);

    const run = async (what: string, action: () => Promise<void>) => {
        setBusy(what);
        setError(null);
        setInfo(null);
        try {
            await action();
        } catch (e) {
            setError(message(e));
        } finally {
            setBusy(null);
        }
    };

    const show = (m: SongMetadata) => {
        setArtist(m.artist ?? '');
        setRelease(m.release ?? '');
        setYear(m.year === null ? '' : String(m.year));
        setSpotifyUrl(m.spotifyUrl ?? '');
        setYoutubeUrl(m.youtubeUrl ?? '');
        setOriginalBpm(m.originalBpm === null ? '' : String(m.originalBpm));
        setTaps([]);
        onChange(m);
    };

    // Tapping along with the record fills the field in; it is saved with the rest.
    const tap = () => {
        const next = addTap(taps, performance.now());
        setTaps(next);
        const bpm = tapBpm(next);
        if (bpm !== null)
            setOriginalBpm(String(bpm));
    };

    const loadCover = async () => {
        try {
            const withCover = await fetchSongCover(song.id);
            onChange(withCover);
            setInfo(`Cover saved (from ${{ coverartarchive: 'the Cover Art Archive', deezer: 'Deezer', itunes: 'iTunes' }[withCover.coverSource]}).`);
        } catch (e) {
            if (e instanceof ApiError && e.status === 404)
                setInfo('No cover was found for it.');
            else
                throw e;
        }
    };

    const search = (e: FormEvent) => {
        e.preventDefault();
        run('search', async () => {
            setCandidates(null);
            setCandidates((await searchMetadata(searchTitle.trim(), searchArtist.trim())).candidates);
        });
    };

    // Picking is the confirmation: it saves the match, then gets its cover.
    const pick = (c: MetadataCandidate) => run('pick', async () => {
        show(await patchSong(song.id, candidatePatch(c)));
        setCandidates(null);
        await loadCover();
    });

    const save = (e: FormEvent) => {
        e.preventDefault();
        const y = year.trim() === '' ? null : Number(year);
        if (y !== null && (!Number.isInteger(y) || y < 1000 || y > 2100)) {
            setError('The year should be a number like 1970.');
            return;
        }
        const bpm = parseOriginalBpm(originalBpm);
        if (bpm === undefined) {
            setError('The original tempo should be a number of beats per minute, 20 to 400.');
            return;
        }
        const body: Partial<SongInput> = {
            originalBpm: bpm,
            artist: artist.trim() || null,
            release: release.trim() || null,
            year: y,
            spotifyUrl: spotifyUrl.trim() || null,
            youtubeUrl: youtubeUrl.trim() || null,
        };
        // typing another artist or release by hand means the MusicBrainz match no longer holds
        if (body.artist !== song.artist || body.release !== song.release)
            Object.assign(body, { mbRecordingId: null, mbReleaseId: null });
        run('save', async () => {
            show(await patchSong(song.id, body));
            setInfo('Saved.');
        });
    };

    const removeCover = () => run('cover', async () => {
        await deleteSongCover(song.id);
        onChange({ ...song, coverUrl: null });
    });

    return (
        <div className="songEditor">
            <h4>Find on MusicBrainz</h4>
            <form className="row" onSubmit={search}>
                <input value={searchTitle} onChange={e => setSearchTitle(e.target.value)} placeholder="Title" aria-label="Title" disabled={busy !== null} />
                <input value={searchArtist} onChange={e => setSearchArtist(e.target.value)} placeholder="Artist (optional)" aria-label="Artist" disabled={busy !== null} />
                <button type="submit" disabled={busy !== null || searchTitle.trim() === ''}>{busy === 'search' ? 'Searching…' : 'Search'}</button>
            </form>
            {candidates !== null && (candidates.length === 0
                ? <p className="hint">Nothing found. Try another spelling, or leave the artist out.</p>
                : <ul className="songCandidates">
                    {candidates.map(c =>
                        <li key={c.recordingId}>
                            <div className="candidateText">
                                <strong>{c.title}</strong>
                                <span>{candidateLine(c)}</span>
                            </div>
                            <a href={`https://musicbrainz.org/recording/${c.recordingId}`} target="_blank" rel="noreferrer" title="Open on MusicBrainz">details</a>
                            <button disabled={busy !== null} onClick={() => pick(c)}>Use this</button>
                        </li>
                    )}
                </ul>)}

            <h4>Original recording</h4>
            <form onSubmit={save}>
                <div className="fields">
                    <label htmlFor="songArtist">Artist</label>
                    <input id="songArtist" value={artist} maxLength={300} onChange={e => setArtist(e.target.value)} disabled={busy !== null} />
                    <label htmlFor="songRelease">Release</label>
                    <input id="songRelease" value={release} maxLength={300} onChange={e => setRelease(e.target.value)} disabled={busy !== null} />
                    <label htmlFor="songYear">Year</label>
                    <input id="songYear" value={year} inputMode="numeric" maxLength={4} onChange={e => setYear(e.target.value)} disabled={busy !== null} />
                    <label htmlFor="songSpotify">Spotify link</label>
                    <input id="songSpotify" value={spotifyUrl} placeholder="https://open.spotify.com/track/…" onChange={e => setSpotifyUrl(e.target.value)} disabled={busy !== null} />
                    <label htmlFor="songYoutube">YouTube link</label>
                    <input id="songYoutube" value={youtubeUrl} placeholder="https://www.youtube.com/watch?v=…" onChange={e => setYoutubeUrl(e.target.value)} disabled={busy !== null} />
                    <label htmlFor="songBpm">Original tempo (BPM)</label>
                    <div className="tapTempo">
                        <input id="songBpm" value={originalBpm} inputMode="decimal" maxLength={6} placeholder="e.g. 120"
                            onChange={e => { setOriginalBpm(e.target.value); setTaps([]); }} disabled={busy !== null} />
                        <button type="button" onClick={tap} disabled={busy !== null}
                            title="Tap along with the recording, a tap on every beat; a pause of two seconds starts over">Tap</button>
                        <span className="hint" aria-live="polite">
                            {taps.length === 0 ? 'Type it, or tap the beat. Takes are shown as a percentage of it.'
                                : taps.length === 1 ? 'Keep tapping…'
                                : `${tapBpm(taps)} BPM from ${taps.length} taps`}
                        </span>
                    </div>
                </div>
                <div className="row">
                    <button type="submit" disabled={busy !== null}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
                    <button type="button" disabled={busy !== null || (song.artist === null && song.mbReleaseId === null)}
                        title={song.artist === null && song.mbReleaseId === null ? 'Save an artist first' : undefined}
                        onClick={() => run('cover', loadCover)}>
                        {busy === 'cover' || busy === 'pick' ? 'Looking for a cover…' : song.coverUrl ? 'Find the cover again' : 'Find a cover'}
                    </button>
                    {song.coverUrl && <button type="button" disabled={busy !== null} onClick={removeCover}>Remove the cover</button>}
                    <button type="button" disabled={busy !== null} onClick={onClose}>Close</button>
                </div>
            </form>
            {error && <p className="error">{error}</p>}
            {info && <p className="hint">{info}</p>}
        </div>
    );
}
