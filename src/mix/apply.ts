// Puts a mix's values on the audio graph's controls.

import type { BusState, ChannelState } from '../../backend/src/api/types';
import type { ChannelController, SimpleChannelController } from '../audio';
import { dbToGain } from '../audio/util';

export function applyChannel(c: ChannelController, s: ChannelState): void {
    c.setGain(dbToGain(s.volumeDb));
    c.setMute(s.mute);
    c.setSolo(s.solo);
    c.setFxSend(s.fxSend);
    c.setPan(s.pan);
    c.setEqBypass(s.eq.bypass);
    c.setLowCutEnabled(s.eq.lowCut);
    c.setHighGain(s.eq.highDb);
    c.setMidGain(s.eq.midDb);
    c.setMidFrequency(s.eq.midFrequency);
    c.setLowGain(s.eq.lowDb);
}

export function applyBus(c: SimpleChannelController, s: BusState): void {
    c.setGain(dbToGain(s.volumeDb));
    c.setMute(s.mute);
}
