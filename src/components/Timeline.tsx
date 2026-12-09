import { CSSProperties, KeyboardEvent, MouseEventHandler, PointerEvent, PropsWithChildren, useRef, useState } from 'react';
import { ProjectTimeSeconds } from '../zoom/zoom_l12';
import { formatProjectTime } from '../zoom/formatProjectTime'
import { clamp, timeFromPointer } from './timelineMath';
import { WaveformLane } from './WaveformLane';
import { Peaks } from '../peaks/peaks';
import { RegionLane } from './RegionLane';
import type { SessionRegion } from '../../backend/src/api/types';
import './Timeline.css'

export type TimelineLane = {
    key: string,
    name: string,
    peaks: Peaks | null,
};

export type TimelineProps = {
    markers: ProjectTimeSeconds[],
    readonly projectTime: ProjectTimeSeconds,
    readonly projectLength: ProjectTimeSeconds,
    setProjectTime: (time: ProjectTimeSeconds) => void,
    // per-track waveform lanes drawn above the scrubber; dragging or clicking
    // on them seeks just like the scrubber track
    lanes?: TimelineLane[],
    // song regions, drawn as a row of blocks above the waveforms
    regions?: SessionRegion[],
    selectedRegionId?: number | null,
    onSelectRegion?: (region: SessionRegion) => void,
}

const KEY_STEP_SECONDS = 5;
const KEY_STEP_LARGE_SECONDS = 60;

export function Timeline(props: TimelineProps) {
    const timelineRef = useRef<HTMLDivElement>(null);
    // Position shown while the user drags. Seeking only happens on release,
    // because seeking every streaming <audio> element on each pointermove
    // would cause a storm of range requests.
    const [dragTime, setDragTime] = useState<ProjectTimeSeconds | null>(null);

    const timeAt = (clientX: number) => {
        const rect = timelineRef.current!.getBoundingClientRect();
        return timeFromPointer(clientX, rect.left, rect.width, props.projectLength);
    };

    const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0)
            return;
        // Markers and regions handle their own clicks; don't start a drag from them.
        if ((e.target as Element).closest('.marker, .region'))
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
            case 'Home': target = 0; break;
            case 'End': target = props.projectLength; break;
            default: return;
        }
        e.preventDefault();
        props.setProjectTime(clamp(target, 0, props.projectLength));
    };

    const dragging = dragTime !== null;
    const shownTime = dragTime ?? props.projectTime;

    let i = 0;
    const markers = props.markers.map(m => {
        const click = () => props.setProjectTime(m);
        return (<Marker time={m} key={i++} onClick={click} projectLength={ props.projectLength } />);
    });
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
                        duration={props.projectLength}
                        selectedId={props.selectedRegionId ?? null}
                        onSelect={props.onSelectRegion}
                    />
                }
                {props.lanes && props.lanes.length > 0 &&
                    <div className="lanes">
                        {props.lanes.map(l =>
                            <WaveformLane key={l.key} name={l.name} peaks={l.peaks} duration={props.projectLength} />
                        )}
                        <div className="playhead" style={{ left: `${shownTime / props.projectLength * 100}%` }} />
                    </div>
                }
                <div className="timelineTrack">
                    {markers}
                    <Scrubber
                        projectTime={ shownTime }
                        projectLength={ props.projectLength }
                        dragging={ dragging }
                    />
                </div>
            </div>
        </div>
    );
}

export type ScrubberProps = {
    readonly projectTime: ProjectTimeSeconds,
    readonly projectLength: ProjectTimeSeconds,
    readonly dragging: boolean,
}

export function Scrubber(props: ScrubberProps) {
    const projectPercent = props.projectTime / props.projectLength * 100;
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
    readonly projectLength: ProjectTimeSeconds,
}

export function Marker(props: MarkerProps) {
    const projectPercent = props.time / props.projectLength * 100;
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
