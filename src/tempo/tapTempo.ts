// Tap tempo: the editor taps a button along with the original recording, and
// the tempo is read off the taps. Pure functions over tap times in
// milliseconds (performance.now()).

// a pause longer than this starts a new count
export const TAP_RESET_MS = 2000;
// the tempo is that of the last this-many taps, so it follows a correction
export const TAP_KEEP = 9;

// The taps after one more at `now`: a new count if the last tap was long ago.
export function addTap(taps: number[], now: number): number[] {
    const last = taps[taps.length - 1];
    if (last === undefined || now - last > TAP_RESET_MS || now <= last)
        return [now];
    return [...taps, now].slice(-TAP_KEEP);
}

// BPM from the taps: the average interval between them (first to last tap,
// which evens out the jitter of single taps), to a whole number. Null before
// the second tap.
export function tapBpm(taps: number[]): number | null {
    if (taps.length < 2)
        return null;
    const span = taps[taps.length - 1] - taps[0];
    if (!(span > 0))
        return null;
    return Math.round(60000 * (taps.length - 1) / span);
}
