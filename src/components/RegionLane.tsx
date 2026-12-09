import { memo } from 'react';
import type { SessionRegion } from '../../backend/src/api/types';
import { formatProjectTime } from '../zoom/formatProjectTime';
import { formatBpm, isUnreviewed, regionLabel } from '../regions/regions';

export type RegionLaneProps = {
    regions: SessionRegion[],
    // seconds spanned by the lane's full width (the session length)
    duration: number,
    selectedId: number | null,
    onSelect?: (region: SessionRegion) => void,
};

// The session's song regions as blocks across the timeline. Worker guesses
// nobody has reviewed are drawn dashed.
export const RegionLane = memo(function RegionLane(props: RegionLaneProps) {
    return (
        <div className="regionLane">
            {props.regions.map(r => {
                const start = Math.max(0, Math.min(r.startSeconds, props.duration));
                const end = Math.max(start, Math.min(r.endSeconds, props.duration));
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
                    isUnreviewed(r) ? 'detected automatically, not reviewed' : null,
                ].filter(Boolean).join('\n');
                return (
                    <div
                        key={r.id}
                        className={classes.join(' ')}
                        style={{
                            left: `${start / props.duration * 100}%`,
                            width: `${(end - start) / props.duration * 100}%`,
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
