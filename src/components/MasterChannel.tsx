import { useEffect } from 'react'
import { Fader } from './Fader'
import { MuteButton } from './MuteButton'
import { Meter } from './Meter'
import { SimpleChannelController } from '../audio'
import type { BusState } from '../../backend/src/api/types'
import { applyBus } from '../mix/apply'
import { dbToFader, faderToDb } from '../mix/mix'

export type BusChannelProps = {
    controller: SimpleChannelController,
    state: BusState,
    onChange: (state: BusState) => void,
}

// MASTER and FX return: a fader and a mute
function BusChannel(props: BusChannelProps & { name: string, color: "red" | "blue", stereo?: boolean }) {
    const { controller, state } = props;
    useEffect(() => applyBus(controller, state), [controller, state]);

    return (<div className="channel">
        <div /> {/* filler */}
        <div /> {/* filler */}
        <div style={{width: '100%'}}>
            <MuteButton muted={state.mute} onClick={() => props.onChange({ ...state, mute: !state.mute })} />
        </div>
        <div style={{display: 'flex', marginLeft: '-10px'}}>
            <Fader setValue={pos => props.onChange({ ...state, volumeDb: faderToDb(pos) })} value={dbToFader(state.volumeDb)} color={props.color} />
            <Meter name={props.name} stereo={props.stereo} />
        </div>
        <span>{props.name}</span>
    </div>);
}

export function MasterChannel(props: BusChannelProps) {
    return <BusChannel {...props} name="MASTER" color="red" stereo />;
}

export function FxChannel(props: BusChannelProps) {
    return <BusChannel {...props} name="FX" color="blue" />;
}
