import { ProjectTimeSeconds } from '../zoom/zoom_l12';

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

// The part of the session the timeline's width spans: all of it, or one song.
export type TimelineView = {
    start: ProjectTimeSeconds,
    end: ProjectTimeSeconds,
};

// Room left on each side of a song the timeline is zoomed into.
export const SONG_VIEW_PADDING_SECONDS = 5;

// The view for zooming into a song: its bounds plus some padding, kept inside
// the session.
export function songView(
    song: { startSeconds: number, endSeconds: number },
    projectLength: ProjectTimeSeconds,
    padding: number = SONG_VIEW_PADDING_SECONDS,
): TimelineView {
    const start = clamp(song.startSeconds - padding, 0, projectLength);
    const end = clamp(song.endSeconds + padding, 0, projectLength);
    if (end > start)
        return { start, end };
    // a song past the known session length (or an empty one) still needs a view
    return { start: song.startSeconds - padding, end: Math.max(song.endSeconds, song.startSeconds) + padding };
}

// Where `time` falls across the view, 0 at its left edge and 1 at its right;
// outside that range for times out of view.
export function viewFraction(time: ProjectTimeSeconds, view: TimelineView): number {
    const span = view.end - view.start;
    return span > 0 ? (time - view.start) / span : 0;
}

export function inView(time: ProjectTimeSeconds, view: TimelineView): boolean {
    return time >= view.start && time <= view.end;
}

// Maps a pointer x coordinate on the timeline track to a project time,
// clamped to the view.
export function timeFromPointer(
    clientX: number,
    trackLeft: number,
    trackWidth: number,
    view: TimelineView,
): ProjectTimeSeconds {
    if (trackWidth <= 0)
        return view.start;
    const fraction = clamp((clientX - trackLeft) / trackWidth, 0, 1);
    return view.start + fraction * (view.end - view.start);
}
