import { describe, expect, it } from 'vitest';
import { channel, mix } from '../test/mix.js';
import { parseMixData, rekeyChannels } from './format.js';

describe('parseMixData', () => {
    it('accepts a full mixer snapshot', () => {
        const data = mix({ 'TRACK01.m4a': channel({ volumeDb: -6.5, solo: true, pan: -0.25, fxSend: 0.3 }) });
        expect(parseMixData(JSON.parse(JSON.stringify(data)))).toEqual({ ok: true, data });
    });

    it('lists every problem', () => {
        const bad = {
            channels: {
                'TRACK01.m4a': { ...channel({ pan: 2 }), extra: 1, eq: { ...channel().eq, midFrequency: 999 } },
                'TRACK02.m4a': { ...channel(), mute: 'no' },
            },
            master: { volumeDb: 100 },
            fxReturn: { volumeDb: 0, mute: false },
            automation: [],
        };
        const r = parseMixData(bad);
        expect(r.ok).toBe(false);
        expect(!r.ok && r.errors.sort()).toEqual([
            'data.automation: unknown field',
            'data.channels["TRACK01.m4a"].eq.midFrequency: expected one of 100, 140, 200, 250, 315, 500, 800, 1000, 1300, 2000, 3000, 5000, 8000',
            'data.channels["TRACK01.m4a"].extra: unknown field',
            'data.channels["TRACK01.m4a"].pan: expected a number in -1..1',
            'data.channels["TRACK02.m4a"].mute: expected true or false',
            'data.master.mute: missing',
            'data.master.mute: expected true or false',
            'data.master.volumeDb: expected a number in -120..24',
        ].sort());
    });

    it('takes the FX return reverb as optional, and checks it when given', () => {
        const old = mix({});
        expect(parseMixData(old)).toEqual({ ok: true, data: old });
        const withReverb = { ...old, fxReturn: { ...old.fxReturn, reverb: { decayS: 3.5, preDelayMs: 40 } } };
        expect(parseMixData(withReverb)).toEqual({ ok: true, data: withReverb });
        const bad = { ...old, fxReturn: { ...old.fxReturn, reverb: { decayS: 0, extra: 1 } } };
        expect(parseMixData(bad)).toMatchObject({ ok: false, errors: [
            'data.fxReturn.reverb.preDelayMs: missing',
            'data.fxReturn.reverb.extra: unknown field',
            'data.fxReturn.reverb.decayS: expected a number in 0.1..10',
            'data.fxReturn.reverb.preDelayMs: expected a number in 0..500',
        ] });
    });

    it('rejects non-objects, blank keys and too many channels', () => {
        expect(parseMixData(null)).toEqual({ ok: false, errors: ['data: expected an object'] });
        expect(parseMixData(mix({ ' ': channel() }))).toMatchObject({ ok: false, errors: ['data.channels[" "]: channel key must be 1-200 characters'] });
        const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, channel()]));
        expect(parseMixData(mix(many))).toMatchObject({ ok: false, errors: ['data.channels: at most 64 channels'] });
    });
});

describe('rekeyChannels', () => {
    it('maps keys and reports the ones without a mapping or colliding', () => {
        const data = mix({ a: channel({ volumeDb: 1 }), b: channel({ volumeDb: 2 }), c: channel({ volumeDb: 3 }) });
        const map: Record<string, string> = { a: 'X', b: 'X' };
        const r = rekeyChannels(data, k => map[k]);
        expect(r.data.channels).toEqual({ X: channel({ volumeDb: 1 }) });
        expect(r.unmatched).toEqual(['b', 'c']);
        expect(r.data.master).toEqual(data.master);
    });
});
