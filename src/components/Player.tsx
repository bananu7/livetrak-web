import { useState, useEffect, useCallback, useLayoutEffect, useMemo } from 'react'
import { AudioChannel } from './AudioChannel.tsx'
import { MasterChannel } from './MasterChannel.tsx'
import { FxChannel } from './FxChannel.tsx'
import { Transport } from './Transport.tsx'
import { Timeline } from './Timeline.tsx'

import { AudioSystem } from '../audio'
import { Me, fileUrl, getRegionTempo, getSession, hasRole, listSongs } from '../api'
import { floatToTimestring } from '../util'
import { formatProjectTime } from '../zoom/formatProjectTime'

import './Player.css'

import type { RegionTempo, SessionDetail, SessionRegion, SessionTrack, Song } from '../../backend/src/api/types'
import type { ProjectTimeSeconds } from '../zoom/zoom_l12.ts'
import { TrackListEditor } from './TrackListEditor.tsx'
import { TrackMeta, isStereoTrackFile } from '../tracks/trackList'
import { Peaks, peaksDuration, sessionDuration } from '../peaks/peaks'
import { loadPeaks } from '../peaks/loadPeaks'
import { RegionPanel } from './RegionPanel.tsx'
import { formatBpm, regionAt, regionLabel, upsertRegion } from '../regions/regions'
import { songView } from './timelineMath'
import { tempoCurve } from '../tempo/tempoCurve'

// Used until any track's length is known.
const FALLBACK_PROJECT_LENGTH = 2 * 60 * 60;

export type PlayerProps = {
    me: Me,
    audioSystem: AudioSystem,
    sessionId: number,
}

// the mixer's channels: visible tracks, in position order (the API sorts them)
function mixerTracks(tracks: SessionTrack[]): TrackMeta[] {
    return tracks.filter(t => !t.hidden).map(t => ({ url: t.file, name: t.name }));
}

