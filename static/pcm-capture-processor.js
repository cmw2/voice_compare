class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options = {}) {
    super();
    this.bufferSize = options.processorOptions?.bufferSize || 2048;
    this.pending = new Float32Array(this.bufferSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input?.length) {
      return true;
    }

    let sourceOffset = 0;
    while (sourceOffset < input.length) {
      const writable = Math.min(this.bufferSize - this.offset, input.length - sourceOffset);
      this.pending.set(input.subarray(sourceOffset, sourceOffset + writable), this.offset);
      this.offset += writable;
      sourceOffset += writable;

      if (this.offset === this.bufferSize) {
        const pcm16 = new Int16Array(this.bufferSize);
        for (let i = 0; i < this.bufferSize; i += 1) {
          const sample = Math.max(-1, Math.min(1, this.pending[i]));
          pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
        this.port.postMessage({ pcm16 }, [pcm16.buffer]);
        this.offset = 0;
      }
    }

    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
