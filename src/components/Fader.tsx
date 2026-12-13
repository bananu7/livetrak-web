import { useCallback, ChangeEvent } from 'react'
import { useWheelControl } from './useWheelControl'
import './Fader.css'

export type FaderProps = {
    value: number,
    setValue: (v: number) => void,
    color?: "none" | "red" | "blue";
}

const steps = 100;

export function Fader(props: FaderProps) {
    const onChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
        const vol = Number(e.target.value);
        props.setValue(vol);
    }, [props.setValue]);

    const wheelRef = useWheelControl<HTMLDivElement>((e) => {
        const delta = e.deltaY / steps * 2;

        if ((e.deltaY < 0 && props.value < steps) ||
            (e.deltaY > 0 && props.value > 0))
        {
            let newVal = props.value - delta;
            newVal = newVal < 0 ? 0 : newVal;
            newVal = newVal > steps ? steps : newVal;
            props.setValue(newVal);
        }
    });

    const className = "fader" + (props.color ? (" " + props.color) : "");

    return (
        <div className={className} ref={wheelRef}>
            <input type="range" max={steps} value={props.value} onChange={onChange}></input>
        </div>
    );
}