export function Player(props: PlayerProps) {
    const [session, setSession] = useState<SessionDetail|null>(null);
    const [editing, setEditing] = useState(false);
    const [loadError, setLoadError] = useState<string|null>(null);
    const [displayedProjectTime, setDisplayedProjectTime] = useState<ProjectTimeSeconds>(0);
    // overview waveforms by track file, from the peaks worker's files
    const [peaks, setPeaks] = useState<Map<string, Peaks>>(new Map());
    // track lengths from the <audio> elements' metadata, by track file
    const [audioDurations, setAudioDurations] = useState<Record<string, number>>({});

    const [selectedRegionId, setSelectedRegionId] = useState<number | null>(null);
    // the timeline shows just the selected song instead of the whole session
    const [zoomed, setZoomed] = useState(false);
    // finer waveforms for the zoomed timeline, by track file; loaded the
    // first time it is zoomed
    const [fullPeaks, setFullPeaks] = useState<{ sessionId: number, peaks: Map<string, Peaks> } | null>(null);
    // the selected song's beats, for the zoomed timeline's tempo line
    const [tempo, setTempo] = useState<{ regionId: number, data: RegionTempo | null } | null>(null);
    // song titles for labelling regions; editors only
    const [songs, setSongs] = useState<Song[]>([]);

    const canEdit = hasRole(props.me, 'editor');

    useEffect(() => {
        if (!canEdit)
            return;
        listSongs().then(setSongs, e => console.error('Failed to load songs', e));
    }, [canEdit]);

    const setup = useCallback(async () => {
        setLoadError(null);
        setSession(null);
        try {
            setSession(await getSession(props.sessionId));
        } catch (e) {
            console.error('Failed to load session', e);
            setLoadError(e instanceof Error ? e.message : String(e));
        }
    }, [props.sessionId]);

    useEffect(() => {
        setup();
    }, [setup]);

    useEffect(() => {
        if (session)
            document.title = `${session.title ?? session.folder} - livetrak-web`;
    }, [session]);

    // Derived from the parts of the session they need, not the whole object:
    // region edits replace `session` but keep its tracks, files and markers,
    // and mustn't make the player refetch every track's peaks.
    const sessionTracks = session?.tracks;
    const sessionFiles = session?.files;
    const sessionMarkers = session?.markers;
    const tracks = useMemo(() => sessionTracks ? mixerTracks(sessionTracks) : null, [sessionTracks]);
    const markers = useMemo(() => sessionMarkers ? sessionMarkers.map(m => m.positionSeconds) : [], [sessionMarkers]);
    const regions = useMemo(() => session?.regions ?? [], [session]);
    const folderFiles = useMemo(() => sessionFiles ? sessionFiles.map(f => f.name) : [], [sessionFiles]);

    // Load overview peaks for the tracks in use; sessions without peak files
    // (or before the worker got to them) just have no lanes.
    useEffect(() => {
        if (!sessionTracks)
            return;
        let cancelled = false;
        loadPeaks(props.sessionId, sessionTracks.filter(t => !t.hidden), folderFiles)
            .then(loaded => { if (!cancelled) setPeaks(loaded); });
        return () => { cancelled = true; };
    }, [sessionTracks, folderFiles, props.sessionId]);

    // The overview peaks are too coarse for a single song (a third of a
    // second each), so a zoomed timeline draws the full-resolution ones.
    // They are a few hundred kB per track: only fetched once zoomed.
    useEffect(() => {
        if (!zoomed || !sessionTracks)
            return;
        let cancelled = false;
        loadPeaks(props.sessionId, sessionTracks.filter(t => !t.hidden), folderFiles, 'full')
            .then(loaded => { if (!cancelled) setFullPeaks({ sessionId: props.sessionId, peaks: loaded }); });
        return () => { cancelled = true; };
    }, [zoomed, sessionTracks, folderFiles, props.sessionId]);

    useEffect(() => {
        if (!zoomed || selectedRegionId === null)
            return;
        let cancelled = false;
        getRegionTempo(selectedRegionId).then(
            data => { if (!cancelled) setTempo({ regionId: selectedRegionId, data }); },
            e => {
                console.error('Failed to load tempo', e);
                if (!cancelled) setTempo({ regionId: selectedRegionId, data: null });
            },
        );
        return () => { cancelled = true; };
    }, [zoomed, selectedRegionId]);

    const projectLength = useMemo(() => sessionDuration([
        ...Array.from(peaks.values(), peaksDuration),
        ...Object.values(audioDurations),
    ]) ?? FALLBACK_PROJECT_LENGTH, [peaks, audioDurations]);

    const selectedRegion = useMemo(() => regions.find(r => r.id === selectedRegionId) ?? null, [regions, selectedRegionId]);
    // zoomed into the selected song: its bounds, with a little room around them
    const songStart = zoomed ? selectedRegion?.startSeconds : undefined;
    const songEnd = zoomed ? selectedRegion?.endSeconds : undefined;
    const view = useMemo(() => songStart !== undefined && songEnd !== undefined
        ? songView({ startSeconds: songStart, endSeconds: songEnd }, projectLength)
        : undefined, [songStart, songEnd, projectLength]);

    const detailPeaks = view && fullPeaks?.sessionId === props.sessionId ? fullPeaks.peaks : null;
    const lanes = useMemo(() => tracks && peaks.size > 0
        ? tracks.map(t => ({ key: t.url, name: t.name, peaks: detailPeaks?.get(t.url) ?? peaks.get(t.url) ?? null }))
        : undefined, [tracks, peaks, detailPeaks]);

    const songTempo = tempo && tempo.regionId === selectedRegionId ? tempo : null;
    const songBpm = selectedRegion?.bpm ?? null;
    const timelineTempo = useMemo(() => {
        if (songStart === undefined || songEnd === undefined)
            return null;
        if (!songTempo)
            return { segments: [], bpm: songBpm, note: 'loading tempo…' };
        if (!songTempo.data)
            return { segments: [], bpm: songBpm, note: "couldn't load the tempo" };
        // beats of the song as it is now, should its edges have been moved since
        const segments = tempoCurve(songTempo.data.beats.filter(b => b >= songStart && b <= songEnd));
        return { segments, bpm: songBpm ?? songTempo.data.bpm, note: segments.length > 0 ? null : 'no tempo measured for this song' };
    }, [songTempo, songBpm, songStart, songEnd]);

    const setRegions = useCallback((update: (regions: SessionRegion[]) => SessionRegion[]) => {
        setSession(s => s && { ...s, regions: update(s.regions) });
    }, []);

    const onTrackDuration = useCallback((track: string, seconds: number) => {
        if (!Number.isFinite(seconds) || seconds <= 0)
            return;
        setAudioDurations(prev => prev[track] === seconds ? prev : { ...prev, [track]: seconds });
    }, []);

    // TODO - useRafLoop
    useLayoutEffect(() => {
        const i = setInterval(() => {
            const { position } = props.audioSystem.query();
            setDisplayedProjectTime(position);
        }, 100);
        return () => clearInterval(i);
    }, [props.audioSystem]);

    if (loadError) {
        return (
            <div className="loadError">
                <p>Couldn't load the session: {loadError}</p>
                <button onClick={setup}>Retry</button>
                <p><a href="#/">Back to sessions</a></p>
            </div>
        );
    }

    if (!session || !tracks) {
        return <span>Loading tracks...</span>;
    }

    if (editing) {
        return (
            <TrackListEditor
                sessionId={session.id}
                folder={session.folder}
                tracks={session.tracks}
                onSaved={saved => { setSession(s => s && { ...s, tracks: saved }); setEditing(false); }}
                onCancel={() => setEditing(false)}
            />
        );
    }

    const channels = tracks.map((t: TrackMeta) =>
        <AudioChannel
            audioSystem={props.audioSystem}
            name={t.name}
            stereo={isStereoTrackFile(t.url)}
            url={fileUrl(session.id, t.url)}
            key={t.url}
            onDuration={seconds => onTrackDuration(t.url, seconds)}
        />
    );

    const masterChannelController = props.audioSystem.getMasterChannelController();
    const fxChannelController = props.audioSystem.getFxChannelController();

    const setProjectTime = (t: ProjectTimeSeconds) => {
        props.audioSystem.update({ position: t });
        // Reflect the seek right away instead of waiting for the next poll,
        // so the scrubber doesn't snap back after a drag.
        setDisplayedProjectTime(t);
    };

    const selectRegion = (r: SessionRegion) => {
        setSelectedRegionId(r.id);
        setProjectTime(r.startSeconds);
    };

    // without a song to show, the timeline goes back to the whole session
    const selectRegionId = (id: number | null) => {
        setSelectedRegionId(id);
        if (id === null)
            setZoomed(false);
    };

    const playing = regionAt(regions, displayedProjectTime);

    // songs and Zoom markers, in time order
    const sideList = [
        ...regions.map(r => ({ key: `r${r.id}`, time: r.startSeconds, region: r })),
        ...markers.map((m, i) => ({ key: `m${i}`, time: m, region: null })),
    ].sort((a, b) => a.time - b.time);

    return (
        <div className="player">
            <div style={{display:'flex', height: "780px"}}>
                <div className="channels">
                    {channels}
                    <FxChannel controller={fxChannelController} />
                    <MasterChannel controller={masterChannelController} />
                </div>

                <div className="transport">
                    <div className="screen">
                        <a href="#/" className="back" title="Back to sessions">◀</a>{' '}
                        <span className="inverted" title={session.folder}>{session.title ?? session.folder}</span>
                        <br />
                        <span id="playbackPosition">{floatToTimestring(displayedProjectTime)}</span>
                    </div>
                    <Transport audioSystem={props.audioSystem} />
                    {canEdit && <button className="editTracks" onClick={() => setEditing(true)}>Edit tracks</button>}
                    {!session.tracks.some(t => t.drums) &&
                        <p className="noDrums">
                            No drum track is named, so songs aren't detected in this session.
                            {canEdit ? ' Name them in Edit tracks ("Kick", "Snare", "OH"…) and it gets analysed.' : ''}
                        </p>}
                    <div className="markerList" style={{flexGrow: 1}}>
                        {/* The ul's background draws the line linking the dots,
                            so skip it entirely when there's nothing to link. */}
                        {sideList.length > 0 &&
                            <ul>
                                {sideList.map(item => item.region
                                    ? <li key={item.key}
                                        className={[
                                            'regionItem',
                                            item.region.id === playing?.id ? 'playing' : '',
                                            item.region.id === selectedRegionId ? 'selected' : '',
                                        ].join(' ')}
                                        onClick={() => selectRegion(item.region!)}
                                        title={regionLabel(item.region)}
                                    >
                                        <div className="dot song"/>
                                        <div className="itemText">
                                            <span className="itemTime">{formatProjectTime(item.time)}</span>
                                            <span className="itemName">{regionLabel(item.region)}</span>
                                            {formatBpm(item.region.bpm) && <span className="itemBpm">{formatBpm(item.region.bpm)}</span>}
                                        </div>
                                    </li>
                                    : <li key={item.key} onClick={() => setProjectTime(item.time)} title="Zoom marker">
                                        <div className="dot"/>
                                        <div className="itemText"><span className="itemTime">{formatProjectTime(item.time)}</span></div>
                                    </li>
                                )}
                            </ul>
                        }
                    </div>
                </div>
            </div>

            <Timeline
                markers={markers}
                projectTime={displayedProjectTime}
                projectLength={projectLength}
                setProjectTime={setProjectTime}
                lanes={lanes}
                regions={regions}
                selectedRegionId={selectedRegionId}
                onSelectRegion={selectRegion}
                view={view}
                tempo={timelineTempo}
            />

            <RegionPanel
                sessionId={session.id}
                regions={regions}
                selected={selectedRegion}
                canEdit={canEdit}
                songs={songs}
                projectTime={displayedProjectTime}
                projectLength={projectLength}
                zoomed={view !== undefined}
                onZoom={setZoomed}
                onSelect={selectRegionId}
                onSeek={setProjectTime}
                onRegionSaved={r => setRegions(rs => upsertRegion(rs, r))}
                onRegionDeleted={id => { setRegions(rs => rs.filter(r => r.id !== id)); if (id === selectedRegionId) selectRegionId(null); }}
                onSongCreated={song => setSongs(ss => [...ss, song].sort((a, b) => a.title.localeCompare(b.title)))}
            />
        </div>
    );
}
