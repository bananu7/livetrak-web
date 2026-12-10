import { useCallback, PropsWithChildren, CSSProperties, WheelEvent} from 'react'

// bipolar: +/- around a center zero (gain, pan)
// unipolar: fills from the left (send levels)
// point: marks a single position on the scale (e.g. a frequency)
export type RotaryMode = 'bipolar' | 'unipolar' | 'point';

export type RotaryEncoderProps = {
    color: string,
    mode?: RotaryMode,
    value: number,
    setValue?: (v: number) => void,
    // how much one wheel notch changes the value; defaults to 0.05
    step?: number,
}

export function RotaryEncoder(props: PropsWithChildren<RotaryEncoderProps>) {
    const mode = props.mode ?? 'bipolar';

    const wheelHandler = useCallback((e: WheelEvent<HTMLDivElement>) => {
        // TODO react doesn't support active listeners?
        //e.preventDefault();
        if (!props.setValue)
            return;
        
        const delta = props.step ?? 0.05;

        const minVal = mode === 'bipolar' ? -1 : 0;

        if (e.deltaY < 0 && props.value < 1) {
            props.setValue(props.value + delta);
        } else if (e.deltaY > 0 && props.value > minVal) { // TODO make sure it never gets below minVal
            props.setValue(props.value - delta);
        }       
    }, [props.value, props.setValue, props.step, mode]);

    return (
        <div className="rotaryWrapper" onWheel={wheelHandler}>
            <div style={{position: 'relative'}}>
                <div className={"rotary " + props.color}></div>
                <RotaryHalo value={props.value} mode={mode} />
            </div>
            <span>{props.children}</span>
        </div>
    );
}

function gradientFromCenter(v: number, color: string) {
    // normalized 1 = 135deg, -1 = 225deg
    if (v > 0) {
        const perc = v * 135;
        return `conic-gradient(${color} 0%, ${color} ${perc}deg, black ${perc}deg)`;
    } else {
        const perc = 360 + v * 135;
        return `conic-gradient(black 0%, black ${perc}deg, ${color} ${perc}deg)`;
    }
}

function gradientFromLeft(v: number, color: string) {
    const perc = v * 280;
    return `conic-gradient(from 220deg at 50% 50%, ${color} 0%, ${color} ${perc}deg, black ${perc}deg)`;
}

function gradientPoint(v: number, color: string) {
    // same 280deg sweep as gradientFromLeft, but only a short arc at the position
    const width = 24;
    const center = v * 280;
    const start = Math.max(0, center - width / 2);
    const end = Math.min(280, center + width / 2);
    return `conic-gradient(from 220deg at 50% 50%, black 0deg, black ${start}deg, ${color} ${start}deg, ${color} ${end}deg, black ${end}deg)`;
}

export function RotaryHalo(props: { value: number, mode: RotaryMode }) {
    const color = '#e3a127';
    const background =
        props.mode === 'bipolar' ? gradientFromCenter(props.value, color)
        : props.mode === 'unipolar' ? gradientFromLeft(props.value, color)
        : gradientPoint(props.value, color);

    const style : CSSProperties = {
        width: '40px',
        height: '40px',
        background,
        borderRadius: '20px',
        border: '2px solid black',
        boxSizing: 'border-box',
    }
    return (
        <div style={style}>
        </div>
    )
}
