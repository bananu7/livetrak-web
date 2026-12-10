// The mixer's state as one value (the stored mix format, backend/src/mix/format.ts),
// and song mixes: a mix saved on a song region applies for the whole song.

import type { BusState, ChannelState, FxReturnState, MixData, ReverbState, SessionMix } from '../../backend/src/api/types';
import { DEFAULT_REVERB_DECAY_S, DEFAULT_REVERB_PRE_DELAY_S } from '../audio/reverb';

export const MIX_DATA_VERSION = 1;

export const DEFAULT_CHANNEL: ChannelState = {
    volumeDb: 0,
    mute: false,
    solo: false,
    pan: 0,
    fxSend: 0,
    eq: { bypass: false, lowCut: false, highDb: 0, midDb: 0, midFrequency: 1000, lowDb: 0 },
};

export const DEFAULT_BUS: BusState = { volumeDb: 0, mute: false };

export const DEFAULT_REVERB: ReverbState = {
    decayS: DEFAULT_REVERB_DECAY_S,
    preDelayMs: DEFAULT_REVERB_PRE_DELAY_S * 1000,
};

// Mixes saved before the reverb was adjustable don't have it.
export function reverbOf(fx: FxReturnState): ReverbState {
    return fx.reverb ?? DEFAULT_REVERB;
}

// A fresh mixer for these track files (the channels' keys).
export function defaultMix(files: string[]): MixData {
    return {
        channels: Object.fromEntries(files.map(f => [f, DEFAULT_CHANNEL])),
        master: DEFAULT_BUS,
        fxReturn: { ...DEFAULT_BUS, reverb: DEFAULT_REVERB },
    };
}

// `data` for exactly these track files: a channel it lacks (a track shown
// since the mix was saved) comes from `fallback`, or the default; channels for
// tracks no longer shown are dropped.
export function fitMix(data: MixData, files: string[], fallback?: MixData): MixData {
    return {
        channels: Object.fromEntries(files.map(f => [f, data.channels[f] ?? fallback?.channels[f] ?? DEFAULT_CHANNEL])),
        master: data.master,
        fxReturn: { ...data.fxReturn, reverb: reverbOf(data.fxReturn) },
    };
}

export function sameMix(a: MixData, b: MixData): boolean {
    return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0))
        : v);
}

// --- the knobs' scales -------------------------------------------------------

// Fader position 0..100, 0.5 dB a step, 0 dB at 80 (so -40..+10 dB).
export const FADER_MAX = 100;
const FADER_ZERO = 80;
export function faderToDb(pos: number): number {
    return (pos - FADER_ZERO) / 2;
}
export function dbToFader(db: number): number {
    return clamp(db * 2 + FADER_ZERO, 0, FADER_MAX);
}

// EQ knobs turn -1..1 for ±15 dB.
export const EQ_KNOB_DB = 15;
export function knobToEqDb(v: number): number {
    return v * EQ_KNOB_DB;
}
export function eqDbToKnob(db: number): number {
    return clamp(db / EQ_KNOB_DB, -1, 1);
}

// Reverb knobs turn 0..1: decay 0.2..8 s on a log scale (so the short end
// isn't cramped), pre-delay 0..200 ms linearly.
const DECAY_MIN_S = 0.2, DECAY_MAX_S = 8;
export function knobToDecayS(v: number): number {
    return round2(DECAY_MIN_S * Math.pow(DECAY_MAX_S / DECAY_MIN_S, clamp(v, 0, 1)));
}
export function decaySToKnob(s: number): number {
    return clamp(Math.log(s / DECAY_MIN_S) / Math.log(DECAY_MAX_S / DECAY_MIN_S), 0, 1);
}
const PRE_DELAY_MAX_MS = 200;
export function knobToPreDelayMs(v: number): number {
    return Math.round(clamp(v, 0, 1) * PRE_DELAY_MAX_MS);
}
export function preDelayMsToKnob(ms: number): number {
    return clamp(ms / PRE_DELAY_MAX_MS, 0, 1);
}

function round2(v: number): number {
    return Math.round(v * 100) / 100;
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

// --- song mixes --------------------------------------------------------------

// The mix of each song region: the most recently updated one, should a region
// have several.
export function regionMixes(mixes: SessionMix[]): Map<number, SessionMix> {
    const out = new Map<number, SessionMix>();
    for (const m of mixes) {
        if (m.regionId === null || m.dataVersion !== MIX_DATA_VERSION)
            continue;
        const seen = out.get(m.regionId);
        if (!seen || m.updatedAt > seen.updatedAt)
            out.set(m.regionId, m);
    }
    return out;
}

// What the mixer plays inside a song region with a mix: the saved data, and
// what the mixer has now (the saved data, plus any changes not saved yet).
export type SongMix = {
    regionId: number,
    mixId: number,
    saved: MixData,
    current: MixData,
};

// The song mix to use with the playhead in region `playingId` (null: in no
// region). `prev` carries on (with its unsaved changes) while the playhead
// stays in the same song and its mix is the same one; entering another song
// starts from that song's saved mix; a region without a mix or a gap give
// null: the mixer carries on with the free mix (which the player sets to
// whatever the mixer had, so one song's mix carries over to the next).
export function nextSongMix(
    prev: SongMix | null,
    playingId: number | null,
    mixes: Map<number, SessionMix>,
    files: string[],
    free: MixData,
): SongMix | null {
    if (playingId === null)
        return null;
    const mix = mixes.get(playingId);
    if (!mix)
        return null;
    if (prev && prev.regionId === playingId && prev.mixId === mix.id)
        return prev;
    const saved = fitMix(mix.data as MixData, files, free);
    return { regionId: playingId, mixId: mix.id, saved, current: saved };
}
