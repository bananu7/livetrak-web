import { memo } from 'react';
import type { SessionRegion } from '../../backend/src/api/types';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { formatBpm, isUnreviewed, regionLabel } from '../regions/regions';
import { takeTypeLabel } from '../songs/songs';
import { TimelineView, clamp, viewFraction } from './timelineMath';

export type RegionLaneProps = {
    regions: SessionRegion[],
    // the part of the session the lane's full width spans
    view: TimelineView,
    selectedId: number | null,
    onSelect?: (region: SessionRegion) => void,
};

// The session's song regions as blocks across the timeline, cut off at the
// edges of the view. Worker guesses nobody has reviewed are drawn dashed.
export const RegionLane = memo(function RegionLane(props: RegionLaneProps) {
    return (
        <div className="regionLane">
            {props.regions.map(r => {
                if (r.endSeconds < props.view.start || r.startSeconds > props.view.end)
                    return null;
                const left = clamp(viewFraction(r.startSeconds, props.view), 0, 1);
                const right = clamp(viewFraction(r.endSeconds, props.view), left, 1);
                const label = regionLabel(r);
                const bpm = formatBpm(r.bpm);
                const classes = ['region'];
                if (isUnreviewed(r)) classes.push('unreviewed');
                if (r.songTitle === null) classes.push('unlabelled');
                if (r.id === props.selectedId) classes.push('selected');
                const title = [
                    label,
                    `${formatProjectTime(r.startSeconds)} – ${formatProjectTime(r.endSeconds)}`,
                    bpm,
                    takeTypeLabel(r.takeType),
                    isUnreviewed(r) ? 'detected automatically, not reviewed' : null,
                ].filter(Boolean).join('\n');
                return (
                    <div
                        key={r.id}
                        className={classes.join(' ')}
                        style={{
                            left: `${left * 100}%`,
                            width: `${(right - left) * 100}%`,
                        }}
                        title={title}
                        onClick={() => props.onSelect?.(r)}
                    >
                        <span className="regionName">{label}</span>
                        {bpm && <span className="regionBpm">{bpm}</span>}
                    </div>
                );
            })}
        </div>
    );
});
