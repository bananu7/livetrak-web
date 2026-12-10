import { ReactNode, useEffect, useRef, useState } from 'react'
import type { SongSession, SongTake } from '../../backend/src/api/types'
import { formatClock, formatDay, sessionHref, sessionName, shortTakesLabel, takeCountLabel, takeTypeLabel } from '../songs/songs'
import {
    type ChartPoint, type Metric, chartPoints, niceTicks, scale, sessionMedians, timeTicks, valueDomain,
} from '../songs/stats'

// The charts on a song page, drawn as plain SVG. They share one look:
// - a dot per take over the sessions' dates, and a line through each
//   session's median, which is where progress shows;
// - one vertical axis per chart (tempo, beat variation and drift are three
//   charts, not three scales on one), and the same time axis in all of them,
//   so a session is at the same place in each;
// - values on hover and on keyboard focus (every dot is a link to its take),
//   and all of them again in the takes table below, so nothing is only in a
//   tooltip.
// A chart is drawn at the width it has on the page (one SVG unit = one
// pixel), so text and dots keep their size whatever the window's.

const LEFT = 56, RIGHT = 16;
// before the page has been measured (and in tests, where it never is)
const DEFAULT_WIDTH = 640;

// The width of the element the returned ref is put on, kept up to date.
function useWidth(): [(el: HTMLDivElement | null) => void, number] {
    const [width, setWidth] = useState(DEFAULT_WIDTH);
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    const observer = useRef<ResizeObserver | null>(null);
    useEffect(() => {
        if (!el)
            return;
        const measure = () => setWidth(Math.max(320, Math.round(el.clientWidth)));
        measure();
        if (typeof ResizeObserver === 'undefined')
            return;
        observer.current = new ResizeObserver(measure);
        observer.current.observe(el);
        return () => observer.current?.disconnect();
    }, [el]);
    return [setEl, width];
}

type Tip = { x: number, y: number, lines: ReactNode[] };

// The tooltip of the mark under the pointer or with the focus: HTML over the SVG.
function Tooltip({ tip, width }: { tip: Tip | null, width: number }) {
    if (!tip)
        return null;
    const side = tip.x < 150 ? 'left' : tip.x > width - 150 ? 'right' : 'middle';
    return (
        <div className={`chartTip ${side}`} role="status" style={{ left: tip.x, top: tip.y }}>
            {tip.lines.map((line, i) => <div key={i} className={i === 0 ? 'tipValue' : undefined}>{line}</div>)}
        </div>
    );
}

function TimeAxis({ domain, y, width }: { domain: [number, number], y: number, width: number }) {
    const x = scale(domain, [LEFT, width - RIGHT]);
    return (
        <g className="axis">
            <line className="axisLine" x1={LEFT} x2={width - RIGHT} y1={y} y2={y} />
            {timeTicks(domain[0], domain[1], Math.max(2, Math.floor((width - LEFT - RIGHT) / 110))).map(tick =>
                <g key={tick.time}>
                    <line className="axisLine" x1={x(tick.time)} x2={x(tick.time)} y1={y} y2={y + 4} />
                    <text x={x(tick.time)} y={y + 17} textAnchor="middle">{tick.label}</text>
                </g>
            )}
        </g>
    );
}

const Key = ({ hollow }: { hollow?: boolean }) =>
    <svg width="12" height="12" aria-hidden="true"><circle className={hollow ? 'dot hollow' : 'dot'} cx="6" cy="6" r={hollow ? 3.5 : 4.5} /></svg>;

// --- one dot per session ------------------------------------------------------------

export type SessionTimelineProps = {
    // the sessions the song has any take in (SongStats.sessions)
    sessions: SongSession[],
    // the dates every chart on the page spans (timeDomain); null if no session has a date
    domain: [number, number] | null,
};

function sessionCounts(s: SongSession): string {
    return [s.fullTakes > 0 ? `${s.fullTakes} full` : null, shortTakesLabel(s)].filter(Boolean).join(', ');
}

