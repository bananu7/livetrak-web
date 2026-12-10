import { memo, useEffect, useRef, useState } from 'react';
import { Peaks, peakColumns } from '../peaks/peaks';

export type WaveformLaneProps = {
    name: string,
    // null: no peaks file (yet) for this track
    peaks: Peaks | null,
    // the session time, in seconds, at the lane's left and right edges
    start: number,
    end: number,
};

const WAVE_COLOR = '#4ec144';
const AXIS_COLOR = '#444';

// One track's waveform across the timeline's view (the whole session, or one
// song). Only redraws when its size, peaks or the view change, not on
// playback position.
export const WaveformLane = memo(function WaveformLane(props: WaveformLaneProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const observer = new ResizeObserver(entries => {
            const box = entries[0].contentRect;
            setSize({ width: Math.round(box.width), height: Math.round(box.height) });
        });
        observer.observe(canvas);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx || size.width === 0)
            return;
        const dpr = window.devicePixelRatio || 1;
        const w = Math.round(size.width * dpr);
        const h = Math.round(size.height * dpr);
        canvas.width = w;
        canvas.height = h;
        ctx.clearRect(0, 0, w, h);

        const mid = h / 2;
        ctx.fillStyle = AXIS_COLOR;
        ctx.fillRect(0, Math.floor(mid), w, Math.max(1, Math.round(dpr)));

        if (!props.peaks)
            return;
        ctx.fillStyle = WAVE_COLOR;
        const columns = peakColumns(props.peaks, props.start, props.end, w);
        const scale = (h / 2 - 1) / 128;
        for (let x = 0; x < columns.length; x++) {
            const c = columns[x];
            if (!c)
                continue;
            const top = mid - c.max * scale;
            const bottom = mid - c.min * scale;
            ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
        }
    }, [size, props.peaks, props.start, props.end]);

    return (
        <div className="waveformLane">
            <canvas ref={canvasRef} />
            <span className="laneName">{props.name}</span>
            {!props.peaks && <span className="laneNote">no waveform yet</span>}
        </div>
    );
});
