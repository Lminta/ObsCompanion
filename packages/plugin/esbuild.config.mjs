import esbuild from "esbuild";
import fs from "node:fs";
import process from "node:process";

const prod = process.argv[2] === "production";

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
  ],
  format: "cjs",
  target: "es2020",
  platform: "browser",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
});

if (prod) {
  await ctx.rebuild();
  await ctx.dispose();

  // Verify Android WebView safety: ensure no accidental Node.js builtin require() leaked in
  const bundle = fs.readFileSync("main.js", "utf8");
  const forbidden = /\brequire\(["'](?:node:|fs|path|child_process|crypto|http|https|os|net|tls)["']\)/;
  if (forbidden.test(bundle)) {
    console.error("ERROR: Found forbidden Node.js builtin import in plugin bundle!");
    process.exit(1);
  }
  console.log("Verified plugin bundle is Android/mobile safe (zero Node.js builtins).");
} else {
  await ctx.watch();
}
