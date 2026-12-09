import { useState, useEffect, useCallback, useLayoutEffect, useMemo } from 'react'
import { AudioChannel } from './AudioChannel.tsx'
import { MasterChannel } from './MasterChannel.tsx'
import { FxChannel } from './FxChannel.tsx'
import { Transport } from './Transport.tsx'
import { Timeline } from './Timeline.tsx'

import { AudioSystem } from '../audio'
import { makeUrl, getFile } from '../filebrowser'
import { floatToTimestring } from '../util'
import { formatProjectTime } from '../zoom/formatProjectTime'

import './Player.css'

import { ZoomProjectData, binaryZdtToProjectData, zoomMarkerToTime, ProjectTimeSeconds } from '../zoom/zoom_l12.ts'
import { TrackListEditor } from './TrackListEditor.tsx'
import { TrackMeta, TrackRow, isStereoTrackFile, rowsForEditing } from '../tracks/trackList'
import { TrackListSource, resolveTrackList } from '../tracks/resolveTrackList'
import { Peaks, peaksDuration, sessionDuration } from '../peaks/peaks'
import { loadOverviewPeaks } from '../peaks/loadPeaks'

// Used until any track's length is known.
const FALLBACK_PROJECT_LENGTH = 2 * 60 * 60;

export type PlayerProps = {
    token: string,
    audioSystem: AudioSystem,
    folder: string,
}

type EditorState = {
    rows: TrackRow[],
    source: TrackListSource,
    invalidOwnFile: boolean,
    // whether there's a list to return to with Cancel
    cancellable: boolean,
}

async function getZoomProjectData(token: string, folder: string): Promise<ZoomProjectData | null> {
    const zoomProjectDataFetch = await getFile(token, folder, 'PRJDATA.ZDT');
    if (!zoomProjectDataFetch)
        return null;
    const blob = await zoomProjectDataFetch.blob();
    const buffer = await blob.arrayBuffer();
    const view = new DataView(buffer);

    const data = binaryZdtToProjectData(view);
    return data;
}

export function Player(props: PlayerProps) {
    // track list in use (file names relative to the folder)
    const [tracks, setTracks] = useState<TrackMeta[]|null>(null);
    const [editor, setEditor] = useState<EditorState|null>(null);
    const [folderFiles, setFolderFiles] = useState<string[]>([]);
    const [hasTracksJson, setHasTracksJson] = useState(false);
    const [loadError, setLoadError] = useState<string|null>(null);
    const [displayedProjectTime, setDisplayedProjectTime] = useState<ProjectTimeSeconds>(0);
    const [markers, setMarkers] = useState<ProjectTimeSeconds[]>([]);
    // overview waveforms by track file, from the peaks worker's files
    const [peaks, setPeaks] = useState<Map<string, Peaks>>(new Map());
    // track lengths from the <audio> elements' metadata, by track file
    const [audioDurations, setAudioDurations] = useState<Record<string, number>>({});

    const setup = useCallback(async () => {
        setLoadError(null);
        setTracks(null);
        setEditor(null);

        // Markers are optional; a missing or unreadable ZDT shouldn't block playback.
        getZoomProjectData(props.token, props.folder)
            .then(data => setMarkers(data ? data.markers.map(zoomMarkerToTime) : []))
            .catch(e => {
                console.error('Failed to read PRJDATA.ZDT', e);
                setMarkers([]);
            });

        try {
            const resolution = await resolveTrackList(props.token, props.folder);
            setFolderFiles(resolution.files);
            if (resolution.kind === 'ready') {
                setHasTracksJson(true);
                setTracks(resolution.tracks);
            } else {
                setHasTracksJson(resolution.hasTracksJson);
                setEditor({
                    rows: resolution.rows,
                    source: resolution.source,
                    invalidOwnFile: resolution.invalidOwnFile,
                    cancellable: false,
                });
            }
        } catch (e) {
            console.error('Failed to load track list', e);
            setLoadError(e instanceof Error ? e.message : String(e));
        }
    }, [props.token, props.folder]);

    useEffect(() => {
        setup();

        return () => { };
    }, [props.folder, props.token, props.audioSystem, setup]);

    const editTracks = () => {
        if (!tracks)
            return;
        setEditor({
            rows: rowsForEditing(folderFiles, tracks),
            source: { kind: 'current' },
            invalidOwnFile: false,
            cancellable: true,
        });
    };

    // Load overview peaks for the tracks in use; sessions without peak files
    // (or before the worker got to them) just have no lanes.
    useEffect(() => {
        if (!tracks)
            return;
        let cancelled = false;
        loadOverviewPeaks(props.token, props.folder, tracks.map(t => t.url), folderFiles)
            .then(loaded => { if (!cancelled) setPeaks(loaded); });
        return () => { cancelled = true; };
    }, [tracks, folderFiles, props.token, props.folder]);

    useEffect(() => {
        setPeaks(new Map());
        setAudioDurations({});
    }, [props.folder]);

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
                <p>Couldn't load <code>{props.folder}</code>: {loadError}</p>
                <button onClick={setup}>Retry</button>
            </div>
        );
    }

    if (editor) {
        return (
            <TrackListEditor
                key={editor.source.kind}
                folder={props.folder}
                rows={editor.rows}
                source={editor.source}
                hasTracksJson={hasTracksJson}
                invalidOwnFile={editor.invalidOwnFile}
                onConfirm={list => { setTracks(list); setEditor(null); }}
                onCancel={editor.cancellable ? () => setEditor(null) : undefined}
            />
        );
    }

    if (!tracks) {
        return <span>Loading tracks...</span>;
    }

    const channels = tracks.map((t: TrackMeta) =>
        <AudioChannel
            audioSystem={props.audioSystem}
            name={t.name}
            stereo={isStereoTrackFile(t.url)}
            url={makeUrl(props.folder, t.url, props.token)}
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
                        <span className="inverted">{props.folder}</span>
                        <br />
                        <span id="playbackPosition">{floatToTimestring(displayedProjectTime)}</span>
                    </div>
                    <Transport audioSystem={props.audioSystem} />
                    <button className="editTracks" onClick={editTracks}>Edit tracks</button>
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
