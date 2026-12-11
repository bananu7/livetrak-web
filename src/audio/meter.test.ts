import { describe, expect, test } from 'vitest'
import {
    METER_CLIP_LEVEL, METER_FLOOR_DB, METER_MIN_STEP, METER_RELEASE_DB_PER_S, METER_WINDOW,
    meterBallistics, meterHeight, meterHeightChanged, peak, rmsDb,
} from './meter'

const SAMPLE_RATE = 48000;

function amplitude(db: number): number {
    return 10 ** (db / 20);
}

// A sine with this peak, a whole number of periods in the window.
function sine(peakAmplitude: number, periods = 20, length = METER_WINDOW): Float32Array {
    return Float32Array.from({ length }, (_, i) => peakAmplitude * Math.sin(2 * Math.PI * periods * i / length));
}

// White noise with this RMS (uniform, from a fixed seed).
function noise(rms: number, length = METER_WINDOW, seed = 1): Float32Array {
    let state = seed;
    const random = () => {
        // mulberry32
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    // uniform on -a..a has an RMS of a / sqrt(3)
    const a = rms * Math.sqrt(3);
    return Float32Array.from({ length }, () => (random() * 2 - 1) * a);
}

// What a bar shows after these windows, one a frame at 60 frames a second:
// each one's reading through the ballistics, from a bar at the bottom.
function settled(windows: Float32Array[]): number {
    let shown = METER_FLOOR_DB;
    for (const w of windows)
        shown = meterBallistics(shown, rmsDb(w), 1 / 60);
    return shown;
}

describe('rmsDb', () => {
    test('silence has no level', () => {
        expect(rmsDb(new Float32Array(METER_WINDOW))).toBe(-Infinity);
    })

    test('a full-scale sine is at -3.01 dBFS, a full-scale square at 0', () => {
        expect(rmsDb(sine(1))).toBeCloseTo(-3.0103, 3);
        expect(rmsDb(new Float32Array(METER_WINDOW).fill(1))).toBe(0);
        expect(rmsDb(Float32Array.from({ length: METER_WINDOW }, (_, i) => i % 2 ? 1 : -1))).toBe(0);
    })

    test('a sine and noise of the same level read the same', () => {
        // the point of the meter: the level, whatever the spectrum
        const rms = amplitude(-20);
        const tone = rmsDb(sine(rms * Math.SQRT2));
        expect(tone).toBeCloseTo(-20, 3);
        for (const seed of [1, 2, 3, 4, 5]) {
            const hiss = rmsDb(noise(rms, METER_WINDOW, seed));
            expect(Math.abs(hiss - tone)).toBeLessThan(0.5);
        }
        // and on the bar, after the ballistics, over a second of frames
        const frames = Array.from({ length: 60 }, (_, i) => noise(rms, METER_WINDOW, 100 + i));
        const tones = Array.from({ length: 60 }, () => sine(rms * Math.SQRT2));
        expect(Math.abs(settled(frames) - settled(tones))).toBeLessThan(0.5);
        expect(Math.abs(meterHeight(settled(frames)) - meterHeight(-20))).toBeLessThan(1);
    })

    test('the level follows the gain: half the amplitude is 6.02 dB less', () => {
        const full = noise(0.2);
        const half = full.map(s => s / 2);
        expect(rmsDb(full) - rmsDb(half)).toBeCloseTo(6.0206, 3);
    })

    test('a low note is steady enough: the window is not much shorter than its period', () => {
        // 41.2 Hz (a bass's low E) at -20 dBFS, the window anywhere along it
        const a = amplitude(-20) * Math.SQRT2;
        const readings = Array.from({ length: 200 }, (_, k) => rmsDb(Float32Array.from(
            { length: METER_WINDOW },
            (_, i) => a * Math.sin(2 * Math.PI * 41.2 * (i + k * 37) / SAMPLE_RATE))));
        expect(Math.max(...readings) - Math.min(...readings)).toBeLessThan(1.5);
        expect(Math.max(...readings)).toBeLessThan(-20 + 1);
    })
})

describe('peak', () => {
    test('the largest sample, either sign, also over full scale', () => {
        expect(peak(new Float32Array(METER_WINDOW))).toBe(0);
        expect(peak(Float32Array.of(0.1, -0.5, 0.25))).toBe(0.5);
        expect(peak(Float32Array.of(0.1, -1.5, 1.25))).toBe(1.5);
        expect(peak(sine(0.7))).toBeCloseTo(0.7, 2);
    })

    test('the clip lamp is for samples at full scale, not for a loud signal under it', () => {
        expect(METER_CLIP_LEVEL).toBeLessThan(1);
        expect(METER_CLIP_LEVEL).toBeGreaterThan(amplitude(-0.2));
        expect(peak(sine(0.97, 16))).toBeLessThan(METER_CLIP_LEVEL);    // -0.26 dBFS
        expect(peak(sine(1, 16))).toBeGreaterThanOrEqual(METER_CLIP_LEVEL);
        // a sum over full scale, as the master's can be
        expect(peak(sine(1.36, 16))).toBeGreaterThanOrEqual(METER_CLIP_LEVEL);
    })
})

describe('meterBallistics', () => {
    const frame = 1 / 60;

    test('rises to the reading at once', () => {
        expect(meterBallistics(-40, -12, frame)).toBe(-12);
        expect(meterBallistics(METER_FLOOR_DB, -3, frame)).toBe(-3);
    })

    test('falls at the release rate, however far down the reading is', () => {
        const step = METER_RELEASE_DB_PER_S * frame;
        expect(meterBallistics(-10, -50, frame)).toBeCloseTo(-10 - step, 10);
        expect(meterBallistics(-10, -Infinity, frame)).toBeCloseTo(-10 - step, 10);
        // a hit, then silence: a second later it is one second's fall down
        let shown = meterBallistics(METER_FLOOR_DB, -6, frame);
        for (let i = 0; i < 60; i++)
            shown = meterBallistics(shown, -Infinity, frame);
        expect(shown).toBeCloseTo(-6 - METER_RELEASE_DB_PER_S, 6);
    })

    test('does not fall past the reading', () => {
        expect(meterBallistics(-10, -10.1, frame)).toBe(-10.1);
        expect(meterBallistics(-10, -10, 5)).toBe(-10);
    })

    test('a hit in the middle of a fall takes the bar back up', () => {
        let shown = -6;
        shown = meterBallistics(shown, -30, frame);
        shown = meterBallistics(shown, -30, frame);
        expect(shown).toBeLessThan(-6);
        expect(meterBallistics(shown, -4, frame)).toBe(-4);
    })

    test('goes by time, not by frames', () => {
        const one = meterBallistics(-10, -Infinity, 1 / 60);
        const two = meterBallistics(meterBallistics(-10, -Infinity, 1 / 120), -Infinity, 1 / 120);
        expect(two).toBeCloseTo(one, 10);
    })

    test('stops at the floor of the scale, and stays there in silence', () => {
        expect(meterBallistics(-59.9, -Infinity, frame)).toBe(METER_FLOOR_DB);
        expect(meterBallistics(METER_FLOOR_DB, -Infinity, 10)).toBe(METER_FLOOR_DB);
        expect(meterBallistics(METER_FLOOR_DB, -75, frame)).toBe(METER_FLOOR_DB);
        // after a long silence, or a tab that was in the background, it is back at once
        expect(meterBallistics(METER_FLOOR_DB, -20, 3600)).toBe(-20);
        // from full scale to the floor: 60 dB at the release rate
        let shown = 0, seconds = 0;
        while (shown > METER_FLOOR_DB) {
            shown = meterBallistics(shown, -Infinity, frame);
            seconds += frame;
        }
        expect(seconds).toBeCloseTo(-METER_FLOOR_DB / METER_RELEASE_DB_PER_S, 1);
    })
})

describe('meterHeight', () => {
    test('the scale is linear in dB from the floor to full scale', () => {
        expect(meterHeight(METER_FLOOR_DB)).toBe(0);
        expect(meterHeight(0)).toBe(100);
        expect(meterHeight(METER_FLOOR_DB / 2)).toBe(50);
        expect(meterHeight(-20) - meterHeight(-26)).toBeCloseTo(meterHeight(-40) - meterHeight(-46), 10);
    })

    test('silence is 0', () => {
        expect(meterHeight(rmsDb(new Float32Array(METER_WINDOW)))).toBe(0);
        expect(meterHeight(-Infinity)).toBe(0);
    })

    test('a full-scale sine is 3.01 dB under the top', () => {
        expect(meterHeight(rmsDb(sine(1)))).toBeCloseTo(100 - 3.0103 / 60 * 100, 2);
    })

    test('stops at the bottom and at the top', () => {
        expect(meterHeight(-90)).toBe(0);
        expect(meterHeight(METER_FLOOR_DB - 0.01)).toBe(0);
        expect(meterHeight(0.01)).toBe(100);
        // a sum over full scale
        expect(meterHeight(rmsDb(new Float32Array(METER_WINDOW).fill(1.4)))).toBe(100);
    })
})

describe('meterHeightChanged', () => {
    test('a change too small to see is not written', () => {
        expect(meterHeightChanged(50, 50)).toBe(false);
        expect(meterHeightChanged(50, 50 + METER_MIN_STEP / 2)).toBe(false);
        expect(meterHeightChanged(50, 50 - METER_MIN_STEP / 2)).toBe(false);
        expect(meterHeightChanged(50, 50 + METER_MIN_STEP)).toBe(true);
        expect(meterHeightChanged(50, 50 - METER_MIN_STEP)).toBe(true);
    })

    test('the last bit to the bottom or the top is', () => {
        expect(meterHeightChanged(0.1, 0)).toBe(true);
        expect(meterHeightChanged(99.9, 100)).toBe(true);
        expect(meterHeightChanged(0, 0)).toBe(false);
        expect(meterHeightChanged(100, 100)).toBe(false);
    })

    test('a slow fall is written every few frames, and ends at 0', () => {
        // what is on the page is never further than the step from the bar's height
        let shown = -20, written = meterHeight(shown), writes = 0;
        for (let i = 0; i < 600; i++) {
            shown = meterBallistics(shown, -Infinity, 1 / 240);
            const height = meterHeight(shown);
            if (meterHeightChanged(written, height)) {
                written = height;
                writes++;
            }
            expect(Math.abs(written - height)).toBeLessThan(METER_MIN_STEP);
        }
        expect(written).toBe(0);
        // 40 dB is 66.7 points: a write every quarter point, not every frame
        expect(writes).toBeLessThan(300);
    })
})

describe('a stereo meter', () => {
    // Each side has its own analyser and goes through the same steps as a mono
    // meter's one bar: there is no offset for a side.
    function bar(windows: Float32Array[]): number {
        return meterHeight(settled(windows));
    }

    test('identical sides both read what a mono meter reads for the signal', () => {
        const signal = Array.from({ length: 30 }, (_, i) => noise(amplitude(-23), METER_WINDOW, i + 1));
        const mono = bar(signal);
        const left = bar(signal.map(w => Float32Array.from(w)));
        const right = bar(signal.map(w => Float32Array.from(w)));
        expect(left).toBe(mono);
        expect(right).toBe(mono);
        expect(mono).toBeCloseTo(meterHeight(-23), 0);
    })

    test('each side shows its own level', () => {
        const left = bar([sine(amplitude(-12) * Math.SQRT2)]);
        const right = bar([sine(amplitude(-30) * Math.SQRT2)]);
        expect(left).toBeCloseTo(80, 3);
        expect(right).toBeCloseTo(50, 3);
        expect(bar([new Float32Array(METER_WINDOW)])).toBe(0);
    })
})
