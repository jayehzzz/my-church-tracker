// Only the caller stops waiting. A timed-out mutation can still finish remotely.
export function requestTimeout(defaultMs, makeError = () => new Error("Convex request timed out")) {
  return async function withTimeout(promise, timeoutMs = defaultMs) {
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(makeError()), timeoutMs);
      });
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
