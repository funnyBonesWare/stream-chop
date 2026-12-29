import type { ChopOptions } from "./chop.ts";

/** Wraps the compiled chop.ts into something that can be pasted in a console. */
export function consoleSnippet(chopJs: string, options: ChopOptions): string {
  return `// Stream Chop, for your own dev site. Reload the page to remove it.
(() => {
${chopJs.replace(/^export /gm, "").trim()}

window.__realFetch ??= window.fetch.bind(window);
window.fetch = chop(window.__realFetch, ${JSON.stringify(options)});
console.log("Stream Chop is on. Send a message in your app.");
})();
`;
}
