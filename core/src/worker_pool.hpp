// FreePlayer core — small fixed-size worker pool for asynchronous bridge
// methods (import, reset-from-file, cover reads).
//
// Rationale: the host invokes bridge methods from its UI thread. Anything that
// touches the filesystem or decodes audio must not run there, and a thread per
// call would let a hostile renderer spawn unbounded work. The pool is sized
// from the hardware concurrency (capped), and stop() drains the queue before
// joining so a shutdown during an import cannot free the Library under a
// running task (the Swift shell waited on its import DispatchGroup for the same
// reason, M12/Q1).
#pragma once

#include <condition_variable>
#include <cstddef>
#include <functional>
#include <mutex>
#include <queue>
#include <thread>
#include <vector>

namespace fp {

class WorkerPool {
 public:
  explicit WorkerPool(size_t threads);
  ~WorkerPool();
  WorkerPool(const WorkerPool&) = delete;
  WorkerPool& operator=(const WorkerPool&) = delete;

  void post(std::function<void()> task);
  /// Stop accepting new tasks, run what is queued, then join. Idempotent.
  void stop();

 private:
  void run();

  std::vector<std::thread> workers_;
  std::queue<std::function<void()>> tasks_;
  std::mutex mutex_;
  std::condition_variable cv_;
  bool stopping_ = false;
};

}  // namespace fp
