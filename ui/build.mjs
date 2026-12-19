import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.join(__dirname, "src", "template.html");
const cssPath = path.join(__dirname, "src", "dashboard.css");
const entryPath = path.join(__dirname, "src", "dashboard.js");
const outDir = path.join(__dirname, "dist");
const outPath = path.join(outDir, "dashboard.html");

const result = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  format: "iife",
  minify: true,
  write: false,
  target: ["es2020"],
  legalComments: "none",
});

const jsBundle = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const css = fs.readFileSync(cssPath, "utf8").trim();
const template = fs.readFileSync(templatePath, "utf8");

// Use replacer functions so '$' sequences in minified JS/CSS are never interpreted.
const html = template
  .replace("/*__DSH_CSS__*/", () => css)
  .replace("/*__DSH_JS__*/", () => jsBundle);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outPath, html, "utf8");

const bytes = Buffer.byteLength(html, "utf8");
console.log(`Built ${outPath} (${(bytes / 1024).toFixed(1)} KB)`);
