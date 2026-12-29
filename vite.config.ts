import react from "@vitejs/plugin-react";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithOxc, type Plugin } from "vite";

// chop.ts with its types removed, for the console snippet.
function chopJs(): Plugin {
  const file = fileURLToPath(new URL("./src/chop.ts", import.meta.url));
  return {
    name: "chop-js",
    resolveId: (id) => (id === "virtual:chop-js" ? "\0chop-js" : undefined),
    async load(id) {
      if (id !== "\0chop-js") return;
      this.addWatchFile(file);
      const { code } = await transformWithOxc(await readFile(file, "utf8"), file);
      return `export default ${JSON.stringify(code)}`;
    },
  };
}

export default defineConfig({ plugins: [react(), chopJs()] });
