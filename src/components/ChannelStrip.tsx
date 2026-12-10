import { RotaryEncoder } from './RotaryEncoder'
import { midFrequencies } from '../audio'
import type { ChannelState } from '../../backend/src/api/types'
import { eqDbToKnob, knobToEqDb } from '../mix/mix'

export type ChannelStripProps = {
    state: ChannelState,
    onChange: (state: ChannelState) => void,
}

// The L-12 mid band picks from a fixed list of frequencies; the knob steps through it one notch at a time.
const MID_FREQ_STEP = 1 / (midFrequencies.length - 1);

function formatFrequency(hz: number) {
    return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}

export function ChannelStrip(props: ChannelStripProps) {
    const s = props.state;
    const set = (patch: Partial<ChannelState>) => props.onChange({ ...s, ...patch });
    const setEq = (patch: Partial<ChannelState['eq']>) => set({ eq: { ...s.eq, ...patch } });

    const midFreqIndex = Math.max(0, midFrequencies.indexOf(s.eq.midFrequency));
    const midFreqValue = midFreqIndex * MID_FREQ_STEP;
    const midFreqLabel = formatFrequency(midFrequencies[midFreqIndex]);
    const setMidFreq = (v: number) => {
        // round to the nearest preset; clamping also absorbs floating point drift at the ends
        const index = Math.max(0, Math.min(midFrequencies.length - 1, Math.round(v / MID_FREQ_STEP)));
        setEq({ midFrequency: midFrequencies[index] });
    };

    const fx = <RotaryEncoder value={s.fxSend} setValue={f => set({ fxSend: f })} zeroAtCenter={false} color="blue">FX</RotaryEncoder>;
    const pan = <RotaryEncoder value={s.pan} setValue={p => set({ pan: p })} color="red">PAN</RotaryEncoder>;

    // EQ OFF bypasses the EQ (low cut included) but not FX and pan; the EQ's
    // settings are kept for when it's turned back on
    if (s.eq.bypass) {
        return (<div className="strip">
            <button className={"toggled"} onClick={() => setEq({ bypass: false })}>EQ OFF</button>
            {fx}
            {pan}
            <button>LOW CUT</button>
            <RotaryEncoder value={0} color="green">HIGH</RotaryEncoder>
            <RotaryEncoder value={midFreqValue} zeroAtCenter={false} color="green">{midFreqLabel}</RotaryEncoder>
            <RotaryEncoder value={0} color="green">MID</RotaryEncoder>
            <RotaryEncoder value={0} color="green">LOW</RotaryEncoder>
        </div>);
    }

    return (<div className="strip">
        <button onClick={() => setEq({ bypass: true })}>EQ OFF</button>
        {fx}
        {pan}
        <button className={s.eq.lowCut ? "toggled" : ""} onClick={() => setEq({ lowCut: !s.eq.lowCut })}>LOW CUT</button>
        <RotaryEncoder value={eqDbToKnob(s.eq.highDb)} setValue={v => setEq({ highDb: knobToEqDb(v) })} color="green">HIGH</RotaryEncoder>
        <RotaryEncoder value={midFreqValue} setValue={setMidFreq} step={MID_FREQ_STEP} zeroAtCenter={false} color="green">{midFreqLabel}</RotaryEncoder>
        <RotaryEncoder value={eqDbToKnob(s.eq.midDb)} setValue={v => setEq({ midDb: knobToEqDb(v) })} color="green">MID</RotaryEncoder>
        <RotaryEncoder value={eqDbToKnob(s.eq.lowDb)} setValue={v => setEq({ lowDb: knobToEqDb(v) })} color="green">LOW</RotaryEncoder>
    </div>);
}
