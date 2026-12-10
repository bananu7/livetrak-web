// Data shaping for the stats on a song page (its charts and tiles) and for the
// overview above the song list. No React and no DOM here.

import type { Song, SongTake, TempoReference } from '../../backend/src/api/types';

// --- what a chart plots ----------------------------------------------------------

export type Metric = 'tempo' | 'variation' | 'drift';

// The number a chart of this metric draws for a take; null if the take has none.
export function metricValue(take: SongTake, metric: Metric): number | null {
    return metric === 'tempo' ? take.tempoPercent
        : metric === 'variation' ? take.tightness?.beatVariation ?? null
        : take.tightness?.drift ?? null;
}

export type ChartPoint = {
    take: SongTake,
    // the session's recorded date, ms
    time: number,
    value: number,
    // a partial take or a false start (drawn hollow)
    short: boolean,
};

// The takes a chart draws, oldest first: full takes, plus the short ones when
// the page's filter asks for them. Takes without a value are left out; so are
// takes in sessions without a date, which have no place on a time axis
// (`undated` says how many of those had a value).
export function chartPoints(takes: SongTake[], metric: Metric, includeShort: boolean): { points: ChartPoint[], undated: number } {
    const points: ChartPoint[] = [];
    let undated = 0;
    for (const take of takes) {
        if (!includeShort && take.takeType !== 'full')
            continue;
        const value = metricValue(take, metric);
        if (value === null || !Number.isFinite(value))
            continue;
        const time = take.recordedAt === null ? NaN : new Date(take.recordedAt).getTime();
        if (Number.isNaN(time)) {
            undated++;
            continue;
        }
        points.push({ take, time, value, short: take.takeType !== 'full' });
    }
    points.sort((a, b) => a.time - b.time || a.take.startSeconds - b.take.startSeconds || a.take.regionId - b.take.regionId);
    return { points, undated };
}

export function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export type SessionMedian = { sessionId: number, time: number, value: number, takes: number };

// One point per session: the median of its takes' values. This is the line
// that shows progress from session to session; `points` oldest first.
export function sessionMedians(points: ChartPoint[]): SessionMedian[] {
    const bySession = new Map<number, ChartPoint[]>();
    for (const p of points) {
        const list = bySession.get(p.take.sessionId);
        if (list) list.push(p); else bySession.set(p.take.sessionId, [p]);
    }
    return [...bySession.entries()]
        .map(([sessionId, list]) => ({ sessionId, time: list[0].time, value: median(list.map(p => p.value)), takes: list.length }))
        .sort((a, b) => a.time - b.time || a.sessionId - b.sessionId);
}

// --- axes -----------------------------------------------------------------------

// Round tick values covering min..max: about `count` of them, at a step of 1,
// 2, 2.5 or 5 times a power of ten. The first is at or below min and the last
// at or above max, so they are the axis' ends too.
export function niceTicks(min: number, max: number, count: number = 4): number[] {
    if (!(max > min))
        return [min];
    const rough = (max - min) / count;
    const power = Math.pow(10, Math.floor(Math.log10(rough)));
    const step = [1, 2, 2.5, 5, 10].map(m => m * power).find(s => s >= rough - 1e-12)!;
    const first = Math.floor(min / step + 1e-9), last = Math.ceil(max / step - 1e-9);
    const ticks: number[] = [];
    for (let i = first; i <= last; i++)
        ticks.push(Math.round(i * step * 1e6) / 1e6);
    return ticks;
}

// The values a chart's vertical axis must cover: the data, the value that
// must always be in view (100% for tempo, 0 for drift and variation), and at
// least `minSpan` in all, so that a handful of near-equal takes isn't blown up
// into a zigzag.
export function valueDomain(values: number[], include: number, minSpan: number): [number, number] {
    let min = Math.min(include, ...values), max = Math.max(include, ...values);
    if (max - min < minSpan) {
        const grow = (minSpan - (max - min)) / 2;
        // a magnitude (nothing below the included value) grows upward only
        if (min === include) max += grow * 2;
        else if (max === include) min -= grow * 2;
        else { min -= grow; max += grow; }
    }
    return [min, max];
}

const DAY = 86400e3;

