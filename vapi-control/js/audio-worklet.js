import { StreamingPcmQueue } from "./audio-queue.js";

class ListenPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = null;
    this.stream = 0;
    this.playbackReported = false;
    this.framesSinceReport = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === "reset") {
        this.stream = data.stream;
        this.queue = null;
      } else if (data.type === "configure") {
        this.stream = data.stream;
        this.queue = new StreamingPcmQueue(data.sampleRate, sampleRate);
        this.playbackReported = false;
        this.framesSinceReport = 0;
      } else if (data.type === "samples" && data.stream === this.stream && this.queue) {
        const dropped = this.queue.droppedSamples;
        this.queue.push(data.samples);
        if (this.queue.droppedSamples !== dropped) this.report("buffer");
      }
    };
  }

  report(event) {
    if (this.queue) this.port.postMessage({ event, stream: this.stream, ...this.queue.stats() });
  }

  process(_inputs, outputs) {
    const output = outputs[0]?.[0];
    if (!output || !this.queue) return true;
    const underruns = this.queue.underruns;
    const written = this.queue.render(output);
    if (written > 0 && !this.playbackReported) {
      this.playbackReported = true;
      this.report("playback");
    } else if (this.queue.underruns !== underruns) {
      this.report("buffer");
    }
    this.framesSinceReport += output.length;
    if (this.framesSinceReport >= sampleRate) {
      this.framesSinceReport = 0;
      this.report("stats");
    }
    return true;
  }
}

registerProcessor("vapi-listen-pcm", ListenPcmProcessor);
