import { useCallback, useState } from 'react'
import { AudioSystem } from '../audio'
import './Transport.css'

export type TransportProps = {
    audioSystem: AudioSystem,
    // play was pressed; stays true while buffering
    playing: boolean,
    // the tracks are held until all of them can play again
    buffering: boolean,
}

export function Transport({ audioSystem, playing, buffering }: TransportProps) {
    const [waitForAll, setWaitForAll] = useState(audioSystem.waitForAllTracks);

    const toggleWaitForAll = useCallback((enabled: boolean) => {
        audioSystem.setWaitForAllTracks(enabled);
        setWaitForAll(enabled);
    }, [audioSystem]);

    const togglePlay = useCallback(() => {
        if (playing) {
            audioSystem.update({ velocity: 0 });
        } else {
            audioSystem.resume();
            audioSystem.update({ velocity: 1 });
        }
    }, [audioSystem, playing]);

    const skipRelative = useCallback((deltaSeconds: number) => {
        const { position } = audioSystem.query();
        audioSystem.update({ position: Math.max(0, position + deltaSeconds) });
    }, [audioSystem]);

    return (
        <div className="transport">
        <div className="transportControls">
            <button onClick={() => skipRelative(-60)}>&minus;1m</button>
            <button onClick={() => skipRelative(-5)}>&minus;5s</button>
            <button className="play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>
                {playing
                    ? <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx=".5" /><rect x="9.5" y="2.5" width="3" height="11" rx=".5" /></svg>
                    : <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2.5v11l9-5.5z" /></svg>}
            </button>
            <button onClick={() => skipRelative(5)}>+5s</button>
            <button onClick={() => skipRelative(60)}>+1m</button>
        </div>
        <div className="transportOptions">
            <label title="When a track's stream can't keep up, pause every track until it can, so they stay in sync">
                <input type="checkbox" checked={waitForAll} onChange={e => toggleWaitForAll(e.target.checked)} />
                Wait for all tracks
            </label>
            <span className="transportBuffering" role="status">{buffering && 'Buffering…'}</span>
        </div>
        </div>
    );
}
