// Runs on the audio thread: turns float samples into 16-bit PCM and posts
// ~100ms chunks. The server converts them to the 16 kHz Sarvam expects.
class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = Math.round(sampleRate / 10); // 100ms at this context's rate
    this.out = new Int16Array(this.chunk);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.chunk) {
        this.port.postMessage(this.out.buffer.slice(0));
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-worklet', PcmWorklet);
