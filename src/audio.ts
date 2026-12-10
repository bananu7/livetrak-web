import { TimingObject, ITimingObject } from 'timing-object';
import { setTimingsrc } from 'timingsrc';
import { AdvancedReverb, createReverb } from './audio/reverb';

export type AudioCommand = {
    position?: number;
    velocity?: number;
}
export type AudioState = {
    position: number,
    velocity: number,
}

export const midFrequencies = [100, 140, 200, 250, 315, 500, 800, 1000, 1300, 2000, 3000, 5000, 8000] as const;
export type EqMidFrequency = typeof midFrequencies[number];

export type EqController = {
    setLowCutEnabled: (lowCut: boolean) => void;
    setLowGain: (lowGain: number) => void;
    setMidGain: (midGain: number) => void;
    setMidFrequency: (freq: EqMidFrequency) => void
    setHighGain: (highGain: number) => void;
    setPan: (pan: number) => void;
}

export type ChannelController = EqController & {
    setMute: (mute: boolean) => void;
    setSolo: (solo: boolean) => void;
    setEqBypass: (bypassEq: boolean) => void;
    setFxSend: (fxSend: number) => void;
    setGain: (gain: number) => void;
}

// FX and master
export type SimpleChannelController = {
    setMute: (mute: boolean) => void;
    setGain: (gain: number) => void;
}

// The FX return also carries the reverb's settings, in seconds.
export type FxChannelController = SimpleChannelController & {
    setReverbDecay: (seconds: number) => void;
    setReverbPreDelay: (seconds: number) => void;
}

export type Deleter = () => void;

export class AudioSystem {
    audioContext: AudioContext;
    timingObject: ITimingObject;
    masterGainNode: GainNode;
    masterMuteNode: GainNode
    fxMasterGainNode: GainNode;
    fxMasterMuteNode: GainNode;

    reverb: AdvancedReverb;

    // Solo-in-place: while any channel is soloed, every channel that isn't is silenced
    // by its solo node. Keyed by an id unique to each makeAudio call.
    private soloNodes = new Map<number, GainNode>();
    private soloedChannels = new Set<number>();
    private nextChannelId = 0;

    constructor() {
        console.log("[audio] Creating new AudioSystem");
        this.timingObject = new TimingObject();
        this.audioContext = new AudioContext();

        this.masterGainNode = this.audioContext.createGain();
        this.masterMuteNode = this.audioContext.createGain();
        this.fxMasterGainNode = this.audioContext.createGain();
        this.fxMasterMuteNode = this.audioContext.createGain();

        this.fxMasterMuteNode.connect(this.masterGainNode);
        // The effect is actually past fxMasterGain because it's the same regardless
        // of the order of (gain, mute, reverb).
        this.reverb = createReverb(this.audioContext, this.fxMasterGainNode, this.fxMasterMuteNode);

        this.masterGainNode.connect(this.masterMuteNode);
        this.masterMuteNode.connect(this.audioContext.destination);

        const fxMeter = this.createMeter('FX', false);
        const masterMeter = this.createMeter('MASTER', true);
        this.masterMuteNode.connect(masterMeter.input);
        this.fxMasterMuteNode.connect(fxMeter.input);
    }

    // A level meter driving the bar(s) rendered by <Meter name={name} stereo={stereo}/>.
    // Stereo splits the signal so each side gets its own analyser; mono uses one analyser,
    // which downmixes whatever it's given.
    private createMeter(name: string, stereo: boolean): { input: AudioNode, nodes: AudioNode[], stop: () => void } {
        const bars = stereo
            ? [{ id: `meter-${name}-L`, analyser: this.audioContext.createAnalyser() },
               { id: `meter-${name}-R`, analyser: this.audioContext.createAnalyser() }]
            : [{ id: `meter-${name}`, analyser: this.audioContext.createAnalyser() }];

        let input: AudioNode = bars[0].analyser;
        const nodes: AudioNode[] = bars.map(b => b.analyser);
        if (stereo) {
            const splitter = this.audioContext.createChannelSplitter(2);
            bars.forEach((b, i) => splitter.connect(b.analyser, i));
            input = splitter;
            nodes.push(splitter);
        }

        const dataArray = new Uint8Array(bars[0].analyser.frequencyBinCount);
        let frame = 0;
        const calculateVolume = () => {
            for (const { id, analyser } of bars) {
                analyser.getByteFrequencyData(dataArray);

                let sum = 0;
                for (const amplitude of dataArray) {
                    sum += amplitude * amplitude;
                }

                const volume = Math.sqrt(sum / dataArray.length);

                const meter = document.getElementById(id);
                if (meter)
                    meter.style.height = `${Math.min(volume, 100)}%`;
            }
            frame = requestAnimationFrame(calculateVolume);
        };
        calculateVolume();

        return { input, nodes, stop: () => cancelAnimationFrame(frame) };
    }

