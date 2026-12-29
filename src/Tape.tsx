import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { Analysis, Cut } from "./run.ts";

const hex = (b: number) => b.toString(16).toUpperCase().padStart(2, "0");
const show = (b: number) => (b === 0x0a ? "↵" : b === 0x20 ? "·" : b === 0x0d ? "␍" : String.fromCharCode(b));

/** The bytes themselves. They never change during playback. */
const Strip = memo(function Strip({ bytes, analysis, w }: { bytes: Uint8Array; analysis: Analysis; w: number }) {
  return (
    <>
      {Array.from(bytes, (b, i) => (
        <div key={i} className={analysis.info[i]!.char ? "cell wide" : b === 0x0a || b === 0x20 ? "cell faint" : "cell"} style={{ left: i * w, width: w }}>
          <span className="ch">{analysis.info[i]!.char ? "" : show(b)}</span>
          <span className="hx">{hex(b)}</span>
        </div>
      ))}
      {analysis.objects.map(([a, b]) => (
        <div key={a} className="object" style={{ left: a * w + 3, width: (b - a) * w - 6 }} />
      ))}
      {Array.from({ length: Math.ceil(bytes.length / 10) }, (_, i) => (
        <span key={i} className="offset" style={{ left: i * 10 * w }}>
          {i * 10}
        </span>
      ))}
    </>
  );
});

/** A multi-byte character over its bytes. Sliced in two when a cut falls inside. */
const Glyph = memo(function Glyph({ text, start, size, splitAt, w }: { text: string; start: number; size: number; splitAt?: number; w: number }) {
  const centre = splitAt === undefined ? (start + size / 2) * w : splitAt * w;
  return (
    <>
      <div className="span" style={{ left: start * w + 3, width: size * w - 6 }} />
      <div className={splitAt === undefined ? "glyph" : "glyph split"} style={{ left: centre - 22 }}>
        <span>{text}</span>
        {splitAt !== undefined && <span>{text}</span>}
      </div>
    </>
  );
});

export interface TapeProps {
  bytes: Uint8Array;
  analysis: Analysis;
  cuts: Cut[];
  /** Bytes that have arrived. */
  shown: number;
  selected: number | null;
  playing: boolean;
  /** Changes when a new recording starts. */
  runId: string;
  /** Bumped to bring the selected cut into view. */
  reveal: number;
  dropAt?: number;
  stallAt?: number;
  onSelect: (at: number) => void;
}

function useCellWidth() {
  const query = "(max-width: 640px)";
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const change = () => setNarrow(m.matches);
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  return narrow ? 21 : 24;
}

