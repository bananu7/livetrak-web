import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BulkPlan, JobInfo, JobsOverview, SessionWorkerState } from '../../backend/src/api/types';
import { analyzeConfirm } from '../worker/control';
import { SessionAnalysisView, SessionAnalysisViewProps } from './SessionAnalysis';
import { ConfirmDialog, WorkerView, WorkerViewProps } from './WorkerStatus';

const NOW = '2026-12-11T12:00:00.000Z';
const ago = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();
const plan = (over: Partial<BulkPlan> = {}): BulkPlan => ({ queue: 0, release: 0, alreadyQueued: 0, running: 0, noDrums: 0, noRegions: 0, done: 0, ...over });
const scopes = (unanalysed: BulkPlan) => ({ unanalysed, outdated: plan(), all: plan({ queue: 2, release: 1 }) });

const session = (over: Partial<SessionWorkerState> = {}): SessionWorkerState => ({
    id: 7, folder: '261206_104345', title: null, recordedAt: null, trackCount: 10, drumTracks: 4,
    analysis: { version: 4, at: ago(3600), current: true }, beats: { version: 2, current: true }, fingerprints: { at: ago(3000) },
    regions: { confirmed: 2, open: 5, suggested: 1 }, jobs: [], ...over,
});
const job = (over: Partial<JobInfo> = {}): JobInfo => ({
    id: 31, type: 'analyze-session', status: 'queued', payload: { sessionId: 8 }, sessionId: 8, sessionFolder: '261129_180000', priority: 0,
    attempts: 0, maxAttempts: 3, runAfter: ago(60), lockedBy: null, lockedAt: null, lastError: null, createdAt: ago(600), updatedAt: ago(60),
    finishedAt: null, ...over,
});

const held = session({ id: 8, folder: '261129_180000', analysis: null, beats: null, fingerprints: null, regions: { confirmed: 0, open: 0, suggested: 0 },
    jobs: [{ id: 31, type: 'analyze-session', state: 'held', attempts: 0, maxAttempts: 3, lastError: null, lockedAt: null }] });

const overview = (over: Partial<JobsOverview> = {}): JobsOverview => ({
    now: NOW,
    counts: [{ type: 'analyze-session', status: 'queued', count: 1, held: 1 }, { type: 'analyze-session', status: 'done', count: 4, held: 0 }],
    oldestReadyAt: null, running: [], queued: [job({ runAfter: null })], finished: [],
    versions: { run: 4, beats: 2 }, sessions: [session(), held],
    plans: { analyze: scopes(plan({ release: 1, done: 1 })), analyzeWithoutDrums: scopes(plan({ release: 1, done: 1 })), identify: { missing: plan(), all: plan({ queue: 1 }) } },
    ...over,
});

const props = (over: Partial<WorkerViewProps> = {}): WorkerViewProps => ({
    data: overview(), error: null, paused: false, onTogglePause: () => {}, busy: new Set(), feedback: {},
    onBulk: () => {}, onSession: () => {}, onJob: () => {}, ...over,
});
const render = (over: Partial<WorkerViewProps> = {}) => renderToStaticMarkup(<WorkerView {...props(over)} />);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');
// [label, disabled] of every button
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)]
    .map(m => [text(m[2]!).trim(), / disabled=""/.test(m[1]!)] as const);
const button = (html: string, label: string) => buttons(html).find(b => b[0] === label);

