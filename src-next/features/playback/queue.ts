// Queue navigation helpers used by usePlayback.
//
// Backbone integration: the implementation now lives in the typed
// `domain/playback/queue.ts`; this module is the compatibility surface the UI
// hook imports. Re-exporting (rather than a second copy) is what keeps the two
// from drifting, and the behaviour suite exercises this path end-to-end.
export {
  shuffleArray,
  buildShuffleOrder,
  computeNextIndex,
  computePrevIndex,
} from '@/domain/playback/queue';
export type { PlayMode, QueueTrack } from '@/domain/playback/queue';
