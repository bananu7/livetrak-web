import { memo } from 'react';
import { TempoPoint, tempoRange } from '../tempo/tempoCurve';
import { TimelineView, viewFraction } from './timelineMath';

export type TempoLaneProps = {
    // the tempo curve, one array of points per unbroken run of beats
    segments: TempoPoint[][],
    // the song's overall tempo, drawn as a reference line; null if unknown
    bpm: number | null,
    view: TimelineView,
    // tempo under the playhead, shown next to the lane's name
    current: number | null,
    // shown instead of the line: still loading, or nothing was measured
    note: string | null,
};

// the SVG's own coordinates; it is stretched to the lane's size
const W = 1000, H = 100;

// How the tempo moves through the song, as a line above the track lanes:
// higher is faster. The scale fits the song, with its ends labelled.
export const TempoLane = memo(function TempoLane(props: TempoLaneProps) {
    const range = tempoRange(props.segments);
    const y = (bpm: number) => range ? (range.max - bpm) / (range.max - range.min) * H : H / 2;
    const reference = range && props.bpm !== null && props.bpm > range.min && props.bpm < range.max ? props.bpm : null;

    return (
        <div className="tempoLane">
            {range &&
                <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
                    {reference !== null &&
                        <line className="tempoReference" x1={0} x2={W} y1={y(reference)} y2={y(reference)} />}
                    {props.segments.map(segment =>
                        <polyline
                            key={segment[0].time}
                            className="tempoLine"
                            points={segment.map(p => `${(viewFraction(p.time, props.view) * W).toFixed(1)},${y(p.bpm).toFixed(1)}`).join(' ')}
                        />
                    )}
                </svg>
            }
            <span className="laneName">
                Tempo{props.current !== null && <span className="tempoCurrent"> {Math.round(props.current)} BPM</span>}
            </span>
            {range && <>
                <span className="tempoScale top">{Math.round(range.max)}</span>
                <span className="tempoScale bottom">{Math.round(range.min)}</span>
            </>}
            {props.note && <span className="laneNote">{props.note}</span>}
        </div>
    );
});
