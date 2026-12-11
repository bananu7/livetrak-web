// "Wait for all tracks": when one track's stream can't keep up, hold every
// track until all of them can play again, then start them together.
//
// A pure state machine: events in, actions out, time passed in. The audio
// side (AudioSystem) feeds it what the listener asked for (play, pause, seek)
// and how many tracks can't play right now, and carries out the actions.
//
//   idle ──play──> playing ──a track can't play──> grace ──still not, GRACE_MS on──> buffering
//                     ^                              │                                  │
//                     ├──────all tracks ready────────┘                                  │
//                     └──────all tracks ready for SETTLE_MS: `resume`───────────────────┤
//                                                                                       │
//                  unsynced <──still not ready MAX_HOLD_MS after the hold: `resume`─────┘
//                     └──────all tracks ready, or a seek──> playing
//
// `hold` (entering buffering) stops every track where it is; `resume` starts
// them all from that one position, which realigns them. Pause from any state
// goes to idle; nothing resumes after it.

// A track must be short of data for this long before playback is held, so a
// hiccup that clears by itself (or one of the sync's own small corrective
// seeks) doesn't stutter everything.
export const GRACE_MS = 400;
// All tracks must stay ready for this long before playback resumes: right
// after a seek a track still reports its old readiness for a moment.
export const SETTLE_MS = 200;
// A hold never lasts longer than this: playback resumes anyway, as it would
// without the toggle. A paused element may never load more data in some
// browsers, and a track that neither fails nor becomes ready would otherwise
// leave the player stuck. A track that was given up on is not waited for
// again (`unsynced`) until every track has been ready, or the playhead is
// moved: holding again after the grace period, as this did before, played the
// same half second of the other tracks every MAX_HOLD_MS for as long as the
// stall lasted.
export const MAX_HOLD_MS = 15_000;

export type BufferState =
    | { kind: 'idle', enabled: boolean }
    | { kind: 'playing', enabled: boolean }
    // playing on after a hold that timed out, with a track still not ready:
    // no hold until all tracks are ready again, or a seek
    | { kind: 'unsynced', enabled: boolean }
    // playing, with a track not ready since `since`
    | { kind: 'grace', enabled: boolean, since: number }
    // held since `heldAt`; `readySince` is when every track became ready, or
    // null while one isn't
    | { kind: 'buffering', enabled: boolean, heldAt: number, readySince: number | null };

export type BufferEvent =
    // the listener pressed play / pause
    | { type: 'play' }
    | { type: 'pause', now: number }
    // the playhead was moved
    | { type: 'seek', now: number }
    // the "Wait for all tracks" toggle
    | { type: 'setEnabled', enabled: boolean, now: number }
    // how many tracks can't play at the moment
    | { type: 'observe', now: number, notReady: number };

// hold: stop every track where it is. resume: start them all from there.
export type BufferAction = 'hold' | 'resume';

// How a hold ended: the tracks caught up, the listener paused, the toggle was
// turned off, or it had lasted MAX_HOLD_MS with a track still not ready.
export type StallEnd = 'resumed' | 'paused' | 'disabled' | 'timeout';

export type BufferStep = {
    state: BufferState,
    actions: BufferAction[],
    // with `hold`: how long the track had been short of data. Playback is
    // held that far back, where it was last whole, so nothing is skipped.
    rewindMs?: number,
    // set on the step that ends a hold: how long playback was held
    stall?: { durationMs: number, end: StallEnd },
};

export function initialBufferState(enabled: boolean): BufferState {
    return { kind: 'idle', enabled };
}

// The listener wants playback: true in buffering too, where the tracks are
// held but will start again by themselves.
export function wantsPlayback(s: BufferState): boolean {
    return s.kind !== 'idle';
}

export function isBuffering(s: BufferState): boolean {
    return s.kind === 'buffering';
}

const same = (state: BufferState): BufferStep => ({ state, actions: [] });

