import { describe, expect, it } from 'vitest';
import {
    BufferAction, BufferEvent, BufferState, GRACE_MS, MAX_HOLD_MS, SETTLE_MS, TrackSnapshot,
    bufferStep, initialBufferState, isBuffering, loadWaitForAllTracks, saveWaitForAllTracks,
    trackNotReady, wantsPlayback,
} from './bufferSync';

// runs events through the machine, collecting the actions and stall reports
function run(start: BufferState, events: BufferEvent[]) {
    let state = start;
    const actions: BufferAction[] = [];
    const stalls: NonNullable<ReturnType<typeof bufferStep>['stall']>[] = [];
    for (const e of events) {
        const step = bufferStep(state, e);
        state = step.state;
        actions.push(...step.actions);
        if (step.stall)
            stalls.push(step.stall);
    }
    return { state, actions, stalls };
}

const observe = (now: number, notReady: number): BufferEvent => ({ type: 'observe', now, notReady });
const playing = run(initialBufferState(true), [{ type: 'play' }]).state;
// held at t=1000 + GRACE_MS
const held = run(playing, [observe(1000, 1), observe(1000 + GRACE_MS, 1)]).state;
const heldAt = 1000 + GRACE_MS;

describe('bufferStep', () => {
    it('starts idle and plays on play', () => {
        const idle = initialBufferState(true);
        expect(wantsPlayback(idle)).toBe(false);
        expect(playing).toEqual({ kind: 'playing', enabled: true });
        expect(wantsPlayback(playing)).toBe(true);
        expect(isBuffering(playing)).toBe(false);
    });

    it('ignores observations while idle', () => {
        const r = run(initialBufferState(true), [observe(0, 3), observe(10_000, 3)]);
        expect(r.state.kind).toBe('idle');
        expect(r.actions).toEqual([]);
    });

    it('keeps playing while every track is ready', () => {
        const r = run(playing, [observe(0, 0), observe(5000, 0)]);
        expect(r.state).toEqual(playing);
        expect(r.actions).toEqual([]);
    });

    it('rides out a hiccup shorter than the grace period', () => {
        const r = run(playing, [observe(1000, 1), observe(1000 + GRACE_MS - 1, 1), observe(1000 + GRACE_MS, 0)]);
        expect(r.state).toEqual(playing);
        expect(r.actions).toEqual([]);
        expect(r.stalls).toEqual([]);
    });

    it('holds every track once one has been short of data for the grace period', () => {
        const r = run(playing, [observe(1000, 1), observe(1000 + GRACE_MS - 1, 2), observe(1000 + GRACE_MS, 1)]);
        expect(r.state).toEqual({ kind: 'buffering', enabled: true, heldAt, readySince: null });
        expect(r.actions).toEqual(['hold']);
        expect(isBuffering(r.state)).toBe(true);
        expect(wantsPlayback(r.state)).toBe(true);
    });

    it('says how far back to hold: to when the track fell behind, or to a seek since', () => {
        const grace = run(playing, [observe(1000, 1)]).state;
        expect(bufferStep(grace, observe(1000 + GRACE_MS + 30, 1)).rewindMs).toBe(GRACE_MS + 30);
        const sought = run(grace, [{ type: 'seek', now: 1200 }]).state;
        expect(bufferStep(sought, observe(1200 + GRACE_MS, 1)).rewindMs).toBe(GRACE_MS);
        expect(bufferStep(grace, observe(1100, 1)).rewindMs).toBeUndefined();
    });

    it('counts the grace period afresh after the tracks were ready in between', () => {
        const r = run(playing, [observe(0, 1), observe(300, 0), observe(350, 1), observe(700, 1)]);
        expect(r.state.kind).toBe('grace');
        expect(r.actions).toEqual([]);
    });

    it('resumes once all tracks have stayed ready for the settle time', () => {
        const r = run(held, [observe(3000, 1), observe(4000, 0), observe(4000 + SETTLE_MS - 1, 0), observe(4000 + SETTLE_MS, 0)]);
        expect(r.state).toEqual(playing);
        expect(r.actions).toEqual(['resume']);
        expect(r.stalls).toEqual([{ durationMs: 4000 + SETTLE_MS - heldAt, end: 'resumed' }]);
    });

    it('does not resume while readiness flaps', () => {
        const r = run(held, [observe(4000, 0), observe(4100, 1), observe(4150, 0), observe(4300, 0)]);
        expect(r.state).toEqual({ kind: 'buffering', enabled: true, heldAt, readySince: 4150 });
        expect(r.actions).toEqual([]);
    });

    it('holds only once while the stall lasts', () => {
        const r = run(playing, [observe(0, 1), observe(GRACE_MS, 1), observe(5000, 1), observe(GRACE_MS + MAX_HOLD_MS - 1, 2)]);
        expect(r.actions).toEqual(['hold']);
        expect(r.state.kind).toBe('buffering');
    });

    it('gives up a hold after the maximum time and plays on', () => {
        const r = run(held, [observe(heldAt + MAX_HOLD_MS - 1, 1), observe(heldAt + MAX_HOLD_MS, 1)]);
        expect(r.state).toEqual({ kind: 'unsynced', enabled: true });
        expect(wantsPlayback(r.state)).toBe(true);
        expect(isBuffering(r.state)).toBe(false);
        expect(r.actions).toEqual(['resume']);
        expect(r.stalls).toEqual([{ durationMs: MAX_HOLD_MS, end: 'timeout' }]);
    });

    // it used to hold again after the grace period: one burst of the same
    // half second every MAX_HOLD_MS for as long as the track stayed behind
    it('does not hold again after a timeout while the track is still behind', () => {
        const t = heldAt + MAX_HOLD_MS;
        const events = [observe(t, 1)];
        for (let now = t + 100; now <= t + 4 * MAX_HOLD_MS; now += 100)
            events.push(observe(now, 1));
        const r = run(held, events);
        expect(r.actions).toEqual(['resume']);
        expect(r.state).toEqual({ kind: 'unsynced', enabled: true });
        expect(r.stalls).toEqual([{ durationMs: MAX_HOLD_MS, end: 'timeout' }]);
    });

    const unsynced = run(held, [observe(heldAt + MAX_HOLD_MS, 1)]).state;

    it('waits for tracks again once all of them have been ready after a timeout', () => {
        const t = heldAt + MAX_HOLD_MS;
        const ready = run(unsynced, [observe(t + 3000, 1), observe(t + 3100, 0)]);
        expect(ready.state).toEqual(playing);
        expect(ready.actions).toEqual([]);
        const again = run(ready.state, [observe(t + 9000, 1), observe(t + 9000 + GRACE_MS, 1)]);
        expect(again.actions).toEqual(['hold']);
        expect(again.state.kind).toBe('buffering');
    });

    it('waits for tracks again after a seek that follows a timeout', () => {
        const t = heldAt + MAX_HOLD_MS;
        const r = run(unsynced, [{ type: 'seek', now: t + 1000 }, observe(t + 1100, 1), observe(t + 1100 + GRACE_MS, 1)]);
        expect(r.actions).toEqual(['hold']);
        expect(r.state).toEqual({ kind: 'buffering', enabled: true, heldAt: t + 1100 + GRACE_MS, readySince: null });
    });

    it('pauses after a timeout, and starts afresh on the next play', () => {
        const t = heldAt + MAX_HOLD_MS;
        const paused = run(unsynced, [{ type: 'pause', now: t + 500 }, observe(t + 600, 1)]);
        expect(paused.state).toEqual({ kind: 'idle', enabled: true });
        expect(paused.actions).toEqual([]);
        expect(paused.stalls).toEqual([]);
        const again = run(paused.state, [{ type: 'play' }, observe(t + 2000, 1), observe(t + 2000 + GRACE_MS, 1)]);
        expect(again.actions).toEqual(['hold']);
    });

    it('turning the toggle off after a timeout just plays', () => {
        const r = run(unsynced, [{ type: 'setEnabled', enabled: false, now: heldAt + MAX_HOLD_MS + 100 }]);
        expect(r.state).toEqual({ kind: 'playing', enabled: false });
        expect(r.actions).toEqual([]);
    });

    it('does not time out once the tracks are ready: it settles and resumes as usual', () => {
        const t = heldAt + MAX_HOLD_MS;
        const r = run(held, [observe(t - 50, 0), observe(t + 10, 0), observe(t - 50 + SETTLE_MS, 0)]);
        expect(r.actions).toEqual(['resume']);
        expect(r.stalls).toEqual([{ durationMs: t - 50 + SETTLE_MS - heldAt, end: 'resumed' }]);
    });

    it('counts the maximum from when the hold began, whatever seeks happen during it', () => {
        const r = run(held, [{ type: 'seek', now: heldAt + 10_000 }, observe(heldAt + 10_100, 2)]);
        expect(r.state).toEqual({ kind: 'buffering', enabled: true, heldAt, readySince: null });
        const later = run(r.state, [observe(heldAt + MAX_HOLD_MS, 2)]);
        expect(later.actions).toEqual(['resume']);
        expect(later.stalls).toEqual([{ durationMs: MAX_HOLD_MS, end: 'timeout' }]);
    });

    it('a pause before the timeout wins: nothing resumes later', () => {
        const r = run(held, [{ type: 'pause', now: heldAt + 5000 }, observe(heldAt + MAX_HOLD_MS, 1), observe(heldAt + 2 * MAX_HOLD_MS, 1)]);
        expect(r.state).toEqual({ kind: 'idle', enabled: true });
        expect(r.actions).toEqual([]);
        expect(r.stalls).toEqual([{ durationMs: 5000, end: 'paused' }]);
    });

    it('stays paused when the listener pauses during buffering', () => {
        const r = run(held, [{ type: 'pause', now: 2500 }, observe(3000, 0), observe(9000, 0)]);
        expect(r.state).toEqual({ kind: 'idle', enabled: true });
        expect(r.actions).toEqual([]);
        expect(r.stalls).toEqual([{ durationMs: 2500 - heldAt, end: 'paused' }]);
    });

    it('pauses from playing and from the grace period without a stall report', () => {
        expect(run(playing, [{ type: 'pause', now: 5 }])).toEqual({ state: { kind: 'idle', enabled: true }, actions: [], stalls: [] });
        const r = run(playing, [observe(0, 1), { type: 'pause', now: 100 }, observe(GRACE_MS, 1)]);
        expect(r).toEqual({ state: { kind: 'idle', enabled: true }, actions: [], stalls: [] });
    });

    it('treats play during buffering as already playing', () => {
        const r = run(held, [{ type: 'play' }]);
        expect(r.state).toEqual(held);
        expect(r.actions).toEqual([]);
    });

    it('plays again after a pause, and can hold again', () => {
        const r = run(held, [{ type: 'pause', now: 2000 }, { type: 'play' }, observe(3000, 1), observe(3000 + GRACE_MS, 1)]);
        expect(r.state.kind).toBe('buffering');
        expect(r.actions).toEqual(['hold']);
    });

    it('waits for the tracks to settle again after a seek during buffering', () => {
        // ready since 4000, then a seek just before the settle time is up
        const r = run(held, [observe(4000, 0), { type: 'seek', now: 4150 }, observe(4000 + SETTLE_MS, 0)]);
        expect(r.state).toEqual({ kind: 'buffering', enabled: true, heldAt, readySince: 4000 + SETTLE_MS });
        expect(r.actions).toEqual([]);
        // the tracks seek, load, and then it resumes
        const later = run(r.state, [observe(4300, 2), observe(5000, 0), observe(5000 + SETTLE_MS, 0)]);
        expect(later.state).toEqual(playing);
        expect(later.actions).toEqual(['resume']);
    });

    it('restarts the grace period on a seek while a track was catching up', () => {
        const r = run(playing, [observe(0, 1), { type: 'seek', now: 300 }, observe(GRACE_MS, 1)]);
        expect(r.state).toEqual({ kind: 'grace', enabled: true, since: 300 });
        expect(run(r.state, [observe(300 + GRACE_MS, 1)]).actions).toEqual(['hold']);
    });

    it('a seek while playing or idle changes nothing by itself', () => {
        expect(run(playing, [{ type: 'seek', now: 1 }]).state).toEqual(playing);
        expect(run(initialBufferState(true), [{ type: 'seek', now: 1 }]).state.kind).toBe('idle');
    });

    it('a seek to an unbuffered place while playing holds, then resumes together', () => {
        const r = run(playing, [
            { type: 'seek', now: 0 }, observe(50, 4), observe(50 + GRACE_MS, 4),
            observe(2000, 1), observe(2500, 0), observe(2500 + SETTLE_MS, 0),
        ]);
        expect(r.state).toEqual(playing);
        expect(r.actions).toEqual(['hold', 'resume']);
    });

    it('resumes at once when the toggle is turned off during buffering', () => {
        const r = run(held, [{ type: 'setEnabled', enabled: false, now: 2000 }]);
        expect(r.state).toEqual({ kind: 'playing', enabled: false });
        expect(r.actions).toEqual(['resume']);
        expect(r.stalls).toEqual([{ durationMs: 2000 - heldAt, end: 'disabled' }]);
    });

    it('never holds while the toggle is off', () => {
        const off = run(initialBufferState(false), [{ type: 'play' }]).state;
        const r = run(off, [observe(0, 3), observe(GRACE_MS, 3), observe(60_000, 3)]);
        expect(r.state).toEqual({ kind: 'playing', enabled: false });
        expect(r.actions).toEqual([]);
    });

    it('drops the grace period when the toggle is turned off, and holds again once it is back on', () => {
        const r = run(playing, [observe(0, 1), { type: 'setEnabled', enabled: false, now: 100 }, observe(GRACE_MS, 1)]);
        expect(r.state).toEqual({ kind: 'playing', enabled: false });
        const on = run(r.state, [{ type: 'setEnabled', enabled: true, now: 500 }, observe(600, 1), observe(600 + GRACE_MS, 1)]);
        expect(on.actions).toEqual(['hold']);
    });

    it('keeps the toggle through pause and play, and ignores setting it to what it is', () => {
        const r = run(initialBufferState(true), [{ type: 'setEnabled', enabled: false, now: 0 }, { type: 'play' }, { type: 'pause', now: 1 }]);
        expect(r.state).toEqual({ kind: 'idle', enabled: false });
        expect(bufferStep(held, { type: 'setEnabled', enabled: true, now: 9 })).toEqual({ state: held, actions: [] });
    });
});

