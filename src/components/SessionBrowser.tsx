import { KeyboardEvent, useCallback, useState } from 'react';
import type { MixSource, RejectedRegion, SessionMix, SessionNote, SessionRegion } from '../../backend/src/api/types';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { isUnreviewed, regionLabel } from '../regions/regions';
import { takeTypeHint, takeTypeLabel } from '../songs/songs';
import { listTitle, suggestionMarker } from '../suggestions/suggestions';
import { NoteTarget, notesList, shortDate } from '../player/playerState';
import { CopiedMix, copiedMixLines } from '../mix/copy';
import { MixSourcePicker } from './MixSourcePicker';
import './SessionBrowser.css';

type Tab = 'songs' | 'mixes' | 'notes';

export type SessionBrowserProps = {
    regions: SessionRegion[],
    markers: number[],
    notes: SessionNote[],
    mixesByRegion: Map<number, SessionMix>,
    selectedRegionId: number | null,
    // the song the playhead is in
    playing: SessionRegion | null,
    projectTime: number,
    canEdit: boolean,
    // no drum track is named, so the worker doesn't look for songs
    noDrums: boolean,
    // the song mix the mixer follows, or null for the free mix
    songMix: { regionId: number, modified: boolean } | null,
    onSelectRegion: (r: SessionRegion) => void,
    onSeek: (time: number) => void,
    // puts a song's saved mix on the mixer (unsaved) without moving the playhead
    onUseMix: (r: SessionRegion) => void,
    onSaveMix: (r: SessionRegion) => Promise<void>,
    onRevertMix: () => void,
    onRemoveMix: (r: SessionRegion) => Promise<void>,
    sessionId: number,
    // puts a mix saved in another session on the mixer (unsaved), matching tracks by name
    onCopyMix: (source: MixSource) => Promise<CopiedMix>,
    onAddNote: (body: string, target: NoteTarget) => Promise<void>,
    // regions marked "not a song" (editors only; empty otherwise)
    rejected: RejectedRegion[],
    onRestoreRegion: (id: number) => Promise<void>,
};

// The right-hand panel under the transport: the session's songs, the mixes
// saved for them, and notes, one tab at a time.
export function SessionBrowser(props: SessionBrowserProps) {
    const [tab, setTab] = useState<Tab>('songs');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // the last mix copied from another session, until dismissed
    const [copied, setCopied] = useState<Copied | null>(null);

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    const tabs: { key: Tab, label: string, count: number, dirty?: boolean }[] = [
        { key: 'songs', label: 'Songs', count: props.regions.length },
        { key: 'mixes', label: 'Mixes', count: props.mixesByRegion.size, dirty: props.songMix?.modified },
        { key: 'notes', label: 'Notes', count: props.notes.length },
    ];

    return (
        <div className="sessionBrowser">
            <div className="tabs" role="tablist">
                {tabs.map(t =>
                    <button key={t.key} role="tab" aria-selected={tab === t.key}
                        onClick={() => { setTab(t.key); setError(null); }}>
                        {t.label}<span className="count">{t.count}</span>
                        {t.dirty && <span className="dirty" title="Unsaved mix changes" />}
                    </button>
                )}
            </div>
            {tab === 'songs' && <SongsTab {...props} busy={busy} run={run} />}
            {tab === 'mixes' && <MixesTab {...props} busy={busy} run={run} copied={copied} setCopied={setCopied} />}
            {tab === 'notes' && <NotesTab {...props} busy={busy} run={run} />}
            {error && <div className="browserError">{error}</div>}
        </div>
    );
}

type TabProps = SessionBrowserProps & { busy: boolean, run: (action: () => Promise<void>) => Promise<void> };

