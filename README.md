# Stream Chop

Stream Chop is a free page and a small helper that cut a streamed AI reply in the wrong places, so frontend developers can see how their stream parser copes.

**[Open the live demo](https://stream-chop.sahilsiddiqui.xyz)**, or run it locally with `bun install` and `bun run dev`.

## Why it exists

The network may cut a streamed reply anywhere: inside a JSON object, inside an emoji, or between `data:` and its text. A local server rarely does, so a parser can work on your machine and fail in production. Stream Chop sends the same reply through a naive parser and a careful one, so the difference is visible.

## Using the page

The page plays a hand-written sample reply into two panes. The naive parser decodes each chunk on its own and expects whole lines. The careful parser is the one in `src/parsers.ts`, and its code is shown on the page.

- Pick a way to cut above the tape: As recorded, Cut mid-JSON, Cut mid-emoji, One byte at a time, Glue into one, or Random cuts.
- Each red line on the tape is a cut. Click one to see what each parser received before and after it.
- Play, pause, restart, or move between cuts with Previous cut and Next cut.
- Stall the stream for a number of seconds, or cut the connection after a byte, to see what a parser does when the reply goes quiet or drops.
- The settings live in the URL. Copy link to this case sends a failing case to someone else.

## Using chop in your own app

`chop(fetch, options)` returns a fetch whose streamed replies are cut the way you ask. Copy `src/chop.ts` into your project. It has no imports, so it works as one file. Then:

```ts
import { chop } from "./chop";

// Cut streams in development only, never for real users.
const chatFetch = process.env.NODE_ENV === "development"
  ? chop(fetch, { mode: "emoji", seed: 7 })
  : fetch;
const response = await chatFetch("/api/chat", { method: "POST", body });
```

Options:

- `mode`: `"none"`, `"json"`, `"emoji"`, `"bytes"`, `"glue"` or `"random"`. The default is `"random"`.
- `seed`: a number, so a failing run can be replayed. The default is 1.
- `stall`: `{ afterBytes, seconds }`. The stream goes silent once, after that many bytes.
- `dropAfterBytes`: hangs up after that many bytes. The reader then gets a `TypeError`.
- `delayMs`: a pause between chunks, so you can watch your UI update.
- `match`: decides which responses are cut. By default, content types that contain `event-stream`, `ndjson`, `jsonl` or `stream+json`.
- `sleep`: how to wait. Replace it in tests to skip real time.

Apart from `dropAfterBytes`, `chop` never changes the bytes, only where they are cut. The page also has a console snippet for a dev site. Paste it, send a message, and it replaces `window.fetch` until you reload.

## The careful parser

`createSSEParser` in `src/parsers.ts` reads the `data:` lines of a server-sent event stream and calls back once per event. It:

- keeps one text decoder, so a character split across chunks is read whole;
- waits for the end of each line, so a line split across chunks is joined;
- accepts LF, CRLF and CR line endings;
- ignores comment lines and the `event`, `id` and `retry` fields;
- joins the `data:` lines of one event with a newline;
- drops an event that has no blank line after it, as the standard says.

`readReply(response, { onText, onQuiet, quietMs })` uses it with `fetch`. It reads `choices[0].delta.content`, stops at `[DONE]`, and reports the reply as incomplete if the connection was cut or the stream ended without `[DONE]`. It calls `onQuiet` after `quietMs` without bytes (default 5000), and it closes the connection when it stops.

## What it does not do

- It only cuts `fetch`. It does not touch `EventSource`, `XMLHttpRequest`, or a copy of `fetch` that code saved before `chop` ran.
- It does not call any AI service. The samples are hand-written, and `src/samples.ts` says so.
- The careful parser reads one message shape and the `[DONE]` end marker. If your API sends another shape, change the message reading in `src/parsers.ts`.
- The returned body is not a byte stream, so `getReader({ mode: "byob" })` throws.
- `json` mode finds objects by counting braces. Stray braces in text that is not JSON can move the cuts. The bytes stay correct.
- Nothing in `chop` checks where it runs. Keep it out of production builds.
- It is not published as an npm package.
- It has been tested in Chrome only.

## Running and testing

```
bun install
bun run dev        # start the dev server
bun run build      # static output in dist/
bun run preview    # serve dist/ locally
bun run typecheck  # TypeScript check, no output
bun run test       # runs bun test ./src
```

The tests cover the cutting modes, the parsers, hang-ups, stalls, `abort()`, and a local SSE server. Open an issue or a pull request if you want to change something. Run `bun run typecheck` and `bun run test` first. Keep `src/chop.ts` free of imports, since people copy it as one file, and a test checks this.

## The main technical choice

The main choice is to cut the real response stream, not a recorded copy of it. `chop` splits each arriving chunk at byte offsets it picks. For emoji it uses the UTF-8 lead bytes to find multi-byte characters, and for JSON it counts braces. The stream reads nothing ahead of the reader (`highWaterMark: 0`), so a connection cut by `dropAfterBytes` delivers exactly the bytes before the cut.

## Licence

[MIT](LICENSE)

Built by [Sahil Siddiqui](https://sahilsiddiqui.xyz/), senior frontend developer.
