import { ProjectTimeSeconds } from '../zoom/zoom_l12';

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

// Maps a pointer x coordinate on the timeline track to a project time,
// clamped to the [0, projectLength] range.
export function timeFromPointer(
    clientX: number,
    trackLeft: number,
    trackWidth: number,
    projectLength: ProjectTimeSeconds,
): ProjectTimeSeconds {
    if (trackWidth <= 0)
        return 0;
    const fraction = clamp((clientX - trackLeft) / trackWidth, 0, 1);
    return fraction * projectLength;
}
