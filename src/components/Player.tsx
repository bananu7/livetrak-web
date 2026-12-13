import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef, CSSProperties } from 'react'
import { AudioChannel } from './AudioChannel.tsx'
import { FxChannel, MasterChannel } from './MasterChannel.tsx'
import { Transport } from './Transport.tsx'
import { Timeline } from './Timeline.tsx'

import { AudioSystem } from '../audio'
import { Me, createMix, createNote, createRegion, deleteMix, getMixSource, getRegionTempo, getSession, hasRole, listRejectedRegions, listSongs, patchMix, patchRegion, restoreRegion, setSessionGolden, streamUrl, WRITE_TIMEOUT_MS } from '../api'
import { floatToTimestring } from '../util'
import { formatProjectTime } from '../zoom/formatProjectTime'

import './Player.css'

import type { MixData, MixSource, NameGroupResult, RegionTempo, RejectedRegion, SessionDetail, SessionRegion, SessionTrack, Song } from '../../backend/src/api/types'
import type { ProjectTimeSeconds } from '../zoom/zoom_l12.ts'
import { TrackListEditor } from './TrackListEditor.tsx'
import { TrackMeta, isStereoTrackFile } from '../tracks/trackList'
import { Peaks, peaksDuration, sessionDuration } from '../peaks/peaks'
import { loadPeaks } from '../peaks/loadPeaks'
import { SessionBrowser } from './SessionBrowser.tsx'
import { SessionAnalysis } from './SessionAnalysis'
import { SongBar } from './SongBar.tsx'
import { formatBpm, isUnreviewed, newRegionBounds, regionAt, regionLabel, upsertRegion, withoutRegion } from '../regions/regions'
import { withNamed } from '../suggestions/suggestions'
import { inView, songView } from './timelineMath'
import { tempoCurve } from '../tempo/tempoCurve'
import { DEFAULT_CHANNEL, SongMix, defaultMix, fitMix, nextSongMix, regionMixes, sameMix } from '../mix/mix'
import { copiedMix, mergeCopiedMix } from '../mix/copy'
import { formatLength, recordedDate } from '../sessions/sessionList'
import { Bounds, Edge, NoteTarget, PlayheadSpot, dragEdge, edgeLimits, editView, followPlayhead, noteInput, playheadLeft } from '../player/playerState'

// Golden sessions are what the analysis is measured against, so the mark is a claim worth spelling out.
const GOLDEN_PROMPT = 'Mark this session as golden?\n\n'
    + 'It says the session has been checked by hand from end to end: every song is labelled, '
    + 'the starts and ends are right, and nothing that isn\'t a song is left as one. '
    + 'The analysis is tuned and scored against golden sessions.';

// Used until any track's length is known.
const FALLBACK_PROJECT_LENGTH = 2 * 60 * 60;

export type PlayerProps = {
    me: Me,
    audioSystem: AudioSystem,
    sessionId: number,
    // open with the playhead here (a link to a song take or a note)
    startAt?: number | null,
}

// the mixer's channels: visible tracks, in position order (the API sorts them)
function mixerTracks(tracks: SessionTrack[]): TrackMeta[] {
    return tracks.filter(t => !t.hidden).map(t => ({ url: t.file, name: t.name }));
}

