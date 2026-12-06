// Per-frame scratch buffers.
//
// These were module-level, i.e. SHARED BY EVERY INSTANCE. That works only
// because exactly one visualizer is mounted today: a second one would overwrite
// the first's spectrogram history, its ImageData and its envelope buffers, and
// the symptom would be two scopes showing each other's frames with nothing in
// the logs. They are per-instance now, created once per mount and threaded
// through the draw calls, so a second instance is simply independent.
//
// Still reused across frames rather than reallocated — that was the point of
// hoisting them in the first place.
export interface WaveformScratch {
  spectrogram: Uint8Array[] | null;      // ring of Uint8Array rows, survives remounts in-instance
  imageData: ImageData | null;           // spectrogram ImageData
  row: Uint8ClampedArray;                // one decoded row, blitted per screen row
  freq: Uint8Array<ArrayBuffer> | null;  // getByteFrequencyData target
  time: Uint8Array<ArrayBuffer> | null;  // getByteTimeDomainData target
  waveMin: Float32Array | null;          // waveform envelope, per column
  waveMax: Float32Array | null;
  bars: Float64Array | null;             // spectrum bar levels
}

export function createScratch(): WaveformScratch {
  return {
    spectrogram: null,       // ring of Uint8Array rows, survives remounts in-instance
    imageData: null,         // spectrogram ImageData
    row: new Uint8ClampedArray(0),  // one decoded row, blitted per screen row
    freq: null,              // getByteFrequencyData target
    time: null,              // getByteTimeDomainData target
    waveMin: null,           // waveform envelope, per column
    waveMax: null,
    bars: null,              // spectrum bar levels
  };
}
