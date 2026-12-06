// The production queue authority: domain/playback/queue-store.ts, created once.
//
// The UI used to compute next/previous/shuffle order itself (features/playback/
// queue.ts + local state) while the backbone had a tested QueueStore doing the
// same thing for its own tests. The hook now drives this store instead, so the
// shipping queue navigation is the backbone implementation.
import { QueueStore } from '@/domain/playback/queue-store';

let queue = new QueueStore();

export function getQueueStore(): QueueStore {
  return queue;
}

/** Test seam: a fresh store per hook mount (the real one is process-lifetime). */
export function __setQueueStoreForTests(next: QueueStore | null): void {
  queue = next ?? new QueueStore();
}