    // stereo: the source is a stereo pair (e.g. TRACK09_10) and gets a two-bar meter.
    makeAudio (elem: HTMLAudioElement, name: string, stereo = false): [ChannelController, Deleter] {
        console.log(`[audio] Making audio ${name}`);
        const deleteTimingsrc = setTimingsrc(elem, this.timingObject);
        
        // L-12 routing notes from reddit:
        /*
        TL;DR EFX are driven globally from individual channels' volumes in the MASTER mix
        - if you have a channel at -∞ on the master, you cannot get reverbs from it in any monitor mix.

        When this line of mixers was first released, sending FX to the individual monitor mixes was impossible
        - just flat out not included. They added this ability later down the line in a firmware update,
        but a holdover from that seems to be that FX relies on what's sent to the master channel.
        This behavior is pre-fader for the master as well--you can mute the actual red master fader
        and the reverb is still sent to the rest of the device.
        */

        // TODO confirm with physical unit that the FX are indeed post-fader on master.

        /*
            node --> gainNode -> muteNode -> soloNode --> EQ -> pan -> masterGain -> masterMute        ----> output
                                         \           \-> fxGain -> fxMasterGain -> [reverb] -> fxMute --/
                                          \-> analyser
        */
        // The meter taps the signal before the solo node, so channels silenced by another
        // channel's solo still show activity.

        // This shenanigan is necessary as only one MediaElementSource can exist for a given node
        // but we can reuse the existing one if already present.
        const node = (elem as any).node ? (elem as any).node : this.audioContext.createMediaElementSource(elem);
        (elem as any).node = node;

        const gainNode = this.audioContext.createGain();
        const fxGainNode = this.audioContext.createGain();
        const muteNode = this.audioContext.createGain();
        const soloNode = this.audioContext.createGain();
        const meter = this.createMeter(name, stereo);

        gainNode.gain.value = 1.0;
        fxGainNode.gain.value = 0.0;

        node.connect(gainNode);
        gainNode.connect(muteNode);
        muteNode.connect(soloNode);
        muteNode.connect(meter.input); // PFL
        soloNode.connect(fxGainNode);
        fxGainNode.connect(this.fxMasterGainNode);

        const [eqController, setEqBypass, eqNodes] = this.makeEqChain(soloNode, this.masterGainNode);

        const channelId = this.nextChannelId++;
        this.soloNodes.set(channelId, soloNode);
        this.updateSoloGains();

        const deleter = () => {
            console.log(`[audio] Deleting audio ${name}`);
            meter.stop();
            const nodes = [node, gainNode, muteNode, soloNode, fxGainNode, ...meter.nodes, ...eqNodes];
            nodes.forEach(n => n.disconnect());
            this.soloNodes.delete(channelId);
            this.soloedChannels.delete(channelId);
            this.updateSoloGains();
            deleteTimingsrc();
        };

        const controller: ChannelController = {
            setGain: g => gainNode.gain.value = g,
            setMute: m => muteNode.gain.value = m ? 0 : 1,
            setSolo: s => {
                if (s)
                    this.soloedChannels.add(channelId);
                else
                    this.soloedChannels.delete(channelId);
                this.updateSoloGains();
            },
            setFxSend: f => fxGainNode.gain.value = f,
            setEqBypass,
            ...eqController
        };

        return [controller, deleter];
    }