function SongsTab(props: TabProps) {
    const unreviewed = props.regions.filter(isUnreviewed).length;
    // regions the analysis has something to say about: "sounds like X", or "repeats"
    const suggested = props.regions.filter(r => suggestionMarker(r) !== null).length;
    const marker = suggestionMarker;
    return (
        <>
            <div className="list">
                {props.regions.length === 0 &&
                    <p className="empty">
                        {props.noDrums
                            ? <>No drum track is named, so songs aren't found automatically.{props.canEdit && ' Name them in Edit tracks ("Kick", "Snare", "OH"…).'}</>
                            : 'No songs yet.'}
                    </p>}
                {props.regions.map(r =>
                    <div key={r.id} className={r.id === props.selectedRegionId ? 'row selected' : 'row'}
                        onClick={() => props.onSelectRegion(r)} title={listTitle(r)}>
                        <span className="time">{formatProjectTime(r.startSeconds)}</span>
                        <span className={r.songTitle === null || isUnreviewed(r) ? 'title muted' : 'title'}>
                            {listTitle(r)}{r.songTitle !== null && isUnreviewed(r) ? '?' : ''}
                        </span>
                        <span className="meta">
                            {marker(r) &&
                                <span className={`suggestionMark ${marker(r)!.kind}`} title={marker(r)!.hint}>{marker(r)!.label}</span>}
                            {takeTypeLabel(r.takeType) &&
                                <span className="takeType" title={takeTypeHint(r.takeType) ?? undefined}>{takeTypeLabel(r.takeType)}</span>}
                            {isUnreviewed(r) && <span className="unreviewedDot" title="Not reviewed" />}
                            {props.mixesByRegion.has(r.id) && <span className="hasMix">mix</span>}
                            {r.bpm !== null && r.bpm > 0 && Math.round(r.bpm)}
                        </span>
                    </div>
                )}
            </div>
            {unreviewed > 0 &&
                <div className="foot">
                    <span>{unreviewed} not reviewed{suggested > 0 && `, ${suggested} with a suggestion`}</span>
                </div>}
            {props.canEdit && props.rejected.length > 0 &&
                <details className="rejected">
                    <summary>Not songs<span className="count">{props.rejected.length}</span></summary>
                    {props.rejected.map(r =>
                        <div key={r.id} className="row" onClick={() => props.onSeek(r.startSeconds)}
                            title={r.rejectedByName ? `Marked not a song by ${r.rejectedByName}. Click to listen.` : 'Marked not a song. Click to listen.'}>
                            <span className="time">{formatProjectTime(r.startSeconds)}</span>
                            <span className="title muted">to {formatProjectTime(r.endSeconds)}</span>
                            <button className="btn" disabled={props.busy}
                                title="Bring it back as a song region"
                                onClick={e => { e.stopPropagation(); props.run(() => props.onRestoreRegion(r.id)); }}>Restore</button>
                        </div>
                    )}
                </details>}
        </>
    );
}

type Copied = { source: MixSource, done: CopiedMix };

function MixesTab(props: TabProps & { copied: Copied | null, setCopied: (c: Copied | null) => void }) {
    const [picking, setPicking] = useState(false);
    const { onCopyMix, setCopied } = props;
    const pick = useCallback(async (source: MixSource) => {
        const done = await onCopyMix(source);
        setCopied({ source, done });
        setPicking(false);
    }, [onCopyMix, setCopied]);
    // the line about the copy goes once it's no longer the news: saved, or reverted
    const saveMix = (r: SessionRegion) => props.run(async () => {
        await props.onSaveMix(r);
        setCopied(null);
    });
    const revertMix = () => {
        props.onRevertMix();
        setCopied(null);
    };
    const withMix = props.regions.filter(r => props.mixesByRegion.has(r.id));
    const removeMix = (r: SessionRegion) => {
        if (window.confirm(`Remove the mix saved for "${regionLabel(r)}"?`))
            props.run(() => props.onRemoveMix(r));
    };
    const playing = props.playing;
    if (picking)
        return <MixSourcePicker sessionId={props.sessionId} onPick={pick} onClose={() => setPicking(false)} />;
    const note = props.copied && copiedMixLines(props.copied.source, props.copied.done);
    return (
        <>
            {note &&
                <div className="copiedNote" role="status">
                    <div>
                        <p>{note.head}</p>
                        {note.details.map(d => <p key={d} className="unmatched">{d}</p>)}
                    </div>
                    <button aria-label="Dismiss" title="Dismiss" onClick={() => setCopied(null)}>×</button>
                </div>}
            <div className="list">
                <div className={props.songMix ? 'mixRow free' : 'mixRow free on'}>
                    <div className="mixTitle">Free mix</div>
                    <div className="mixMeta">Not saved</div>
                </div>
                {withMix.map(r => {
                    const mix = props.mixesByRegion.get(r.id)!;
                    const on = props.songMix?.regionId === r.id;
                    return (
                        <div key={r.id} className={on ? 'mixRow on' : 'mixRow'}
                            title={on ? undefined : 'Put this mix on the mixer. The playhead stays where it is.'}
                            onClick={() => { if (!on) props.onUseMix(r); }}>
                            <div className="mixTitle">
                                <span>{regionLabel(r)}</span>
                                <button className="time goToSong" title="Go to this song"
                                    onClick={e => { e.stopPropagation(); props.onSelectRegion(r); }}>{formatProjectTime(r.startSeconds)}</button>
                            </div>
                            <div className="mixMeta">{mix.authorName ?? 'Someone'}, {shortDate(mix.updatedAt)}</div>
                            {on && (props.songMix!.modified || props.canEdit) &&
                                <div className="mixActions" onClick={e => e.stopPropagation()}>
                                    {props.songMix!.modified && <b>Unsaved changes</b>}
                                    {props.songMix!.modified &&
                                        <button className="btn" disabled={props.busy} onClick={revertMix}>Revert</button>}
                                    {props.canEdit && props.songMix!.modified &&
                                        <button className="btn primary" disabled={props.busy} onClick={() => saveMix(r)}>Update</button>}
                                    {props.canEdit && !props.songMix!.modified &&
                                        <button className="btn danger" disabled={props.busy} onClick={() => removeMix(r)}>Remove</button>}
                                </div>}
                        </div>
                    );
                })}
            </div>
            <div className="foot mixFoot">
                <button className="btn" onClick={() => setPicking(true)}
                    title="Load a mix saved in another session into the mixer. Tracks are matched by name; nothing is saved.">Copy mix from another session…</button>
                {props.canEdit && playing && !props.mixesByRegion.has(playing.id) &&
                    <button className="btn" disabled={props.busy} onClick={() => saveMix(playing)}
                        title={`Everyone hears ${regionLabel(playing)} with the mixer as it is now`}>Save mixer as song mix</button>}
            </div>
        </>
    );
}

