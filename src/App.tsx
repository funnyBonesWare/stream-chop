import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import chopJs from "virtual:chop-js";
import chopSource from "./chop.ts?raw";
import type { ChopMode } from "./chop.ts";
import parserSource from "./parsers.ts?raw";
import { analyze, arrivedBy, chopOptions, cutsOf, heldAfter, record, summary, tally, type Cut, type Run, type Settings, type Stamped } from "./run.ts";
import { sampleBytes, samples, type Sample } from "./samples.ts";
import { consoleSnippet } from "./snippet.ts";
import Tape from "./Tape.tsx";

const MODES: [ChopMode, string, string][] = [
  ["none", "As recorded", "One whole message per chunk, as a local server tends to send it."],
  ["json", "Cut mid-JSON", "A cut inside every JSON object."],
  ["emoji", "Cut mid-emoji", "A cut inside every character made of more than one byte."],
  ["bytes", "One byte at a time", "Every byte arrives alone."],
  ["glue", "Glue into one", "Nothing arrives until the end, then all at once."],
  ["random", "Random cuts", "Sizes from the seed. The same seed cuts the same way."],
];
const PLAY_MS = 9000;
const DEFAULTS: Settings = { sample: samples[0]!.id, mode: "none", seed: 7, stall: 0, stallAt: 200, drop: 0 };
const carefulSource = parserSource.split("// careful:start\n")[1]!.split("// careful:end")[0]!.trim();

function fromUrl(): Settings {
  const q = new URLSearchParams(location.search);
  const sample = samples.find((s) => s.id === q.get("sample")) ?? samples[0]!;
  const length = sampleBytes(sample).length;
  const int = (key: string, fallback: number, max: number) => {
    const n = Number(q.get(key) ?? NaN);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
  };
  return {
    sample: sample.id,
    mode: MODES.find(([m]) => m === q.get("cut"))?.[0] ?? DEFAULTS.mode,
    seed: int("seed", DEFAULTS.seed, 999999),
    stall: int("stall", 0, 60),
    stallAt: int("at", DEFAULTS.stallAt, length - 1),
    drop: int("drop", 0, length - 1),
  };
}

function toUrl(s: Settings) {
  const q = new URLSearchParams();
  if (s.sample !== DEFAULTS.sample) q.set("sample", s.sample);
  if (s.mode !== DEFAULTS.mode) q.set("cut", s.mode);
  if (s.seed !== DEFAULTS.seed) q.set("seed", String(s.seed));
  if (s.stall) {
    q.set("stall", String(s.stall));
    q.set("at", String(s.stallAt));
  }
  if (s.drop) q.set("drop", String(s.drop));
  history.replaceState(null, "", q.size ? `?${q}` : location.pathname);
}

function useReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const change = () => setReduced(m.matches);
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  return reduced;
}

/** When each step happens, in milliseconds from the start. */
function timeline(run: Run, stallSeconds: number): number[] {
  const times = [0];
  run.ends.forEach((end, i) => {
    const stalled = run.stallStep >= 0 && i >= run.stallStep ? stallSeconds * 1000 : 0;
    times.push((end / run.bytes.length) * PLAY_MS + stalled);
  });
  times.push(times.at(-1)! + 300);
  return times;
}

interface Loaded {
  id: string;
  settings: Settings;
  sample: Sample;
  run: Run;
}

