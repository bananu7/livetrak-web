import { useEffect, useRef } from 'react'

// How long after a page scroll the wheel keeps scrolling the page, even if
// the cursor is now over a knob or fader. Without this, scrolling the mixer
// grabs the first control that slides under the cursor.
export const SCROLL_THROUGH_MS = 400;

export type WheelState = {
    // when the last wheel event happened, anywhere on the page
    lastAt: number,
    // the control that consumed it, or null if it scrolled the page
    owner: object | null,
};

// Decides whether a wheel event over a control adjusts it (true) or is left
// to scroll the page (false). Only an ongoing page scroll passes through;
// moving from one control straight to another keeps the page still.
export function wheelEngages(state: WheelState, now: number): boolean {
    return state.owner !== null || now - state.lastAt >= SCROLL_THROUGH_MS;
}

const state: WheelState = { lastAt: -Infinity, owner: null };

let pageListenerInstalled = false;
function installPageListener() {
    if (pageListenerInstalled)
        return;
    pageListenerInstalled = true;
    // Bubble phase, after the control listeners: anything not consumed by a
    // control is a page scroll.
    window.addEventListener('wheel', (e) => {
        if (e.defaultPrevented)
            return;
        state.lastAt = performance.now();
        state.owner = null;
    }, { passive: true });
}

// Wheel handling for knobs and faders. React's onWheel is passive, so it
// can't stop the page from scrolling while the wheel turns a control. This
// attaches a native non-passive listener instead and calls preventDefault
// whenever the control takes the event.
export function useWheelControl<T extends HTMLElement>(onWheel: (e: WheelEvent) => void) {
    const ref = useRef<T>(null);
    const handler = useRef(onWheel);
    handler.current = onWheel;

    useEffect(() => {
        const el = ref.current;
        if (!el)
            return;
        installPageListener();

        const listener = (e: WheelEvent) => {
            const now = performance.now();
            if (!wheelEngages(state, now))
                return; // the page listener records it as a page scroll
            state.lastAt = now;
            state.owner = el;
            e.preventDefault();
            handler.current(e);
        };
        el.addEventListener('wheel', listener, { passive: false });
        return () => el.removeEventListener('wheel', listener);
    }, []);

    return ref;
}
