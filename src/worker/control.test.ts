import { describe, expect, it } from 'vitest';
import type { BulkPlan, JobInfo, JobsOverview, SessionJob, SessionWorkerState } from '../../backend/src/api/types';
import {
    analysisLabel, analyzeConfirm, describeBulk, describeResult, holdConfirm, identifyConfirm, identifyLabel, isActive, isWorking,
    jobButtons, liveness, matchesFilter, planLine, planTotal, playerLabel, releaseConfirm, sessionActions, summarize,
} from './control';

const NOW = '2026-12-11T12:00:00.000Z';
const ago = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();

const session = (over: Partial<SessionWorkerState> = {}): SessionWorkerState => ({
    id: 7, folder: '261206_104345', title: null, recordedAt: null, trackCount: 10, drumTracks: 4,
    analysis: null, beats: null, fingerprints: null, regions: { confirmed: 0, open: 0, suggested: 0 }, jobs: [], ...over,
});
const analysed = { analysis: { version: 4, at: ago(3600), current: true }, beats: { version: 2, current: true }, regions: { confirmed: 2, open: 5, suggested: 1 } };
const sjob = (type: SessionJob['type'], state: SessionJob['state'], over: Partial<SessionJob> = {}): SessionJob =>
    ({ id: 31, type, state, attempts: 0, maxAttempts: 3, lastError: null, lockedAt: null, ...over });
const job = (over: Partial<JobInfo> = {}): JobInfo => ({
    id: 31, type: 'analyze-session', status: 'queued', payload: { sessionId: 7 }, sessionId: 7, sessionFolder: '261206_104345', priority: 0,
    attempts: 0, maxAttempts: 3, runAfter: ago(60), lockedBy: null, lockedAt: null, lastError: null, createdAt: ago(600), updatedAt: ago(60),
    finishedAt: null, ...over,
});
const plan = (over: Partial<BulkPlan> = {}): BulkPlan => ({ queue: 0, release: 0, alreadyQueued: 0, running: 0, noDrums: 0, noRegions: 0, done: 0, ...over });
const counts: JobsOverview['counts'] = [
    { type: 'analyze-session', status: 'queued', count: 126, held: 124 },
    { type: 'analyze-session', status: 'running', count: 1, held: 0 },
    { type: 'analyze-session', status: 'done', count: 50, held: 0 },
    { type: 'identify-session', status: 'queued', count: 3, held: 1 },
    { type: 'identify-session', status: 'failed', count: 2, held: 0 },
];

describe('summarize', () => {
    it('counts held jobs apart from the queued ones, over all types or one', () => {
        expect(summarize(counts)).toEqual({ running: 1, queued: 4, held: 125, failed: 2, done: 50 });
        expect(summarize(counts, 'identify-session')).toEqual({ running: 0, queued: 2, held: 1, failed: 2, done: 0 });
        expect(summarize([])).toEqual({ running: 0, queued: 0, held: 0, failed: 0, done: 0 });
    });

    it('is active only while something is running or queued and not held', () => {
        expect(isActive(counts)).toBe(true);
        expect(isActive([{ type: 'analyze-session', status: 'queued', count: 124, held: 124 }, { type: 'x', status: 'failed', count: 3, held: 0 }])).toBe(false);
        expect(isActive([{ type: 'analyze-session', status: 'queued', count: 124, held: 123 }])).toBe(true);
    });
});

describe('liveness', () => {
    const running = (lockedAt: string | null) => job({ status: 'running', lockedBy: 'w1', lockedAt });

    it('goes by the heartbeat of a running job', () => {
        expect(liveness({ now: NOW, running: [running(ago(300)), running(ago(4))], oldestReadyAt: ago(900) }))
            .toEqual({ tone: 'ok', text: 'Worker is working: heartbeat 4s ago.' });
        expect(liveness({ now: NOW, running: [running(ago(300))], oldestReadyAt: null })).toMatchObject({ tone: 'warn', text: expect.stringMatching(/^No heartbeat for 5m 0s/) });
    });

    it('says no worker is taking jobs when one has been ready for a while and nothing runs', () => {
        expect(liveness({ now: NOW, running: [], oldestReadyAt: ago(840) })).toEqual({ tone: 'warn', text: 'No worker is taking jobs: one has been ready for 14m 0s.' });
        expect(liveness({ now: NOW, running: [], oldestReadyAt: ago(5) })).toMatchObject({ tone: 'unknown', text: expect.stringMatching(/^A job is ready \(for 5s\)/) });
    });

    it('does not claim to know about an idle worker', () => {
        expect(liveness({ now: NOW, running: [], oldestReadyAt: null })).toMatchObject({ tone: 'unknown', text: expect.stringMatching(/cannot tell/) });
    });
});