// The span of a time axis: the dates with a little air on both sides, so the
// first and last dots don't sit on the frame. A single date gets a day each way.
export function timeDomain(times: number[]): [number, number] | null {
    if (times.length === 0)
        return null;
    const min = Math.min(...times), max = Math.max(...times);
    const pad = max > min ? (max - min) * 0.04 : DAY;
    return [min - pad, max + pad];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type TimeTick = { time: number, label: string };

// Date ticks for min..max (ms), at most `maxTicks`: days ("6 Dec"), months
// ("Dec 2026") or years, whichever is the finest that fits. In the browser's
// time zone, like the dates in the takes table.
export function timeTicks(min: number, max: number, maxTicks: number = 6): TimeTick[] {
    const first = new Date(min);
    const fits = (ticks: TimeTick[]) => ticks.length <= maxTicks;

    for (const step of [1, 2, 7, 14]) {
        if ((max - min) / DAY / step > maxTicks + 1)
            continue;
        const ticks: TimeTick[] = [];
        const d = new Date(first.getFullYear(), first.getMonth(), first.getDate());
        if (d.getTime() < min)
            d.setDate(d.getDate() + 1);
        for (; d.getTime() <= max; d.setDate(d.getDate() + step))
            ticks.push({ time: d.getTime(), label: `${d.getDate()} ${MONTHS[d.getMonth()]}` });
        if (ticks.length > 0 && fits(ticks))
            return ticks;
    }
    for (const step of [1, 2, 3, 6]) {
        const ticks: TimeTick[] = [];
        const d = new Date(first.getFullYear(), first.getMonth(), 1);
        while (d.getTime() < min || d.getMonth() % step !== 0)
            d.setMonth(d.getMonth() + 1);
        for (; d.getTime() <= max; d.setMonth(d.getMonth() + step))
            ticks.push({ time: d.getTime(), label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}` });
        if (ticks.length > 0 && fits(ticks))
            return ticks;
    }
    for (const step of [1, 2, 5, 10, 20, 50]) {
        const ticks: TimeTick[] = [];
        for (let y = Math.ceil(first.getFullYear() / step) * step; ; y += step) {
            const time = new Date(y, 0, 1).getTime();
            if (time > max)
                break;
            if (time >= min)
                ticks.push({ time, label: String(y) });
        }
        if (ticks.length > 0 && fits(ticks))
            return ticks;
    }
    return [];
}

// A linear scale from a domain to pixels.
export function scale(domain: [number, number], range: [number, number]): (value: number) => number {
    const span = domain[1] - domain[0];
    return value => span === 0 ? (range[0] + range[1]) / 2 : range[0] + (value - domain[0]) / span * (range[1] - range[0]);
}

// --- words ----------------------------------------------------------------------

const trim = (x: number, digits: number) => String(Math.round(x * 10 ** digits) / 10 ** digits);

// "104.2%"
export function formatPercent(value: number | null, digits: number = 1): string | null {
    return value === null || !Number.isFinite(value) ? null : `${trim(value, digits)}%`;
}

// "+3.1%", "−2%", "0%": a change, with its sign
export function formatSigned(value: number | null, digits: number = 1): string | null {
    if (value === null || !Number.isFinite(value))
        return null;
    const rounded = Math.round(value * 10 ** digits) / 10 ** digits;
    return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${trim(Math.abs(rounded), digits)}%`;
}

// "120 BPM", "117.5 BPM": a tempo with the decimals it has
export function formatTempo(bpm: number): string {
    return `${trim(bpm, 1)} BPM`;
}

// What the takes' tempo is compared to, for the sentence on the page
export function referenceLabel(reference: TempoReference | null): string | null {
    if (reference === null)
        return null;
    return reference.source === 'original'
        ? `the original recording (${formatTempo(reference.bpm)})`
        : `the median of this song's ${reference.takes === 1 ? 'one confirmed full take' : `${reference.takes} confirmed full takes`} (${formatTempo(reference.bpm)})`;
}

// "5 days ago", "9 weeks ago", "7 months ago", "3 years ago"
export function agoLabel(then: number, now: number): string {
    const days = Math.max(0, Math.floor((now - then) / DAY));
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 14) return `${days} days ago`;
    if (days < 63) return `${Math.floor(days / 7)} weeks ago`;
    if (days < 730) return `${Math.floor(days / 30.44)} months ago`;
    return `${Math.floor(days / 365.25)} years ago`;
}

// The original BPM typed into the editor: a number 20..400 (2 decimals kept),
// null for an empty field, undefined if it is neither.
export function parseOriginalBpm(text: string): number | null | undefined {
    const t = text.trim().replace(',', '.');
    if (t === '')
        return null;
    if (!/^\d+(\.\d+)?$/.test(t))
        return undefined;
    const bpm = Math.round(Number(t) * 100) / 100;
    return bpm >= 20 && bpm <= 400 ? bpm : undefined;
}

// --- the overview above the song list ---------------------------------------------

// a song last played longer ago than this has "not been played for a while"
export const NOT_PLAYED_DAYS = 60;

export type SongsOverview = {
    // by full takes, most first; songs never played in full are left out
    mostPlayed: Song[],
    // newest in the list first
    recentlyAdded: Song[],
    // played before, but not in the last NOT_PLAYED_DAYS; longest ago first
    notPlayedLately: Song[],
};

export function songsOverview(songs: Song[], now: number, limit: number = 5): SongsOverview {
    const byTitle = (a: Song, b: Song) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.id - b.id;
    const time = (iso: string | null) => iso === null ? NaN : new Date(iso).getTime();
    return {
        mostPlayed: songs.filter(s => s.fullTakes > 0)
            .sort((a, b) => b.fullTakes - a.fullTakes || b.sessionCount - a.sessionCount || byTitle(a, b))
            .slice(0, limit),
        recentlyAdded: [...songs]
            .sort((a, b) => time(b.createdAt) - time(a.createdAt) || b.id - a.id)
            .slice(0, limit),
        notPlayedLately: songs.filter(s => now - time(s.lastPlayedAt) > NOT_PLAYED_DAYS * DAY)
            .sort((a, b) => time(a.lastPlayedAt) - time(b.lastPlayedAt) || byTitle(a, b))
            .slice(0, limit),
    };
}
