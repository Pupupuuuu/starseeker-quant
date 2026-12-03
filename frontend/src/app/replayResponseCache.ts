export type ReplayResponseCache = ReturnType<typeof createReplayResponseCache>;

type PendingPrefetch = { controller: AbortController; response: Promise<unknown>; consumers: number };

export function createReplayResponseCache() {
  const responses = new Map<string, unknown>();
  const prefetches = new Map<string, PendingPrefetch>();
  const maxResponses = 48;

  function write(path: string, result: unknown) {
    responses.delete(path);
    responses.set(path, result);
    if (responses.size > maxResponses) {
      const oldest = responses.keys().next();
      if (!oldest.done) responses.delete(oldest.value);
    }
  }

  function consumePrefetch<T>(path: string, pending: PendingPrefetch, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    pending.consumers += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", cancel);
        pending.consumers -= 1;
        return true;
      };
      function cancel() {
        if (!finish()) return;
        // 悬停和实际打开各自取消，最后一个使用方离开时才取消请求。
        if (pending.consumers === 0 && prefetches.get(path) === pending) {
          prefetches.delete(path);
          pending.controller.abort();
        }
        reject(signal?.reason);
      }
      signal?.addEventListener("abort", cancel, { once: true });
      void pending.response.then((result) => {
        if (finish()) resolve(result as T);
      }, (error: unknown) => {
        if (finish()) reject(error);
      });
    });
  }

  return {
    // 每个请求路径的响应类型由 replayApi 定义。
    read<T>(path: string) {
      return responses.get(path) as T | undefined;
    },
    write,
    joinPrefetch<T>(path: string, signal?: AbortSignal) {
      const pending = prefetches.get(path);
      return pending && consumePrefetch<T>(path, pending, signal);
    },
    prefetch<T>(path: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (responses.has(path)) return Promise.resolve(responses.get(path) as T);
      const existing = prefetches.get(path);
      if (existing) return consumePrefetch<T>(path, existing, signal);
      const controller = new AbortController();
      const response = load(controller.signal).then((result) => {
        if (!controller.signal.aborted) write(path, result);
        return result;
      }).finally(() => {
        if (prefetches.get(path) === pending) prefetches.delete(path);
      });
      const pending = { controller, response, consumers: 0 };
      prefetches.set(path, pending);
      return consumePrefetch<T>(path, pending, signal);
    },
  };
}