    private updateSoloGains() {
        const anySoloed = this.soloedChannels.size > 0;
        const now = this.audioContext.currentTime;
        for (const [id, soloNode] of this.soloNodes) {
            const audible = !anySoloed || this.soloedChannels.has(id);
            // Short ramp so toggling solo doesn't click.
            soloNode.gain.setTargetAtTime(audible ? 1 : 0, now, 0.01);
        }
    }

    getMasterChannelController(): SimpleChannelController {
        return {
            setGain: (g: number) => this.masterGainNode.gain.value = g,
            setMute: (m: boolean) => this.masterMuteNode.gain.value = m ? 0 : 1,
        }
    }

    getFxChannelController(): FxChannelController {
        return {
            setGain: (g: number) => this.fxMasterGainNode.gain.value = g,
            setMute: (m: boolean) => this.fxMasterMuteNode.gain.value = m ? 0 : 1,
            setReverbDecay: (s: number) => this.reverb.setDecay(s),
            setReverbPreDelay: (s: number) => this.reverb.setPreDelay(s),
        }
    }

    // EQ OFF on the L-12 bypasses the EQ (including low cut) but not pan:
    /*
        source --> lowCut -> high -> low -> mid -> eqPathGain --> pan -> dest
               \-----------------------------------> dryPathGain -/
    */
    // Bypass crossfades between the two gain paths instead of rewiring, which avoids clicks
    // and leaves the filter settings untouched so they come back when the bypass is turned off.
    private makeEqChain(sourceNode: AudioNode, destNode: AudioNode): [EqController, (bypass: boolean) => void, AudioNode[]] {
        const lowCut = this.audioContext.createBiquadFilter();
        lowCut.type = 'highpass';
        lowCut.frequency.value = 0; // low cut starts off, matching the UI

        const low = this.audioContext.createBiquadFilter();
        low.type = 'lowshelf';
        low.frequency.value = 100;
        low.gain.value = 0;

        const mid = this.audioContext.createBiquadFilter();
        mid.type = 'peaking';
        mid.frequency.value = 1000;
        mid.gain.value = 0;

        const high = this.audioContext.createBiquadFilter();
        high.type = 'highshelf';
        high.frequency.value = 10000;
        high.gain.value = 0;

        const eqPathGain = this.audioContext.createGain();
        eqPathGain.gain.value = 1;
        const dryPathGain = this.audioContext.createGain();
        dryPathGain.gain.value = 0;

        const panNode = this.audioContext.createStereoPanner();

        sourceNode.connect(lowCut);
        lowCut.connect(high);
        high.connect(low);
        low.connect(mid);
        mid.connect(eqPathGain);
        eqPathGain.connect(panNode);

        sourceNode.connect(dryPathGain);
        dryPathGain.connect(panNode);

        panNode.connect(destNode);

        const ctrl: EqController = {
            // A highpass at 0 Hz is a passthrough: the shared Blink/WebKit/Gecko biquad code special-cases
            // a zero cutoff to an identity filter, so this is safe.
            setLowCutEnabled: e => lowCut.frequency.value = e ? 75 : 0,
            setLowGain: g => low.gain.value = g,
            setMidGain: g => mid.gain.value = g,
            setMidFrequency: (freq: EqMidFrequency) => mid.frequency.value = freq,
            setHighGain: g => high.gain.value = g,
            setPan: p => panNode.pan.value = p,
        };

        // Short crossfade; time constant in seconds (~99% settled after 5 constants).
        const BYPASS_FADE = 0.01;
        const setBypass = (bypass: boolean) => {
            const now = this.audioContext.currentTime;
            eqPathGain.gain.setTargetAtTime(bypass ? 0 : 1, now, BYPASS_FADE);
            dryPathGain.gain.setTargetAtTime(bypass ? 1 : 0, now, BYPASS_FADE);
        };

        const nodes = [lowCut, low, mid, high, eqPathGain, dryPathGain, panNode];

        return [ctrl, setBypass, nodes];
    }

    resume() {
        this.audioContext.resume();
    }

    update(command: AudioCommand) {
        this.timingObject.update(command);
    }

    query(): AudioState {
        return this.timingObject.query();
    }
}