describe('trackNotReady', () => {
    const ok: TrackSnapshot = { readyState: 4, seeking: false, ended: false, failed: false, currentTime: 10, duration: 100 };

    it('is ready with future data and not seeking', () => {
        expect(trackNotReady(ok)).toBe(false);
        expect(trackNotReady({ ...ok, readyState: 3 })).toBe(false);
    });

    it('is not ready short of future data, or while seeking', () => {
        expect(trackNotReady({ ...ok, readyState: 2 })).toBe(true);
        expect(trackNotReady({ ...ok, readyState: 0, duration: NaN })).toBe(true);
        expect(trackNotReady({ ...ok, seeking: true })).toBe(true);
    });

    it("doesn't wait for a track that failed, ended, or is at its end", () => {
        expect(trackNotReady({ ...ok, readyState: 0, failed: true })).toBe(false);
        expect(trackNotReady({ ...ok, readyState: 2, ended: true })).toBe(false);
        expect(trackNotReady({ ...ok, readyState: 2, currentTime: 99.8 })).toBe(false);
        expect(trackNotReady({ ...ok, readyState: 1, seeking: true, currentTime: 250 })).toBe(false);
    });
});

describe('the remembered toggle', () => {
    const memory = () => {
        const data = new Map<string, string>();
        return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    };
    const broken = {
        getItem: (): string | null => { throw new Error('blocked'); },
        setItem: () => { throw new Error('blocked'); },
    };

    it('is on by default and remembers being turned off and on', () => {
        const s = memory();
        expect(loadWaitForAllTracks(s)).toBe(true);
        saveWaitForAllTracks(false, s);
        expect(loadWaitForAllTracks(s)).toBe(false);
        saveWaitForAllTracks(true, s);
        expect(loadWaitForAllTracks(s)).toBe(true);
    });

    it('is on, and saving does nothing, when storage is unavailable', () => {
        expect(loadWaitForAllTracks(broken)).toBe(true);
        expect(() => saveWaitForAllTracks(false, broken)).not.toThrow();
    });
});
