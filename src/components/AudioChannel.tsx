import { useState, useCallback, useRef, useEffect } from 'react'
import { Channel, AudioStatus } from './Channel'
import { AudioSystem, ChannelController } from '../audio'
import type { ChannelState } from '../../backend/src/api/types'
import { applyChannel } from '../mix/apply'

export type AudioProps = {
    audioSystem: AudioSystem,
    url: string,
    name: string,
    // a stereo pair file (TRACK09_10 etc.): shows a two-bar meter
    stereo?: boolean,
    // called with the track length once the audio metadata is loaded
    onDuration?: (seconds: number) => void,
    // the channel's settings in the player's mix
    state: ChannelState,
    onChange: (state: ChannelState) => void,
}

// TODO add via react :)

export function AudioChannel(props: AudioProps) {
    const [status, setStatus] = useState<AudioStatus>('warning');
    const audioRef = useRef<HTMLAudioElement>(null);
    const deleterRef = useRef<() => void>(null);
    const [controller, setController] = useState<ChannelController|null>(null);

    const audioCreated = useCallback((htmlElement: HTMLAudioElement) => {
        if (audioRef.current && deleterRef.current) {
            setController(null);
            deleterRef.current();
            setStatus('warning');
        }

        audioRef.current = htmlElement;

        if (htmlElement) {
            const [ctrl, deleter] = props.audioSystem.makeAudio(htmlElement, props.name, props.stereo);
            setController(ctrl);
            setStatus('ok');
            deleterRef.current = deleter;
        }
    }, [props.audioSystem, props.url, props.name, props.stereo]);

    // the mix drives the audio graph: on every change, and onto a new graph
    useEffect(() => {
        if (controller)
            applyChannel(controller, props.state);
    }, [controller, props.state]);

    const channel = controller
        ? <Channel state={props.state} onChange={props.onChange} name={props.name} status={status} stereo={props.stereo}/>
        : null;

    const setStatusOk = useCallback(() => { setStatus('ok'); }, []);
    const setStatusWarning = useCallback(() => {setStatus('warning'); }, []);
    const setStatusError = useCallback(() => { setStatus('error'); }, []);

    return (
        <div>
            <audio
                src={props.url}
                ref={audioCreated}
                style={{visibility: 'hidden'}}
                muted={false}
                crossOrigin="anonymous"

                onLoadStart={setStatusWarning}
                onLoadedMetadata={e => props.onDuration?.(e.currentTarget.duration)}
                onCanPlayThrough={setStatusOk}
                onSeeking={setStatusWarning}
                onSeeked={setStatusOk}
                onStalled={setStatusError}
                onWaiting={setStatusWarning}
            />
            {channel}
        </div>
    );
}