export default function App() {
  const [settings, setSettings] = useState(fromUrl);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState("");

  useEffect(() => {
    toUrl(settings);
    let current = true;
    const sample = samples.find((s) => s.id === settings.sample)!;
    record(sample, settings).then(
      (run) => current && setLoaded({ id: JSON.stringify(settings), settings, sample, run }),
      (error: Error) => current && setFailed(error.message),
    );
    return () => void (current = false);
  }, [settings]);

  const change = (patch: Partial<Settings>) =>
    setSettings((old) => {
      const next = { ...old, ...patch };
      const length = sampleBytes(samples.find((s) => s.id === next.sample)!).length;
      return { ...next, stallAt: Math.min(next.stallAt, length - 1), drop: Math.min(next.drop, length - 1) };
    });

  return (
    <>
      <header className="masthead page">
        <h1>
          Stream <span>Chop</span>
        </h1>
        <p>The network may cut a streamed reply anywhere. Your laptop rarely does. Cut this one and see which parser survives.</p>
        <nav>
          <a href="#use">Use it on your app</a>
          <a href="#careful">Careful parser code</a>
        </nav>
      </header>
      <main>
        {failed && (
          <p className="page fail" role="alert">
            The recording could not be played: {failed}. Reload the page to try again.
          </p>
        )}
        {loaded ? <Bench loaded={loaded} settings={settings} change={change} /> : !failed && <p className="page">Threading the tape…</p>}
        <Use settings={settings} />
      </main>
      <footer className="page">The replies here are samples written by hand. Nothing is sent anywhere: the streams run inside this page.
        <br />
        Built by <a href="https://sahilsiddiqui.xyz/">Sahil Siddiqui</a>. The code is on <a href="https://github.com/funnyBonesWare/stream-chop">GitHub</a>.
      </footer>
    </>
  );
}

