// The demo: runs a sample through the real chop() and records what happens,
// so the page can play it back, pause it and jump to any cut.
import { chop, type ChopMode, type ChopOptions } from "./chop.ts";
import { carefulParser, naiveParser, type Note, type Parser } from "./parsers.ts";
import { sampleBytes, sampleEvents, type Sample } from "./samples.ts";

export interface Settings {
  sample: string;
  mode: ChopMode;
  seed: number;
  /** Seconds, 0 for no stall. */
  stall: number;
  stallAt: number;
  /** Byte after which the connection is cut, 0 for never. */
  drop: number;
}

export const chopOptions = (s: Settings): ChopOptions => ({
  mode: s.mode,
  seed: s.seed,
  ...(s.stall > 0 && { stall: { afterBytes: s.stallAt, seconds: s.stall } }),
  ...(s.drop > 0 && { dropAfterBytes: s.drop }),
});

/** A note, with the step of the playback at which it happened. */
export type Stamped = Note & { step: number };

export interface Run {
  bytes: Uint8Array;
  chunks: Uint8Array[];
  /** Offset where each chunk ends. */
  ends: number[];
  /** Number of chunks delivered before the stall, or -1. */
  stallStep: number;
  cutOff: boolean;
  /** Steps run from 0 to chunks.length + 1, the last being "the stream is over". */
  naive: Stamped[];
  careful: Stamped[];
}

export async function record(sample: Sample, settings: Settings): Promise<Run> {
  const arrivals = sampleEvents(sample).map((e) => new TextEncoder().encode(e));
  const chunks: Uint8Array[] = [];
  let stallStep = -1;
  const recorded = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          arrivals.forEach((a) => c.enqueue(a));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const response = await chop(recorded, {
    ...chopOptions(settings),
    sleep: async () => void (stallStep = chunks.length),
  })("sample");

  let failure: Error | undefined;
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } catch (error) {
    failure = error as Error;
  }

  const read = (make: (note: (n: Note) => void) => Parser) => {
    const notes: Stamped[] = [];
    let step = 0;
    const parser = make((n) => notes.push({ ...n, step }));
    for (const chunk of chunks) {
      step++;
      parser.push(chunk);
    }
    step++;
    parser.end(failure);
    return notes;
  };

  let end = 0;
  return {
    bytes: sampleBytes(sample),
    chunks,
    ends: chunks.map((c) => (end += c.length)),
    stallStep,
    cutOff: !!failure,
    naive: read(naiveParser),
    careful: read(carefulParser),
  };
}

export interface ByteInfo {
  /** The multi-byte character this byte belongs to. */
  char?: { start: number; size: number };
}

export interface Analysis {
  info: ByteInfo[];
  chars: { start: number; size: number; text: string }[];
  /** JSON objects as [first byte, one past the last]. */
  objects: [number, number][];
}

export function analyze(bytes: Uint8Array): Analysis {
  const info: ByteInfo[] = Array.from(bytes, () => ({}));
  const chars: Analysis["chars"] = [];
  const objects: Analysis["objects"] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte >= 0xc0) {
      const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      const char = { start: i, size };
      for (let j = i; j < i + size; j++) info[j]!.char = char;
      chars.push({ ...char, text: new TextDecoder().decode(bytes.slice(i, i + size)) });
    }
    if (inString) {
      if (byte === 0x5c) i++;
      else if (byte === 0x22) inString = false;
    } else if (byte === 0x22) inString = depth > 0;
    else if (byte === 0x7b) {
      if (depth++ === 0) start = i;
    } else if (byte === 0x7d && depth > 0 && --depth === 0) objects.push([start, i + 1]);
  }
  return { info, chars, objects };
}

export interface Cut {
  /** The cut falls before this byte. */
  at: number;
  /** Index of the chunk that ends here. */
  chunk: number;
  inChar?: { start: number; size: number; text: string };
  inJson: boolean;
}

export function cutsOf(run: Run, analysis: Analysis): Cut[] {
  return run.ends
    .map((at, chunk) => {
      const char = analysis.info[at]?.char;
      return {
        at,
        chunk,
        inChar: char && char.start < at ? analysis.chars.find((c) => c.start === char.start) : undefined,
        inJson: analysis.objects.some(([a, b]) => at > a && at < b),
      };
    })
    .filter((c) => c.at < run.bytes.length);
}

/** What the careful parser is holding on to after these bytes. */
export function heldAfter(received: Uint8Array) {
  let lead = received.length - 1;
  while (lead >= 0 && (received[lead]! & 0xc0) === 0x80) lead--;
  let whole = received.length;
  const first = received[lead] ?? 0;
  if (first >= 0xc0 && received.length - lead < (first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : 2)) whole = lead;
  const text = new TextDecoder().decode(received.slice(0, whole));
  return { bytes: received.slice(whole), line: text.slice(text.lastIndexOf("\n") + 1) };
}

export type Piece = { text: string; state: "got" | "lost" | "pending" };

/** Lines up the messages a parser got with the ones that were sent. `arrived` is how many came in whole. */
export function reply(deltas: string[], got: string[], over: boolean, arrived = 0): Piece[] {
  let next = 0;
  const found = deltas.map((delta) => {
    if (got[next] !== delta) return false;
    next++;
    return true;
  });
  const lastFound = found.lastIndexOf(true);
  return deltas.map((text, i) => ({ text, state: found[i] ? "got" : over || i < lastFound || i < arrived ? "lost" : "pending" }));
}

/** One parser's state at a step: what the pane and the line above the tape both count. */
export function tally(notes: Stamped[], step: number, deltas: string[], streamOver: boolean, arrived = 0) {
  const so = notes.filter((n) => n.step <= step);
  const got = so.flatMap((n) => (n.type === "text" ? [n.value] : []));
  const errors = so.filter((n) => n.type === "error") as Extract<Stamped, { type: "error" }>[];
  const done = so.some((n) => n.type === "done");
  const pieces = reply(deltas, got, streamOver || done, arrived);
  const lost = pieces.filter((p) => p.state === "lost").length;
  return { got: got.length, errors, done, pieces, lost };
}

/** Messages whose every byte is in. The careful parser reads each one the moment it is whole. */
export const arrivedBy = (run: Run, step: number) => run.careful.filter((n) => n.type === "text" && n.step <= step).length;

/** The result in one line, for people who cannot see the panes yet. */
export function summary(run: Run, deltas: string[], step: number): string {
  if (step === 0) return "Waiting for the first byte.";
  const over = step > run.chunks.length;
  const say = (notes: Stamped[], gone: string) => {
    const t = tally(notes, step, deltas, over, arrivedBy(run, step));
    if (t.lost) return `${t.lost} of ${deltas.length} messages ${gone}`;
    if (t.done) return "whole reply";
    return over ? "every message, but no end of reply" : "none lost so far";
  };
  return `Naive parser: ${say(run.naive, run.cutOff ? "missing, with nothing on screen to say so" : "lost")}. Careful parser: ${say(run.careful, run.cutOff ? "never arrived, and it says so" : "lost")}.`;
}
