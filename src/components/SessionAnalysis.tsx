import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionWorkerState } from '../../backend/src/api/types'
import { actOnJob, getSessionWorker, queueSessionJob } from '../api'
import {
    analysisLabel, describeResult, identifyLabel, isWorking, playerLabel, POLL_ACTIVE_MS, type RowAction, sessionActions,
} from '../worker/control'

// The session's analysis in the player's header, for admins: what state it is
// in, and a small menu to run the analysis or the identification from here.
// Everything else about the worker is on its own page.

export type SessionAnalysisViewProps = {
    // null: not loaded (yet, or `error` says why)
    state: SessionWorkerState | null,
    error: string | null,
    open: boolean,
    onToggle: () => void,
    // keys of the requests in flight
    busy: ReadonlySet<string>,
    // what the last request answered
    said: { ok: boolean, text: string } | null,
    // the analysis finished while the page was open: what it shows is from before
    finished: boolean,
    onAction: (action: RowAction) => void,
};

export function SessionAnalysisView(props: SessionAnalysisViewProps) {
    const { state, error, open, busy, said } = props;
    const label = state ? playerLabel(state) : { tone: 'none' as const, text: error ? 'Analysis: unknown' : 'Analysis…' };
    return (
        <span className="sessionAnalysis">
            <button className={`btn analysisState ${label.tone}`} aria-expanded={open} aria-haspopup="true" onClick={props.onToggle}
                title={state ? 'What the analysis worker has done with this session' : error ?? undefined}>
                <span className="analysisText">{label.text}</span>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
            </button>
            {open &&
                <div className="analysisMenu" role="group" aria-label="Analysis of this session">
                    {state === null
                        ? <p className={error ? 'failed' : ''}>{error ? `Couldn't load the analysis state: ${error}` : 'Loading…'}</p>
                        : <>
                            <dl>
                                <dt>Analysis</dt>
                                <dd className={analysisLabel(state).tone}>{analysisLabel(state).text}
                                    {state.analysis && <span className="when"> · last run {new Date(state.analysis.at).toLocaleDateString()}</span>}</dd>
                                <dt>Identification</dt>
                                <dd className={identifyLabel(state).tone}>{identifyLabel(state).text}</dd>
                                <dt>Regions</dt>
                                <dd>{state.regions.confirmed} named · {state.regions.open} open{state.regions.suggested > 0 && ` · ${state.regions.suggested} suggested`}</dd>
                            </dl>
                            <div className="analysisButtons">
                                {sessionActions(state).map(a =>
                                    <button key={a.key} className="btn" title={a.title} disabled={busy.has(a.key)}
                                        onClick={() => props.onAction(a)}>{a.label}</button>)}
                                {state.jobs.some(j => j.state === 'running') &&
                                    <span className="hint">A running job is left to the worker.</span>}
                            </div>
                            {said && <p className={said.ok ? 'said' : 'said failed'} role={said.ok ? 'status' : 'alert'}>{said.text}</p>}
                            {props.finished &&
                                <p className="said">The analysis has finished. <button className="link" onClick={() => window.location.reload()}>Reload</button> to see its regions.</p>}
                            <p className="hint">
                                Analysing replaces only automatic regions nobody has touched; everything confirmed, named, drawn by hand or rejected stays.
                                Identifying only writes suggestions.
                            </p>
                        </>}
                    <a href="#/admin/jobs">Worker page</a>
                </div>}
        </span>
    );
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function SessionAnalysis(props: { sessionId: number }) {
    const { sessionId } = props;
    const [state, setState] = useState<SessionWorkerState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
    const [said, setSaid] = useState<{ ok: boolean, text: string } | null>(null);
    const [finished, setFinished] = useState(false);
    const root = useRef<HTMLSpanElement>(null);
    // the analysis-run time first seen: a later one means a run finished since
    const firstRun = useRef<string | null | undefined>(undefined);
    // the session this component shows now; null once it is gone
    const current = useRef<number | null>(sessionId);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    // Reads the state, and again every few seconds while the session has a job
    // queued or running; with nothing going on it is read once (and after
    // every write).
    const refresh = useCallback(async () => {
        clearTimeout(timer.current);
        let session: SessionWorkerState | null = null;
        try {
            session = (await getSessionWorker(sessionId)).session;
        } catch (e) {
            if (current.current === sessionId)
                setError(message(e));
            return;
        }
        if (current.current !== sessionId)
            return;
        if (firstRun.current === undefined)
            firstRun.current = session.analysis?.at ?? null;
        else if ((session.analysis?.at ?? null) !== firstRun.current)
            setFinished(true);
        setState(session);
        setError(null);
        if (isWorking(session)) {
            clearTimeout(timer.current);
            timer.current = setTimeout(() => void refresh(), POLL_ACTIVE_MS);
        }
    }, [sessionId]);

    useEffect(() => {
        current.current = sessionId;
        firstRun.current = undefined;
        setState(null);
        setError(null);
        setFinished(false);
        setSaid(null);
        void refresh();
        return () => { current.current = null; clearTimeout(timer.current); };
    }, [sessionId, refresh]);

    useEffect(() => {
        if (!open)
            return;
        const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        window.addEventListener('keydown', onKey);
        return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
    }, [open]);

    const act = async (a: RowAction) => {
        if (a.kind === 'queue' && a.confirm && !window.confirm([a.confirm.title, ...a.confirm.body].join('\n\n')))
            return;
        setBusy(b => new Set(b).add(a.key));
        setSaid(null);
        let answer: { ok: boolean, text: string };
        try {
            answer = a.kind === 'queue'
                ? { ok: true, text: describeResult((await queueSessionJob(sessionId, a.request)).result) }
                : { ok: true, text: `Job #${a.jobId} ${(await actOnJob(a.jobId, a.action)).result}.` };
        } catch (e) {
            answer = { ok: false, text: `Couldn't do that: ${message(e)}` };
        }
        // the state as the server has it now
        await refresh();
        if (current.current !== sessionId)
            return;
        setSaid(answer);
        setBusy(b => { const next = new Set(b); next.delete(a.key); return next; });
    };

    return (
        <span ref={root} className="sessionAnalysisRoot">
            <SessionAnalysisView state={state} error={error} open={open} onToggle={() => setOpen(o => !o)}
                busy={busy} said={said} finished={finished} onAction={a => void act(a)} />
        </span>
    );
}
