// The level meters' arithmetic: from an AnalyserNode's getFloatTimeDomainData()
// to the height of a bar, in percent. Every bar (tracks, FX, master; each side
// of a stereo meter) goes through the same steps on the same scale, so two bars
// at the same height carry the same level.
//
// Levels are in dBFS with a full-scale square wave at 0: a full-scale sine is
// at -3.01, as on most digital mixers' RMS meters.

// How many samples one reading is the RMS of; an analyser's fftSize, so a power
// of two. 1024 is 21 ms at 48 kHz (23 ms at 44.1 kHz): longer than a frame at
// 60 Hz (800 samples), so every sample is in some reading, and long enough to
// be steady on a bass: the reading of a 41 Hz tone (low E) moves by about 1 dB
// with where the window falls, and the ballistics hold the top of that. 512
// would skip samples between frames; 2048 would only bring that 1 dB down to
// 0.8 and measure twice as much every frame.
export const METER_WINDOW = 1024;

// The scale: the bottom of the bar is -60 dBFS, the top 0 dBFS, linear in dB in
// between (1 dB is 1/60 of the bar, 5px of 300). Linear rather than a scale
// that is stretched near the top (IEC 60268-18), because the bars carry no
// numbers: the only thing to read is one bar against another, and so the same
// difference in dB is the same distance anywhere on the bar. 60 dB because
// that's where a quiet close mic between hits still shows and room noise
// mostly doesn't.
export const METER_FLOOR_DB = -60;

// How fast a bar falls, dB a second. It rises at once: the 21 ms a reading
// covers is the integration time, about a "fast" RMS meter. Falling at a fixed
// rate, as a peak programme meter does (IEC 60268-18: 20 dB in 1.7 s, 11.8
// dB/s), keeps a snare hit on screen long enough to see how loud it was. 20
// dB/s is quicker than that standard so that a bar gets from a normal level to
// the bottom in about 2 s after a pause, not 4.
export const METER_RELEASE_DB_PER_S = 20;

// A sample this close to full scale (-0.1 dBFS) lights the clip lamp. Not 1.0
// exactly: a track recorded into its converter's limit decodes to just under.
// What the analyser hands out isn't limited to full scale, so the master,
// which is a sum, shows here when it is past what the output can play.
export const METER_CLIP_LEVEL = 10 ** (-0.1 / 20);

// A change in height smaller than this isn't written to the page, in percent:
// under one pixel of the 300px bar.
export const METER_MIN_STEP = 0.25;

// The RMS of the samples in dBFS; -Infinity for silence.
export function rmsDb(samples: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < samples.length; i++)
        sum += samples[i] * samples[i];
    return 10 * Math.log10(sum / samples.length);
}

// The largest sample, as a share of full scale (it can be over 1).
export function peak(samples: Float32Array): number {
    let max = 0;
    for (let i = 0; i < samples.length; i++) {
        const a = Math.abs(samples[i]);
        if (a > max)
            max = a;
    }
    return max;
}

// One step of a bar's ballistics: the level to show now, given the level shown
// `seconds` ago and the reading just taken. Up at once, down at the release
// rate and no further than the reading; what is shown never goes under the
// floor of the scale, so that a bar which has been silent for a while doesn't
// have further to fall than can be seen. Going by time and not by frames makes
// it the same on a 60 Hz and a 120 Hz display.
export function meterBallistics(shownDb: number, readingDb: number, seconds: number): number {
    const fallen = shownDb - METER_RELEASE_DB_PER_S * seconds;
    return Math.max(readingDb, fallen, METER_FLOOR_DB);
}

// The height of a meter bar, 0 to 100, for a level in dBFS.
export function meterHeight(db: number): number {
    const height = (db - METER_FLOOR_DB) / -METER_FLOOR_DB * 100;
    return Math.min(Math.max(height, 0), 100);
}

// Whether a bar that shows `shown` needs writing to show `height`: the change
// can be seen, or it is the last bit to the bottom or the top.
export function meterHeightChanged(shown: number, height: number): boolean {
    if (shown === height)
        return false;
    return Math.abs(height - shown) >= METER_MIN_STEP || height === 0 || height === 100;
}
