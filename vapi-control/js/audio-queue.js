// One ordered PCM queue shared by the audio worklet and its compatibility
// fallback. Network packet boundaries never become playback boundaries.
export class StreamingPcmQueue {
  constructor(sourceRate, outputRate, { targetSeconds = 0.25, maxSeconds = 2 } = {}) {
    this.sourceRate = sourceRate;
    this.outputRate = outputRate;
    this.step = sourceRate / outputRate;
    this.buffer = new Float32Array(Math.ceil(sourceRate * maxSeconds));
    this.initialTarget = Math.max(2, Math.ceil(sourceRate * targetSeconds));
    this.reset();
  }

  reset() {
    this.target = this.initialTarget;
    this.head = 0;
    this.length = 0;
    this.phase = 0;
    this.playing = false;
    this.underruns = 0;
    this.droppedSamples = 0;
    this.outputFrames = 0;
    this.resumeFade = 0;
  }

  push(samples) {
    const capacity = this.buffer.length;
    const skip = Math.max(0, samples.length - capacity);
    const incoming = samples.length - skip;
    const overflow = Math.max(0, this.length + incoming - capacity);
    if (overflow || skip) {
      this.head = (this.head + overflow) % capacity;
      this.length -= overflow;
      this.phase = 0;
      this.droppedSamples += overflow + skip;
    }
    for (let i = skip; i < samples.length; i++) {
      this.buffer[(this.head + this.length) % capacity] = samples[i];
      this.length++;
    }
  }

  render(output) {
    output.fill(0);
    if (!this.playing) {
      if (this.length < this.target) return 0;
      this.playing = true;
      if (this.underruns) this.resumeFade = Math.max(1, Math.round(this.outputRate * 0.005));
    }
    let written = 0;
    for (; written < output.length; written++) {
      // The adjacent sample is needed for continuous linear resampling,
      // including across separate WebSocket packets and render quanta.
      if (this.length < Math.max(2, Math.floor(this.phase + this.step))) {
        this.playing = false;
        this.underruns++;
        // A fixed 250ms buffer repeatedly starves under bursty delivery.
        // Grow only after observed starvation, with a bounded 750ms ceiling.
        this.target = Math.min(this.buffer.length, Math.ceil(this.sourceRate * 0.75), this.target + Math.ceil(this.sourceRate * 0.125));
        // Avoid a discontinuity from the last audible sample straight to zero.
        const fade = Math.min(written, Math.max(1, Math.round(this.outputRate * 0.005)));
        for (let i = 0; i < fade; i++) output[written - fade + i] *= (fade - i - 1) / fade;
        break;
      }
      const a = this.buffer[this.head];
      const b = this.buffer[(this.head + 1) % this.buffer.length];
      output[written] = a + (b - a) * this.phase;
      if (this.resumeFade) {
        const fadeLength = Math.max(1, Math.round(this.outputRate * 0.005));
        output[written] *= 1 - this.resumeFade / fadeLength;
        this.resumeFade--;
      }
      this.phase += this.step;
      const consumed = Math.floor(this.phase);
      this.head = (this.head + consumed) % this.buffer.length;
      this.length -= consumed;
      this.phase -= consumed;
    }
    this.outputFrames += written;
    return written;
  }

  stats() {
    return {
      queueMs: (this.length / this.sourceRate) * 1000,
      underruns: this.underruns,
      droppedMs: (this.droppedSamples / this.sourceRate) * 1000,
      framesPlayed: this.outputFrames,
    };
  }
}
