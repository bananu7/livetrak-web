// What the worker page and the player's analysis menu say and offer, worked
// out from the backend's overview (GET /api/admin/jobs). No requests here.

import type {
    AnalyzeScope, BulkPlan, BulkResponse, IdentifyScope, JobAction, JobInfo, JobsOverview, SessionJob, SessionJobRequest,
    SessionJobResult, SessionJobType, SessionWorkerState,
} from '../../backend/src/api/types';

// While something is queued or running the page keeps itself current; idle, it
// only looks now and then for jobs queued elsewhere (an upload, an edit).
export const POLL_ACTIVE_MS = 5_000;
export const POLL_IDLE_MS = 30_000;
// the worker's heartbeat refreshes lockedAt between tracks; older than this looks stuck
export const STALE_HEARTBEAT_S = 120;
// a job ready for this long with nothing running: no worker is taking jobs
export const NOT_TAKEN_S = 60;

export function seconds(from: string, to: string): number {
    return (Date.parse(to) - Date.parse(from)) / 1000;
}

export function duration(s: number): string {
    s = Math.round(s);
    if (Math.abs(s) < 60)
        return `${s}s`;
    if (Math.abs(s) < 3600)
        return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const firstLine = (text: string) => text.split('\n')[0]!;

// --- the queue as a whole -------------------------------------------------------

// queued: waiting for their turn (ready, or with a time set); held: not taken until released
export type Summary = { running: number, queued: number, held: number, failed: number, done: number };

export function summarize(counts: JobsOverview['counts'], type?: string): Summary {
    const s: Summary = { running: 0, queued: 0, held: 0, failed: 0, done: 0 };
    for (const c of counts) {
        if (type !== undefined && c.type !== type)
            continue;
        if (c.status === 'queued') {
            s.held += c.held;
            s.queued += c.count - c.held;
        } else {
            s[c.status] += c.count;
        }
    }
    return s;
}

// Something is queued (and not held) or running: worth refreshing often.
export function isActive(counts: JobsOverview['counts']): boolean {
    const s = summarize(counts);
    return s.running + s.queued > 0;
}

export type Liveness = { tone: 'ok' | 'warn' | 'unknown', text: string };

// Whether a worker is up, as far as the queue shows it. A worker only leaves
// a trace while it holds a job (its heartbeat on the job's lock), so an idle
// one can't be told from none.
export function liveness(o: Pick<JobsOverview, 'now' | 'running' | 'oldestReadyAt'>): Liveness {
    const beats = o.running.filter(j => j.lockedAt !== null).map(j => seconds(j.lockedAt!, o.now));
    if (beats.length > 0) {
        const latest = Math.max(0, Math.min(...beats));
        return latest <= STALE_HEARTBEAT_S
            ? { tone: 'ok', text: `Worker is working: heartbeat ${duration(latest)} ago.` }
            : { tone: 'warn', text: `No heartbeat for ${duration(latest)}: the worker may have stopped. Its job goes back in the queue when the lock times out.` };
    }
    if (o.oldestReadyAt !== null) {
        const waited = Math.max(0, seconds(o.oldestReadyAt, o.now));
        return waited > NOT_TAKEN_S
            ? { tone: 'warn', text: `No worker is taking jobs: one has been ready for ${duration(waited)}.` }
            : { tone: 'unknown', text: `A job is ready (for ${duration(waited)}); nothing has taken it yet.` };
    }
    return { tone: 'unknown', text: 'Nothing to do. An idle worker leaves no trace, so this page cannot tell whether one is up.' };
}

// --- one session ------------------------------------------------------------------

export type Tone = 'done' | 'queued' | 'running' | 'held' | 'failed' | 'old' | 'none';
export type Label = { tone: Tone, text: string, title?: string };

const jobOf = (s: SessionWorkerState, type: SessionJobType): SessionJob | undefined => s.jobs.find(j => j.type === type);

function jobLabel(job: SessionJob, running: string): Label {
    const error = job.lastError ? firstLine(job.lastError) : null;
    switch (job.state) {
        case 'running':
            return { tone: 'running', text: running, title: `Attempt ${job.attempts} of ${job.maxAttempts}` };
        case 'queued':
            return { tone: 'queued', text: 'Queued', title: 'The worker takes it when its turn comes' };
        case 'held':
            return { tone: 'held', text: 'Held', title: 'Queued, but not taken until it is released' };
        case 'waiting':
            return error
                ? { tone: 'queued', text: `Retrying: ${error}`, title: `Attempt ${job.attempts} of ${job.maxAttempts} failed; the next one waits a little` }
                : { tone: 'queued', text: 'Queued', title: 'Starts in a moment' };
        case 'failed':
            return { tone: 'failed', text: `Failed: ${error ?? 'no error recorded'}`, title: job.lastError ?? undefined };
    }
}

// The session's analysis in a few words: its job if it has one, else what is stored.
export function analysisLabel(s: SessionWorkerState): Label {
    const job = jobOf(s, 'analyze-session');
    if (job)
        return jobLabel(job, 'Analysing…');
    if (s.analysis === null)
        return s.drumTracks === 0
            ? { tone: 'none', text: 'Not analysed: no drums named', title: 'The worker finds the songs on the drums; name the drum tracks first (Edit tracks in the player)' }
            : { tone: 'none', text: 'Not analysed' };
    if (!s.analysis.current)
        return { tone: 'old', text: `Analysed, older version (${s.analysis.version})`, title: 'The analysis has changed since; a re-run brings it up to date' };
    if (s.beats === null || !s.beats.current)
        return { tone: 'old', text: s.beats === null ? 'Analysed, no beat map' : `Analysed, older beat map (${s.beats.version})`, title: 'A re-run brings the beat map up to date' };
    return { tone: 'done', text: 'Analysed' };
}

export function identifyLabel(s: SessionWorkerState): Label {
    const job = jobOf(s, 'identify-session');
    if (job)
        return jobLabel(job, 'Identifying…');
    if (s.fingerprints !== null)
        return { tone: 'done', text: 'Identified', title: 'Fingerprints stored; suggestions made for its open regions' };
    return { tone: 'none', text: 'Not identified', title: 'No fingerprints stored' };
}

// The player's header has room for one: a job in the works first, then a
// failure, then what is stored.
export function playerLabel(s: SessionWorkerState): Label {
    const analyze = jobOf(s, 'analyze-session');
    const identify = jobOf(s, 'identify-session');
    const going = [analyze, identify].find(j => j && j.state !== 'failed');
    if (going)
        return going === analyze ? analysisLabel(s) : identifyLabel(s);
    if (analyze)
        return analysisLabel(s);
    if (identify)
        return { ...identifyLabel(s), text: identifyLabel(s).text.replace(/^Failed:/, 'Identification failed:') };
    return analysisLabel(s);
}

// The session has a job the worker will get to (or is at): its state will
// change by itself. A held job stays as it is until someone releases it.
export function isWorking(s: SessionWorkerState): boolean {
    return s.jobs.some(j => j.state === 'queued' || j.state === 'waiting' || j.state === 'running');
}

export type Confirm = { title: string, body: string[], action: string };

// What a run of each job does, checked against the worker:
// worker/livetrak_worker/db.py replace_auto_regions (what is deleted and kept),
// jobs.py analyze_session (peaks, the beat map, the identification it queues),
// identify_job.py (fingerprints reused for the same files, suggestions only
// for regions without a confirmed song, the regrouping queued after).
export const ANALYSIS_DOES = [
    'Finds the songs and the beat map in the audio, and redraws the waveforms.',
    'Replaces: the automatic regions nobody has touched (their song suggestions go with them), the beat map, the waveform peaks. Tempo is read off the beat map, so tempo readings can change.',
    'Keeps: every region someone confirmed, named, drew by hand, marked "not a song", or gave a mix or a note. No new region is proposed over one of those. Songs, notes and mixes are not touched.',
    'Afterwards the worker queues the identification of the session itself.',
];
export const IDENTIFY_DOES = [
    'Stores the audio fingerprints (computed from the audio, unless current ones are stored for the same files) and a song suggestion for every region without a confirmed song.',
    'Replaces earlier suggestions. Changes no region and no song: a suggestion becomes a label only when someone accepts it.',
    'Afterwards the worker regroups the unnamed regions of all sessions.',
];

export type RowAction =
    // queue the session's job (the server releases a held one instead)
    | { kind: 'queue', key: string, label: string, title?: string, request: SessionJobRequest, confirm: Confirm | null }
    // act on the session's job
    | { kind: 'job', key: string, label: string, title: string, action: JobAction, jobId: number };

function jobActionsFor(job: SessionJob, what: string): RowAction[] {
    const key = (action: string) => `job:${job.id}:${action}`;
    if (job.state === 'held')
        return [{ kind: 'job', key: key('release'), label: `Release ${what}`, title: 'Let the worker take this held job', action: 'release', jobId: job.id }];
    if (job.state === 'waiting' || job.state === 'queued') {
        const actions: RowAction[] = [{ kind: 'job', key: key('hold'), label: `Hold ${what}`, title: 'Keep this queued job from being taken until it is released', action: 'hold', jobId: job.id }];
        if (job.state === 'waiting')
            actions.unshift({ kind: 'job', key: key('release'), label: `Run ${what} now`, title: 'Do not wait for the time set on the job', action: 'release', jobId: job.id });
        return actions;
    }
    return [];
}

const name = (s: SessionWorkerState) => s.title ?? s.folder;

// The buttons a session gets. A running job gets none: it is the worker's.
export function sessionActions(s: SessionWorkerState): RowAction[] {
    const actions: RowAction[] = [];
    const analyze = jobOf(s, 'analyze-session');
    if (analyze && analyze.state !== 'failed') {
        actions.push(...jobActionsFor(analyze, 'analysis'));
    } else if (s.analysis === null) {
        const withoutDrums = s.drumTracks === 0;
        actions.push({
            kind: 'queue', key: `session:${s.id}:analyze`,
            label: withoutDrums ? 'Analyse without drums' : analyze ? 'Analyse again' : 'Analyse',
            title: withoutDrums ? 'No drum track is named: the songs are found on all tracks, less reliably' : 'Queue the analysis, first in line',
            request: { type: 'analyze-session', ...(withoutDrums ? { withoutDrums: true } : {}) },
            confirm: withoutDrums ? {
                title: `Analyse ${name(s)} without drums?`,
                body: ['No track of this session is named as drums. The worker finds songs on the drums; without them it uses every track and guesses worse. Naming the drum tracks in the player (Edit tracks) queues the analysis by itself.', ...ANALYSIS_DOES],
                action: 'Analyse without drums',
            } : null,
        });
    } else {
        actions.push({
            kind: 'queue', key: `session:${s.id}:analyze`, label: 'Re-analyse', title: 'Run the analysis again, first in line',
            request: { type: 'analyze-session', force: true, ...(s.drumTracks === 0 ? { withoutDrums: true } : {}) },
            confirm: { title: `Re-analyse ${name(s)}?`, body: ANALYSIS_DOES, action: 'Re-analyse' },
        });
    }

    const identify = jobOf(s, 'identify-session');
    if (identify && identify.state !== 'failed') {
        actions.push(...jobActionsFor(identify, 'identification'));
    } else if (s.regions.confirmed + s.regions.open > 0) {
        // (without a region there is nothing to suggest for; the worker identifies a session after analysing it)
        const again = s.fingerprints !== null;
        actions.push({
            kind: 'queue', key: `session:${s.id}:identify`, label: again ? 'Identify again' : 'Identify',
            title: `${IDENTIFY_DOES[0]} ${IDENTIFY_DOES[1]}`,
            request: { type: 'identify-session', ...(again ? { force: true } : {}) },
            confirm: null,
        });
    }
    return actions;
}

export function describeResult(result: SessionJobResult): string {
    switch (result) {
        case 'queued': return 'Queued, first in line.';
        case 'released': return 'Its held job is released, first in line.';
        case 'already queued': return 'Already queued.';
        case 'running': return 'Already running.';
        case 'no drums': return 'Not queued: no drum track is named.';
        case 'already analysed': return 'Not queued: it has been analysed in the meantime.';
        case 'already identified': return 'Not queued: it has been identified in the meantime.';
    }
}

// --- bulk runs --------------------------------------------------------------------

// how many sessions a run starts work for
export const planTotal = (plan: BulkPlan): number => plan.queue + plan.release;

// Before: "Queues 3 new jobs, releases 121 held jobs; left alone: 2 already queued, 1 running."
// After (`done`): "3 new jobs queued, 121 held jobs released; left alone: …"
export function planLine(plan: BulkPlan, done = false): string {
    const does = [
        plan.queue > 0 ? (done ? `${plural(plan.queue, 'new job')} queued` : `queues ${plural(plan.queue, 'new job')}`) : null,
        plan.release > 0 ? (done ? `${plural(plan.release, 'held job')} released` : `releases ${plural(plan.release, 'held job')}`) : null,
    ].filter(Boolean);
    const skips = [
        plan.alreadyQueued > 0 ? `${plan.alreadyQueued} already queued` : null,
        plan.running > 0 ? `${plan.running} running` : null,
        plan.noDrums > 0 ? `${plan.noDrums} with no drum track named` : null,
        plan.noRegions > 0 ? `${plan.noRegions} with no regions` : null,
    ].filter(Boolean);
    const list = does.join(', ');
    const head = list === '' ? 'Nothing to queue' : list[0]!.toUpperCase() + list.slice(1);
    return skips.length > 0 ? `${head}; left alone: ${skips.join(', ')}.` : `${head}.`;
}

const LONG = 'The worker takes the sessions one after another, newest first; a run over many sessions takes a long time. Hold queued jobs pauses it.';

export function analyzeConfirm(scope: AnalyzeScope, plan: BulkPlan): Confirm {
    const n = planTotal(plan);
    const sessions = plural(n, 'session');
    const title = scope === 'unanalysed' ? `Analyse ${sessions}?`
        : scope === 'outdated' ? `Re-analyse ${sessions} analysed by an older version?`
        : `Analyse all ${sessions} again?`;
    return {
        title,
        body: [planLine(plan), ...ANALYSIS_DOES, LONG],
        action: scope === 'unanalysed' ? `Analyse ${sessions}` : `Re-analyse ${sessions}`,
    };
}

export function identifyConfirm(scope: IdentifyScope, plan: BulkPlan): Confirm {
    const sessions = plural(planTotal(plan), 'session');
    return {
        title: scope === 'missing' ? `Identify ${sessions} that have no fingerprints?` : `Identify all ${sessions} again?`,
        body: [planLine(plan), ...IDENTIFY_DOES, LONG],
        action: `Identify ${sessions}`,
    };
}

const ofType = (type: string | undefined) => type === undefined ? '' : ` ${type}`;

export function releaseConfirm(held: number, type: string | undefined, limit: number | undefined): Confirm {
    const n = limit === undefined ? held : Math.min(limit, held);
    const jobs = plural(n, `held${ofType(type)} job`);
    return {
        title: limit !== undefined && limit < held ? `Release the first ${jobs} of ${held}?` : `Release ${jobs}?`,
        body: [
            `${n === 1 ? 'It becomes' : 'They become'} ready (run_after is set to now) and the worker takes ${n === 1 ? 'it' : 'them'} in order: highest priority first, then oldest.`,
            'Nothing else about the jobs changes. What each job does when it runs depends on its type:',
            `analyze-session: ${ANALYSIS_DOES[1]} ${ANALYSIS_DOES[2]}`,
            `identify-session: ${IDENTIFY_DOES[1]}`,
        ],
        action: `Release ${jobs}`,
    };
}

export function holdConfirm(queued: number, type: string | undefined): Confirm {
    const jobs = plural(queued, `queued${ofType(type)} job`);
    return {
        title: `Hold ${jobs}?`,
        body: [
            `${queued === 1 ? 'It stays' : 'They stay'} in the queue but the worker does not take ${queued === 1 ? 'it' : 'them'} until released (run_after is set to 'infinity').`,
            'A job that is running now is not touched: it runs to its end. Jobs queued after this (an upload, an edit) are not held.',
        ],
        action: `Hold ${jobs}`,
    };
}

export function describeBulk(r: BulkResponse): string {
    if (r.action === 'release')
        return r.released === 0 ? 'Nothing was held.' : `${plural(r.released, 'job')} released.`;
    if (r.action === 'hold')
        return r.held === 0 ? 'Nothing was queued.' : `${plural(r.held, 'job')} held.`;
    return planLine(r, true);
}

// --- one job ------------------------------------------------------------------

export type JobButton = { action: JobAction, label: string, title: string };

// What can be done to a job in the lists. Nothing for a running one.
export function jobButtons(job: JobInfo, now: string): JobButton[] {
    if (job.status === 'failed')
        return [{ action: 'retry', label: 'Retry', title: 'Queue it again, with its attempts back at 0' }];
    if (job.status !== 'queued')
        return [];
    const cancel: JobButton = { action: 'cancel', label: 'Cancel', title: 'Delete this job from the queue' };
    if (job.runAfter === null)
        return [{ action: 'release', label: 'Release', title: 'Let the worker take this held job' }, cancel];
    const hold: JobButton = { action: 'hold', label: 'Hold', title: 'Keep it from being taken until it is released' };
    return seconds(job.runAfter, now) < 0
        ? [{ action: 'release', label: 'Run now', title: 'Do not wait for the time set on the job' }, hold, cancel]
        : [hold, cancel];
}

export function cancelConfirm(job: JobInfo): Confirm {
    return {
        title: `Cancel job #${job.id}?`,
        body: [
            `The ${job.type} job${job.sessionFolder ? ` for ${job.sessionFolder}` : ''} is deleted from the queue. Nothing that is stored for the session changes.`,
            'It can be queued again from the sessions table.',
        ],
        action: 'Cancel the job',
    };
}

// --- the sessions table ---------------------------------------------------------

export type SessionFilter = 'all' | 'unanalysed' | 'outdated' | 'jobs' | 'failed';
export const SESSION_FILTERS: { value: SessionFilter, label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'unanalysed', label: 'Not analysed' },
    { value: 'outdated', label: 'Older version' },
    { value: 'jobs', label: 'With a job' },
    { value: 'failed', label: 'Failed' },
];

export function matchesFilter(s: SessionWorkerState, filter: SessionFilter): boolean {
    switch (filter) {
        case 'all': return true;
        case 'unanalysed': return s.analysis === null;
        case 'outdated': return s.analysis !== null && (!s.analysis.current || s.beats === null || !s.beats.current);
        case 'jobs': return s.jobs.some(j => j.state !== 'failed');
        case 'failed': return s.jobs.some(j => j.state === 'failed');
    }
}
