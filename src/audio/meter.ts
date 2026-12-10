// The level meters' arithmetic: from an AnalyserNode's getByteFrequencyData()
// to the height of a bar, in percent.

// An analyser's byte bins cover its default window, minDecibels -100 to
// maxDecibels -30, so one byte step is 70/255 dB.
const BYTES_PER_DB = 255 / (-30 - -100);

// How far below its own level one side of a stereo meter is shown.
//
// A one-bar meter of a stereo signal measures the mono downmix (L + R) / 2,
// which is how the analyser mixes down what it's given. For a wide pair, such
// as two overhead mics, whose sides have little in common, the downmix has a
// quarter of the sides' power added together: half of the power of the average
// side, 3.01 dB under it. Showing each side that much lower puts the two bars
// around where the one bar would be, and each still follows its own side only.
// Two identical sides (the downmix is then either of them) each read this much
// under the one bar.
export const STEREO_SIDE_OFFSET_DB = 10 * Math.log10(2);

// The height of a meter bar, 0 to 100: the RMS of the bins, each first lowered
// by offsetDb (and not below the window's floor, as a quieter signal would
// be). Bins already at the top of the window (255) are lowered as well, though
// the signal there may have been louder than the byte could say.
export function meterHeight(bins: Uint8Array, offsetDb = 0): number {
    const offset = offsetDb * BYTES_PER_DB;
    let sum = 0;
    for (let i = 0; i < bins.length; i++) {
        const level = bins[i] - offset;
        if (level > 0)
            sum += level * level;
    }
    return Math.min(Math.sqrt(sum / bins.length), 100);
}
