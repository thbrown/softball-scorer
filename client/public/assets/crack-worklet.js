/**
 * Measures how loud the (already filtered) microphone is, every 5 ms.
 * This is a plain file, not bundled, because the audio thread loads it by address.
 */
class CrackMeter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.hop = Math.round(sampleRate * 0.005);
    this.energy = 0;
    this.count = 0;
    this.levels = [];
    this.startedAt = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) {
      return true;
    }
    for (let i = 0; i < channel.length; i++) {
      if (this.count === 0 && this.levels.length === 0) {
        this.startedAt = currentTime + i / sampleRate;
      }
      this.energy += channel[i] * channel[i];
      if (++this.count === this.hop) {
        this.levels.push(
          20 * Math.log10(Math.sqrt(this.energy / this.hop) + 1e-6)
        );
        this.energy = 0;
        this.count = 0;
        if (this.levels.length === 20) {
          this.port.postMessage({
            startedAt: this.startedAt,
            sentAt: currentTime + i / sampleRate,
            levels: this.levels,
          });
          this.levels = [];
        }
      }
    }
    return true;
  }
}

registerProcessor('crack-meter', CrackMeter);
