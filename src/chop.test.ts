import { afterAll, describe, expect, test } from "bun:test";
import { chop, type ChopMode, type ChopOptions, type FetchLike } from "./chop.ts";
import { carefulParser, createSSEParser, naiveParser, readReply, type Note, type Parser } from "./parsers.ts";
import { sampleBytes, sampleEvents, samples } from "./samples.ts";
import { consoleSnippet } from "./snippet.ts";

const MODES: ChopMode[] = ["json", "emoji", "bytes", "glue", "random"];
const enc = new TextEncoder();

const fake = (parts: Uint8Array[], type = "text/event-stream"): FetchLike => async () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(p.slice());
        c.close();
      },
    }),
    { headers: { "content-type": type } },
  );

async function chunksOf(response: Response) {
  const out: Uint8Array[] = [];
  const reader = response.body!.getReader();
  let error: Error | undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(value);
    }
  } catch (e) {
    error = e as Error;
  }
  return { out, error };
}

const join = (c: Uint8Array[]): Uint8Array => Uint8Array.from(c.flatMap((x) => [...x]));
const boundaries = (c: Uint8Array[]) => {
  let n = 0;
  return c.slice(0, -1).map((x) => (n += x.length));
};
const insideChar = (bytes: Uint8Array, at: number) => (bytes[at]! & 0xc0) === 0x80;
function insideJson(bytes: Uint8Array, at: number) {
  const before = new TextDecoder().decode(bytes.slice(0, at));
  const line = before.slice(before.lastIndexOf("\n") + 1);
  return line.startsWith("data: {") && bytes[at] !== 0x0a;
}

// Three ways the network might have delivered it before chop sees it.
const arrivals = (i: number) => {
  const bytes = sampleBytes(samples[i]!);
  const sevens: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += 7) sevens.push(bytes.slice(at, at + 7));
  return { bytes, shapes: [[bytes], sampleEvents(samples[i]!).map((e) => enc.encode(e)), sevens] };
};

function read(make: (note: (n: Note) => void) => Parser, chunks: Uint8Array[], error?: Error) {
  const notes: Note[] = [];
  const p = make((n) => notes.push(n));
  for (const c of chunks) p.push(c);
  p.end(error);
  return {
    text: notes.flatMap((n) => (n.type === "text" ? [n.value] : [])).join(""),
    errors: notes.filter((n) => n.type === "error").length,
    notes,
  };
}

describe("cutting", () => {
  for (const mode of MODES) {
    test(`${mode}: 200 seeds give back the same bytes, with the promised cuts`, async () => {
      for (let seed = 0; seed < 200; seed++) {
        const { bytes, shapes } = arrivals(seed % samples.length);
        const shape = shapes[Math.floor(seed / samples.length) % shapes.length]!;
        const { out, error } = await chunksOf(await chop(fake(shape), { mode, seed })("/"));
        expect(error).toBeUndefined();
        expect<Uint8Array>(join(out)).toEqual(bytes);
        const at = boundaries(out);
        if (mode === "emoji") expect(at.some((b) => insideChar(bytes, b))).toBe(true);
        if (mode === "json") expect(at.some((b) => insideJson(bytes, b))).toBe(true);
        if (mode === "bytes") expect(out.length).toBe(bytes.length);
        if (mode === "glue") expect(out.length).toBe(1);
      }
    }, 60000);
  }

  test("the same seed cuts the same way; random cuts do not depend on arrival", async () => {
    const { shapes } = arrivals(0);
    const run = async (shape: Uint8Array[]) => boundaries((await chunksOf(await chop(fake(shape), { mode: "random", seed: 9 })("/"))).out);
    expect(await run(shapes[0]!)).toEqual(await run(shapes[0]!));
    const whole = await run(shapes[0]!);
    const split = await run(shapes[2]!);
    expect(whole.every((b) => split.includes(b))).toBe(true);
  });

  test("hanging up delivers exactly that many bytes, then fails", async () => {
    const { bytes, shapes } = arrivals(0);
    for (const mode of [...MODES, "none" as const]) {
      const { out, error } = await chunksOf(await chop(fake(shapes[1]!), { mode, dropAfterBytes: 137 })("/"));
      expect<Uint8Array>(join(out)).toEqual(bytes.slice(0, 137));
      expect(error?.name).toBe("TypeError");
    }
  });

  test("stalls once, for the time asked", async () => {
    for (const mode of [...MODES, "none" as const]) {
      const waits: number[] = [];
      const { bytes, shapes } = arrivals(0);
      const { out } = await chunksOf(
        await chop(fake(shapes[1]!), { mode, stall: { afterBytes: 100, seconds: 3 }, sleep: async (ms) => void waits.push(ms) })("/"),
      );
      expect(waits).toEqual([3000]);
      expect<Uint8Array>(join(out)).toEqual(bytes);
    }
  });
});

