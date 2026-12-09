// Waveform peaks: per-pixel min/max of the audio, in the binary format of
// BBC audiowaveform (https://github.com/bbc/audiowaveform/blob/master/doc/DataFormat.md),
// so the frontend can read it with waveform-data.js.
//
// Version 2 header, little-endian:
//   int32  version            = 2
//   uint32 flags              bit 0 set = 8-bit data
//   int32  sample_rate
//   int32  samples_per_pixel
//   uint32 length             number of min/max pairs per channel
//   int32  channels
// followed by interleaved int8 [min, max] pairs.

export type Peaks = {
    sampleRate: number,
    samplesPerPixel: number,
    // interleaved [min0, max0, min1, max1, ...], 8-bit
    data: Int8Array,
};

const HEADER_BYTES = 24;

// Collects min/max over consecutive blocks of `samplesPerPixel` 16-bit samples.
export class PeakAccumulator {
    private min = 0;
    private max = 0;
    private count = 0;
    private out: Int8Array;
    private length = 0;

    constructor(readonly samplesPerPixel: number) {
        if (!Number.isInteger(samplesPerPixel) || samplesPerPixel < 1)
            throw new Error(`invalid samplesPerPixel ${samplesPerPixel}`);
        this.out = new Int8Array(1024);
    }

    // Feeds signed 16-bit samples.
    push(samples: Int16Array): void {
        for (let i = 0; i < samples.length; i++) {
            const s = samples[i];
            if (this.count === 0) {
                this.min = s;
                this.max = s;
            } else {
                if (s < this.min) this.min = s;
                if (s > this.max) this.max = s;
            }
            if (++this.count === this.samplesPerPixel)
                this.flush();
        }
    }

    // Closes the last partial pixel and returns the peaks.
    finish(sampleRate: number): Peaks {
        if (this.count > 0)
            this.flush();
        return { sampleRate, samplesPerPixel: this.samplesPerPixel, data: this.out.slice(0, this.length * 2) };
    }

    private flush(): void {
        if ((this.length + 1) * 2 > this.out.length) {
            const bigger = new Int8Array(this.out.length * 2);
            bigger.set(this.out);
            this.out = bigger;
        }
        // 16 -> 8 bit, same as audiowaveform's --bits 8
        this.out[this.length * 2] = this.min >> 8;
        this.out[this.length * 2 + 1] = this.max >> 8;
        this.length++;
        this.count = 0;
    }
}

export function encodeDat(peaks: Peaks): Uint8Array {
    const length = peaks.data.length / 2;
    const buf = new Uint8Array(HEADER_BYTES + peaks.data.length);
    const view = new DataView(buf.buffer);
    view.setInt32(0, 2, true);
    view.setUint32(4, 1, true);
    view.setInt32(8, peaks.sampleRate, true);
    view.setInt32(12, peaks.samplesPerPixel, true);
    view.setUint32(16, length, true);
    view.setInt32(20, 1, true);
    buf.set(new Uint8Array(peaks.data.buffer, peaks.data.byteOffset, peaks.data.length), HEADER_BYTES);
    return buf;
}

export function decodeDat(bytes: Uint8Array): Peaks & { channels: number } {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getInt32(0, true);
    if (version !== 2)
        throw new Error(`unsupported peaks version ${version}`);
    if ((view.getUint32(4, true) & 1) !== 1)
        throw new Error('only 8-bit peaks are supported');
    const length = view.getUint32(16, true);
    const channels = view.getInt32(20, true);
    return {
        sampleRate: view.getInt32(8, true),
        samplesPerPixel: view.getInt32(12, true),
        channels,
        data: new Int8Array(bytes.buffer, bytes.byteOffset + HEADER_BYTES, length * 2 * channels),
    };
}

// Splits a byte stream of s16le PCM into Int16Array chunks, carrying an odd
// trailing byte over to the next chunk.
export class S16leSplitter {
    private carry: number | null = null;

    split(chunk: Uint8Array): Int16Array {
        let bytes = chunk;
        if (this.carry !== null) {
            bytes = new Uint8Array(chunk.length + 1);
            bytes[0] = this.carry;
            bytes.set(chunk, 1);
            this.carry = null;
        }
        const even = bytes.length & ~1;
        if (even !== bytes.length)
            this.carry = bytes[bytes.length - 1];
        const samples = new Int16Array(even / 2);
        const view = new DataView(bytes.buffer, bytes.byteOffset, even);
        for (let i = 0; i < samples.length; i++)
            samples[i] = view.getInt16(i * 2, true);
        return samples;
    }
}
