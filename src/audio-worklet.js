// Chạy trong luồng âm thanh: trộn về mono, hạ mẫu xuống 16 kHz, đổi sang PCM 16-bit.
class PcmDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.out = new Int16Array(1600); // gửi mỗi ~100 ms
    this.outIdx = 0;
    this.level = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const len = input[0].length;
    const ch = input.length;

    for (let i = 0; i < len; i++) {
      // trộn các kênh
      let s = 0;
      for (let c = 0; c < ch; c++) s += input[c][i];
      s /= ch;
      this.level = Math.max(this.level * 0.9995, Math.abs(s));

      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, s));
        this.out[this.outIdx++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.outIdx === this.out.length) {
          this.port.postMessage({ pcm: this.out.buffer.slice(0), level: this.level });
          this.outIdx = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-downsampler', PcmDownsampler);