describe('WorkerView', () => {
    it('shows the queue at a glance, and does not claim an idle worker is up', () => {
        const page = text(render());
        expect(page).toMatch(/0 running 0 queued 1 held 0 failed 4 done/);
        expect(page).toMatch(/An idle worker leaves no trace/);
        expect(page).toMatch(/refreshes every 30 s/);
        expect(text(render({ data: overview({
            counts: [{ type: 'analyze-session', status: 'running', count: 1, held: 0 }],
            running: [job({ status: 'running', attempts: 1, lockedBy: 'worker-1', lockedAt: ago(4) })], queued: [],
        }) }))).toMatch(/refreshes every 5 s.*Worker is working: heartbeat 4s ago\./);
    });

    it('counts the sessions each bulk button is for, and disables the ones with nothing to do', () => {
        const html = render();
        expect(button(html, 'Analyse the unanalysed (1)')).toEqual(['Analyse the unanalysed (1)', false]);
        expect(button(html, 'Re-analyse older versions (0)')![1]).toBe(true);
        expect(button(html, 'Re-analyse everything (3)')![1]).toBe(false);
        expect(button(html, 'Identify those without fingerprints (0)')![1]).toBe(true);
        expect(button(html, 'Release held (1)')![1]).toBe(false);
        expect(button(html, 'Release the first')![1]).toBe(false);
        expect(button(html, 'Hold queued (0)')![1]).toBe(true);
        expect(text(html)).toMatch(/A job that is running is never touched from here/);
    });

    it('gives each session its state and its buttons', () => {
        const html = render();
        const rows = html.split('<table class="sessions">')[1]!.split('</table>')[0]!.split('<tr>').slice(2).map(text);
        expect(rows[0]).toMatch(/261206_104345 4 Analysed Identified 2 named · 5 open · 1 suggested Re-analyse Identify again/);
        expect(rows[1]).toMatch(/261129_180000 4 Held Not identified 0 named · 0 open Release analysis/);
        expect(text(html)).toMatch(/All \(2\) Not analysed \(1\) Older version \(0\) With a job \(1\) Failed \(0\)/);
    });

    it('offers release and cancel for a held job, retry for a failed one with its error, nothing for a running one', () => {
        const html = render({ data: overview({
            running: [job({ id: 40, status: 'running', attempts: 1, lockedBy: 'worker-1', lockedAt: ago(4) })],
            queued: [job({ id: 41, runAfter: null }), job({ id: 42 })],
            finished: [job({ id: 43, status: 'failed', attempts: 3, lastError: 'ValueError: boom\ntraceback', finishedAt: ago(30) }), job({ id: 44, status: 'done', finishedAt: ago(90) })],
        }) });
        const section = (from: string, to: string) => html.split(from)[1]!.split(to)[0]!;
        expect(buttons(section('<h3>Running', '<h3>Run</h3>'))).toEqual([]);
        expect(buttons(section('<h3>Queue', '<h3>Recently')).map(b => b[0])).toEqual(['Release', 'Cancel', 'Hold', 'Cancel']);
        const finished = html.split('<h3>Recently finished</h3>')[1]!;
        expect(buttons(finished).map(b => b[0])).toEqual(['Retry']);
        expect(text(finished)).toMatch(/failed 3\/3 30s ago ValueError: boom ValueError: boom traceback/);
    });

    it('disables the button of a write in flight and shows what a write answered where it was made', () => {
        const html = render({
            busy: new Set(['job:31:release', 'bulk:release']),
            feedback: {
                bulk: { ok: true, text: '5 jobs released.' },
                'session:8': { ok: false, text: "Couldn't do that: the job is running: a running job is left to the worker" },
            },
        });
        expect(button(html, 'Release held (1)')![1]).toBe(true);
        expect(button(html, 'Release analysis')![1]).toBe(true);
        // the same job's button in the queue list: the same request
        expect(button(html, 'Release')![1]).toBe(true);
        expect(button(html, 'Cancel')![1]).toBe(false);
        expect(html).toMatch(/<span class="said" role="status">5 jobs released\.<\/span>/);
        expect(html).toMatch(/<span class="said failed" role="alert">Couldn&#x27;t do that: the job is running/);
    });

    it('says when the refresh failed and when it is paused', () => {
        expect(text(render({ error: 'The server didn\'t answer in 30 s.', paused: true }))).toMatch(/refresh failed: The server didn't answer in 30 s\. · not refreshing · Resume refresh/);
    });
});

describe('ConfirmDialog', () => {
    it('states the number of sessions and what the run replaces and keeps', () => {
        const html = renderToStaticMarkup(<ConfirmDialog confirm={analyzeConfirm('unanalysed', plan({ release: 124 }))} onConfirm={() => {}} onCancel={() => {}} />);
        expect(html).toMatch(/role="dialog" aria-modal="true"/);
        const said = text(html);
        expect(said).toMatch(/Analyse 124 sessions\? Releases 124 held jobs\./);
        expect(said).toMatch(/Keeps: every region someone confirmed, named, drew by hand, marked "not a song", or gave a mix or a note/);
        expect(buttons(html).map(b => b[0])).toEqual(["Don't", 'Analyse 124 sessions']);
    });
});

describe('SessionAnalysisView (the player, admins)', () => {
    const view = (over: Partial<SessionAnalysisViewProps> = {}) => renderToStaticMarkup(<SessionAnalysisView
        state={session()} error={null} open={true} onToggle={() => {}} busy={new Set()} said={null} finished={false} onAction={() => {}} {...over} />);
    const withJob = (state: 'queued' | 'held' | 'running' | 'failed', lastError: string | null = null) =>
        session({ jobs: [{ id: 31, type: 'analyze-session', state, attempts: 1, maxAttempts: 3, lastError, lockedAt: null }] });

    it('shows only the state while closed', () => {
        const html = view({ open: false });
        expect(buttons(html)).toEqual([['Analysed', false]]);
        expect(html).not.toMatch(/analysisMenu/);
    });

    it('names each state in the header', () => {
        const header = (s: SessionWorkerState) => buttons(view({ state: s, open: false }))[0]![0];
        expect(header(session({ analysis: null, beats: null }))).toBe('Not analysed');
        expect(header(withJob('queued'))).toBe('Queued');
        expect(header(withJob('running'))).toBe('Analysing…');
        expect(header(withJob('held'))).toBe('Held');
        expect(header(withJob('failed', 'FileNotFoundError: TRACK07.m4a\ntraceback'))).toBe('Failed: FileNotFoundError: TRACK07.m4a');
    });

    it('offers the analysis and the identification, and links to the worker page', () => {
        const html = view();
        expect(buttons(html).map(b => b[0])).toEqual(['Analysed', 'Re-analyse', 'Identify again']);
        expect(html).toMatch(/<a href="#\/admin\/jobs">Worker page<\/a>/);
        expect(text(html)).toMatch(/replaces only automatic regions nobody has touched/);
        expect(buttons(view({ state: session({ analysis: null, beats: null, fingerprints: null, regions: { confirmed: 0, open: 0, suggested: 0 } }) })).map(b => b[0]))
            .toEqual(['Not analysed', 'Analyse']);
    });

    it('offers release for a held job and nothing for the job that runs', () => {
        expect(buttons(view({ state: withJob('held') })).map(b => b[0])).toEqual(['Held', 'Release analysis', 'Identify again']);
        const running = view({ state: withJob('running') });
        expect(buttons(running).map(b => b[0])).toEqual(['Analysing…', 'Identify again']);
        expect(text(running)).toMatch(/A running job is left to the worker\./);
    });

    it('disables a button while its request runs, and shows the answer or the error', () => {
        const html = view({ busy: new Set(['session:7:analyze']), said: { ok: false, text: "Couldn't do that: The server didn't answer in 15 s." } });
        expect(button(html, 'Re-analyse')![1]).toBe(true);
        expect(button(html, 'Identify again')![1]).toBe(false);
        expect(html).toMatch(/<p class="said failed" role="alert">Couldn&#x27;t do that/);
        expect(text(view({ said: { ok: true, text: 'Queued, first in line.' }, finished: true }))).toMatch(/Queued, first in line\. The analysis has finished\. Reload to see its regions\./);
    });

    it('says so when the state could not be loaded', () => {
        const html = view({ state: null, error: 'forbidden' });
        expect(buttons(html)[0]![0]).toBe('Analysis: unknown');
        expect(text(html)).toMatch(/Couldn't load the analysis state: forbidden/);
    });
});
