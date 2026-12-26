import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const docsDir = path.join(repoRoot, "docs");

test("GitHub Pages docs/ contains all required assets and valid local references", () => {
  assert.ok(fs.existsSync(path.join(docsDir, ".nojekyll")), "missing .nojekyll");
  const html = fs.readFileSync(path.join(docsDir, "index.html"), "utf8");

  // Every relative href/src/content asset path must resolve on disk.
  const refs = [
    ...html.matchAll(/(?:href|src|content)="(\.\/[^"#?]+)"/g),
  ].map((m) => m[1]);
  assert.ok(refs.length >= 4, `expected >= 4 relative asset references in index.html, got ${refs.length}`);
  for (const rel of refs) {
    const abs = path.join(docsDir, rel.slice(2));
    assert.ok(fs.existsSync(abs), `broken asset reference: ${rel} -> ${abs}`);
  }

  // Ensure AudioWorklet file exists and registers retune-processor.
  const worklet = fs.readFileSync(path.join(docsDir, "js", "worklet-processor.js"), "utf8");
  assert.match(worklet, /registerProcessor\("retune-processor"/);

  // Confirm no raw external tracking scripts or placeholder secrets.
  assert.doesNotMatch(html, /google-analytics|gtag\(|googletagmanager|paddle\.com/i);
  assert.doesNotMatch(html, /sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}/);
});
