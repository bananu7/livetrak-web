import { RotaryEncoder } from './RotaryEncoder'
import type { ChannelState } from '../../backend/src/api/types'
import { eqDbToKnob, knobToEqDb } from '../mix/mix'

export type ChannelStripProps = {
    state: ChannelState,
    onChange: (state: ChannelState) => void,
}

export function ChannelStrip(props: ChannelStripProps) {
    const s = props.state;
    const set = (patch: Partial<ChannelState>) => props.onChange({ ...s, ...patch });
    const setEq = (patch: Partial<ChannelState['eq']>) => set({ eq: { ...s.eq, ...patch } });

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
            <RotaryEncoder value={0} color="green">FREQ</RotaryEncoder>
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
        {/* TODO freq is a special case */}
        <RotaryEncoder value={0} color="green">FREQ</RotaryEncoder>
        <RotaryEncoder value={eqDbToKnob(s.eq.midDb)} setValue={v => setEq({ midDb: knobToEqDb(v) })} color="green">MID</RotaryEncoder>
        <RotaryEncoder value={eqDbToKnob(s.eq.lowDb)} setValue={v => setEq({ lowDb: knobToEqDb(v) })} color="green">LOW</RotaryEncoder>
    </div>);
}