function Bench({ loaded, settings, change }: { loaded: Loaded; settings: Settings; change: (p: Partial<Settings>) => void }) {
  const { run, sample, id } = loaded;
  const reduced = useReducedMotion();
  const analysis = useMemo(() => analyze(run.bytes), [run]);
  const cuts = useMemo(() => cutsOf(run, analysis), [run, analysis]);
  const times = useMemo(() => timeline(run, loaded.settings.stall), [run]);
  const total = times.at(-1)!;
  const last = times.length - 1;
  // In JSON mode the point is the object; otherwise show a split character first.
  const firstMarked = (loaded.settings.mode === "json" ? undefined : cuts.find((c) => c.inChar?.size === 4) ?? cuts.find((c) => c.inChar)) ?? cuts.find((c) => c.inJson);

  const [clock, setClock] = useState({ id, ms: reduced ? total : 0, playing: !reduced });
  const [picked, setPicked] = useState<{ id: string; at: number } | null>(null);
  const [reveal, setReveal] = useState(0);

  // A new recording starts from the top, or shows its end if motion is reduced.
  if (clock.id !== id) setClock({ id, ms: reduced ? total : 0, playing: !reduced });
  const fresh = clock.id === id;
  const ms = !fresh ? 0 : reduced && clock.playing ? total : clock.ms;
  const playing = fresh && clock.playing && !reduced;
  const now = ms;

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let previous = performance.now();
    const tick = (time: number) => {
      const passed = Math.max(0, time - previous);
      previous = time;
      setClock((c) => {
        const next = Math.min(total, c.ms + passed);
        return { ...c, ms: next, playing: next < total };
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, id, total]);

  let step = 0;
  while (step < last && times[step + 1]! <= now) step++;
  const over = step === last;
  const chunksIn = Math.min(step, run.chunks.length);
  const shown = chunksIn ? run.ends[chunksIn - 1]! : 0;

  const selected = picked?.id === id ? picked.at : (firstMarked?.at ?? cuts[0]?.at ?? null);
  const cut = cuts.find((c) => c.at === selected && c.at <= shown);

  // When the reply has finished, go back to the first damaged spot.
  useEffect(() => {
    if (over) setReveal((n) => n + 1);
  }, [over, id]);

  const select = useCallback(
    (at: number) => {
      const chunk = cuts.find((c) => c.at === at)!.chunk;
      setPicked({ id, at });
      setClock({ id, ms: times[chunk + 1]!, playing: false });
      setReveal((n) => n + 1);
    },
    [cuts, times, id],
  );
  const play = () => {
    if (reduced) {
      // No motion: step forward one chunk at a time.
      const next = over ? 1 : step + 1;
      setPicked(cuts[next - 1] ? { id, at: cuts[next - 1]!.at } : picked);
      setClock({ id, ms: times[Math.min(next, last)]!, playing: false });
      setReveal((n) => n + 1);
    } else setClock({ id, ms: over ? 0 : ms, playing: !playing });
  };
  const replay = () => {
    setPicked(null);
    setClock({ id, ms: reduced ? total : 0, playing: !reduced });
  };
  const choose = (mode: ChopMode) => (mode === settings.mode ? replay() : change({ mode }));

  const at = (k: number) => cuts.findIndex((c) => c.at === k);
  // Stepping reaches every cut in the recording; choosing one moves the playback there.
  const before = cuts.findLast((c) => c.at < (cut ? cut.at : 0));
  const after = cuts.find((c) => c.at > (cut ? cut.at : 0));
  const stalling = run.stallStep >= 0 && step === run.stallStep && !over;
  const quiet = stalling ? Math.max(0, Math.floor((now - times[step]!) / 1000)) : null;

  return (
    <>
      <div className="controls page">
        <div className="modes" role="group" aria-label="How to cut the stream">
          {MODES.map(([mode, label]) => (
            <button key={mode} aria-pressed={settings.mode === mode} onClick={() => choose(mode)}>
              {label}
            </button>
          ))}
        </div>
        <div className="failures">
          <label>
            Sample
            <select value={settings.sample} onChange={(e) => change({ sample: e.target.value })}>
              {samples.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <NumberField label="Seed" value={settings.seed} min={0} max={999999} onChange={(seed) => change({ seed })} />
          <span className="group">
            <label className="check">
              <input type="checkbox" checked={settings.stall > 0} onChange={(e) => change({ stall: e.target.checked ? 3 : 0 })} />
              Stall
            </label>
            {settings.stall > 0 && (
              <>
                <NumberField label="seconds" value={settings.stall} min={1} max={60} onChange={(stall) => change({ stall })} />
                <NumberField label="after byte" value={settings.stallAt} min={1} max={run.bytes.length - 1} onChange={(stallAt) => change({ stallAt })} />
              </>
            )}
          </span>
          <span className="group">
            <label className="check">
              <input type="checkbox" checked={settings.drop > 0} onChange={(e) => change({ drop: e.target.checked ? Math.floor(run.bytes.length * 0.6) : 0 })} />
              Cut the connection
            </label>
            {settings.drop > 0 && <NumberField label="after byte" value={settings.drop} min={1} max={run.bytes.length - 1} onChange={(drop) => change({ drop })} />}
          </span>
        </div>
        <p className="mode-note">
          {MODES.find(([m]) => m === settings.mode)![2]} <span>On the tape, a red line is a cut and a grey bar is one JSON object.</span>
        </p>
        {/* Not a live region: the announcements below already say it once. */}
        <p className="result">
          {summary(run, sample.deltas, step)} <a href="#panes">See both panes</a>
        </p>
      </div>

      <section className="bench" aria-label="The tape">
        <Tape
          bytes={run.bytes}
          analysis={analysis}
          cuts={cuts}
          shown={shown}
          selected={cut ? selected : null}
          playing={playing}
          runId={id}
          reveal={reveal}
          stallAt={run.stallStep > 0 && step >= run.stallStep ? run.ends[run.stallStep - 1] : undefined}
          dropAt={over && run.cutOff ? shown : undefined}
          onSelect={select}
        />
        <div className="transport page">
          <button className="primary" onClick={play}>
            {reduced ? (over ? "Step from the start" : "Next chunk") : playing ? "Pause" : over ? "Play again" : "Play"}
          </button>
          {reduced ? (
            <button onClick={() => { setPicked(null); setClock({ id, ms: total, playing: false }); }}>Show the whole reply</button>
          ) : (
            <button onClick={replay}>Restart</button>
          )}
          <button disabled={!before} onClick={() => before && select(before.at)}>
            Previous cut
          </button>
          <button disabled={!after} onClick={() => after && select(after.at)}>
            Next cut
          </button>
          <CopyButton label="Copy link to this case" text={() => location.href} />
          <span className="count">
            byte {shown} of {run.bytes.length} · {chunksIn} {chunksIn === 1 ? "chunk" : "chunks"}
          </span>
        </div>
      </section>

      <div className="below">
      <Inspector run={run} cut={cut} number={cut ? at(cut.at) + 1 : 0} waiting={cuts.length > 0} length={run.bytes.length} change={change} />

      <div className="panes page" id="panes">
        <Pane
          title="Naive parser"
          how="Decodes each chunk alone and expects whole lines."
          notes={run.naive}
          step={step}
          sample={sample}
          over={over}
          quiet={quiet}
          naive
          arrived={arrivedBy(run, step)}
          cutOff={run.cutOff}
        />
        <Pane
          title="Careful parser"
          how="Keeps one decoder, buffers the unfinished line, checks for the end."
          notes={run.careful}
          step={step}
          sample={sample}
          over={over}
          quiet={quiet}
        />
      </div>
      </div>
      <Announce run={run} step={step} over={over} total={sample.deltas.length} picked={cut && picked?.id === id ? `Cut ${at(cut.at) + 1}, before byte ${cut.at}, ${whereOf(run, cut)}.` : ""} />
    </>
  );
}

function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const valid = /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max;
  return (
    <label>
      {label}
      <input
        type="number"
        inputMode="numeric"
        value={text}
        min={min}
        max={max}
        aria-invalid={!valid}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (/^\d+$/.test(e.target.value) && n >= min && n <= max) onChange(n);
        }}
        onBlur={() => setText(String(value))}
      />
      {!valid && (
        <span className="invalid">
          {min} to {max}
        </span>
      )}
    </label>
  );
}