function Tape(props: TapeProps) {
  const { bytes, analysis, cuts, shown, selected, playing, runId, reveal, onSelect } = props;
  const w = useCellWidth();
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ left: 0, width: 1 });
  const width = bytes.length * w;
  const visible = useMemo(() => cuts.filter((c) => c.at <= shown), [cuts, shown]);
  const marked = (c: Cut) => !!c.inChar || c.inJson;

  const measure = () => {
    const el = scroller.current;
    if (el) setView({ left: el.scrollLeft, width: el.clientWidth });
  };
  useEffect(() => {
    measure();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [w]);

  useLayoutEffect(() => {
    scroller.current!.scrollLeft = 0;
  }, [runId]);

  // Follow the head while the reply streams in.
  useLayoutEffect(() => {
    const el = scroller.current!;
    if (playing) el.scrollLeft = shown * w - el.clientWidth * 0.66;
  }, [shown, playing, w]);

  useEffect(() => {
    const el = scroller.current!;
    if (!reveal || selected === null) return;
    const x = selected * w;
    if (x < el.scrollLeft + 60 || x > el.scrollLeft + el.clientWidth - 60) el.scrollLeft = x - el.clientWidth * 0.4;
  }, [reveal, w]);

  // With a cut every few bytes, only the split characters are worth flagging.
  const dense = cuts.length > bytes.length / 4;

  // Flags over the marked cuts, spaced so they never overlap. Characters first.
  const flags = useMemo(() => {
    const placed: { at: number; text: string }[] = [];
    const room = (at: number) => placed.every((p) => Math.abs(p.at - at) * w >= 96);
    for (const c of visible) if (c.inChar && room(c.at)) placed.push({ at: c.at, text: `inside ${c.inChar.text}` });
    for (const c of visible) if (!dense && !c.inChar && c.inJson && room(c.at)) placed.push({ at: c.at, text: "inside JSON" });
    return placed;
  }, [visible, dense, w]);

  const step = (to: Cut | undefined) => to && onSelect(to.at);
  const onKey = (e: KeyboardEvent) => {
    const pool = e.shiftKey ? cuts.filter(marked) : cuts;
    const from = selected ?? 0;
    if (e.key === "ArrowRight") step(pool.find((c) => c.at > from) ?? undefined);
    else if (e.key === "ArrowLeft") step(pool.findLast((c) => c.at < from));
    else if (e.key === "Home") step(cuts[0]);
    else if (e.key === "End") step(cuts.at(-1));
    else return;
    e.preventDefault();
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const x = (e.clientX - e.currentTarget.getBoundingClientRect().left) / w;
    let best: Cut | undefined;
    for (const c of cuts) if (!best || Math.abs(c.at - x) < Math.abs(best.at - x)) best = c;
    step(best);
  };

  const jump = (e: MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const el = scroller.current!;
    el.scrollLeft = ((e.clientX - box.left) / box.width) * width - el.clientWidth / 2;
  };

  return (
    <div className="tape-wrap">
      <div
        className="tape"
        ref={scroller}
        onScroll={measure}
        onKeyDown={onKey}
        tabIndex={0}
        role="group"
        aria-label={`Tape of ${bytes.length} bytes, ${cuts.length} cuts. Left and right arrows move between cuts, with Shift only cuts inside a character or JSON object.`}
      >
        <div className={dense ? "reel dense" : "reel"} style={{ width }} onClick={onClick} aria-hidden="true">
          <div className="leader" />
          <Strip bytes={bytes} analysis={analysis} w={w} />
          {analysis.chars.map((c) => (
            <Glyph key={c.start} text={c.text} start={c.start} size={c.size} w={w} splitAt={visible.find((x) => x.at > c.start && x.at < c.start + c.size)?.at} />
          ))}
          <div className="veil" style={{ left: shown * w }} />
          {visible.map((c) => (
            <div key={c.at} className={`cut${marked(c) ? " marked" : ""}${c.at === selected ? " selected" : ""}`} style={{ left: c.at * w }} />
          ))}
          {flags.map((f) => (
            <span key={f.at} className={f.at === selected ? "flag selected" : "flag"} style={{ left: f.at * w }}>
              {f.text}
            </span>
          ))}
          {props.stallAt !== undefined && (
            <span className="event" style={{ left: props.stallAt * w }}>
              stall
            </span>
          )}
          {props.dropAt !== undefined && <div className="severed" style={{ left: props.dropAt * w }}><span>connection cut</span></div>}
          {playing && <div className="head" style={{ left: shown * w }} />}
        </div>
      </div>

      <div className="overview" onClick={jump} aria-hidden="true">
        <svg viewBox={`0 0 ${bytes.length} 20`} preserveAspectRatio="none">
          <rect className="arrived" x="0" y="0" width={shown} height="20" />
          {visible.map((c) => (
            <line key={c.at} className={marked(c) ? "marked" : ""} x1={c.at} x2={c.at} y1={marked(c) ? 0 : 6} y2="20" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        <div className="window" style={{ left: `${(view.left / width) * 100}%`, width: `${Math.min(100, (view.width / width) * 100)}%` }} />
      </div>
    </div>
  );
}

// The clock ticks every frame; the tape only changes when a chunk lands.
export default memo(Tape);
