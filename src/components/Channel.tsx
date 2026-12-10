import { useState, useCallback } from 'react'
import { ChannelStrip } from './ChannelStrip.tsx'
import { ChannelController } from '../audio'
import { Fader } from './Fader'
import { MuteButton, SoloButton } from './MuteButton'
import { Meter } from './Meter'
import { dbToGain, faderPosToDb } from '../audio/util'
import './Channel.css'

export type AudioStatus = "ok" | "warning" | "error";

export type ChannelProps = {
    controller: ChannelController,
    name: string,
    status: AudioStatus,
    stereo?: boolean,
}

export function Channel(props: ChannelProps) {
    const [muted, setMuted] = useState(false);
    const [volume, setVolumeState] = useState(80);

    const muteClick = useCallback(() => {
        setMuted(m => {
            props.controller.setMute(!m);
            return(!m)
        });
    }, [props.controller.setMute]);

    const [soloed, setSoloed] = useState(false);
    const soloClick = useCallback(() => {
        const s = !soloed;
        props.controller.setSolo(s);
        setSoloed(s);
    }, [soloed, props.controller]);

    const setVolume = useCallback((vol: number) => {
        setVolumeState(vol);

        const db = faderPosToDb(vol);
        const gain = dbToGain(db);

        props.controller.setGain(gain);
    }, [props.controller]);

    const statusClass = {'ok':'toggledGreen', 'warning':'toggledYellow', 'error':'toggledRed'}[props.status];

    return (
        <div className="channelWrapper">
        <div className="channel">
            <ChannelStrip controller={props.controller} stereo={props.stereo} />
            <div className={"recPlayWrapper"}><div className={"statusLamp " + statusClass} role="img" aria-label={`Status: ${props.status}`}/>ERR / PLAY</div>
            <div style={{width: '100%'}}>
                <SoloButton soloed={soloed} onClick={soloClick} />
                <MuteButton muted={muted} onClick={muteClick} />
            </div>
            <div style={{display: 'flex', marginLeft: '-10px'}}>
                <Fader setValue={setVolume} value={volume} />
                <Meter name={props.name} stereo={props.stereo} />
            </div>
            <span>{props.name}</span>
        </div>
        </div>
    );
}