/** A chunk as the naive parser decodes it: broken characters and newlines made visible. */
function Decoded({ bytes, keep }: { bytes: Uint8Array; keep: "start" | "end" }) {
  let text = new TextDecoder().decode(bytes);
  const chars = [...text];
  if (chars.length > 64) text = keep === "end" ? `…${chars.slice(-64).join("")}` : `${chars.slice(0, 64).join("")}…`;
  return (
    <code>
      {text.split(/(\uFFFD+|\n)/).map((part, i) =>
        part === "\n" ? (
          <span key={i} className="nl">↵</span>
        ) : part.startsWith("\uFFFD") ? (
          <mark key={i}>{part}</mark>
        ) : (
          part
        ),
      )}
    </code>
  );
}

function outcome(notes: Stamped[], step: number) {
  const here = notes.filter((n) => n.step === step);
  const texts = here.filter((n) => n.type === "text") as Extract<Stamped, { type: "text" }>[];
  const errors = here.filter((n) => n.type === "error") as Extract<Stamped, { type: "error" }>[];
  const out: string[] = [];
  if (errors.length) out.push(`${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors[0]!.value}`);
  if (texts.length === 1) out.push(`the text ${JSON.stringify(texts[0]!.value)}`);
  if (texts.length > 1) out.push(`${texts.length} pieces of text`);
  if (here.some((n) => n.type === "done")) out.push("the end marker");
  return out.length ? out.join(", and ") : "nothing, and no error";
}

function whereOf(run: Run, cut: Cut) {
  if (cut.inChar) return `inside ${cut.inChar.text}, after byte ${cut.at - cut.inChar.start} of ${cut.inChar.size}`;
  if (cut.inJson) return "inside a JSON object";
  return heldAfter(run.bytes.slice(0, cut.at)).line ? "in the middle of a line" : "between lines";
}

