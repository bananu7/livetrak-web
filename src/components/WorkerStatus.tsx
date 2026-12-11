import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { BulkRequest, JobAction, JobInfo, JobsOverview, JobStatus, SessionWorkerState } from '../../backend/src/api/types'
import { actOnJob, bulkJobs, getJobs, queueSessionJob } from '../api'
import {
    analysisLabel, analyzeConfirm, cancelConfirm, type Confirm, describeBulk, describeResult, duration, holdConfirm, identifyConfirm,
    identifyLabel, isActive, jobButtons, type Label, liveness, matchesFilter, planTotal, POLL_ACTIVE_MS, POLL_IDLE_MS, releaseConfirm,
    type RowAction, seconds, SESSION_FILTERS, type SessionFilter, sessionActions, STALE_HEARTBEAT_S, summarize,
} from '../worker/control'
import './WorkerStatus.css'

// The analysis worker's page (admins), #/admin/jobs: what the job queue looks
// like, every session's analysis state, and the controls: queue a session,
// release or hold jobs, retry or cancel one. Every write is one request; the
// page then reads the overview again instead of guessing the new state.

const STATUSES: JobStatus[] = ['running', 'queued', 'failed', 'done'];

function ago(at: string, now: string): string {
    const s = seconds(at, now);
    return s >= 0 ? `${duration(s)} ago` : `in ${duration(-s)}`;
}

function time(at: string): string {
    return new Date(at).toLocaleString();
}

function Subject(props: { job: JobInfo }) {
    const { job } = props;
    if (job.sessionId !== null)
        return <a href={`#/session/${job.sessionId}`}>{job.sessionFolder}</a>;
    return <code>{JSON.stringify(job.payload)}</code>;
}

function Attempts(props: { job: JobInfo }) {
    return <>{props.job.attempts}/{props.job.maxAttempts}</>;
}

function JobError(props: { job: JobInfo }) {
    if (!props.job.lastError)
        return null;
    const firstLine = props.job.lastError.split('\n')[0];
    return (
        <details className="jobError">
            <summary>{firstLine}</summary>
            <pre>{props.job.lastError}</pre>
        </details>
    );
}

function State(props: { label: Label }) {
    const { label } = props;
    return <span className={`state ${label.tone}`} title={label.title}>{label.text}</span>;
}

// What a write answered, next to the buttons that made it.
export type Feedback = Record<string, { ok: boolean, text: string }>;

function Said(props: { feedback: Feedback, place: string }) {
    const f = props.feedback[props.place];
    if (!f)
        return null;
    return <span className={f.ok ? 'said' : 'said failed'} role={f.ok ? 'status' : 'alert'}>{f.text}</span>;
}

export function ConfirmDialog(props: { confirm: Confirm, onConfirm: () => void, onCancel: () => void }) {
    const { confirm, onConfirm, onCancel } = props;
    const titleId = useId();
    const cancel = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        cancel.current?.focus();
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onCancel]);
    return (
        <div className="confirmBackdrop" onMouseDown={e => { if (e.target === e.currentTarget) onCancel(); }}>
            <div className="confirmDialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
                <h3 id={titleId}>{confirm.title}</h3>
                {confirm.body.map((line, i) => <p key={i} className={i === 0 ? 'lead' : undefined}>{line}</p>)}
                <div className="confirmButtons">
                    <button ref={cancel} className="wbtn" onClick={onCancel}>Don't</button>
                    <button className="wbtn primary" onClick={onConfirm}>{confirm.action}</button>
                </div>
            </div>
        </div>
    );
}

export type WorkerViewProps = {
    data: JobsOverview,
    // the last refresh failed (the data shown is older)
    error: string | null,
    paused: boolean,
    onTogglePause: () => void,
    // keys of the writes in flight: their buttons are disabled
    busy: ReadonlySet<string>,
    feedback: Feedback,
    onBulk: (key: string, body: BulkRequest) => void,
    onSession: (session: SessionWorkerState, action: RowAction & { kind: 'queue' }) => void,
    onJob: (key: string, place: string, jobId: number, action: JobAction) => void,
    // for tests and screenshots: a dialog open from the start
    initialConfirm?: Confirm,
};

