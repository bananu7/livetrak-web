// The stored mix format: a snapshot of the whole mixer (version 1).
// Values are physical (dB, pan position, send gain), not knob positions, so the
// player's UI scale can change without breaking saved mixes.
//
// Session mixes key channels by track file (TRACK09_10.m4a); templates key them
// by track name ("Keys"), so they can be applied to any session.

export const MIX_DATA_VERSION = 1;

// the player's mid EQ frequencies (src/audio.ts)
export const MID_FREQUENCIES = [100, 140, 200, 250, 315, 500, 800, 1000, 1300, 2000, 3000, 5000, 8000] as const;
export type MidFrequency = typeof MID_FREQUENCIES[number];

export type EqState = {
    bypass: boolean,
    lowCut: boolean,
    highDb: number,
    midDb: number,
    midFrequency: MidFrequency,
    lowDb: number,
};

export type ChannelState = {
    // the player's fader spans -40..+10 dB today; the format allows a wider range
    volumeDb: number,
    mute: boolean,
    solo: boolean,
    // -1 (left) .. 1 (right)
    pan: number,
    // send gain to the FX bus, 0..1
    fxSend: number,
    eq: EqState,
};

export type BusState = {
    volumeDb: number,
    mute: boolean,
};

// The FX bus's reverb. Optional: mixes saved before it existed use the
// player's defaults (2 s decay, 10 ms pre-delay).
export type ReverbState = {
    decayS: number,
    preDelayMs: number,
};

export type FxReturnState = BusState & {
    reverb?: ReverbState,
};

export type MixData = {
    channels: Record<string, ChannelState>,
    master: BusState,
    fxReturn: FxReturnState,
};

const VOLUME_DB = [-120, 24] as const;
const REVERB_DECAY_S = [0.1, 10] as const;
const REVERB_PRE_DELAY_MS = [0, 500] as const;
const EQ_DB = [-24, 24] as const;

// Checks untrusted JSON against the format. Returns the data with exactly the
// known fields (anything else is an error, not silently dropped), or the list
// of problems.
export function parseMixData(value: unknown): { ok: true, data: MixData } | { ok: false, errors: string[] } {
    const errors: string[] = [];
    const v = new Checker(errors);

    const root = v.object(value, 'data', ['channels', 'master', 'fxReturn']);
    if (!root)
        return { ok: false, errors };

    const channels: Record<string, ChannelState> = {};
    const rawChannels = v.object(root.channels, 'data.channels', null);
    if (rawChannels) {
        const keys = Object.keys(rawChannels);
        if (keys.length > 64)
            errors.push('data.channels: at most 64 channels');
        for (const key of keys.slice(0, 64)) {
            const at = `data.channels[${JSON.stringify(key)}]`;
            if (key.trim() === '' || key.length > 200) {
                errors.push(`${at}: channel key must be 1-200 characters`);
                continue;
            }
            const ch = v.object(rawChannels[key], at, ['volumeDb', 'mute', 'solo', 'pan', 'fxSend', 'eq']);
            if (!ch)
                continue;
            const eq = v.object(ch.eq, `${at}.eq`, ['bypass', 'lowCut', 'highDb', 'midDb', 'midFrequency', 'lowDb']);
            channels[key] = {
                volumeDb: v.number(ch.volumeDb, `${at}.volumeDb`, VOLUME_DB),
                mute: v.boolean(ch.mute, `${at}.mute`),
                solo: v.boolean(ch.solo, `${at}.solo`),
                pan: v.number(ch.pan, `${at}.pan`, [-1, 1]),
                fxSend: v.number(ch.fxSend, `${at}.fxSend`, [0, 1]),
                eq: {
                    bypass: v.boolean(eq?.bypass, `${at}.eq.bypass`),
                    lowCut: v.boolean(eq?.lowCut, `${at}.eq.lowCut`),
                    highDb: v.number(eq?.highDb, `${at}.eq.highDb`, EQ_DB),
                    midDb: v.number(eq?.midDb, `${at}.eq.midDb`, EQ_DB),
                    midFrequency: v.midFrequency(eq?.midFrequency, `${at}.eq.midFrequency`),
                    lowDb: v.number(eq?.lowDb, `${at}.eq.lowDb`, EQ_DB),
                },
            };
        }
    }

    const bus = (raw: unknown, at: string): BusState => {
        const b = v.object(raw, at, ['volumeDb', 'mute']);
        return { volumeDb: v.number(b?.volumeDb, `${at}.volumeDb`, VOLUME_DB), mute: v.boolean(b?.mute, `${at}.mute`) };
    };
    const fxReturn = (raw: unknown): FxReturnState => {
        const at = 'data.fxReturn';
        const b = v.object(raw, at, ['volumeDb', 'mute'], ['reverb']);
        const out: FxReturnState = { volumeDb: v.number(b?.volumeDb, `${at}.volumeDb`, VOLUME_DB), mute: v.boolean(b?.mute, `${at}.mute`) };
        if (b && 'reverb' in b) {
            const r = v.object(b.reverb, `${at}.reverb`, ['decayS', 'preDelayMs']);
            out.reverb = {
                decayS: v.number(r?.decayS, `${at}.reverb.decayS`, REVERB_DECAY_S),
                preDelayMs: v.number(r?.preDelayMs, `${at}.reverb.preDelayMs`, REVERB_PRE_DELAY_MS),
            };
        }
        return out;
    };
    const data: MixData = {
        channels,
        master: bus(root.master, 'data.master'),
        fxReturn: fxReturn(root.fxReturn),
    };
    return errors.length > 0 ? { ok: false, errors } : { ok: true, data };
}

// Re-keys a mix's channels, e.g. track file -> track name when saving a session
// mix as a template, or name -> file when applying a template to a session.
// Channels whose key has no mapping are dropped and reported.
export function rekeyChannels(data: MixData, map: (key: string) => string | undefined): { data: MixData, unmatched: string[] } {
    const channels: Record<string, ChannelState> = {};
    const unmatched: string[] = [];
    for (const [key, state] of Object.entries(data.channels)) {
        const to = map(key);
        if (to === undefined || to in channels)
            unmatched.push(key);
        else
            channels[to] = state;
    }
    return { data: { ...data, channels }, unmatched };
}

class Checker {
    constructor(private readonly errors: string[]) {}

    // A plain object; with `keys`, it must have exactly those keys, plus any of `optional`.
    object(value: unknown, at: string, keys: string[] | null, optional: string[] = []): Record<string, unknown> | null {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            this.errors.push(`${at}: expected an object`);
            return null;
        }
        const obj = value as Record<string, unknown>;
        if (keys) {
            for (const k of keys)
                if (!(k in obj))
                    this.errors.push(`${at}.${k}: missing`);
            for (const k of Object.keys(obj))
                if (!keys.includes(k) && !optional.includes(k))
                    this.errors.push(`${at}.${k}: unknown field`);
        }
        return obj;
    }

    number(value: unknown, at: string, [min, max]: readonly [number, number]): number {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
            this.errors.push(`${at}: expected a number in ${min}..${max}`);
            return 0;
        }
        return value;
    }

    boolean(value: unknown, at: string): boolean {
        if (typeof value !== 'boolean') {
            this.errors.push(`${at}: expected true or false`);
            return false;
        }
        return value;
    }

    midFrequency(value: unknown, at: string): MidFrequency {
        if (!MID_FREQUENCIES.includes(value as MidFrequency)) {
            this.errors.push(`${at}: expected one of ${MID_FREQUENCIES.join(', ')}`);
            return MID_FREQUENCIES[0];
        }
        return value as MidFrequency;
    }
}