const Inspector = memo(function Inspector({ run, cut, number, waiting, length, change }: { run: Run; cut?: Cut; number: number; waiting: boolean; length: number; change: (p: Partial<Settings>) => void }) {
  if (!cut) {
    return (
      <div className="inspector page empty">
        <p>{waiting ? "Waiting for the cut. It appears here as soon as it arrives." : "This case has no cut: everything arrives in one chunk. Pick another way to cut."}</p>
      </div>
    );
  }
  const step = cut.chunk + 1;
  const first = run.chunks[cut.chunk]!;
  const second = run.chunks[cut.chunk + 1];
  const held = heldAfter(run.bytes.slice(0, cut.at));
  return (
    <div className="inspector page">
      <h2>
        Cut {number}, before byte {cut.at}: <em className={cut.inChar || cut.inJson ? "damage" : ""}>{whereOf(run, cut)}</em>
      </h2>
      <div className="received">
        <div>
          <h3>The naive parser got</h3>
          <p className="chunk">
            <Decoded bytes={first} keep="end" />
          </p>
          <p>From this chunk: {outcome(run.naive, step)}.</p>
          {second && (
            <>
              <p className="chunk">
                <Decoded bytes={second} keep="start" />
              </p>
              <p>From the next one: {outcome(run.naive, step + 1)}.</p>
            </>
          )}
        </div>
        <div>
          <h3>The careful parser held on to</h3>
          <p className="chunk">
            {held.line || held.bytes.length ? (
              <>
                <code>{held.line.length > 64 ? `…${held.line.slice(-64)}` : held.line}</code>
                {held.bytes.length > 0 && <code className="half">{Array.from(held.bytes, (b) => b.toString(16).toUpperCase()).join(" ")}</code>}
              </>
            ) : (
              <code className="none">nothing, the line was complete</code>
            )}
          </p>
          <p>From this chunk: {outcome(run.careful, step)}.</p>
          {second && <p>After the next one: {outcome(run.careful, step + 1)}.</p>}
          <p className="here">
            {cut.at < length && (
              <>
                <button onClick={() => change({ stall: 3, stallAt: cut.at, drop: 0 })}>Stall at this cut</button>
                <button onClick={() => change({ drop: cut.at, stall: 0 })}>Cut the connection here</button>
              </>
            )}
          </p>
        </div>
      </div>
    </div>
  );
});

const Pane = memo(function Pane({ title, how, notes, step, sample, over, quiet, naive, arrived, cutOff }: { title: string; how: string; notes: Stamped[]; step: number; sample: Sample; over: boolean; quiet: number | null; naive?: boolean; arrived?: number; cutOff?: boolean }) {
  const { got, errors, done, pieces, lost } = tally(notes, step, sample.deltas, over, arrived);
  // The naive parser notices nothing when the stream simply fails, so it keeps "typing".
  const typing = !done && (naive || !over);
  return (
    <section className={errors.length || lost ? "pane broken" : "pane"} aria-label={title}>
      <h2>{title}</h2>
      <p className="how">{how}</p>
      <p className="tally">
        <strong>{got}</strong> of {sample.deltas.length} messages
        {lost > 0 && <span className="bad">{!naive ? `${lost} never arrived` : over && cutOff ? `${lost} missing` : `${lost} lost`}</span>}
        {errors.length > 0 && (
          <span className="bad">
            {errors.length} {errors.length === 1 ? "error" : "errors"}
          </span>
        )}
        {done && !lost && !errors.length && <span className="good">whole reply</span>}
      </p>
      <p className="reply">
        {step === 0 && <span className="waiting">Waiting for the first byte.</span>}
        {pieces.map((p, i) => (p.state === "got" ? <span key={i}>{p.text}</span> : p.state === "lost" ? <del key={i}>{p.text}</del> : null))}
        {step > 0 && typing && <span className="caret" aria-hidden="true" />}
      </p>
      {lost > 0 && errors.length === 0 && <p className="silent">No error was thrown. The text just went missing.</p>}
      {naive && over && cutOff && !done && (
        <p className="silent">
          On screen, the cursor just stays and no message appears. The naive code does not handle the network error below, so in an app it would only show in the developer console.
        </p>
      )}
      {quiet !== null && (
        <p className="quiet">{naive ? "Still showing a cursor. It cannot tell a slow reply from a dead one." : `No bytes for ${quiet} s. The reply is not finished.`}</p>
      )}
      {errors.length > 0 && (
        <ul className="errors">
          {/* The last error is how the stream ended, so it is always shown. */}
          {(errors.length > 3 ? [errors[0]!, errors[1]!, errors.at(-1)!] : errors).map((e, i) => (
            <li key={i}>
              {e.value}
              {e.got !== undefined && <code>{e.got}</code>}
            </li>
          ))}
          {errors.length > 3 && <li className="more">and {errors.length - 3} more</li>}
        </ul>
      )}
    </section>
  );
});

