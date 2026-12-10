import { useState, useCallback } from 'react'
import { RotaryEncoder } from './RotaryEncoder'
import { ChannelController, midFrequencies } from '../audio'

export type ChannelStripProps = {
    controller: ChannelController,
}

const EQ_DB_RANGE = 15;

// The L-12 mid band picks from a fixed list of frequencies; the knob steps through it one notch at a time.
const MID_FREQ_STEP = 1 / (midFrequencies.length - 1);
const DEFAULT_MID_FREQ_INDEX = midFrequencies.indexOf(1000); // matches the filter's initial frequency

function formatFrequency(hz: number) {
    return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}

export function ChannelStrip(props: ChannelStripProps) {
    // TODO probably shouldn't store that here
    const [eqBypass, setEqBypass] = useState(false);
    const [fx, setFxState] = useState(0);
    const [high, setHighState] = useState(0);
    const [lowCut, setLowCut] = useState(false);
    const [low, setLowState] = useState(0);
    const [mid, setMidState] = useState(0);
    const [midFreqIndex, setMidFreqIndex] = useState(DEFAULT_MID_FREQ_INDEX);
    const [pan, setPanState] = useState(0);

    const eqBypassToggle = useCallback(() => {
        const bypass = !eqBypass;
        props.controller.setEqBypass(bypass);
        setEqBypass(bypass);
    }, [eqBypass, props.controller]);

    const lowCutToggle = useCallback(() => {
        const cut = !lowCut;
        props.controller.setLowCutEnabled(cut);
        setLowCut(cut);
    }, [lowCut, props.controller]);

    const setHigh = useCallback((g: number) => {
        setHighState(g);
        props.controller.setHighGain(g * EQ_DB_RANGE);
    }, [props.controller]);

    const setMid = useCallback((g: number) => {
        setMidState(g);
        props.controller.setMidGain(g * EQ_DB_RANGE);
    }, [props.controller]);

    const setMidFreq = useCallback((v: number) => {
        // round to the nearest preset; clamping also absorbs floating point drift at the ends
        const index = Math.max(0, Math.min(midFrequencies.length - 1, Math.round(v / MID_FREQ_STEP)));
        setMidFreqIndex(index);
        props.controller.setMidFrequency(midFrequencies[index]);
    }, [props.controller]);

    const midFreqValue = midFreqIndex * MID_FREQ_STEP;
    const midFreqLabel = formatFrequency(midFrequencies[midFreqIndex]);

    const setLow = useCallback((g: number) => {
        setLowState(g);
        props.controller.setLowGain(g * EQ_DB_RANGE);
    }, [props.controller]);

    const setPan = useCallback((p: number) => {
        setPanState(p);
        props.controller.setPan(p);
    }, [props.controller]);

    const setFx = useCallback((f: number) => {
        setFxState(f);
        props.controller.setFxSend(f);
    }, [props.controller]);

    // short-circuit if bypass is enabled
    if (eqBypass) {
        return (<div className="strip">
            <button className={"toggled"} onClick={eqBypassToggle}>EQ OFF</button>
            <RotaryEncoder value={fx} setValue={setFx} zeroAtCenter={false} color="blue">FX</RotaryEncoder>
            <RotaryEncoder value={pan} setValue={setPan} color="red">PAN</RotaryEncoder>
            <button>LOW CUT</button>
            <RotaryEncoder value={0} color="green">HIGH</RotaryEncoder>
            <RotaryEncoder value={midFreqValue} zeroAtCenter={false} color="green">{midFreqLabel}</RotaryEncoder>
            <RotaryEncoder value={0} color="green">MID</RotaryEncoder>
            <RotaryEncoder value={0} color="green">LOW</RotaryEncoder>
        </div>);
    }

    return (<div className="strip">
        <button onClick={eqBypassToggle}>EQ OFF</button>
        <RotaryEncoder value={fx} setValue={setFx} zeroAtCenter={false} color="blue">FX</RotaryEncoder>
        <RotaryEncoder value={pan} setValue={setPan} color="red">PAN</RotaryEncoder>
        <button className={lowCut ? "toggled" : ""} onClick={lowCutToggle}>LOW CUT</button>
        <RotaryEncoder value={high} setValue={setHigh} color="green">HIGH</RotaryEncoder>
        <RotaryEncoder value={midFreqValue} setValue={setMidFreq} step={MID_FREQ_STEP} zeroAtCenter={false} color="green">{midFreqLabel}</RotaryEncoder>
        <RotaryEncoder value={mid} setValue={setMid} color="green">MID</RotaryEncoder>
        <RotaryEncoder value={low} setValue={setLow} color="green">LOW</RotaryEncoder>
    </div>);
}