describe('labels', () => {
    it('says what is stored when the session has no job', () => {
        expect(analysisLabel(session())).toMatchObject({ tone: 'none', text: 'Not analysed' });
        expect(analysisLabel(session({ drumTracks: 0 }))).toMatchObject({ tone: 'none', text: 'Not analysed: no drums named' });
        expect(analysisLabel(session(analysed))).toEqual({ tone: 'done', text: 'Analysed' });
        expect(analysisLabel(session({ ...analysed, analysis: { version: 3, at: NOW, current: false } }))).toMatchObject({ tone: 'old', text: 'Analysed, older version (3)' });
        expect(analysisLabel(session({ ...analysed, beats: { version: 1, current: false } }))).toMatchObject({ tone: 'old', text: 'Analysed, older beat map (1)' });
        expect(analysisLabel(session({ ...analysed, beats: null }))).toMatchObject({ tone: 'old', text: 'Analysed, no beat map' });
        expect(identifyLabel(session())).toMatchObject({ tone: 'none', text: 'Not identified' });
        expect(identifyLabel(session({ fingerprints: { at: NOW } }))).toMatchObject({ tone: 'done', text: 'Identified' });
    });

    it('says what its job is doing first', () => {
        const label = (state: SessionJob['state'], over: Partial<SessionJob> = {}) =>
            analysisLabel(session({ ...analysed, jobs: [sjob('analyze-session', state, over)] }));
        expect(label('queued')).toMatchObject({ tone: 'queued', text: 'Queued' });
        expect(label('held')).toMatchObject({ tone: 'held', text: 'Held' });
        expect(label('running', { attempts: 2 })).toMatchObject({ tone: 'running', text: 'Analysing…', title: 'Attempt 2 of 3' });
        expect(label('waiting')).toMatchObject({ tone: 'queued', text: 'Queued' });
        expect(label('waiting', { attempts: 1, lastError: 'boom\ntrace' })).toMatchObject({ tone: 'queued', text: 'Retrying: boom' });
        expect(label('failed', { lastError: 'ValueError: no such file\n  File "x.py"' }))
            .toEqual({ tone: 'failed', text: 'Failed: ValueError: no such file', title: 'ValueError: no such file\n  File "x.py"' });
        expect(identifyLabel(session({ jobs: [sjob('identify-session', 'running')] }))).toMatchObject({ text: 'Identifying…' });
        // the other type's job says nothing about this one
        expect(identifyLabel(session({ jobs: [sjob('analyze-session', 'running')] }))).toMatchObject({ text: 'Not identified' });
    });

    it('gives the player one label: a job in the works, then a failure, then what is stored', () => {
        expect(playerLabel(session(analysed)).text).toBe('Analysed');
        expect(playerLabel(session({ ...analysed, jobs: [sjob('identify-session', 'running')] })).text).toBe('Identifying…');
        expect(playerLabel(session({ ...analysed, jobs: [sjob('analyze-session', 'failed', { lastError: 'boom' }), sjob('identify-session', 'queued')] })).text).toBe('Queued');
        expect(playerLabel(session({ ...analysed, jobs: [sjob('analyze-session', 'failed', { lastError: 'boom' })] })).text).toBe('Failed: boom');
        expect(playerLabel(session({ ...analysed, jobs: [sjob('identify-session', 'failed', { lastError: 'boom' })] })).text).toBe('Identification failed: boom');
        expect(playerLabel(session({ jobs: [sjob('analyze-session', 'held')] })).text).toBe('Held');
    });

    it('knows when a session changes by itself', () => {
        expect(isWorking(session(analysed))).toBe(false);
        expect(isWorking(session({ jobs: [sjob('analyze-session', 'held')] }))).toBe(false);
        expect(isWorking(session({ jobs: [sjob('analyze-session', 'failed')] }))).toBe(false);
        for (const state of ['queued', 'waiting', 'running'] as const)
            expect(isWorking(session({ jobs: [sjob('identify-session', state)] }))).toBe(true);
    });
});

