import { ReactNode, useEffect } from 'react'
import { Fader } from './Fader'
import { MuteButton } from './MuteButton'
import { Meter } from './Meter'
import { RotaryEncoder } from './RotaryEncoder'
import { FxChannelController, SimpleChannelController } from '../audio'
import type { BusState, FxReturnState } from '../../backend/src/api/types'
import { applyBus, applyFxReturn } from '../mix/apply'
import { dbToFader, decaySToKnob, faderToDb, knobToDecayS, knobToPreDelayMs, preDelayMsToKnob, reverbOf } from '../mix/mix'

export type BusChannelProps = {
    controller: SimpleChannelController,
    state: BusState,
    onChange: (state: BusState) => void,
}

// MASTER and FX return: a fader and a mute. `knobs` goes where an input
// channel has its strip of knobs.
function BusChannel(props: Omit<BusChannelProps, 'controller'> & { name: string, color: "red" | "blue", stereo?: boolean, knobs?: ReactNode }) {
    const { state } = props;

    return (<div className="channel">
        {props.knobs ?? <div /> /* filler */}
        <div /> {/* filler */}
        <div style={{width: '100%'}}>
            <MuteButton muted={state.mute} onClick={() => props.onChange({ ...state, mute: !state.mute })} />
        </div>
        <div style={{display: 'flex', marginLeft: '-10px'}}>
            <Fader setValue={pos => props.onChange({ ...state, volumeDb: faderToDb(pos) })} value={dbToFader(state.volumeDb)} color={props.color} />
            <Meter name={props.name} stereo={props.stereo} />
        </div>
        <span className="channelName" title={props.name}>{props.name}</span>
    </div>);
}

export function MasterChannel(props: BusChannelProps) {
    const { controller, state } = props;
    useEffect(() => applyBus(controller, state), [controller, state]);
    return <BusChannel {...props} name="MASTER" color="red" stereo />;
}

export type FxChannelProps = {
    controller: FxChannelController,
    state: FxReturnState,
    onChange: (state: FxReturnState) => void,
}

// The FX return, with the reverb's decay and pre-delay level with the input
// channels' FX and PAN knobs.
export function FxChannel(props: FxChannelProps) {
    const { controller, state, onChange } = props;
    useEffect(() => applyFxReturn(controller, state), [controller, state]);

    const reverb = reverbOf(state);
    const knobs = (<div className="strip">
        <div /> {/* level with EQ OFF */}
        <div title="Reverb decay time">
            <RotaryEncoder value={decaySToKnob(reverb.decayS)} mode="unipolar" color="blue"
                setValue={v => onChange({ ...state, reverb: { ...reverb, decayS: knobToDecayS(v) } })}>
                {`${reverb.decayS.toFixed(1)}s`}
            </RotaryEncoder>
        </div>
        <div title="Reverb pre-delay">
            <RotaryEncoder value={preDelayMsToKnob(reverb.preDelayMs)} mode="unipolar" color="blue"
                setValue={v => onChange({ ...state, reverb: { ...reverb, preDelayMs: knobToPreDelayMs(v) } })}>
                {`${reverb.preDelayMs}ms`}
            </RotaryEncoder>
        </div>
    </div>);

    return <BusChannel state={state} onChange={b => onChange({ ...state, ...b })} name="FX" color="blue" knobs={knobs} />;
}