describe("parsers", () => {
  for (const mode of [...MODES, "none" as const]) {
    test(`careful reads every sample fully in ${mode}`, async () => {
      for (let seed = 0; seed < 30; seed++) {
        for (let i = 0; i < samples.length; i++) {
          const { out } = await chunksOf(await chop(fake(arrivals(i).shapes[1]!), { mode, seed })("/"));
          const got = read(carefulParser, out);
          expect(got.text).toBe(samples[i]!.deltas.join(""));
          expect(got.errors).toBe(0);
        }
      }
    }, 60000);
  }

  for (const mode of ["json", "emoji"] as const) {
    test(`naive visibly fails in ${mode}`, async () => {
      for (let seed = 0; seed < 30; seed++) {
        for (let i = 0; i < samples.length; i++) {
          const { out } = await chunksOf(await chop(fake(arrivals(i).shapes[1]!), { mode, seed })("/"));
          const got = read(naiveParser, out);
          expect(got.errors).toBeGreaterThan(0);
          expect(got.text).not.toBe(samples[i]!.deltas.join(""));
        }
      }
    });
  }

  test("naive is fine on the recording as it is", () => {
    const got = read(naiveParser, arrivals(0).shapes[1]!);
    expect(got.text).toBe(samples[0]!.deltas.join(""));
    expect(got.errors).toBe(0);
  });

  test("careful handles CRLF, CR, comments, no space and multi-line data, byte by byte", () => {
    const raw = ': hi\r\ndata:{"choices":\r\ndata: [{"delta":{"content":"é"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = enc.encode(raw);
    const got = read(carefulParser, [...bytes].map((b) => Uint8Array.of(b)));
    expect(got.text).toBe("é");
    expect(got.errors).toBe(0);
  });
});

describe("line endings and endings", () => {
  const eventsOf = (raw: string, size: number) => {
    const out: string[] = [];
    const parser = createSSEParser((d) => out.push(d));
    const bytes = enc.encode(raw);
    for (let i = 0; i < bytes.length; i += size) parser.push(bytes.slice(i, i + size));
    return out;
  };

  test("LF, CRLF and CR give the same events, however they are cut", () => {
    for (const nl of ["\n", "\r\n", "\r"]) {
      const raw = ["\uFEFFdata: é", "data", "data:  b", "id: 1", ": note", "", "data: last", "", ""].join(nl);
      for (let size = 1; size <= 40; size++) expect(eventsOf(raw, size)).toEqual(["é\n\n b", "last"]);
    }
  });

  test("an event with no blank line after it is dropped, as the standard says", () => {
    expect(eventsOf("data: a\n\ndata: b\n", 3)).toEqual(["a"]);
  });
});