/** Screen readers hear a first failure once per parser, the result once, and each cut they move to. */
function Announce({ run, step, over, total, picked }: { run: Run; step: number; over: boolean; total: number; picked: string }) {
  const failedAt = (notes: Stamped[]) => notes.find((n): n is Extract<Stamped, { type: "error" }> => n.type === "error" && n.step <= step);
  const count = (notes: Stamped[]) => notes.filter((n) => n.type === "text").length;
  const naive = failedAt(run.naive);
  const careful = failedAt(run.careful);
  return (
    <div className="sr">
      <p aria-live="polite">{picked}</p>
      <p aria-live="polite">{naive ? `Naive parser error: ${naive.value}` : ""}</p>
      <p aria-live="polite">{careful ? `Careful parser: ${careful.value}` : ""}</p>
      <p aria-live="polite">{over ? `Stream over. Naive parser got ${count(run.naive)} of ${total} messages, careful parser ${count(run.careful)}.` : ""}</p>
    </div>
  );
}

function CopyButton({ label, text }: { label: string; text: () => string }) {
  const [said, setSaid] = useState("");
  const timer = useRef(0);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text());
      setSaid("Copied");
    } catch {
      setSaid("Copy failed. Select it and copy by hand.");
    }
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaid(""), 2500);
  };
  return (
    <button onClick={copy}>
      <span role="status">{said || label}</span>
    </button>
  );
}

function Use({ settings }: { settings: Settings }) {
  const idle = settings.mode === "none";
  const options = chopOptions(idle ? { ...settings, mode: "random" } : settings);
  const snippet = consoleSnippet(chopJs, options);
  return (
    <>
      <section className="use page" id="use">
        <h2>Use it on your own app</h2>
        <p className="lede">
          One function, <code>chop(fetch, options)</code>, gives back a fetch whose streamed replies are cut your way. It does not change the bytes, only where they are cut, unless you ask it to cut the
          connection. Streamed means a content type of event stream or JSON lines; pass <code>match</code> for anything else.
          {idle && " The tape above adds no cuts of its own, so the code here uses random cuts."}
        </p>
        <div className="ways">
          <div>
            <h3>In your code</h3>
            <p>Copy the one TypeScript file, with no imports, into your project. Then:</p>
            <pre tabIndex={0}>{`import { chop } from "./chop";

// Cut streams in development only, never for real users.
const chatFetch = process.env.NODE_ENV === "development"
  ? chop(fetch, ${JSON.stringify(options)})
  : fetch;
const response = await chatFetch("/api/chat", { method: "POST", body });`}</pre>
            <CopyButton label="Copy chop.ts" text={() => chopSource} />
            <details>
              <summary>Read chop.ts</summary>
              <pre tabIndex={0}>{chopSource}</pre>
            </details>
          </div>
          <div>
            <h3>In the console of your dev site</h3>
            <p>
              Paste it, then send a message in your app. It replaces <code>window.fetch</code> until you reload. It does not touch EventSource, XMLHttpRequest, or code that kept its own copy of fetch.
            </p>
            <CopyButton label="Copy console snippet" text={() => snippet} />
            <details>
              <summary>Read the snippet</summary>
              <pre tabIndex={0}>{snippet}</pre>
            </details>
          </div>
        </div>
      </section>
      <section className="use page" id="careful">
        <h2>The careful parser</h2>
        <p className="lede">The careful pane runs on createSSEParser. readReply shows how to use it with fetch: it reads the message shape used in these samples, reports whether [DONE] arrived, and calls onQuiet after five silent seconds unless you set quietMs. If your API sends another shape or end marker, change those lines.</p>
        <CopyButton label="Copy the parser" text={() => carefulSource} />
        <pre tabIndex={0} className="listing">{carefulSource}</pre>
      </section>
    </>
  );
}
