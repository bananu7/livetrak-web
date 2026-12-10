import { Noise } from './noise'

export const MAX_PRE_DELAY_S = 0.5;
export const DEFAULT_REVERB_DECAY_S = 2;
export const DEFAULT_REVERB_PRE_DELAY_S = 0.01;

export class AdvancedReverb {
    effect: ConvolverNode;
    preDelay: DelayNode;
    multitap: DelayNode[];
    multitapGain: GainNode;
    input: GainNode;
    output: GainNode;

    reverbTime: number;
    preDelayTime: number;
    attack: number;
    decay: number;
    release: number;

    audioContext: AudioContext

    constructor (audioContext: AudioContext, reverbTime: number = 1, preDelay: number = 0.03) {
        this.audioContext = audioContext;
        this.input = audioContext.createGain();
        this.output = audioContext.createGain();
        this.effect = audioContext.createConvolver();

        this.reverbTime = reverbTime;
        this.preDelayTime = preDelay;

        // Sized for the longest pre-delay the controls allow, not the decay time,
        // so the decay can change without rebuilding the delays.
        this.preDelay = audioContext.createDelay(MAX_PRE_DELAY_S);
        this.preDelay.delayTime.setValueAtTime(preDelay, audioContext.currentTime);

        this.multitap = [];

        for(let i = 2; i > 0; i--) {
            this.multitap.push(audioContext.createDelay(MAX_PRE_DELAY_S));
        }
        this.multitap.map((t,i)=>{
            if(this.multitap[i+1]) {
                t.connect(this.multitap[i+1])
            }
            t.delayTime.setValueAtTime(0.001+(i*(preDelay/2)), audioContext.currentTime);
        })

        this.multitapGain = audioContext.createGain();
        this.multitap[this.multitap.length-1].connect(this.multitapGain);

        this.multitapGain.gain.value = 0.2;

        this.multitapGain.connect(this.output);
        
        /*
        input  --> preDelay -> effect       ---> output
               \-> multitap -> multitapGain -/
        */

        this.input.connect(this.preDelay);
        this.input.connect(this.multitap[0]);
        this.preDelay.connect(this.effect);
        this.effect.connect(this.output);

        this.attack = 0.001;
        this.decay = 0.1;
        this.release = reverbTime/3;
        this.setDecayTime(reverbTime);
    }

    // Seconds. Moves the convolver's input and the early reflections together.
    setPreDelay(value: number) {
        value = Math.min(Math.max(value, 0), MAX_PRE_DELAY_S);
        if (value === this.preDelayTime)
            return;
        this.preDelayTime = value;
        const now = this.audioContext.currentTime;
        this.preDelay.delayTime.setTargetAtTime(value, now, 0.01);
        this.multitap.forEach((t, i) => t.delayTime.setTargetAtTime(0.001 + i * (value / 2), now, 0.01));
    }

    // Seconds. Renders a new impulse response, so it does nothing if unchanged.
    setDecay(value: number) {
        if (value === this.reverbTime)
            return;
        this.setDecayTime(value);
    }

    setDecayTime(value: number) {
        this.reverbTime = value;
        this.attack = 0.001;    // 0
        this.decay = 0.1;       // 0
        this.release = value/3; // value
        return this.renderTail(this.attack, this.decay, this.release);
    }

    // Turning the knob starts renders faster than they finish; only the latest one is used.
    private renderToken = 0;

    private renderTail(attack: number, decay: number, release: number) {
        const token = ++this.renderToken;
        const tailContext = new OfflineAudioContext( 2, this.audioContext.sampleRate * this.reverbTime, this.audioContext.sampleRate );
              tailContext.oncomplete = (buffer) => {
                if (token === this.renderToken)
                    this.effect.buffer = buffer.renderedBuffer;
              }
        const tailOsc = new Noise(tailContext, 1);

        const tailHPF = tailContext.createBiquadFilter();
        tailHPF.type = "highpass";
        tailHPF.frequency.value = 500;
        tailHPF.Q.value = 0.1;

        const tailLPF = tailContext.createBiquadFilter();
        tailLPF.type = "lowpass";
        tailLPF.frequency.value = 2000;
        tailLPF.Q.value = 0.2;

        tailOsc.init();
        tailOsc.connect(tailHPF);
        tailHPF.connect(tailLPF);
        tailLPF.connect(tailContext.destination);
        tailOsc.attack = attack;
        tailOsc.decay = decay;
        tailOsc.release = release;

        tailContext.startRendering()

        tailOsc.on({ frequency: 500, velocity: 1, value: 1 });
        setTimeout(() => {
            tailOsc.off();
        }, 20)
    }
}


export function createReverb(audioContext: AudioContext, input: AudioNode, output: AudioNode) {
    const verb = new AdvancedReverb(audioContext, DEFAULT_REVERB_DECAY_S, DEFAULT_REVERB_PRE_DELAY_S);
       
    input.connect(verb.input);
    verb.output.connect(output);

    return verb;
}
