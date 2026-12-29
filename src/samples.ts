// Hand-written sample replies in the common server-sent events shape.
// They were not produced by any model or service.

export interface Sample {
  id: string;
  name: string;
  /** Text deltas, one per message. */
  deltas: string[];
}

export const samples: Sample[] = [
  {
    id: "release",
    name: "Release note",
    deltas: ["Done ", "🚀 ", "The fix ", "is live. ", "I checked ", "the café ", "menu page ", "✅ ", "and the ", "prices ", "show in € ", "again. ", "One thing ", "to watch: ", "the cache ", "takes ", "a minute ", "to clear ", "🕐"],
  },
  {
    id: "travel",
    name: "Three languages",
    deltas: ["Here is ", "“good morning” ", "three ways:\n", "🇯🇵 ", "おはよう", "ございます\n", "🇮🇳 ", "सुप्रभात\n", "🇫🇷 ", "Bonjour, ", "très ", "simple ", "☀️"],
  },
  {
    id: "code",
    name: "Code help",
    deltas: ["Your loop ", "stops early ", "— the test ", "uses ", "`i < n - 1`. ", "Use ", "`i < n` ", "instead:\n", "for (let i = 0; ", "i < n; i++) ", "{ sum += a[i]; }\n", "That’s it ", "👍"],
  },
];

export function sampleEvents(sample: Sample): string[] {
  const events = sample.deltas.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  return [...events, "data: [DONE]\n\n"];
}

export function sampleBytes(sample: Sample): Uint8Array {
  return new TextEncoder().encode(sampleEvents(sample).join(""));
}
