import { CSSProperties, KeyboardEvent, MouseEventHandler, PointerEvent, PropsWithChildren, useMemo, useRef, useState } from 'react';
import { ProjectTimeSeconds } from '../zoom/zoom_l12';
import { formatProjectTime } from '../zoom/formatProjectTime'
import { TimelineView, clamp, inView, timeFromPointer, viewFraction } from './timelineMath';
import { WaveformLane } from './WaveformLane';
import { Peaks } from '../peaks/peaks';
import { RegionLane } from './RegionLane';
import { TempoLane } from './TempoLane';
import { TempoPoint, tempoAt } from '../tempo/tempoCurve';
import type { SessionRegion } from '../../backend/src/api/types';
import type { Bounds, Edge } from '../player/playerState';
import './Timeline.css'

export type TimelineLane = {
    key: string,
    name: string,
    peaks: Peaks | null,
};

// The tempo line of the song the timeline is zoomed into.
export type TimelineTempo = {
    // one array of points per unbroken run of beats
    segments: TempoPoint[][],
    // the song's overall tempo; null if unknown
    bpm: number | null,
    // shown instead of the line: still loading, or nothing was measured
    note: string | null,
};

export type TimelineProps = {
    markers: ProjectTimeSeconds[],
    readonly projectTime: ProjectTimeSeconds,
    readonly projectLength: ProjectTimeSeconds,
    setProjectTime: (time: ProjectTimeSeconds) => void,
    // the part of the session shown across the timeline's width; the whole
    // session when left out
    view?: TimelineView,
    // per-track waveform lanes drawn above the scrubber; dragging or clicking
    // on them seeks just like the scrubber track
    lanes?: TimelineLane[],
    // song regions, drawn as a row of blocks above the waveforms
    regions?: SessionRegion[],
    selectedRegionId?: number | null,
    onSelectRegion?: (region: SessionRegion) => void,
    // a lane with the tempo line, above the waveforms
    tempo?: TimelineTempo | null,
    // edit mode: the selected song's edges get handles to drag; the rest of
    // the view is dimmed
    edit?: {
        bounds: Bounds,
        onDrag: (edge: Edge, time: ProjectTimeSeconds) => void,
        onCommit: () => void,
    } | null,
    // notes at a time, as small flags on the marker row
    notes?: { key: string, time: ProjectTimeSeconds, text: string }[],
}

const KEY_STEP_SECONDS = 5;
const KEY_STEP_LARGE_SECONDS = 60;

export function Timeline(props: TimelineProps) {
    const timelineRef = useRef<HTMLDivElement>(null);
    const { start: viewStart, end: viewEnd } = props.view ?? { start: 0, end: props.projectLength };
    // rebuilt only when the bounds change, so the memoised lanes don't redraw on every tick
    const view = useMemo(() => ({ start: viewStart, end: viewEnd }), [viewStart, viewEnd]);

    // Position shown while the user drags. Seeking only happens on release,
    // because seeking every streaming <audio> element on each pointermove
    // would cause a storm of range requests.
    const [dragTime, setDragTime] = useState<ProjectTimeSeconds | null>(null);

    const timeAt = (clientX: number) => {
        const rect = timelineRef.current!.getBoundingClientRect();
        return timeFromPointer(clientX, rect.left, rect.width, view);
    };

    const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0)
            return;
        // Markers, notes, regions and edge handles handle their own clicks; don't start a drag from them.
        if ((e.target as Element).closest('.marker, .noteFlag, .region, .edgeHandle'))
            return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragTime(timeAt(e.clientX));
    };

    const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
        if (dragTime === null)
            return;
        setDragTime(timeAt(e.clientX));
    };

    const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
        if (dragTime === null)
            return;
        const time = timeAt(e.clientX);
        setDragTime(null);
        props.setProjectTime(time);
    };

    const onPointerCancel = () => setDragTime(null);

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        const step = e.shiftKey ? KEY_STEP_LARGE_SECONDS : KEY_STEP_SECONDS;
        let target: ProjectTimeSeconds;
        switch (e.key) {
            case 'ArrowLeft': case 'ArrowDown': target = props.projectTime - step; break;
            case 'ArrowRight': case 'ArrowUp': target = props.projectTime + step; break;
            case 'PageDown': target = props.projectTime - KEY_STEP_LARGE_SECONDS; break;
            case 'PageUp': target = props.projectTime + KEY_STEP_LARGE_SECONDS; break;
            case 'Home': target = view.start; break;
            case 'End': target = view.end; break;
            default: return;
        }
        e.preventDefault();
        props.setProjectTime(clamp(target, 0, props.projectLength));
    };

    const dragging = dragTime !== null;
    const shownTime = dragTime ?? props.projectTime;

    const markers = props.markers.map((m, i) => {
        if (!inView(m, view))
            return null;
        const click = () => props.setProjectTime(m);
        return (<Marker time={m} key={i} onClick={click} view={view} />);
    });
    const notes = props.notes?.map(n => inView(n.time, view) &&
        <div key={n.key} className="noteFlag" title={`${formatProjectTime(n.time)}\n${n.text}`}
            style={{ left: `${viewFraction(n.time, view) * 100}%` }}
            onClick={() => props.setProjectTime(n.time)} />
    );
    const hasLanes = props.lanes !== undefined && props.lanes.length > 0;
    return(
        <div className="timelineWrapper">
            <div
                ref={timelineRef}
                className={dragging ? "timeline dragging" : "timeline"}
                role="slider"
                tabIndex={0}
                aria-label="Playback position"
                aria-valuemin={0}
                aria-valuemax={Math.floor(props.projectLength)}
                aria-valuenow={Math.floor(shownTime)}
                aria-valuetext={formatProjectTime(shownTime)}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerCancel}
                onLostPointerCapture={onPointerCancel}
                onKeyDown={onKeyDown}
            >
                {props.regions && props.regions.length > 0 &&
                    <RegionLane
                        regions={props.regions}
                        view={view}
                        selectedId={props.selectedRegionId ?? null}
                        onSelect={props.onSelectRegion}
                    />
                }
                {(hasLanes || props.tempo) &&
                    <div className="lanes">
                        {props.tempo &&
                            <TempoLane
                                segments={props.tempo.segments}
                                bpm={props.tempo.bpm}
                                view={view}
                                current={tempoAt(props.tempo.segments, shownTime)}
                                note={props.tempo.note}
                            />
                        }
                        {props.lanes?.map(l =>
                            <WaveformLane key={l.key} name={l.name} peaks={l.peaks} start={view.start} end={view.end} />
                        )}
                        {inView(shownTime, view) &&
                            <div className="playhead" style={{ left: `${viewFraction(shownTime, view) * 100}%` }} />}
                    </div>
                }
                {props.edit && <EditOverlay edit={props.edit} view={view} timeAt={timeAt} />}
                <div className="timelineTrack">
                    {markers}
                    {notes}
                    <Scrubber
                        projectTime={ shownTime }
                        view={ view }
                        dragging={ dragging }
                    />
                </div>
            </div>
        </div>
    );
}