// "04:55" for the LCD's position inside a song
function minutesSeconds(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function Player(props: PlayerProps) {
    const [session, setSession] = useState<SessionDetail|null>(null);
    const [editingTracks, setEditingTracks] = useState(false);
    const [loadError, setLoadError] = useState<string|null>(null);
    const [displayedProjectTime, setDisplayedProjectTime] = useState<ProjectTimeSeconds>(0);
    const [playing, setPlaying] = useState(false);
    // every track is held until one that fell behind can play again
    const [buffering, setBuffering] = useState(false);
    // overview waveforms by track file, from the peaks worker's files
    const [peaks, setPeaks] = useState<Map<string, Peaks>>(new Map());
    // track lengths from the <audio> elements' metadata, by track file
    const [audioDurations, setAudioDurations] = useState<Record<string, number>>({});

    const [selectedRegionId, setSelectedRegionId] = useState<number | null>(null);
    // the timeline shows the selected song instead of the whole session;
    // opening a song turns it on
    const [zoomed, setZoomed] = useState(false);
    // edit mode for the selected song: its edges are dragged on the timeline
    const [editingSong, setEditingSong] = useState(false);
    // the selected song's edges while one is being dragged, before saving
    const [draft, setDraft] = useState<{ regionId: number, bounds: Bounds } | null>(null);
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const [dragError, setDragError] = useState<string | null>(null);
    // a dragged edge's save is in flight; edgeSave numbers the saves
    const [savingEdge, setSavingEdge] = useState(false);
    const edgeSave = useRef(0);
    // finer waveforms for the song view, by track file; loaded the first
    // time a song is shown
    const [fullPeaks, setFullPeaks] = useState<{ sessionId: number, peaks: Map<string, Peaks> } | null>(null);
    // the selected song's beats, for the song view's tempo line
    const [tempo, setTempo] = useState<{ regionId: number, data: RegionTempo | null } | null>(null);
    // song titles for labelling regions; editors only
    const [songs, setSongs] = useState<Song[]>([]);

    // The mixer: inside a song region that has a mix, that song's mix (with
    // any changes not saved yet); anywhere else the free mix, which is the
    // listener's own and isn't saved.
    const [freeMix, setFreeMix] = useState<MixData | null>(null);
    const [songMix, setSongMix] = useState<SongMix | null>(null);
    const songMixRef = useRef(songMix);
    songMixRef.current = songMix;

    const canEdit = hasRole(props.me, 'editor');
    const isAdmin = hasRole(props.me, 'admin');

    // regions marked "not a song": hidden, listed in the Songs tab for editors to bring back
    const [rejected, setRejected] = useState<RejectedRegion[]>([]);
    useEffect(() => {
        setRejected([]);
        if (!canEdit)
            return;
        let stale = false;
        listRejectedRegions(props.sessionId).then(
            list => { if (!stale) setRejected(list); },
            e => console.error('Failed to load rejected regions', e));
        return () => { stale = true; };
    }, [canEdit, props.sessionId]);

    const [goldenBusy, setGoldenBusy] = useState(false);
    const toggleGolden = async () => {
        if (!session)
            return;
        const golden = session.goldenAt === null;
        if (golden && !window.confirm(GOLDEN_PROMPT))
            return;
        setGoldenBusy(true);
        try {
            const { goldenAt } = await setSessionGolden(session.id, golden);
            setSession(s => s && { ...s, goldenAt });
        } catch (e) {
            window.alert(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            setGoldenBusy(false);
        }
    };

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
    const notes = useMemo(() => session?.notes ?? [], [session]);
    const folderFiles = useMemo(() => sessionFiles ? sessionFiles.map(f => f.name) : [], [sessionFiles]);
    const trackFiles = useMemo(() => tracks ? tracks.map(t => t.url) : [], [tracks]);
    const sessionMixes = session?.mixes;
    const mixesByRegion = useMemo(() => regionMixes(sessionMixes ?? []), [sessionMixes]);

    // the free mix has a channel for each track shown
    useEffect(() => {
        if (tracks)
            setFreeMix(m => fitMix(m ?? defaultMix(trackFiles), trackFiles));
    }, [tracks, trackFiles]);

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

    const projectLength = useMemo(() => sessionDuration([
        ...Array.from(peaks.values(), peaksDuration),
        ...Object.values(audioDurations),
    ]) ?? FALLBACK_PROJECT_LENGTH, [peaks, audioDurations]);

    const selectedRegion = useMemo(() => regions.find(r => r.id === selectedRegionId) ?? null, [regions, selectedRegionId]);
    const editing = editingSong && selectedRegion !== null;
    const showSong = (zoomed || editing) && selectedRegion !== null;

    // The overview peaks are too coarse for a single song (a third of a
    // second each), so the song view draws the full-resolution ones. They
    // are a few hundred kB per track: only fetched once a song is shown.
    useEffect(() => {
        if (!showSong || !sessionTracks)
            return;
        let cancelled = false;
        loadPeaks(props.sessionId, sessionTracks.filter(t => !t.hidden), folderFiles, 'full')
            .then(loaded => { if (!cancelled) setFullPeaks({ sessionId: props.sessionId, peaks: loaded }); });
        return () => { cancelled = true; };
    }, [showSong, sessionTracks, folderFiles, props.sessionId]);

    useEffect(() => {
        if (!showSong || selectedRegionId === null)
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
    }, [showSong, selectedRegionId]);

    // The view follows the saved bounds, not a drag in progress, so it holds
    // still under the pointer.
    const songStart = showSong ? selectedRegion!.startSeconds : undefined;
    const songEnd = showSong ? selectedRegion!.endSeconds : undefined;
    const view = useMemo(() => {
        if (songStart === undefined || songEnd === undefined)
            return undefined;
        const bounds = { startSeconds: songStart, endSeconds: songEnd };
        return editing ? editView(bounds, projectLength) : songView(bounds, projectLength);
    }, [songStart, songEnd, editing, projectLength]);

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

    const playingId = regionAt(regions, displayedProjectTime)?.id ?? null;

    // A link with a time: once the session is loaded, put the playhead there
    // and open the song playing there. Again if the link's time changes.
    const startedAt = useRef<number | null>(null);
    const startAt = props.startAt ?? null;
    const loaded = session !== null;
    useEffect(() => {
        if (!loaded || startAt === null || startedAt.current === startAt)
            return;
        startedAt.current = startAt;
        props.audioSystem.update({ position: startAt });
        setDisplayedProjectTime(startAt);
        const there = regionAt(regions, startAt);
        if (there) {
            setSelectedRegionId(there.id);
            setZoomed(true);
        }
    }, [loaded, startAt, regions, props.audioSystem]);

    // In the song view, a playhead leaving the song takes the view along, to
    // the song it's in now or out to the whole session. Not while editing.
    useEffect(() => {
        if (editing)
            return;
        const follow = followPlayhead(view, displayedProjectTime, regions);
        if (follow.kind === 'select')
            setSelectedRegionId(follow.regionId);
        else if (follow.kind === 'whole')
            setZoomed(false);
    }, [editing, view, displayedProjectTime, regions]);

    // "Add song at playhead" on the timeline bar: the request in flight, and
    // why the last one couldn't be made
    const [addingRegion, setAddingRegion] = useState(false);
    const [addRegionError, setAddRegionError] = useState<string | null>(null);
    const playheadSpot = useRef<PlayheadSpot>({ time: 0, playing: false, regionId: null });
    // a region the page had turned out to be gone from the server; said until another one is picked
    const [goneNotice, setGoneNotice] = useState<string | null>(null);
    useEffect(() => {
        if (selectedRegionId !== null)
            setGoneNotice(null);
    }, [selectedRegionId]);

    // The message is about where the playhead was, so it goes when the
    // playhead does; and with the button, when the timeline shows a song.
    useEffect(() => {
        const was = playheadSpot.current;
        const now = { time: displayedProjectTime, playing, regionId: playingId };
        playheadSpot.current = now;
        if (showSong || playheadLeft(was, now))
            setAddRegionError(null);
    }, [displayedProjectTime, playing, playingId, showSong]);

    // switch to a song's mix when the playhead enters it; leaving it for a gap
    // or a song without a mix, the mixer stays as it was (the song's mix, with
    // any unsaved changes, becomes the free mix), so it carries over
    useEffect(() => {
        if (!freeMix)
            return;
        const prev = songMixRef.current;
        const next = nextSongMix(prev, playingId, mixesByRegion, trackFiles, freeMix);
        if (next === prev)
            return;
        if (prev && !next)
            setFreeMix(prev.current);
        setSongMix(next);
    }, [playingId, mixesByRegion, trackFiles, freeMix]);

    const mix = songMix?.current ?? freeMix;

    // a change on the mixer goes to whichever mix is playing
    const changeMix = useCallback((update: (m: MixData) => MixData) => {
        if (songMixRef.current)
            setSongMix(s => s && { ...s, current: update(s.current) });
        else
            setFreeMix(m => m && update(m));
    }, []);

    const setRegions = useCallback((update: (regions: SessionRegion[]) => SessionRegion[]) => {
        setSession(s => s && { ...s, regions: update(s.regions) });
    }, []);

    // "Not a song": gone from the session (its mix and notes detached), listed
    // under the Songs tab until someone brings it back.
    const onRegionRejected = (r: SessionRegion) => {
        setSession(s => s && withoutRegion(s, r.id));
        setRejected(list => [...list.filter(x => x.id !== r.id), {
            id: r.id, startSeconds: r.startSeconds, endSeconds: r.endSeconds, source: r.source,
            rejectedAt: new Date().toISOString(), rejectedBy: props.me.id, rejectedByName: props.me.name,
        }].sort((a, b) => a.startSeconds - b.startSeconds || a.id - b.id));
        if (r.id === selectedRegionId)
            selectRegionId(null);
    };

    // A suggestion couldn't be accepted because the region isn't what the page
    // has any more: read it again, and only it. Gone from the session (someone
    // rejected or deleted it): out of the list, with a line on the timeline bar.
    const onRefreshRegion = async (id: number) => {
        const fresh = (await getSession(props.sessionId, WRITE_TIMEOUT_MS)).regions.find(r => r.id === id);
        if (fresh) {
            setRegions(rs => upsertRegion(rs, fresh));
            return fresh;
        }
        setSession(s => s && withoutRegion(s, id));
        if (id === selectedRegionId)
            selectRegionId(null);
        setGoneNotice('That region is gone: it was marked not a song, or deleted, meanwhile.');
        if (canEdit)
            listRejectedRegions(props.sessionId).then(setRejected, e => console.error('Failed to load rejected regions', e));
        return undefined;
    };

    // A group of unnamed takes was named from here: the ones in this session
    // carry the song at once. Then the regions are read again in the
    // background, for their take types and for what the takes left out of the
    // naming are told now; the page doesn't wait for it.
    const onGroupNamed = (named: NameGroupResult) => {
        setRegions(rs => withNamed(rs, named, props.me.id, new Date().toISOString()));
        setSongs(ss => [...ss.filter(s => s.id !== named.song.id), named.song].sort((a, b) => a.title.localeCompare(b.title)));
        getSession(props.sessionId).then(
            fresh => setSession(s => s && s.id === fresh.id ? { ...s, regions: fresh.regions } : s),
            e => console.error('Failed to reload the regions', e));
    };

    const onRestoreRegion = async (id: number) => {
        const restored = await restoreRegion(id);
        setRejected(list => list.filter(x => x.id !== id));
        setRegions(rs => upsertRegion(rs, restored));
    };

    const onTrackDuration = useCallback((track: string, seconds: number) => {
        if (!Number.isFinite(seconds) || seconds <= 0)
            return;
        setAudioDurations(prev => prev[track] === seconds ? prev : { ...prev, [track]: seconds });
    }, []);

    // TODO - useRafLoop
    useLayoutEffect(() => {
        const i = setInterval(() => {
            const { position } = props.audioSystem.query();
            const playback = props.audioSystem.playback();
            setDisplayedProjectTime(position);
            // what the listener asked for: still "playing" while buffering
            setPlaying(playback.playing);
            setBuffering(playback.buffering);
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

    if (!session || !tracks || !mix) {
        return <span className="playerLoading">Loading tracks...</span>;
    }

    if (editingTracks) {
        return (
            <TrackListEditor
                sessionId={session.id}
                folder={session.folder}
                tracks={session.tracks}
                onSaved={saved => { setSession(s => s && { ...s, tracks: saved }); setEditingTracks(false); }}
                onCancel={() => setEditingTracks(false)}
            />
        );
    }

    const channels = tracks.map((t: TrackMeta) =>
        <AudioChannel
            audioSystem={props.audioSystem}
            name={t.name}
            stereo={isStereoTrackFile(t.url)}
            url={streamUrl(session.id, t.url)}
            key={t.url}
            onDuration={seconds => onTrackDuration(t.url, seconds)}
            state={mix.channels[t.url] ?? DEFAULT_CHANNEL}
            onChange={state => changeMix(m => ({ ...m, channels: { ...m.channels, [t.url]: state } }))}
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

    // Opening a song shows it on the timeline and plays from its start. While
    // editing, picking another song only switches which one is edited.
    const selectRegion = (r: SessionRegion) => {
        setSelectedRegionId(r.id);
        // an edge save still in flight finishes on its own; only its outcome's display is dropped
        edgeSave.current++;
        setDraft(null);
        setDragError(null);
        setSavingEdge(false);
        if (editing)
            return;
        setZoomed(true);
        setProjectTime(r.startSeconds);
    };

    const selectRegionId = (id: number | null) => {
        setSelectedRegionId(id);
        if (id === null) {
            setZoomed(false);
            setEditingSong(false);
        }
    };

    // The song toggle on the timeline: with the playhead elsewhere, it goes
    // to the song's start, or the view would follow it straight back out.
    const showSelectedSong = () => {
        if (!selectedRegion)
            return;
        setZoomed(true);
        if (!inView(displayedProjectTime, songView(selectedRegion, projectLength)))
            setProjectTime(selectedRegion.startSeconds);
    };

    const playingRegion = regionAt(regions, displayedProjectTime);
    // its cover and artist, once the song list has loaded; the title never waits for it
    const playingSong = playingRegion?.songId != null ? songs.find(s => s.id === playingRegion.songId) : undefined;

    // Save the mixer as a song region's mix: everyone hears it whenever that
    // song plays.
    const saveSongMix = async (r: SessionRegion) => {
        const data = mix;
        const existing = mixesByRegion.get(r.id);
        const saved = existing
            ? await patchMix(existing.id, { name: regionLabel(r), data, songId: r.songId })
            : await createMix(session.id, { name: regionLabel(r), data, regionId: r.id, songId: r.songId });
        setSession(s => s && { ...s, mixes: [saved, ...s.mixes.filter(m => m.id !== saved.id)] });
        if (playingId === r.id)
            setSongMix({ regionId: r.id, mixId: saved.id, saved: data, current: data });
    };

    const removeSongMix = async (r: SessionRegion) => {
        const existing = mixesByRegion.get(r.id);
        if (!existing)
            return;
        await deleteMix(existing.id);
        setSession(s => s && { ...s, mixes: s.mixes.filter(m => m.id !== existing.id) });
    };

    // Another song's saved mix onto the mixer, where the playhead is: picked
    // in the mix list to hear it here, not to go to that song. Like a change
    // made by hand, it goes to the playing song's mix (then unsaved) or to the
    // free mix.
    const useSongMix = (r: SessionRegion) => {
        const saved = mixesByRegion.get(r.id);
        if (saved)
            changeMix(m => fitMix(saved.data as MixData, trackFiles, m));
    };

    // A mix of another session onto the mixer, by track name. It goes the way
    // of a change made by hand: to the song's mix if one is playing (which
    // then has unsaved changes), to the free mix otherwise. Nothing is saved.
    const copyMix = async (source: MixSource) => {
        const got = await getMixSource(session.id, source.id);
        changeMix(m => mergeCopiedMix(m, got.data));
        return copiedMix(got, session.tracks);
    };

    const addRegion = async () => {
        const bounds = newRegionBounds(regions, displayedProjectTime, projectLength);
        if (!bounds) {
            const inside = regionAt(regions, displayedProjectTime);
            throw new Error(inside
                ? `The playhead is inside "${regionLabel(inside)}": move it to a gap, or split that song`
                : 'No room for a song here');
        }
        const created = await createRegion(session.id, bounds);
        setRegions(rs => upsertRegion(rs, created));
        setSelectedRegionId(created.id);
        setZoomed(true);
    };

    const onAddRegion = async () => {
        setAddingRegion(true);
        setAddRegionError(null);
        try {
            await addRegion();
        } catch (e) {
            setAddRegionError(e instanceof Error ? e.message : String(e));
        } finally {
            setAddingRegion(false);
        }
    };

    const addNote = async (body: string, target: NoteTarget) => {
        const created = await createNote(session.id, { body, ...noteInput(target, displayedProjectTime, playingRegion) });
        setSession(s => s && { ...s, notes: [...s.notes, created] });
    };

    // dragging a song edge: shown at once, saved on release
    const dragSongEdge = (edge: Edge, time: number) => {
        if (!selectedRegion)
            return;
        const current = draftRef.current?.regionId === selectedRegion.id ? draftRef.current.bounds : selectedRegion;
        const bounds = dragEdge(current, edge, time, edgeLimits(regions, selectedRegion, projectLength));
        setDraft({ regionId: selectedRegion.id, bounds });
    };

    const discardSongEdge = () => {
        edgeSave.current++;
        setDraft(null);
        setDragError(null);
        setSavingEdge(false);
    };

    // Releasing an edge saves it. Until the save has answered, the dragged
    // edges stay on screen and "Done" waits; if it fails they stay too, with
    // the error, to be saved again or discarded: they are what the person
    // wants, and snapping back would look like it had been saved and undone.
    const commitSongEdge = async () => {
        const d = draftRef.current;
        const r = d ? regions.find(x => x.id === d.regionId) : undefined;
        if (!d || !r || (d.bounds.startSeconds === r.startSeconds && d.bounds.endSeconds === r.endSeconds)) {
            discardSongEdge();
            return;
        }
        // a later drag (or a discard) outdates this save's outcome
        const turn = ++edgeSave.current;
        setDragError(null);
        setSavingEdge(true);
        try {
            const saved = await patchRegion(r.id, d.bounds);
            setRegions(rs => upsertRegion(rs, saved));
            if (turn === edgeSave.current)
                setDraft(null);
        } catch (e) {
            if (turn === edgeSave.current)
                setDragError(`Not saved: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            if (turn === edgeSave.current)
                setSavingEdge(false);
        }
    };

    // the song being dragged is drawn at its new edges
    const shownRegions = draft
        ? regions.map(r => r.id === draft.regionId ? { ...r, ...draft.bounds } : r)
        : regions;
    const noteFlags = notes
        .filter(n => n.atSeconds !== null)
        .map(n => ({ key: `n${n.id}`, time: n.atSeconds!, text: n.body }));

    const showSongBar = canEdit && selectedRegion !== null && (editing || isUnreviewed(selectedRegion));
    const sessionName = session.title ?? recordedDate(session) ?? session.folder;
    const bpm = playingRegion ? formatBpm(playingRegion.bpm) : null;

    return (
        <div className="playerPage">
            <div className="sessionBar">
                <a className="crumb" href="#/">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3 5 8l5 5" /></svg>
                    Sessions
                </a>
                <h1 title={session.folder}>{sessionName}</h1>
                <span className="sessionMeta">
                    {projectLength !== FALLBACK_PROJECT_LENGTH && `${formatLength(projectLength)} · `}{tracks.length} tracks
                </span>
                {session.goldenAt !== null && !isAdmin &&
                    <span className="goldenMark" title="Checked by hand from end to end: every song labelled, with the right bounds">Golden</span>}
                <span className="spacer" />
                {isAdmin && <SessionAnalysis sessionId={session.id} />}
                {isAdmin &&
                    <button className={session.goldenAt !== null ? 'btn golden' : 'btn'} aria-pressed={session.goldenAt !== null}
                        disabled={goldenBusy} onClick={toggleGolden}
                        title={session.goldenAt !== null
                            ? 'This session is ground truth for the analysis. Click to take the mark back.'
                            : 'Mark this session as checked by hand: every song labelled, bounds right, no false regions'}>
                        {session.goldenAt !== null ? 'Golden ✓' : 'Mark golden'}
                    </button>}
                {canEdit && <button className="btn" onClick={() => setEditingTracks(true)}>Edit tracks</button>}
            </div>

            {/* --strips: how many share the mixer's width (the tracks, FX and master) */}
            <div className="stage" style={{ '--strips': channels.length + 2 } as CSSProperties}>
                <div className="channels">
                    {channels}
                    <div className="buses">
                        <FxChannel controller={fxChannelController} state={mix.fxReturn}
                            onChange={fxReturn => changeMix(m => ({ ...m, fxReturn }))} />
                        <MasterChannel controller={masterChannelController} state={mix.master}
                            onChange={master => changeMix(m => ({ ...m, master }))} />
                    </div>
                </div>

                <aside className="sidePanel">
                    <div className="screen">
                        <span className="screenSongRow">
                            {playingSong?.coverUrl && <img className="screenCover" src={playingSong.coverUrl} alt="" />}
                            <span className="screenSongText">
                                <span className="screenSong">{playingRegion ? regionLabel(playingRegion).toUpperCase() : 'BETWEEN SONGS'}</span>
                                {playingSong?.artist && <span className="screenArtist">{playingSong.artist.toUpperCase()}</span>}
                            </span>
                        </span>
                        <span className="screenTime" id="playbackPosition">{floatToTimestring(displayedProjectTime).replace(/ /g, '')}</span>
                        <span className="screenSub">
                            <span>{playingRegion && `SONG ${regions.indexOf(playingRegion) + 1}/${regions.length}  ${minutesSeconds(displayedProjectTime - playingRegion.startSeconds)}/${minutesSeconds(playingRegion.endSeconds - playingRegion.startSeconds)}`}</span>
                            <span>{bpm}</span>
                        </span>
                    </div>
                    <Transport audioSystem={props.audioSystem} playing={playing} buffering={buffering} />
                    <SessionBrowser
                        regions={regions}
                        markers={markers}
                        notes={notes}
                        mixesByRegion={mixesByRegion}
                        selectedRegionId={selectedRegionId}
                        playing={playingRegion}
                        projectTime={displayedProjectTime}
                        canEdit={canEdit}
                        noDrums={!session.tracks.some(t => t.drums)}
                        songMix={songMix && { regionId: songMix.regionId, modified: !sameMix(songMix.current, songMix.saved) }}
                        onSelectRegion={selectRegion}
                        onSeek={setProjectTime}
                        onSaveMix={saveSongMix}
                        onRevertMix={() => setSongMix(s => s && { ...s, current: s.saved })}
                        onRemoveMix={removeSongMix}
                        sessionId={session.id}
                        onCopyMix={copyMix}
                        onUseMix={useSongMix}
                        onAddNote={addNote}
                        rejected={rejected}
                        onRestoreRegion={onRestoreRegion}
                    />
                </aside>
            </div>

            <div className={editing ? 'timelinePanel editing' : 'timelinePanel'}>
                <div className="timelineBar">
                    <div className="seg" role="group" aria-label="Timeline shows">
                        <button aria-pressed={!showSong} disabled={editing} onClick={() => setZoomed(false)}>Whole session</button>
                        <button aria-pressed={showSong} disabled={!selectedRegion} onClick={showSelectedSong}
                            title={selectedRegion ? regionLabel(selectedRegion) : undefined}>
                            {selectedRegion ? regionLabel(selectedRegion) : 'Song'}
                        </button>
                    </div>
                    {selectedRegion && <span className="timelineSongTimes">{formatProjectTime(selectedRegion.startSeconds)} – {formatProjectTime(selectedRegion.endSeconds)}</span>}
                    <span className="spacer" />
                    {(addRegionError ?? goneNotice) && <span className="timelineError" role="alert">{addRegionError ?? goneNotice}</span>}
                    {/* only over the whole session: a song view (editing included) has no gap to put one in */}
                    {canEdit && !showSong &&
                        <button className="btn" disabled={addingRegion} onClick={onAddRegion}
                            title="A new song region in the gap the playhead is in">Add song at playhead</button>}
                    {canEdit && selectedRegion && !editing &&
                        <button className="btn" onClick={() => { setEditingSong(true); setZoomed(true); }}>Edit song</button>}
                </div>
                <Timeline
                    markers={markers}
                    notes={noteFlags}
                    projectTime={displayedProjectTime}
                    projectLength={projectLength}
                    setProjectTime={setProjectTime}
                    lanes={lanes}
                    regions={shownRegions}
                    selectedRegionId={selectedRegionId}
                    onSelectRegion={selectRegion}
                    view={view}
                    tempo={timelineTempo}
                    edit={editing ? {
                        bounds: draft?.regionId === selectedRegion.id ? draft.bounds : selectedRegion,
                        onDrag: dragSongEdge,
                        onCommit: commitSongEdge,
                    } : null}
                />
            </div>

            {showSongBar &&
                <SongBar
                    sessionId={session.id}
                    session={{ sessionFolder: session.folder, sessionTitle: session.title, recordedAt: session.recordedAt }}
                    onGroupNamed={onGroupNamed}
                    onRefreshRegion={onRefreshRegion}
                    region={selectedRegion}
                    regions={regions}
                    songs={songs}
                    editing={editing}
                    draft={draft?.regionId === selectedRegion.id ? draft.bounds : null}
                    dragError={dragError}
                    savingEdge={savingEdge}
                    onSaveEdge={commitSongEdge}
                    onDiscardEdge={discardSongEdge}
                    projectTime={displayedProjectTime}
                    onEdit={() => { setEditingSong(true); setZoomed(true); }}
                    onDone={() => { setEditingSong(false); discardSongEdge(); }}
                    onSelect={selectRegionId}
                    onRegionSaved={r => setRegions(rs => upsertRegion(rs, r))}
                    onRegionDeleted={id => { setRegions(rs => rs.filter(r => r.id !== id)); if (id === selectedRegionId) selectRegionId(null); }}
                    onRegionRejected={onRegionRejected}
                    onSongCreated={song => setSongs(ss => [...ss, song].sort((a, b) => a.title.localeCompare(b.title)))}
                />}
        </div>
    );
}