describe('sessionActions', () => {
    const labels = (s: SessionWorkerState) => sessionActions(s).map(a => a.label);

    it('offers the analysis for a session that has none, with a warning when no drums are named', () => {
        const [analyse] = sessionActions(session());
        expect(analyse).toMatchObject({ kind: 'queue', label: 'Analyse', request: { type: 'analyze-session' }, confirm: null });
        const [without] = sessionActions(session({ drumTracks: 0 }));
        expect(without).toMatchObject({ kind: 'queue', label: 'Analyse without drums', request: { type: 'analyze-session', withoutDrums: true } });
        expect(without!.kind === 'queue' && without.confirm?.title).toBe('Analyse 261206_104345 without drums?');
        // nothing to identify without a region
        expect(labels(session())).toEqual(['Analyse']);
    });

    it('asks before re-analysing, and says what is replaced and what is kept', () => {
        const actions = sessionActions(session({ ...analysed, title: 'Loft', fingerprints: { at: NOW } }));
        expect(actions.map(a => a.label)).toEqual(['Re-analyse', 'Identify again']);
        const [again, identify] = actions;
        expect(again).toMatchObject({ kind: 'queue', request: { type: 'analyze-session', force: true } });
        const confirm = again!.kind === 'queue' ? again.confirm! : null;
        expect(confirm!.title).toBe('Re-analyse Loft?');
        expect(confirm!.body.join(' ')).toMatch(/Replaces: the automatic regions nobody has touched/);
        expect(confirm!.body.join(' ')).toMatch(/Keeps: every region someone confirmed, named, drew by hand, marked "not a song", or gave a mix or a note/);
        expect(identify).toMatchObject({ kind: 'queue', request: { type: 'identify-session', force: true }, confirm: null });
        expect(sessionActions(session(analysed))[1]).toMatchObject({ label: 'Identify', request: { type: 'identify-session' } });
        // re-analysing a session that still has no drums named needs saying so to the server too
        expect(sessionActions(session({ ...analysed, drumTracks: 0 }))[0]).toMatchObject({ request: { type: 'analyze-session', force: true, withoutDrums: true } });
    });

    it('offers release for a held job, hold for a queued one, nothing for a running one', () => {
        expect(sessionActions(session({ jobs: [sjob('analyze-session', 'held')] })))
            .toMatchObject([{ kind: 'job', label: 'Release analysis', action: 'release', jobId: 31 }]);
        expect(sessionActions(session({ jobs: [sjob('analyze-session', 'queued')] })))
            .toMatchObject([{ kind: 'job', label: 'Hold analysis', action: 'hold', jobId: 31 }]);
        expect(labels(session({ jobs: [sjob('analyze-session', 'waiting')] }))).toEqual(['Run analysis now', 'Hold analysis']);
        expect(labels(session({ jobs: [sjob('analyze-session', 'running')] }))).toEqual([]);
        expect(labels(session({ ...analysed, jobs: [sjob('analyze-session', 'running'), sjob('identify-session', 'held', { id: 32 })] })))
            .toEqual(['Release identification']);
    });

    it('offers a new run after a failure', () => {
        expect(labels(session({ jobs: [sjob('analyze-session', 'failed')] }))).toEqual(['Analyse again']);
        expect(labels(session({ ...analysed, jobs: [sjob('identify-session', 'failed')] }))).toEqual(['Re-analyse', 'Identify']);
    });

    it('gives every button of a session its own key', () => {
        const keys = sessionActions(session({ ...analysed, jobs: [sjob('analyze-session', 'waiting'), sjob('identify-session', 'waiting', { id: 32 })] })).map(a => a.key);
        expect(new Set(keys).size).toBe(4);
    });
});

