import { useEffect, useState } from 'react'
import type { JobInfo, JobsOverview, JobStatus } from '../../backend/src/api/types'
import { getJobs } from '../api'
import './WorkerStatus.css'

// Debug page for the analysis worker (admins): what the job queue looks like
// right now, refreshed every few seconds. #/admin/jobs
const POLL_MS = 3000;
// the worker's heartbeat refreshes lockedAt between tracks; older than this looks stuck
const STALE_HEARTBEAT_S = 120;
const STATUSES: JobStatus[] = ['running', 'queued', 'failed', 'done'];

function seconds(from: string, to: string): number {
    return (Date.parse(to) - Date.parse(from)) / 1000;
}

function duration(s: number): string {
    s = Math.round(s);
    if (Math.abs(s) < 60)
        return `${s}s`;
    if (Math.abs(s) < 3600)
        return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`;
}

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

export function WorkerStatus() {
    const [data, setData] = useState<JobsOverview|null>(null);
    const [error, setError] = useState<string|null>(null);
    const [paused, setPaused] = useState(false);

    useEffect(() => {
        if (paused)
            return;
        let cancelled = false;
        const load = () => getJobs()
            .then(d => { if (!cancelled) { setData(d); setError(null); } })
            .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
        load();
        const timer = setInterval(load, POLL_MS);
        return () => { cancelled = true; clearInterval(timer); };
    }, [paused]);

    useEffect(() => { document.title = 'Worker - livetrak-web'; }, []);

    if (!data)
        return error ? <p className="loadError">Couldn't load jobs: {error}</p> : <span>Loading jobs...</span>;

    const { now } = data;
    const types = [...new Set(data.counts.map(c => c.type))];
    const count = (type: string, status: JobStatus) =>
        data.counts.find(c => c.type === type && c.status === status)?.count ?? 0;

    return (
        <div className="workerStatus">
            <h2>Analysis worker</h2>
            <p className="controls">
                Server time {time(now)}
                {error && <span className="warning"> · refresh failed: {error}</span>}
                {' · '}
                <button className="link" onClick={() => setPaused(p => !p)}>{paused ? 'Resume' : 'Pause'} refresh</button>
            </p>

            <table className="counts">
                <thead>
                    <tr><th>type</th>{STATUSES.map(s => <th key={s} className={s}>{s}</th>)}</tr>
                </thead>
                <tbody>
                    {types.length === 0 && <tr><td colSpan={STATUSES.length + 1}>No jobs yet.</td></tr>}
                    {types.map(type =>
                        <tr key={type}>
                            <td>{type}</td>
                            {STATUSES.map(s => <td key={s} className={count(type, s) ? s : 'zero'}>{count(type, s)}</td>)}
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

            <h3>Queue ({data.queued.length}{data.queued.length === 100 ? '+' : ''})</h3>
            {data.queued.length === 0 ? <p className="empty">Queue is empty.</p> :
                <table>
                    <thead><tr><th>#</th><th>type</th><th>subject</th><th>priority</th><th>attempts</th><th>runs</th><th>last error</th></tr></thead>
                    <tbody>
                        {data.queued.map(j =>
                            <tr key={j.id}>
                                <td>{j.id}</td>
                                <td>{j.type}</td>
                                <td><Subject job={j} /></td>
                                <td>{j.priority}</td>
                                <td><Attempts job={j} /></td>
                                {j.runAfter === null
                                    ? <td className="held" title="run_after is 'infinity': not claimed until it is set to a real time">held</td>
                                    : <td title={time(j.runAfter)}>{seconds(j.runAfter, now) >= 0 ? 'ready' : ago(j.runAfter, now)}</td>}
                                <td><JobError job={j} /></td>
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            <h3>Recently finished</h3>
            {data.finished.length === 0 ? <p className="empty">Nothing finished yet.</p> :
                <table>
                    <thead><tr><th>#</th><th>type</th><th>subject</th><th>status</th><th>attempts</th><th>finished</th><th>error</th></tr></thead>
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
                            </tr>
                        )}
                    </tbody>
                </table>
            }
        </div>
    );
}
