// EQ bands/presets/response-curve maths shared by the EQ window and the graph.
//
// Backbone integration: the values and maths live in `domain/playback/eq.ts`;
// this module re-exports them for the UI and audio engine.
export {
  EQ_BANDS,
  EQ_MIN,
  EQ_MAX,
  EQ_STEP,
  EQ_PRESETS,
  EQ_BAND_SIGMA,
  normalizePreset,
  sliderFrac,
  eqOctaveAt,
  eqResponseDb,
} from '@/domain/playback/eq';
export type { PresetName } from '@/domain/playback/eq';
