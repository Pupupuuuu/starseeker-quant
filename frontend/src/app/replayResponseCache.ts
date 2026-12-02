export type ReplayResponseCache = ReturnType<typeof createReplayResponseCache>;

export function createReplayResponseCache() {
  const responses = new Map<string, unknown>();
  const maxResponses = 48;

  return {
    // 每个请求路径的响应类型由 replayApi 定义。
    read<T>(path: string) {
      return responses.get(path) as T | undefined;
    },
    write(path: string, result: unknown) {
      responses.delete(path);
      responses.set(path, result);
      if (responses.size > maxResponses) {
        const oldest = responses.keys().next();
        if (!oldest.done) responses.delete(oldest.value);
      }
    },
  };
}