describe('what the answers say', () => {
    it('describes a session result', () => {
        expect(describeResult('queued')).toBe('Queued, first in line.');
        expect(describeResult('released')).toBe('Its held job is released, first in line.');
        expect(describeResult('no drums')).toMatch(/no drum track/);
        expect(describeResult('running')).toBe('Already running.');
    });

    it('describes a plan before and after', () => {
        const p = plan({ queue: 3, release: 121, alreadyQueued: 2, running: 1, noDrums: 5, done: 48 });
        expect(planTotal(p)).toBe(124);
        expect(planLine(p)).toBe('Queues 3 new jobs, releases 121 held jobs; left alone: 2 already queued, 1 running, 5 with no drum track named.');
        expect(planLine(p, true)).toBe('3 new jobs queued, 121 held jobs released; left alone: 2 already queued, 1 running, 5 with no drum track named.');
        expect(planLine(plan({ queue: 1 }))).toBe('Queues 1 new job.');
        expect(planLine(plan({ noRegions: 4, done: 9 }))).toBe('Nothing to queue; left alone: 4 with no regions.');
        expect(describeBulk({ action: 'analyze', ...plan({ release: 124 }) })).toBe('124 held jobs released.');
        expect(describeBulk({ action: 'release', released: 5 })).toBe('5 jobs released.');
        expect(describeBulk({ action: 'release', released: 0 })).toBe('Nothing was held.');
        expect(describeBulk({ action: 'hold', held: 1 })).toBe('1 job held.');
    });

    it('states the number of sessions and what the run does in each confirmation', () => {
        const a = analyzeConfirm('unanalysed', plan({ queue: 3, release: 121 }));
        expect(a.title).toBe('Analyse 124 sessions?');
        expect(a.action).toBe('Analyse 124 sessions');
        expect(a.body[0]).toBe('Queues 3 new jobs, releases 121 held jobs.');
        expect(a.body.join(' ')).toMatch(/Keeps: every region someone confirmed.*takes a long time/);
        expect(analyzeConfirm('outdated', plan({ queue: 4 })).title).toBe('Re-analyse 4 sessions analysed by an older version?');
        expect(analyzeConfirm('all', plan({ queue: 1 }))).toMatchObject({ title: 'Analyse all 1 session again?', action: 'Re-analyse 1 session' });
        const i = identifyConfirm('missing', plan({ queue: 16 }));
        expect(i.title).toBe('Identify 16 sessions that have no fingerprints?');
        expect(i.body.join(' ')).toMatch(/Changes no region and no song/);
        expect(identifyConfirm('all', plan({ queue: 56 })).title).toBe('Identify all 56 sessions again?');
    });

    it('says in the release and hold confirmations what happens to the jobs', () => {
        expect(releaseConfirm(124, undefined, undefined)).toMatchObject({ title: 'Release 124 held jobs?', action: 'Release 124 held jobs' });
        expect(releaseConfirm(124, 'analyze-session', 5)).toMatchObject({ title: 'Release the first 5 held analyze-session jobs of 124?', action: 'Release 5 held analyze-session jobs' });
        expect(releaseConfirm(3, undefined, 5).title).toBe('Release 3 held jobs?');
        expect(releaseConfirm(1, undefined, undefined).body[0]).toMatch(/^It becomes ready \(run_after is set to now\)/);
        const h = holdConfirm(23, undefined);
        expect(h.title).toBe('Hold 23 queued jobs?');
        expect(h.body.join(' ')).toMatch(/run_after is set to 'infinity'.*running now is not touched/);
    });
});

describe('jobButtons', () => {
    const actions = (j: JobInfo) => jobButtons(j, NOW).map(b => b.action);

    it('offers what applies to the state of the job', () => {
        expect(actions(job())).toEqual(['hold', 'cancel']);
        expect(actions(job({ runAfter: null }))).toEqual(['release', 'cancel']);
        expect(actions(job({ runAfter: new Date(Date.parse(NOW) + 90_000).toISOString(), attempts: 1, lastError: 'boom' }))).toEqual(['release', 'hold', 'cancel']);
        expect(actions(job({ status: 'failed', attempts: 3, finishedAt: ago(60) }))).toEqual(['retry']);
        expect(actions(job({ status: 'done', finishedAt: ago(60) }))).toEqual([]);
    });

    it('offers nothing for a running job', () => {
        expect(actions(job({ status: 'running', lockedBy: 'w1', lockedAt: ago(3) }))).toEqual([]);
    });
});

describe('matchesFilter', () => {
    it('filters the sessions table', () => {
        const rows = [
            session(), session(analysed), session({ ...analysed, analysis: { version: 3, at: NOW, current: false } }),
            session({ jobs: [sjob('analyze-session', 'held')] }), session({ ...analysed, jobs: [sjob('identify-session', 'failed')] }),
        ];
        const matching = (f: Parameters<typeof matchesFilter>[1]) => rows.map(r => matchesFilter(r, f));
        expect(matching('all')).toEqual([true, true, true, true, true]);
        expect(matching('unanalysed')).toEqual([true, false, false, true, false]);
        expect(matching('outdated')).toEqual([false, false, true, false, false]);
        expect(matching('jobs')).toEqual([false, false, false, true, false]);
        expect(matching('failed')).toEqual([false, false, false, false, true]);
    });
});
