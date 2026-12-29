// Two ways to read the same stream.

export type Note =
  | { type: "text"; value: string }
  | { type: "error"; value: string; got?: string }
  | { type: "done" };

export interface Parser {
  push(bytes: Uint8Array): void;
  /** The stream is over. Pass the error if the connection failed. */
  end(error?: Error): void;
}

const contentOf = (data: string): string => JSON.parse(data)?.choices?.[0]?.delta?.content ?? "";

/** The version that works on your machine. */
export function naiveParser(note: (n: Note) => void): Parser {
  return {
    push(bytes) {
      const chunk = new TextDecoder().decode(bytes); // assumes whole characters
      for (const line of chunk.split("\n")) {
        // assumes whole lines
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6);
        if (data === "[DONE]") note({ type: "done" });
        else {
          try {
            note({ type: "text", value: contentOf(data) });
          } catch (error) {
            note({ type: "error", value: (error as Error).message, got: data });
          }
        }
      }
    },
    end(error) {
      if (error) note({ type: "error", value: `Uncaught ${error.name}: ${error.message}` });
    },
  };
}

// careful:start
// Reads the data of each event. The event, id and retry fields are ignored.
export function createSSEParser(onData: (data: string) => void) {
  const decoder = new TextDecoder(); // one decoder for the whole stream
  let buffer = ""; // the line that has not ended yet
  let data: string[] = []; // data lines of the event that has not ended yet
  let afterCR = false; // the last character was "\r", so a "\n" now belongs to it

  const readLine = (line: string) => {
    if (line === "") {
      if (data.length) onData(data.join("\n"));
      data = [];
    } else if (line.startsWith("data:")) {
      data.push(line.slice(line[5] === " " ? 6 : 5));
    } else if (line === "data") {
      data.push(""); // no colon means an empty value
    }
  };

  return {
    push(bytes: Uint8Array) {
      // stream: true keeps half a character until the rest arrives
      let text = decoder.decode(bytes, { stream: true });
      if (!text) return;
      if (afterCR && text[0] === "\n") text = text.slice(1);
      afterCR = text.endsWith("\r");
      buffer += text;
      let end: RegExpExecArray | null;
      while ((end = /\r\n|\r|\n/.exec(buffer))) {
        readLine(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
      }
    },
    // Nothing to flush: by the standard, an event with no blank line after it is dropped.
  };
}

export async function readReply(
  response: Response,
  { onText, onQuiet, quietMs = 5000 }: { onText: (text: string) => void; onQuiet?: () => void; quietMs?: number },
): Promise<{ complete: boolean; problem?: string }> {
  if (!response.ok || !response.body) return { complete: false, problem: `HTTP ${response.status}` };
  let complete = false;
  let problem: string | undefined;
  const parser = createSSEParser((data) => {
    if (data === "[DONE]") {
      complete = true;
      return;
    }
    let text: string | undefined;
    try {
      text = JSON.parse(data)?.choices?.[0]?.delta?.content;
    } catch {
      problem = "A message was not valid JSON";
    }
    if (text) onText(text);
  });
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (!complete) {
      clearTimeout(timer);
      timer = setTimeout(() => onQuiet?.(), quietMs);
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(value);
    }
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    problem = (error as Error).message;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {}); // close the connection if we stopped early
  }
  // No [DONE] means the reply was cut short, even if nothing threw.
  return { complete: complete && !problem, problem };
}
// careful:end

export function carefulParser(note: (n: Note) => void): Parser {
  let finished = false;
  const parser = createSSEParser((data) => {
    if (data === "[DONE]") {
      finished = true;
      note({ type: "done" });
      return;
    }
    try {
      note({ type: "text", value: contentOf(data) });
    } catch (error) {
      note({ type: "error", value: (error as Error).message, got: data });
    }
  });
  return {
    push: (bytes) => parser.push(bytes),
    end(error) {
      if (!finished) {
        note({ type: "error", value: `The reply is incomplete: ${error ? "the connection was cut" : "the stream ended"} before [DONE]. Text so far is kept.` });
      }
    },
  };
}