// When the song was played: a dot per session it has any take in. A session
// with only partial takes or false starts is a hollow dot.
export function SessionTimeline({ sessions, domain }: SessionTimelineProps) {
    const [active, setActive] = useState<number | null>(null);
    const [frame, width] = useWidth();
    const dated = sessions.filter(s => s.recordedAt !== null);
    const undated = sessions.length - dated.length;
    if (!domain || dated.length === 0)
        return undated > 0 ? <p className="chartNote">None of its sessions has a date, so there is no timeline.</p> : null;
    const H = 58, lane = 16;
    const x = scale(domain, [LEFT, width - RIGHT]);
    const at = (s: SongSession) => x(new Date(s.recordedAt as string).getTime());
    const hovered = dated.find(s => s.sessionId === active);
    const anyShortOnly = dated.some(s => s.fullTakes === 0);

    return (
        <figure className="songChart">
            <figcaption>
                <strong>Sessions it was played in</strong>
                <span className="chartHint">A dot per session with any take of the song.</span>
            </figcaption>
            {anyShortOnly &&
                <div className="chartLegend">
                    <span><Key /> a session with a full take</span>
                    <span><Key hollow /> only partial takes or false starts</span>
                </div>}
            <div className="chartFrame" ref={frame}>
                <svg width="100%" height={H} role="group"
                    aria-label={`${dated.length === 1 ? 'One session' : `${dated.length} sessions`} with this song, from ${formatDay(dated[0].recordedAt)} to ${formatDay(dated[dated.length - 1].recordedAt)}. Each dot is a link to the session.`}>
                    <TimeAxis domain={domain} y={H - 24} width={width} />
                    {dated.map(s =>
                        <a key={s.sessionId} href={sessionHref(s.sessionId)}
                            aria-label={`${formatDay(s.recordedAt)}, ${sessionName(s)}: ${sessionCounts(s)}`}
                            onPointerEnter={() => setActive(s.sessionId)} onPointerLeave={() => setActive(null)}
                            onFocus={() => setActive(s.sessionId)} onBlur={() => setActive(null)}>
                            <circle className="hit" cx={at(s)} cy={lane} r={12} />
                            <circle className={`dot${s.fullTakes === 0 ? ' hollow' : ''}${active === s.sessionId ? ' active' : ''}`}
                                cx={at(s)} cy={lane} r={s.fullTakes === 0 ? 4 : 5} />
                        </a>
                    )}
                </svg>
                <Tooltip width={width} tip={hovered ? {
                    x: at(hovered), y: lane,
                    lines: [formatDay(hovered.recordedAt), sessionName(hovered), sessionCounts(hovered)],
                } : null} />
            </div>
            {undated > 0 &&
                <p className="chartNote">{undated === 1 ? 'One more session has' : `${undated} more sessions have`} no date and can't be placed.</p>}
        </figure>
    );
}

// --- a value per take over time ----------------------------------------------------

export type TakeChartProps = {
    metric: Metric,
    // what the chart shows, with its unit: "Tempo per take, % of the original recording"
    title: string,
    // one line under the title on how to read it
    hint: string,
    takes: SongTake[],
    // partial takes and false starts too (the page's filter)
    includeShort: boolean,
    // the dates every chart on the page spans (timeDomain); null if no session has a date
    domain: [number, number] | null,
    // the value that is always in view and drawn as a stronger line: 100 (%) or 0
    baseline: number,
    // the least the vertical axis spans
    minSpan: number,
    format: (value: number) => string,
    // what else to say about a take in its tooltip
    detail: (take: SongTake) => string | null,
    // shown instead of the chart when no take has a value
    empty: string,
};

const H = 210, TOP = 12, BOTTOM = 28;

export function TakeChart(props: TakeChartProps) {
    const [active, setActive] = useState<number | null>(null);
    const [frame, width] = useWidth();
    const { points, undated } = chartPoints(props.takes, props.metric, props.includeShort);
    const domain = props.domain;

    const caption = (
        <figcaption>
            <strong>{props.title}</strong>
            <span className="chartHint">{props.hint}</span>
        </figcaption>
    );
    if (!domain || points.length === 0)
        return <figure className="songChart">{caption}<p className="chartNote">{undated > 0 ? 'Its takes are all in sessions without a date.' : props.empty}</p></figure>;

    const ticks = niceTicks(...valueDomain(points.map(p => p.value), props.baseline, props.minSpan));
    const x = scale(domain, [LEFT, width - RIGHT]);
    const y = scale([ticks[0], ticks[ticks.length - 1]], [H - BOTTOM, TOP]);
    const medians = sessionMedians(points);
    const hovered: ChartPoint | undefined = points.find(p => p.take.regionId === active);
    const values = points.map(p => p.value);
    const last = medians[medians.length - 1];
    const anyShort = points.some(p => p.short);
    const sessions = medians.length;

    return (
        <figure className="songChart">
            {caption}
            <div className="chartLegend">
                <span><Key /> a take</span>
                {anyShort && <span><Key hollow /> a partial take or false start</span>}
                {sessions > 1 &&
                    <span><svg width="18" height="12" aria-hidden="true"><line className="medianLine" x1="1" x2="17" y1="6" y2="6" /></svg> the session's median</span>}
            </div>
            <div className="chartFrame" ref={frame}>
                <svg width="100%" height={H} role="group"
                    aria-label={`${props.title}: ${takeCountLabel(points.length)} in ${sessions === 1 ? 'one session' : `${sessions} sessions`}, `
                        + `from ${props.format(Math.min(...values))} to ${props.format(Math.max(...values))}; `
                        + `the latest session's median is ${props.format(last.value)}. Each dot is a link to the take; the takes table below has every value.`}>
                    {ticks.map(tick =>
                        <g key={tick} className="axis">
                            <line className={tick === props.baseline ? 'baseline' : 'grid'} x1={LEFT} x2={width - RIGHT} y1={y(tick)} y2={y(tick)} />
                            <text x={LEFT - 8} y={y(tick) + 4} textAnchor="end">{props.format(tick)}</text>
                        </g>
                    )}
                    {!ticks.includes(props.baseline) &&
                        <line className="baseline" x1={LEFT} x2={width - RIGHT} y1={y(props.baseline)} y2={y(props.baseline)} />}
                    <TimeAxis domain={domain} y={H - BOTTOM} width={width} />
                    {sessions > 1 &&
                        <polyline className="medianLine" points={medians.map(m => `${x(m.time).toFixed(1)},${y(m.value).toFixed(1)}`).join(' ')} />}
                    {points.map(p =>
                        <a key={p.take.regionId} href={sessionHref(p.take.sessionId, p.take.startSeconds)}
                            aria-label={`${formatDay(p.take.recordedAt)}, ${sessionName(p.take)}, take at ${formatClock(p.take.startSeconds)}: ${props.format(p.value)}`}
                            onPointerEnter={() => setActive(p.take.regionId)} onPointerLeave={() => setActive(null)}
                            onFocus={() => setActive(p.take.regionId)} onBlur={() => setActive(null)}>
                            <circle className="hit" cx={x(p.time)} cy={y(p.value)} r={12} />
                            <circle className={`dot${p.short ? ' hollow' : ''}${active === p.take.regionId ? ' active' : ''}`}
                                cx={x(p.time)} cy={y(p.value)} r={p.short ? 3.5 : 4.5} />
                        </a>
                    )}
                </svg>
                <Tooltip width={width} tip={hovered ? {
                    x: x(hovered.time), y: y(hovered.value),
                    lines: [
                        props.format(hovered.value),
                        props.detail(hovered.take),
                        `${formatDay(hovered.take.recordedAt)} · ${sessionName(hovered.take)}`,
                        [`take at ${formatClock(hovered.take.startSeconds)}`, takeTypeLabel(hovered.take.takeType)].filter(Boolean).join(' · '),
                    ].filter(Boolean),
                } : null} />
            </div>
            {undated > 0 &&
                <p className="chartNote">{undated === 1 ? 'One take is' : `${undated} takes are`} in a session without a date and not drawn.</p>}
        </figure>
    );
}
