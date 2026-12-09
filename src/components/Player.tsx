import { useState, useEffect, useCallback, useLayoutEffect, useMemo } from 'react'
import { AudioChannel } from './AudioChannel.tsx'
import { MasterChannel } from './MasterChannel.tsx'
import { FxChannel } from './FxChannel.tsx'
import { Transport } from './Transport.tsx'
import { Timeline } from './Timeline.tsx'

import { AudioSystem } from '../audio'
import { Me, fileUrl, getSession, hasRole } from '../api'
import { floatToTimestring } from '../util'
import { formatProjectTime } from '../zoom/formatProjectTime'

import './Player.css'

import type { SessionDetail, SessionTrack } from '../../backend/src/api/types'
import type { ProjectTimeSeconds } from '../zoom/zoom_l12.ts'
import { TrackListEditor } from './TrackListEditor.tsx'
import { TrackMeta, isStereoTrackFile } from '../tracks/trackList'
import { Peaks, peaksDuration, sessionDuration } from '../peaks/peaks'
import { loadOverviewPeaks } from '../peaks/loadPeaks'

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

    const canEdit = hasRole(props.me, 'editor');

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

    const tracks = useMemo(() => session ? mixerTracks(session.tracks) : null, [session]);
    const markers = useMemo(() => session ? session.markers.map(m => m.positionSeconds) : [], [session]);
    const folderFiles = useMemo(() => session ? session.files.map(f => f.name) : [], [session]);

    // Load overview peaks for the tracks in use; sessions without peak files
    // (or before the worker got to them) just have no lanes.
    useEffect(() => {
        if (!session)
            return;
        let cancelled = false;
        loadOverviewPeaks(props.sessionId, session.tracks.filter(t => !t.hidden), folderFiles)
            .then(loaded => { if (!cancelled) setPeaks(loaded); });
        return () => { cancelled = true; };
    }, [session, folderFiles, props.sessionId]);

    const projectLength = useMemo(() => sessionDuration([
        ...Array.from(peaks.values(), peaksDuration),
        ...Object.values(audioDurations),
    ]) ?? FALLBACK_PROJECT_LENGTH, [peaks, audioDurations]);

    const lanes = useMemo(() => tracks && peaks.size > 0
        ? tracks.map(t => ({ key: t.url, name: t.name, peaks: peaks.get(t.url) ?? null }))
        : undefined, [tracks, peaks]);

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
                onSaved={saved => { setSession({ ...session, tracks: saved }); setEditing(false); }}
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
                    <div className="markerList" style={{flexGrow: 1}}>
                        {/* The ul's background draws the line linking the marker dots,
                            so skip it entirely when there's nothing to link. */}
                        {markers.length > 0 &&
                            <ul>
                                {markers.map(m =>
                                    <li key={m} onClick={() => setProjectTime(m)}>
                                        <div className="dot"/>{formatProjectTime(m)}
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
            />
        </div>
    );
}