export function bufferStep(s: BufferState, e: BufferEvent): BufferStep {
    switch (e.type) {
    case 'play':
        // while buffering it's already going to play
        return s.kind === 'idle' ? same({ kind: 'playing', enabled: s.enabled }) : same(s);

    case 'pause': {
        if (s.kind === 'idle')
            return same(s);
        const state: BufferState = { kind: 'idle', enabled: s.enabled };
        // from buffering the tracks are already stopped, and stay so
        return s.kind === 'buffering'
            ? { state, actions: [], stall: { durationMs: e.now - s.heldAt, end: 'paused' } }
            : same(state);
    }

    case 'seek':
        // The tracks are about to start seeking, and until they do they
        // still look ready: start counting again from here.
        if (s.kind === 'grace')
            return same({ ...s, since: e.now });
        if (s.kind === 'buffering')
            return same({ ...s, readySince: null });
        // somewhere else is a new start: a track short of data there is waited for
        if (s.kind === 'unsynced')
            return same({ kind: 'playing', enabled: s.enabled });
        return same(s);

    case 'setEnabled':
        if (e.enabled === s.enabled)
            return same(s);
        if (!e.enabled && s.kind === 'buffering') {
            return {
                state: { kind: 'playing', enabled: false },
                actions: ['resume'],
                stall: { durationMs: e.now - s.heldAt, end: 'disabled' },
            };
        }
        if (!e.enabled && (s.kind === 'grace' || s.kind === 'unsynced'))
            return same({ kind: 'playing', enabled: false });
        return same({ ...s, enabled: e.enabled });

    case 'observe':
        if (!s.enabled)
            return same(s);
        switch (s.kind) {
        case 'idle':
            return same(s);
        case 'playing':
            return e.notReady > 0 ? same({ kind: 'grace', enabled: true, since: e.now }) : same(s);
        case 'unsynced':
            return e.notReady === 0 ? same({ kind: 'playing', enabled: true }) : same(s);
        case 'grace':
            if (e.notReady === 0)
                return same({ kind: 'playing', enabled: true });
            if (e.now - s.since >= GRACE_MS)
                return {
                    state: { kind: 'buffering', enabled: true, heldAt: e.now, readySince: null },
                    actions: ['hold'],
                    rewindMs: e.now - s.since,
                };
            return same(s);
        case 'buffering':
            if (e.notReady > 0) {
                if (e.now - s.heldAt >= MAX_HOLD_MS) {
                    return {
                        state: { kind: 'unsynced', enabled: true },
                        actions: ['resume'],
                        stall: { durationMs: e.now - s.heldAt, end: 'timeout' },
                    };
                }
                return s.readySince === null ? same(s) : same({ ...s, readySince: null });
            }
            if (s.readySince === null)
                return same({ ...s, readySince: e.now });
            if (e.now - s.readySince >= SETTLE_MS) {
                return {
                    state: { kind: 'playing', enabled: true },
                    actions: ['resume'],
                    stall: { durationMs: e.now - s.heldAt, end: 'resumed' },
                };
            }
            return same(s);
        }
    }
}

// What the machine needs to know about one <audio> element.
export type TrackSnapshot = {
    // HTMLMediaElement.readyState (0..4)
    readyState: number,
    seeking: boolean,
    ended: boolean,
    // the element failed to load its source
    failed: boolean,
    currentTime: number,
    // NaN until the metadata is loaded
    duration: number,
};

// HTMLMediaElement.HAVE_FUTURE_DATA: enough to play on from the current position
const HAVE_FUTURE_DATA = 3;
// within this of its end, a track has nothing left to wait for
const END_MARGIN_SECONDS = 0.5;

// Whether everything should wait for this track. A track that failed to load,
// or that is past its own end (tracks differ in length), never becomes ready,
// so it isn't waited for.
export function trackNotReady(t: TrackSnapshot): boolean {
    if (t.failed || t.ended)
        return false;
    if (Number.isFinite(t.duration) && t.currentTime >= t.duration - END_MARGIN_SECONDS)
        return false;
    return t.seeking || t.readyState < HAVE_FUTURE_DATA;
}

// One hold, reported when it ends (AudioSystem.onStall): for a later activity
// log. Nothing is sent anywhere from here.
export type StallReport = {
    // the tracks that weren't ready when playback was held
    tracks: string[],
    // how many tracks were playing
    trackCount: number,
    durationMs: number,
    end: StallEnd,
};

const STORAGE_KEY = 'livetrak.waitForAllTracks';

type KeyValue = Pick<Storage, 'getItem' | 'setItem'>;

// The toggle, remembered per browser; on unless it was turned off. Storage
// can be unavailable (private windows, blocked site data): then it's just on.
export function loadWaitForAllTracks(storage?: KeyValue): boolean {
    try {
        return (storage ?? localStorage).getItem(STORAGE_KEY) !== 'off';
    } catch {
        return true;
    }
}

export function saveWaitForAllTracks(enabled: boolean, storage?: KeyValue): void {
    try {
        (storage ?? localStorage).setItem(STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
        // not remembered, then
    }
}
