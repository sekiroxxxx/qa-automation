import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
// Import real renderer modules and the host in a Node-only process. No GUI,
// generated dist-electron modules or user data directories are used.
const src = new URL("../src/", import.meta.url).href;
export const hooks = registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && ctx.parentURL?.startsWith(src)) {
      const base = spec.replace(/\.js$/, "");
      for (const ext of [".ts", ".tsx"]) {
        const url = new URL(base + ext, ctx.parentURL);
        if (existsSync(url)) return { url: url.href, shortCircuit: true };
      }
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith(src) && url.endsWith(".css"))
      return { format: "module", shortCircuit: true, source: "" };
    if (url.startsWith(src) && /\.tsx?$/.test(url)) {
      const text = readFileSync(new URL(url), "utf8");
      const source = ts.transpileModule(text, {
        fileName: url,
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
      return { format: "module", shortCircuit: true, source };
    }
    return next(url, ctx);
  },
});