describe("failures and clean-up", () => {
  const broken = (): FetchLike => async () => {
    let sent = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent) c.error(new Error("source broke"));
          else c.enqueue(enc.encode("data: é\n\n"));
          sent = true;
        },
      }),
      { status: 201, headers: { "content-type": "text/event-stream", "x-kept": "yes" } },
    );
  };

  test("a broken source passes on every byte it sent, then its own error, in every mode", async () => {
    for (const mode of [...MODES, "none" as const]) {
      const response = await chop(broken(), { mode })("/");
      expect(response.status).toBe(201);
      expect(response.headers.get("x-kept")).toBe("yes");
      const { out, error } = await chunksOf(response);
      expect(new TextDecoder().decode(join(out))).toBe("data: é\n\n");
      expect(error?.message).toBe("source broke");
    }
  });

  test("cancelling during a stall clears its timer", async () => {
    const real = globalThis.clearTimeout;
    let cleared = 0;
    globalThis.clearTimeout = ((t?: Timer) => {
      if (t !== undefined) cleared++;
      real(t);
    }) as typeof clearTimeout;
    try {
      const response = await chop(fake([enc.encode("data: a\n\n")]), { mode: "none", stall: { afterBytes: 0, seconds: 60 } })("/");
      const reader = response.body!.getReader();
      const pending = reader.read();
      await Bun.sleep(5);
      await reader.cancel();
      expect((await pending).done).toBe(true);
      expect(cleared).toBe(1);
    } finally {
      globalThis.clearTimeout = real;
    }
  });
});

describe("against a local SSE server", () => {
  let cancelled = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/json") return Response.json({ ok: "é🚀" });
      const events = sampleEvents(samples[0]!);
      let i = 0;
      return new Response(
        new ReadableStream({
          async pull(c) {
            await Bun.sleep(2);
            if (path === "/forever") c.enqueue(enc.encode(events[0]!));
            else if (i < events.length) c.enqueue(enc.encode(events[i++]!));
            else c.close();
          },
          cancel() {
            cancelled++;
          },
        }),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    },
  });
  const url = (p: string) => `http://localhost:${server.port}${p}`;
  afterAll(() => server.stop(true));

  test("same final bytes in every mode", async () => {
    for (const mode of MODES) {
      const response = await chop(fetch, { mode, seed: 3 })(url("/sse"));
      expect(response.status).toBe(200);
      expect(response.url).toBe(url("/sse"));
      expect<Uint8Array>(join((await chunksOf(response)).out)).toEqual(sampleBytes(samples[0]!));
    }
  });

  test("abort() still stops it, in every mode and during a stall", async () => {
    const cases: ChopOptions[] = [...MODES.map((mode) => ({ mode })), { mode: "none", stall: { afterBytes: 1, seconds: 60 } }];
    for (const options of cases) {
      const controller = new AbortController();
      const response = await chop(fetch, options)(url("/forever"), { signal: controller.signal });
      setTimeout(() => controller.abort(), 25);
      const { error } = await chunksOf(response);
      expect(error?.name).toBe("AbortError");
    }
  });

  test("cancelling the reader reaches the server", async () => {
    const before = cancelled;
    const response = await chop(fetch, { mode: "bytes" })(url("/forever"));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(50);
    expect(cancelled).toBeGreaterThan(before);
  });

  test("non-streamed responses are the very same object", async () => {
    let original: Response | undefined;
    const spy: FetchLike = async (i, init) => (original = await fetch(i, init));
    const response = await chop(spy, { mode: "bytes" })(url("/json"));
    expect(response).toBe(original!);
    expect(await response.json()).toEqual({ ok: "é🚀" });
  });

  test("readReply reports a whole reply, a cut one and a quiet one", async () => {
    let text = "";
    let quiet = 0;
    const whole = await readReply(await chop(fetch, { mode: "emoji" })(url("/sse")), { onText: (t) => (text += t) });
    expect(whole.complete).toBe(true);
    expect(text).toBe(samples[0]!.deltas.join(""));
    const cut = await readReply(await chop(fetch, { dropAfterBytes: 120 })(url("/sse")), { onText: () => {} });
    expect(cut.complete).toBe(false);
    await readReply(await chop(fetch, { mode: "none", stall: { afterBytes: 1, seconds: 0.15 } })(url("/sse")), {
      onText: () => {},
      onQuiet: () => quiet++,
      quietMs: 50,
    });
    expect(quiet).toBe(1);
  });

  test("the console snippet runs on its own and cuts window.fetch", async () => {
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(new URL("./chop.ts", import.meta.url)).text());
    const window: { fetch: FetchLike } = { fetch: (i, init) => fetch(i, init) };
    new Function("window", "console", consoleSnippet(js, { mode: "bytes" }))(window, { log() {} });
    const { out } = await chunksOf(await window.fetch(url("/sse")));
    expect(out.length).toBe(sampleBytes(samples[0]!).length);
    expect<Uint8Array>(join(out)).toEqual(sampleBytes(samples[0]!));
  });

  test("chop.ts has no imports", async () => {
    expect(await Bun.file(new URL("./chop.ts", import.meta.url)).text()).not.toMatch(/^\s*import\s/m);
  });
});