function NotesTab(props: TabProps) {
    const [text, setText] = useState('');
    const [target, setTarget] = useState<NoteTarget>('time');
    const playing = props.playing;
    const shownTarget: NoteTarget = target === 'song' && !playing ? 'time' : target;

    const add = () => {
        const body = text.trim();
        if (!body || props.busy)
            return;
        props.run(async () => {
            await props.onAddNote(body, shownTarget);
            setText('');
        });
    };

    const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            add();
        }
    };

    const items = notesList(props.notes, props.markers, props.regions);
    const targets: { key: NoteTarget, label: string, disabled?: boolean }[] = [
        { key: 'time', label: `At ${formatProjectTime(props.projectTime)}` },
        { key: 'song', label: playing ? regionLabel(playing) : 'Song', disabled: !playing },
        { key: 'session', label: 'Session' },
    ];

    return (
        <>
            <div className="list">
                {items.length === 0 && <p className="empty">No notes yet.</p>}
                {items.map(it => {
                    if (it.kind === 'marker')
                        return (
                            <div key={it.key} className="row marker" onClick={() => props.onSeek(it.time)}>
                                <span className="time">{formatProjectTime(it.time)}</span>
                                <span className="title muted"><span className="markerDot" />Marker {it.index}</span>
                                <span />
                            </div>
                        );
                    const { note, region } = it;
                    const onClick = note.atSeconds !== null
                        ? () => props.onSeek(note.atSeconds!)
                        : region ? () => props.onSelectRegion(region) : undefined;
                    return (
                        <div key={it.key} className={onClick ? 'noteRow clickable' : 'noteRow'} onClick={onClick}>
                            <span className="time">{it.time !== null ? formatProjectTime(it.time) : ''}</span>
                            <div>
                                <div className="noteBody">{note.body}</div>
                                <div className="noteMeta">
                                    {note.authorName ?? 'Someone'}, {shortDate(note.createdAt)}
                                    {note.atSeconds === null && (region ? ` · ${regionLabel(region)}` : ' · session')}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
            {props.canEdit &&
                <div className="foot composer">
                    <textarea id="noteText" value={text} placeholder="Add a note" disabled={props.busy}
                        onChange={e => setText(e.target.value)} onKeyDown={onKeyDown} />
                    <div className="composerRow">
                        <div className="seg" role="group" aria-label="Attach the note to">
                            {targets.map(t =>
                                <button key={t.key} className={t.key === 'song' ? 'song' : undefined} title={t.label}
                                    aria-pressed={shownTarget === t.key} disabled={t.disabled}
                                    onClick={() => setTarget(t.key)}>{t.label}</button>
                            )}
                        </div>
                        <button className="btn primary" disabled={props.busy || text.trim() === ''} onClick={add}>Add</button>
                    </div>
                </div>}
        </>
    );
}
