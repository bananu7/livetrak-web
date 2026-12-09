import { ChangeEvent, useEffect, useRef, useState } from 'react'
import * as tus from 'tus-js-client'
import type { UploadBatch } from '../../backend/src/api/types'
import { ApiError, abortUpload, declareUpload, finishUpload, listUploads } from '../api'
import { FOLDER_RE, MAX_FILES, Selection, UploadPlan, matchBatch, selectFiles } from '../upload/selectFiles'
import './Upload.css'

// Each PATCH must finish within the proxy's read timeout; 8 MiB is ~13 s at 5 Mbit/s.
const CHUNK_SIZE = 8 * 1024 * 1024;
const RETRY_DELAYS = [0, 1000, 3000, 5000, 10000, 20000, 30000, 60000];

type Phase =
    | { kind: 'pick' }
    | { kind: 'review', selection: Selection<File>, folder: string }
    | { kind: 'uploading', batch: UploadBatch, plan: UploadPlan<File> }
    | { kind: 'finishing', batch: UploadBatch }
    | { kind: 'done', sessionId: number, folder: string };

function formatBytes(n: number): string {
    if (n >= 1024 ** 3)
        return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2)
        return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.ceil(n / 1024)} kB`;
}

function sendFile(p: UploadPlan<File>[number], batchId: number, onProgress: (bytes: number) => void,
    track: (u: tus.Upload | null) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const upload = new tus.Upload(p.file, {
            endpoint: '/api/uploads/tus',
            // declared already: resume there (HEAD, then PATCH from the offset)
            uploadUrl: p.uploadUrl,
            uploadSize: p.size,
            metadata: { batch: String(batchId), filename: p.name },
            chunkSize: CHUNK_SIZE,
            retryDelays: RETRY_DELAYS,
            // the server keeps track of what was received
            storeFingerprintForResuming: false,
            onProgress: bytes => onProgress(bytes),
            onSuccess: () => { track(null); resolve(); },
            onError: e => { track(null); reject(e); },
        });
        track(upload);
        upload.start();
    });
}

export type UploadProps = {
    onDone: (sessionId: number) => void,
}

export function Upload(props: UploadProps) {
    const [phase, setPhase] = useState<Phase>({ kind: 'pick' });
    const [open, setOpen] = useState<UploadBatch[]>([]);
    const [error, setError] = useState<string|null>(null);
    // bytes on the server per file name, while uploading
    const [sent, setSent] = useState<Record<string, number>>({});
    const current = useRef<tus.Upload | null>(null);
    const cancelled = useRef(false);

    const refreshOpen = () => listUploads().then(setOpen).catch(() => setOpen([]));
    useEffect(() => { refreshOpen(); }, []);

    // closing the tab mid-upload loses nothing (it can be resumed), but warn anyway
    const busy = phase.kind === 'uploading' || phase.kind === 'finishing';
    useEffect(() => {
        if (!busy)
            return;
        const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [busy]);

    const onPick = (e: ChangeEvent<HTMLInputElement>) => {
        setError(null);
        const files = Array.from(e.target.files ?? []);
        e.target.value = '';
        if (files.length === 0)
            return;
        const selection = selectFiles(files);
        setPhase({ kind: 'review', selection, folder: selection.folder ?? '' });
    };

    const run = async (batch: UploadBatch, plan: UploadPlan<File>) => {
        cancelled.current = false;
        setSent(Object.fromEntries(plan.map(p => [p.name, p.received])));
        setPhase({ kind: 'uploading', batch, plan });
        try {
            for (const p of plan) {
                if (cancelled.current)
                    return;
                if (p.received >= p.size)
                    continue;
                await sendFile(p, batch.id,
                    bytes => setSent(s => ({ ...s, [p.name]: bytes })),
                    u => { current.current = u; });
            }
            if (cancelled.current)
                return;
            setPhase({ kind: 'finishing', batch });
            const { sessionId } = await finishUpload(batch.id);
            setPhase({ kind: 'done', sessionId, folder: batch.folder });
        } catch (e) {
            if (cancelled.current)
                return;
            setError(`${e instanceof Error ? e.message : String(e)}. Pick the same folder again to continue where it stopped.`);
            setPhase({ kind: 'pick' });
            refreshOpen();
        }
    };

    const start = async (selection: Selection<File>, folder: string) => {
        setError(null);
        const existing = open.find(b => b.folder === folder);
        if (existing) {
            const plan = matchBatch(existing, selection);
            if (plan)
                return run(existing, plan);
            if (!window.confirm(`There's an unfinished upload of ${folder} with different files. Discard it and start over?`))
                return;
            await abortUpload(existing.id);
        }
        try {
            const batch = await declareUpload({
                folder,
                files: selection.files.map(s => ({ name: s.name, size: s.file.size })),
            });
            const plan = matchBatch(batch, selection);
            if (!plan)
                throw new Error('the server listed different files than were sent');
            await run(batch, plan);
        } catch (e) {
            setError(e instanceof ApiError && e.status === 409
                ? `Can't upload ${folder}: ${e.message}`
                : e instanceof Error ? e.message : String(e));
        }
    };

    const cancel = async (batch: UploadBatch) => {
        if (!window.confirm('Stop and throw away this upload?'))
            return;
        cancelled.current = true;
        await current.current?.abort();
        try {
            await abortUpload(batch.id);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
        setPhase({ kind: 'pick' });
        refreshOpen();
    };

    const discard = async (batch: UploadBatch) => {
        if (!window.confirm(`Throw away the unfinished upload of ${batch.folder}?`))
            return;
        await abortUpload(batch.id);
        refreshOpen();
    };

    return (
        <div className="upload">
            <h2>Upload a session</h2>
            {error && <p className="warning" role="alert">{error}</p>}

            {phase.kind === 'pick' && <>
                <p>
                    Pick the session folder from the recorder (named like <code>261206_104345</code>),
                    with its tracks already converted to M4A. WAV files are sent only for tracks
                    that have no smaller version.
                </p>
                <label className="pickFolder">
                    Choose folder…
                    {/* webkitdirectory: pick a whole folder (all current browsers) */}
                    <input type="file" onChange={onPick}
                        {...{ webkitdirectory: '', directory: '' } as Record<string, string>} />
                </label>
                {open.length > 0 && <div className="openBatches">
                    <h3>Unfinished uploads</h3>
                    <ul>
                        {open.map(b => {
                            const total = b.files.reduce((n, f) => n + f.size, 0);
                            const done = b.files.reduce((n, f) => n + f.received, 0);
                            return (
                                <li key={b.id}>
                                    <code>{b.folder}</code>: {formatBytes(done)} of {formatBytes(total)}.
                                    Pick the same folder to continue, or{' '}
                                    <button className="link" onClick={() => discard(b)}>discard it</button>.
                                </li>
                            );
                        })}
                    </ul>
                </div>}
            </>}

            {phase.kind === 'review' && (() => {
                const { selection, folder } = phase;
                const total = selection.files.reduce((n, s) => n + s.file.size, 0);
                const tracks = selection.files.filter(s => s.name.startsWith('TRACK')).length;
                const folderOk = FOLDER_RE.test(folder);
                const problems = [
                    ...(folderOk ? [] : ['The folder name must look like 261206_104345 (date_time of the recording).']),
                    ...(tracks === 0 ? ['There are no TRACK audio files in this folder.'] : []),
                    ...(selection.files.length > MAX_FILES ? [`At most ${MAX_FILES} files.`] : []),
                ];
                const resuming = open.some(b => b.folder === folder && matchBatch(b, selection));
                return <>
                    <label className="folderName">
                        Session folder
                        <input type="text" value={folder} placeholder="YYMMDD_HHMMSS"
                            onChange={e => setPhase({ ...phase, folder: e.target.value.trim() })} />
                    </label>
                    <p>{tracks} track{tracks === 1 ? '' : 's'}, {selection.files.length} files, {formatBytes(total)}.</p>
                    <ul className="fileList">
                        {selection.files.map(s => <li key={s.name}><code>{s.name}</code> {formatBytes(s.file.size)}</li>)}
                    </ul>
                    {selection.ignored.length > 0 && <details>
                        <summary>{selection.ignored.length} file{selection.ignored.length === 1 ? '' : 's'} left out</summary>
                        <ul>{selection.ignored.map(i => <li key={i.name}><code>{i.name}</code>: {i.reason}</li>)}</ul>
                    </details>}
                    {problems.map(p => <p key={p} className="warning">{p}</p>)}
                    <div className="actions">
                        <button type="button" onClick={() => setPhase({ kind: 'pick' })}>Back</button>
                        <button type="button" className="primary" disabled={problems.length > 0}
                            onClick={() => start(selection, folder)}>
                            {resuming ? 'Continue upload' : 'Upload'}
                        </button>
                    </div>
                </>;
            })()}

            {phase.kind === 'uploading' && (() => {
                const total = phase.plan.reduce((n, p) => n + p.size, 0);
                const done = phase.plan.reduce((n, p) => n + Math.min(sent[p.name] ?? 0, p.size), 0);
                return <>
                    <p>Uploading <code>{phase.batch.folder}</code>: {formatBytes(done)} of {formatBytes(total)}.
                        Keep this tab open; if it closes, pick the folder again to continue.</p>
                    <progress max={total} value={done} />
                    <ul className="fileList">
                        {phase.plan.map(p => {
                            const s = Math.min(sent[p.name] ?? 0, p.size);
                            return (
                                <li key={p.name} className={s >= p.size ? 'complete' : ''}>
                                    <code>{p.name}</code> <progress max={p.size} value={s} /> {Math.floor(100 * s / p.size)}%
                                </li>
                            );
                        })}
                    </ul>
                    <div className="actions">
                        <button type="button" onClick={() => cancel(phase.batch)}>Cancel upload</button>
                    </div>
                </>;
            })()}

            {phase.kind === 'finishing' && <p>All files sent; registering <code>{phase.batch.folder}</code>…</p>}

            {phase.kind === 'done' && <>
                <p>Uploaded <code>{phase.folder}</code>.</p>
                <div className="actions">
                    <button type="button" onClick={() => setPhase({ kind: 'pick' })}>Upload another</button>
                    <button type="button" className="primary" onClick={() => props.onDone(phase.sessionId)}>Open it</button>
                </div>
            </>}
        </div>
    );
}
