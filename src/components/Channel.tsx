import { ChannelStrip } from './ChannelStrip.tsx'
import type { ChannelState } from '../../backend/src/api/types'
import { Fader } from './Fader'
import { MuteButton, SoloButton } from './MuteButton'
import { Meter } from './Meter'
import { dbToFader, faderToDb } from '../mix/mix'
import './Channel.css'

export type AudioStatus = "ok" | "warning" | "error";

export type ChannelProps = {
    state: ChannelState,
    onChange: (state: ChannelState) => void,
    name: string,
    status: AudioStatus,
    stereo?: boolean,
}

// One mixer channel. Its settings live in the player's mix (props.state); the
// audio side applies them (AudioChannel).
export function Channel(props: ChannelProps) {
    const s = props.state;
    const set = (patch: Partial<ChannelState>) => props.onChange({ ...s, ...patch });

    const statusClass = {'ok':'toggledGreen', 'warning':'toggledYellow', 'error':'toggledRed'}[props.status];

    return (
        <div className="channelWrapper">
        <div className="channel">
            <ChannelStrip state={s} onChange={props.onChange} />
            <div className={"recPlayWrapper"}><div className={"statusLamp " + statusClass} role="img" aria-label={`Status: ${props.status}`}/>ERR / PLAY</div>
            <div style={{width: '100%'}}>
                <SoloButton soloed={s.solo} onClick={() => set({ solo: !s.solo })} />
                <MuteButton muted={s.mute} onClick={() => set({ mute: !s.mute })} />
            </div>
            <div style={{display: 'flex', marginLeft: '-10px'}}>
                <Fader setValue={pos => set({ volumeDb: faderToDb(pos) })} value={dbToFader(s.volumeDb)} />
                <Meter name={props.name} stereo={props.stereo} />
            </div>
            <span className="channelName" title={props.name}>{props.name}</span>
        </div>
        </div>
    );
}