export function WorkerView(props: WorkerViewProps) {
    const { data, error, paused, busy, feedback, onBulk, onSession, onJob } = props;
    const [asking, setAsking] = useState<{ confirm: Confirm, run: () => void } | null>(
        props.initialConfirm ? { confirm: props.initialConfirm, run: () => {} } : null);
    const [filter, setFilter] = useState<SessionFilter>('all');
    const [withoutDrums, setWithoutDrums] = useState(false);
    const [type, setType] = useState('');
    const [limit, setLimit] = useState('5');
    const closeDialog = useCallback(() => setAsking(null), []);

    const { now } = data;
    const types = [...new Set(data.counts.map(c => c.type))];
    const count = (t: string, status: JobStatus) => data.counts.find(c => c.type === t && c.status === status)?.count ?? 0;
    const heldOf = (t: string) => data.counts.find(c => c.type === t && c.status === 'queued')?.held ?? 0;
    const total = summarize(data.counts);
    const alive = liveness(data);

    // ask first, then run
    const ask = (confirm: Confirm | null, run: () => void) => {
        if (confirm === null)
            run();
        else
            setAsking({ confirm, run });
    };

    // --- bulk ---
    const analyze = withoutDrums ? data.plans.analyzeWithoutDrums : data.plans.analyze;
    const chosenType = type === '' ? undefined : type;
    const ofType = summarize(data.counts, chosenType);
    const firstN = /^\d+$/.test(limit) && Number(limit) >= 1 ? Number(limit) : null;
    const typeBody = chosenType === undefined ? {} : { type: chosenType };
    const bulkButton = (key: string, label: string, n: number, confirm: Confirm, body: BulkRequest, title: string) =>
        <button className="wbtn" disabled={n === 0 || busy.has(key)} title={title}
            onClick={() => ask(confirm, () => onBulk(key, body))}>
            {label} ({n})
        </button>;

    const sessions = data.sessions.filter(s => matchesFilter(s, filter));

    const jobCell = (job: JobInfo) => {
        const place = `job:${job.id}`;
        const buttons = jobButtons(job, now);
        return (
            <td className="actions">
                {buttons.map(b => {
                    const key = `${place}:${b.action}`;
                    const run = () => onJob(key, place, job.id, b.action);
                    return <button key={b.action} className={b.action === 'cancel' ? 'wbtn danger' : 'wbtn'} title={b.title}
                        disabled={busy.has(key)} onClick={() => ask(b.action === 'cancel' ? cancelConfirm(job) : null, run)}>{b.label}</button>;
                })}
                <Said feedback={feedback} place={place} />
            </td>
        );
    };

    return (
        <div className="workerStatus">
            <h2>Analysis worker</h2>
            <p className="controls">
                Server time {time(now)}
                {error && <span className="warning"> · refresh failed: {error}</span>}
                {' · '}
                {paused ? 'not refreshing' : `refreshes every ${(isActive(data.counts) ? POLL_ACTIVE_MS : POLL_IDLE_MS) / 1000} s`}
                {' · '}
                <button className="link" onClick={props.onTogglePause}>{paused ? 'Resume' : 'Pause'} refresh</button>
            </p>

            <div className="tiles">
                <div className={total.running ? 'tile running' : 'tile zero'}><b>{total.running}</b> running</div>
                <div className={total.queued ? 'tile queued' : 'tile zero'}><b>{total.queued}</b> queued</div>
                <div className={total.held ? 'tile held' : 'tile zero'} title="Queued, but not taken until released"><b>{total.held}</b> held</div>
                <div className={total.failed ? 'tile failed' : 'tile zero'}><b>{total.failed}</b> failed</div>
                <div className={total.done ? 'tile done' : 'tile zero'}><b>{total.done}</b> done</div>
            </div>
            <p className={`alive ${alive.tone}`}>{alive.text}</p>

            <table className="counts">
                <thead>
                    <tr><th>type</th>{STATUSES.map(s => <th key={s} className={s}>{s}</th>)}<th className="held">of them held</th></tr>
                </thead>
                <tbody>
                    {types.length === 0 && <tr><td colSpan={STATUSES.length + 2}>No jobs yet.</td></tr>}
                    {types.map(t =>
                        <tr key={t}>
                            <td>{t}</td>
                            {STATUSES.map(s => <td key={s} className={count(t, s) ? s : 'zero'}>{count(t, s)}</td>)}
                            <td className={heldOf(t) ? 'held' : 'zero'}>{heldOf(t)}</td>
                        </tr>
                    )}
                </tbody>
            </table>

            <h3>Running ({data.running.length})</h3>
            {data.running.length === 0 ? <p className="empty">Nothing running.</p> :
                <table>
                    <thead><tr><th>#</th><th>type</th><th>subject</th><th>worker</th><th>attempt</th><th>enqueued</th><th>heartbeat</th></tr></thead>
                    <tbody>
                        {data.running.map(j => {
                            const beat = j.lockedAt ? seconds(j.lockedAt, now) : null;
                            return (
                                <tr key={j.id}>
                                    <td>{j.id}</td>
                                    <td>{j.type}</td>
                                    <td><Subject job={j} /></td>
                                    <td><code>{j.lockedBy}</code></td>
                                    <td><Attempts job={j} /></td>
                                    {/* the claim time isn't stored (the heartbeat overwrites lockedAt) */}
                                    <td title={time(j.createdAt)}>{ago(j.createdAt, now)}</td>
                                    <td className={beat !== null && beat > STALE_HEARTBEAT_S ? 'stale' : ''}>
                                        {j.lockedAt ? ago(j.lockedAt, now) : '-'}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            }

            <h3>Run</h3>
            <div className="bulk">
                <div className="bulkRow">
                    <span className="bulkLabel">Analysis</span>
                    {bulkButton('bulk:analyze:unanalysed', 'Analyse the unanalysed', planTotal(analyze.unanalysed),
                        analyzeConfirm('unanalysed', analyze.unanalysed), { action: 'analyze', scope: 'unanalysed', withoutDrums },
                        'Sessions the worker has not analysed yet; a held job of such a session is released')}
                    {bulkButton('bulk:analyze:outdated', 'Re-analyse older versions', planTotal(analyze.outdated),
                        analyzeConfirm('outdated', analyze.outdated), { action: 'analyze', scope: 'outdated', withoutDrums },
                        `Sessions analysed before version ${data.versions.run} of the analysis or version ${data.versions.beats} of the beat map, or without a beat map`)}
                    {bulkButton('bulk:analyze:all', 'Re-analyse everything', planTotal(analyze.all),
                        analyzeConfirm('all', analyze.all), { action: 'analyze', scope: 'all', withoutDrums },
                        'Every session, analysed or not')}
                    <label className="check" title="The worker finds the songs on the drums; without a drum track named it uses every track and guesses worse">
                        <input type="checkbox" checked={withoutDrums} onChange={e => setWithoutDrums(e.target.checked)} />
                        {' '}also sessions with no drum track named ({data.plans.analyze.all.noDrums})
                    </label>
                </div>
                <div className="bulkRow">
                    <span className="bulkLabel">Identification</span>
                    {bulkButton('bulk:identify:missing', 'Identify those without fingerprints', planTotal(data.plans.identify.missing),
                        identifyConfirm('missing', data.plans.identify.missing), { action: 'identify', scope: 'missing' },
                        'Sessions that have regions and no fingerprints stored')}
                    {bulkButton('bulk:identify:all', 'Identify everything again', planTotal(data.plans.identify.all),
                        identifyConfirm('all', data.plans.identify.all), { action: 'identify', scope: 'all' },
                        'Every session that has a region')}
                </div>
                <div className="bulkRow">
                    <span className="bulkLabel">Queue</span>
                    <select value={type} onChange={e => setType(e.target.value)} aria-label="Job type">
                        <option value="">jobs of any type</option>
                        {types.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                    {bulkButton('bulk:release', 'Release held', ofType.held,
                        releaseConfirm(ofType.held, chosenType, undefined), { action: 'release', ...typeBody },
                        'Held jobs become ready for the worker')}
                    <span className="firstN">
                        <button className="wbtn" disabled={ofType.held === 0 || firstN === null || busy.has('bulk:release:first')}
                            title="Release a few, look at what they do, then release the rest"
                            onClick={() => ask(releaseConfirm(ofType.held, chosenType, firstN!),
                                () => onBulk('bulk:release:first', { action: 'release', ...typeBody, limit: firstN! }))}>
                            Release the first
                        </button>
                        <input type="number" min={1} value={limit} onChange={e => setLimit(e.target.value)} aria-label="How many held jobs to release" />
                    </span>
                    {bulkButton('bulk:hold', 'Hold queued', ofType.queued,
                        holdConfirm(ofType.queued, chosenType), { action: 'hold', ...typeBody },
                        'The pause button: queued jobs stay in the queue but are not taken until released')}
                </div>
                <p className="note">
                    A job that is running is never touched from here: it belongs to the worker until it finishes, fails, or its lock times out.
                    {' '}<Said feedback={feedback} place="bulk" />
                </p>
            </div>

            <h3>Sessions ({sessions.length}{sessions.length !== data.sessions.length ? ` of ${data.sessions.length}` : ''})</h3>
            <p className="filters">
                {SESSION_FILTERS.map(f =>
                    <button key={f.value} className={f.value === filter ? 'chip on' : 'chip'} aria-pressed={f.value === filter}
                        onClick={() => setFilter(f.value)}>
                        {f.label} ({data.sessions.filter(s => matchesFilter(s, f.value)).length})
                    </button>)}
            </p>
            {sessions.length === 0 ? <p className="empty">No such sessions.</p> :
                <div className="scrollBox"><table className="sessions">
                    <thead><tr><th>session</th><th>drums</th><th>analysis</th><th>identification</th><th>regions</th><th></th></tr></thead>
                    <tbody>
                        {sessions.map(s => {
                            const place = `session:${s.id}`;
                            return (
                                <tr key={s.id}>
                                    <td>
                                        <a href={`#/session/${s.id}`}>{s.folder}</a>
                                        {s.title && <span className="sessionTitle"> {s.title}</span>}
                                    </td>
                                    <td className={s.drumTracks ? '' : 'zero'} title={`${s.drumTracks} of ${s.trackCount} tracks are named as drums`}>
                                        {s.drumTracks || 'none'}
                                    </td>
                                    <td><State label={analysisLabel(s)} /></td>
                                    <td><State label={identifyLabel(s)} /></td>
                                    <td className={s.regions.confirmed + s.regions.open ? 'regions' : 'regions zero'}
                                        title="named: confirmed with a song · open: no confirmed song yet · suggested: open, with a known song suggested">
                                        {s.regions.confirmed} named · {s.regions.open} open{s.regions.suggested > 0 && ` · ${s.regions.suggested} suggested`}
                                    </td>
                                    <td className="actions">
                                        {sessionActions(s).map(a => a.kind === 'queue'
                                            ? <button key={a.key} className="wbtn" title={a.title} disabled={busy.has(a.key)}
                                                onClick={() => ask(a.confirm, () => onSession(s, a))}>{a.label}</button>
                                            : <button key={a.key} className="wbtn" title={a.title} disabled={busy.has(a.key)}
                                                onClick={() => onJob(a.key, place, a.jobId, a.action)}>{a.label}</button>)}
                                        <Said feedback={feedback} place={place} />
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table></div>
            }

            <h3>Queue ({data.queued.length}{data.queued.length < total.queued + total.held ? ` of ${total.queued + total.held}` : ''})</h3>
            {data.queued.length === 0 ? <p className="empty">Queue is empty.</p> :
                <div className="scrollBox"><table>
                    <thead><tr><th>#</th><th>type</th><th>subject</th><th>priority</th><th>attempts</th><th>runs</th><th>last error</th><th></th></tr></thead>
                    <tbody>
                        {data.queued.map(j =>
                            <tr key={j.id}>
                                <td>{j.id}</td>
                                <td>{j.type}</td>
                                <td><Subject job={j} /></td>
                                <td>{j.priority}</td>
                                <td><Attempts job={j} /></td>
                                {j.runAfter === null
                                    ? <td className="held" title="run_after is 'infinity': not taken until it is released">held</td>
                                    : <td title={time(j.runAfter)}>{seconds(j.runAfter, now) >= 0 ? 'ready' : ago(j.runAfter, now)}</td>}
                                <td><JobError job={j} /></td>
                                {jobCell(j)}
                            </tr>
                        )}
                    </tbody>
                </table></div>
            }

            <h3>Recently finished</h3>
            {data.finished.length === 0 ? <p className="empty">Nothing finished yet.</p> :
                <table>
                    <thead><tr><th>#</th><th>type</th><th>subject</th><th>status</th><th>attempts</th><th>finished</th><th>error</th><th></th></tr></thead>
                    <tbody>
                        {data.finished.map(j =>
                            <tr key={j.id}>
                                <td>{j.id}</td>
                                <td>{j.type}</td>
                                <td><Subject job={j} /></td>
                                <td className={j.status}>{j.status}</td>
                                <td><Attempts job={j} /></td>
                                <td title={j.finishedAt ? time(j.finishedAt) : ''}>{j.finishedAt ? ago(j.finishedAt, now) : '-'}</td>
                                <td><JobError job={j} /></td>
                                {jobCell(j)}
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            {asking && <ConfirmDialog confirm={asking.confirm} onCancel={closeDialog}
                onConfirm={() => { const { run } = asking; setAsking(null); run(); }} />}
        </div>
    );
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function WorkerStatus() {
    const [data, setData] = useState<JobsOverview|null>(null);
    const [error, setError] = useState<string|null>(null);
    const [paused, setPaused] = useState(false);
    const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
    const [feedback, setFeedback] = useState<Feedback>({});
    // whether the last overview had anything queued or running: how soon to look again
    const active = useRef(false);
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

    const load = useCallback(async () => {
        try {
            const d = await getJobs();
            if (!alive.current)
                return;
            active.current = isActive(d.counts);
            setData(d);
            setError(null);
        } catch (e) {
            if (alive.current)
                setError(message(e));
        }
    }, []);

    useEffect(() => {
        if (paused)
            return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = async () => {
            await load();
            if (!cancelled)
                timer = setTimeout(tick, active.current ? POLL_ACTIVE_MS : POLL_IDLE_MS);
        };
        void tick();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [paused, load]);

    useEffect(() => { document.title = 'Worker - livetrak-web'; }, []);

    // One write: its button is disabled while it runs, what it answered (or the
    // error) is shown at `place`, and the overview is read again either way.
    const write = useCallback(async (key: string, place: string, send: () => Promise<string>) => {
        setBusy(b => new Set(b).add(key));
        setFeedback(({ [place]: _, ...rest }) => rest);
        let said: { ok: boolean, text: string };
        try {
            said = { ok: true, text: await send() };
        } catch (e) {
            said = { ok: false, text: `Couldn't do that: ${message(e)}` };
        }
        await load();
        if (!alive.current)
            return;
        setFeedback(f => ({ ...f, [place]: said }));
        setBusy(b => { const next = new Set(b); next.delete(key); return next; });
    }, [load]);

    if (!data)
        return error ? <p className="loadError">Couldn't load jobs: {error}</p> : <span>Loading jobs...</span>;

    return <WorkerView data={data} error={error} paused={paused} onTogglePause={() => setPaused(p => !p)}
        busy={busy} feedback={feedback}
        onBulk={(key, body) => void write(key, 'bulk', async () => describeBulk(await bulkJobs(body)))}
        onSession={(s, a) => void write(a.key, `session:${s.id}`, async () => describeResult((await queueSessionJob(s.id, a.request)).result))}
        onJob={(key, place, jobId, action) => void write(key, place, async () => {
            const { result } = await actOnJob(jobId, action);
            return `Job #${jobId} ${result}.`;
        })} />;
}
