// Stream Chop: a fetch whose streamed replies arrive cut the hard way.
// One file, no imports. It changes where the bytes are cut, never the bytes
// themselves. The one exception is dropAfterBytes, which hangs up early.
//
//   const badFetch = chop(fetch, { mode: "emoji", seed: 7 });
//
// For development only. Nothing here checks where it runs, so keep the call
// behind your own development check and out of your production build.

export type ChopMode =
  | "none" // leave the chunks as they arrive
  | "json" // cut inside every JSON object
  | "emoji" // cut inside every multi-byte character
  | "bytes" // one byte per chunk
  | "glue" // hold everything, deliver one chunk at the end
  | "random"; // seeded random sizes, so a failure can be replayed

export interface ChopOptions {
  mode?: ChopMode;
  seed?: number;
  /** Go silent once, after this many bytes. */
  stall?: { afterBytes: number; seconds: number };
  /** Cut the connection after this many bytes. */
  dropAfterBytes?: number;
  /** Pause between chunks, so you can watch your UI update. */
  delayMs?: number;
  /** Which responses to cut. By default: server-sent events and JSON lines. */
  match?: (response: Response) => boolean;
  /** How to wait. Replace it in tests to skip real time. */
  sleep?: (ms: number) => Promise<void>;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const STREAMED = /event-stream|ndjson|jsonl|stream\+json/i;

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Returns a function that takes each arriving chunk and says where to cut it. */
export function createCutter(mode: ChopMode, seed = 1): (chunk: Uint8Array) => number[] {
  const random = seeded(seed);
  const pick = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
  let position = 0; // bytes seen so far
  let next = pick(1, 24); // next random cut, counted from the start of the stream
  let depth = 0;
  let inString = false;
  let escaped = false;

  return (chunk) => {
    const cuts: number[] = [];
    const length = chunk.length;
    if (mode === "bytes") {
      for (let i = 1; i < length; i++) cuts.push(i);
    } else if (mode === "random") {
      while (next < position + length) {
        if (next > position) cuts.push(next - position);
        next += pick(1, 24);
      }
    } else if (mode === "emoji") {
      for (let i = 0; i < length; i++) {
        const lead = chunk[i]!;
        if (lead < 0xc0) continue;
        const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
        const last = Math.min(i + size, length) - 1;
        // A lead byte at the very end is already cut by the chunk boundary.
        if (last > i) cuts.push(pick(i + 1, last));
      }
    } else if (mode === "json") {
      let start = -1; // where the open object began, if it began in this chunk
      for (let i = 0; i < length; i++) {
        const byte = chunk[i]!;
        if (depth === 0) {
          if (byte === 0x7b) {
            depth = 1;
            start = i;
          }
        } else if (inString) {
          if (escaped) escaped = false;
          else if (byte === 0x5c) escaped = true;
          else if (byte === 0x22) inString = false;
          else if (byte === 0x0a) {
            // JSON strings cannot hold a raw newline, so this was not JSON.
            inString = false;
            depth = 0;
            start = -1;
          }
        } else if (byte === 0x22) inString = true;
        else if (byte === 0x7b) depth++;
        else if (byte === 0x7d && --depth === 0) {
          if (start >= 0) cuts.push(pick(start + 1, i));
          start = -1;
        }
      }
      if (depth > 0 && start >= 0 && start + 1 < length) cuts.push(pick(start + 1, length - 1));
    }
    position += length;
    return cuts;
  };
}

export function chop(fetchFn: FetchLike, options: ChopOptions = {}): FetchLike {
  const match = options.match ?? ((r: Response) => STREAMED.test(r.headers.get("content-type") ?? ""));
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (!response.body || !match(response)) return response;
    const signal = init?.signal ?? (typeof Request !== "undefined" && input instanceof Request ? input.signal : null);
    const chopped = new Response(chopStream(response.body, options, signal), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    Object.defineProperties(chopped, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
    });
    return chopped;
  };
}

export function chopStream(
  source: ReadableStream<Uint8Array>,
  options: ChopOptions = {},
  signal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  const { mode = "random", seed = 1, stall, dropAfterBytes, delayMs = 0 } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((done) => {
        wake = done;
        timer = setTimeout(done, ms);
      }));
  const reader = source.getReader();
  const cutter = createCutter(mode, seed);
  const queue: Uint8Array[] = [];
  let held: Uint8Array[] = []; // glue mode only
  let arrived = 0;
  let delivered = 0;
  let stalled = false;
  let ended = false;
  let failure: { error: unknown } | undefined; // the source broke; passed on after its last bytes
  let stopped = false;
  let onAbort: (() => void) | undefined;

  const stop = () => {
    stopped = true;
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    wake?.();
  };

  // Split one arriving chunk at the cutter's points, and where we stall or hang up.
  const enqueue = (chunk: Uint8Array, start: number) => {
    const points = new Set(cutter(chunk));
    for (const at of [stall?.afterBytes, dropAfterBytes]) {
      if (at !== undefined && at > start && at < start + chunk.length) points.add(at - start);
    }
    let from = 0;
    for (const to of [...points].sort((a, b) => a - b).concat(chunk.length)) {
      if (to > from) queue.push(chunk.slice(from, to));
      from = to;
    }
  };

  const release = () => {
    if (!held.length) return;
    const all = new Uint8Array(held.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of held) {
      all.set(c, at);
      at += c.length;
    }
    held = [];
    enqueue(all, arrived - all.length);
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (!signal) return;
        onAbort = () => {
          if (stopped) return;
          stop();
          controller.error(signal.reason);
          reader.cancel(signal.reason).catch(() => {});
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort);
      },
      async pull(controller) {
        try {
          if (dropAfterBytes !== undefined && delivered >= dropAfterBytes) {
            stop();
            reader.cancel().catch(() => {});
            controller.error(new TypeError("network error (connection cut by Stream Chop)"));
            return;
          }
          while (!queue.length && !ended) {
            const { value, done } = await reader.read().catch((error: unknown) => {
              failure = { error };
              return { value: undefined, done: true as const };
            });
            if (stopped) return;
            if (done) ended = true;
            else if (mode === "glue") {
              held.push(value);
              arrived += value.length;
              if (dropAfterBytes !== undefined && arrived >= dropAfterBytes) release();
              else if (stall && !stalled && arrived >= stall.afterBytes) release();
            } else {
              enqueue(value, arrived);
              arrived += value.length;
            }
          }
          if (ended) release();
          const piece = queue.shift();
          if (!piece) {
            if (failure) throw failure.error;
            stop();
            controller.close();
            return;
          }
          if (stall && !stalled && delivered >= stall.afterBytes) {
            stalled = true;
            await sleep(stall.seconds * 1000);
          }
          if (delayMs > 0 && !stopped) await sleep(delayMs);
          if (stopped) return;
          delivered += piece.length;
          controller.enqueue(piece);
        } catch (error) {
          if (stopped) return;
          stop();
          reader.cancel(error).catch(() => {}); // if sleep failed, the source is still open
          controller.error(error);
        }
      },
      cancel(reason) {
        stop();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }, // nothing is read ahead, so hanging up never loses delivered bytes
  );
}