describe("the demo's recording", async () => {
  const { record, analyze, cutsOf, heldAfter, reply } = await import("./run.ts");
  const base = { sample: "release", mode: "emoji", seed: 1, stall: 0, stallAt: 100, drop: 0 } as const;

  test("finds the emoji cut and what the careful parser holds there", async () => {
    const run = await record(samples[0]!, base);
    const cut = cutsOf(run, analyze(run.bytes)).find((c) => c.inChar)!;
    expect(cut.inChar!.text).toBe("🚀");
    expect(heldAfter(run.bytes.slice(0, cut.at)).bytes.length).toBe(cut.at - cut.inChar!.start);
  });

  test("records the stall and the hang-up", async () => {
    const run = await record(samples[0]!, { ...base, stall: 2, drop: 300 });
    expect(run.stallStep).toBeGreaterThan(0);
    expect(run.cutOff).toBe(true);
    expect(run.ends.at(-1)).toBe(300);
    expect(run.careful.at(-1)!.type).toBe("error");
  });

  test("marks lost and pending messages", () => {
    expect(reply(["a", "b", "c", "d"], ["a", "c"], false).map((p) => p.state)).toEqual(["got", "lost", "got", "pending"]);
  });
});

describe("the line above the tape", async () => {
  const { record, summary, tally } = await import("./run.ts");
  const base = { sample: "release", mode: "none", seed: 7, stall: 0, stallAt: 100, drop: 0 } as const;
  const total = samples[0]!.deltas.length;
  const at = async (patch: object) => {
    const run = await record(samples[0]!, { ...base, ...patch });
    return { run, last: run.chunks.length + 1 };
  };

  test("counts lost messages the way the parsers received them", async () => {
    const { run, last } = await at({ mode: "emoji" });
    const lost = total - read(naiveParser, run.chunks).notes.filter((n) => n.type === "text").length;
    expect(lost).toBeGreaterThan(0);
    expect(tally(run.naive, last, samples[0]!.deltas, true).lost).toBe(lost);
    expect(summary(run, samples[0]!.deltas, last)).toBe(`Naive parser: ${lost} of ${total} messages lost. Careful parser: whole reply.`);
  });

  test("says what never arrived after a hang-up", async () => {
    const { run, last } = await at({ drop: 400 });
    const missing = total - read(carefulParser, run.chunks).notes.filter((n) => n.type === "text").length;
    expect(summary(run, samples[0]!.deltas, last)).toBe(
      `Naive parser: ${missing} of ${total} messages missing, with nothing on screen to say so. Careful parser: ${missing} of ${total} messages never arrived, and it says so.`,
    );
  });

  test("counts a lost message as soon as its last byte is in", async () => {
    const { run } = await at({ mode: "bytes" });
    expect(summary(run, samples[0]!.deltas, run.chunks.length - 5)).toContain(`Naive parser: ${total} of ${total} messages lost.`);
  });

  test("claims nothing early", async () => {
    const { run } = await at({});
    expect(summary(run, samples[0]!.deltas, 0)).toBe("Waiting for the first byte.");
    expect(summary(run, samples[0]!.deltas, 2)).toBe("Naive parser: none lost so far. Careful parser: none lost so far.");
  });
});
