// Waits out a dropped connection instead of failing the download: up to 10
// tries with growing pauses, ending a pause early when the browser reports it is
// back online or the user presses "Thử ngay".

export const MAX_RECONNECTS = 10;

export class NetworkLostError extends Error {
  constructor(tries = MAX_RECONNECTS) {
    super(`Mất kết nối mạng sau ${tries} lần thử. Kiểm tra mạng rồi bấm Thử lại.`);
    this.name = "NetworkLostError";
  }
}

/**
 * Lost connection, not a server answer: fetch's TypeError ("Failed to fetch",
 * "network error" mid-body), a stalled stream, or any failure while offline.
 * HTTP errors (403 expired link, 404, 429) are answers and keep their own handling.
 */
export function isNetworkError(error: unknown, online = true): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "NetworkLostError") return false;
  if (typeof (error as { status?: unknown }).status === "number") return false;
  if (error.name === "IdleTimeoutError" || error instanceof TypeError) return true;
  return !online;
}

/** 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s per try (about 3.5 minutes over 10 tries). */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
}

/** "Thử ngay" ends every pause that is waiting right now. */
const retryNowBus = new EventTarget();
export function retryNow() {
  retryNowBus.dispatchEvent(new Event("retry-now"));
}

function defaultOnlineTarget(): EventTarget | undefined {
  const g = globalThis as unknown as EventTarget;
  return typeof g.addEventListener === "function" ? g : undefined;
}

/** Resolves after delayMs, on the "online" event or on retryNow(); rejects when signal aborts. */
export function waitForReconnect(
  delayMs: number,
  { signal, onlineTarget = defaultOnlineTarget() }: { signal?: AbortSignal; onlineTarget?: EventTarget } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      onlineTarget?.removeEventListener("online", finish);
      retryNowBus.removeEventListener("retry-now", finish);
      signal?.removeEventListener("abort", onAbort);
    };
    const done = () => {
      finish();
      resolve();
    };
    const onAbort = () => {
      finish();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(done, delayMs);
    onlineTarget?.addEventListener("online", done);
    retryNowBus.addEventListener("retry-now", done);
    signal?.addEventListener("abort", onAbort);
  });
}

export type ReconnectOptions = {
  signal?: AbortSignal;
  /** A try failed on the network: waiting delayMs before try `attempt` (1..max). */
  onAttempt?: (attempt: number, delayMs: number) => void;
  /** The call went through again after at least one reconnect. */
  onRecovered?: () => void;
  max?: number;
  /** Injectable for tests. */
  wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  isOnline?: () => boolean;
};

/**
 * Runs fn; on a network error waits and runs it again, up to `max` reconnects.
 * The retried call itself is the connectivity check. Throws NetworkLostError
 * when every try failed; other errors pass through untouched.
 */
export async function withReconnect<T>(fn: () => Promise<T>, options: ReconnectOptions = {}): Promise<T> {
  const max = options.max ?? MAX_RECONNECTS;
  const wait = options.wait ?? ((ms, signal) => waitForReconnect(ms, { signal }));
  const isOnline =
    options.isOnline ?? (() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  let attempt = 0;
  for (;;) {
    try {
      const result = await fn();
      if (attempt > 0) options.onRecovered?.();
      return result;
    } catch (error) {
      if (options.signal?.aborted || !isNetworkError(error, isOnline())) throw error;
      attempt += 1;
      if (attempt > max) throw new NetworkLostError(max);
      const delay = reconnectDelayMs(attempt);
      options.onAttempt?.(attempt, delay);
      await wait(delay, options.signal);
    }
  }
}