type EditOverlayProps = {
    edit: NonNullable<TimelineProps['edit']>,
    view: TimelineView,
    timeAt: (clientX: number) => ProjectTimeSeconds,
};

// Dims what's outside the song and puts a handle on each of its edges.
function EditOverlay({ edit, view, timeAt }: EditOverlayProps) {
    const [dragging, setDragging] = useState<Edge | null>(null);
    // the ref, not the state, decides: pointerup and lostpointercapture both
    // arrive before a re-render, and the drag must commit once
    const draggingRef = useRef<Edge | null>(null);
    const start = clamp(viewFraction(edit.bounds.startSeconds, view), 0, 1) * 100;
    const end = clamp(viewFraction(edit.bounds.endSeconds, view), 0, 1) * 100;

    const finish = (edge: Edge) => {
        if (draggingRef.current !== edge)
            return;
        draggingRef.current = null;
        setDragging(null);
        edit.onCommit();
    };

    const handle = (edge: Edge, left: number) => (
        <div
            className={dragging === edge ? 'edgeHandle dragging' : 'edgeHandle'}
            style={{ left: `${left}%` }}
            role="separator"
            aria-label={edge === 'start' ? 'Song start' : 'Song end'}
            onPointerDown={e => {
                if (e.button !== 0)
                    return;
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                draggingRef.current = edge;
                setDragging(edge);
            }}
            onPointerMove={e => {
                if (draggingRef.current === edge)
                    edit.onDrag(edge, timeAt(e.clientX));
            }}
            onPointerUp={() => finish(edge)}
            onLostPointerCapture={() => finish(edge)}
        >
            <div className="grip" />
        </div>
    );

    return (
        <>
            <div className="editDim" style={{ left: 0, width: `${start}%` }} />
            <div className="editDim" style={{ left: `${end}%`, right: 0 }} />
            {handle('start', start)}
            {handle('end', end)}
        </>
    );
}

export type ScrubberProps = {
    readonly projectTime: ProjectTimeSeconds,
    readonly view: TimelineView,
    readonly dragging: boolean,
}

export function Scrubber(props: ScrubberProps) {
    // a playhead outside the view waits at the nearer edge
    const projectPercent = clamp(viewFraction(props.projectTime, props.view), 0, 1) * 100;
    const style: CSSProperties = {
        left: `calc(${projectPercent}% - 20px)`,
    };

    const lineStyle : CSSProperties = {
        width: `${projectPercent}%`
    };

    return (
        <>
            <div className="scrubberLine" style={lineStyle} />
            <div className="scrubber" style={style}>
                {props.dragging &&
                    <div className="scrubberTime">{formatProjectTime(props.projectTime)}</div>
                }
            </div>
        </>
    );
}

export type MarkerProps = {
    time: ProjectTimeSeconds,
    onClick: MouseEventHandler<HTMLDivElement>,
    readonly view: TimelineView,
}

export function Marker(props: MarkerProps) {
    const projectPercent = viewFraction(props.time, props.view) * 100;
    const style: CSSProperties = {
        left: `calc(${projectPercent}% - 15px)`,
    };

    return (
        <div className="marker" style={style} onClick={props.onClick}>
            <svg width={30} height={35}>
                <path d="M 5 5 H 25 V 20 L 15 30 L 5 20 Z" fill="#4ec144" stroke="#276122" strokeWidth="3"/>
            </svg>
            <MarkerTooltip name="Zoom Marker" time={props.time}>
            This marker has been imported from the PRJDATA.ZDT file and can't be edited.
            </MarkerTooltip>
        </div>
    )
}

export type MarkerTooltipProps = {
    name: string,
    time: ProjectTimeSeconds,
}

export function MarkerTooltip(props: PropsWithChildren<MarkerTooltipProps>) {
    return (
        <div className="tooltip">
            <h1>{props.name}</h1>
            <span>{formatProjectTime(props.time)}</span>
            <p>{props.children}</p>
        </div>
    );
}
