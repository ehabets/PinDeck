/* pindeck export of the Quarto examples (lib/headless.mjs), where the quarto command is installed. Each is
   rendered in a copy (rendering writes beside the source) and exported at a small size: what is checked is
   that every slide renders, with KaTeX or MathJax, and the notes. See test/fixtures/headless-helpers.mjs. */

import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { findExecutable } from "../lib/capabilities.mjs";
import { ROOT, CHROME, tmp, exportAndCheck } from "./fixtures/headless-helpers.mjs";

const QUARTO = findExecutable("quarto").path;
const skip = (!CHROME && "set PINDECK_TEST_CHROME to a Chrome or Chromium executable") || (!QUARTO && "quarto is not installed");

for (const name of ["quarto-katex-example", "quarto-mathjax-example"]) {
  test(`Real Chrome: pindeck export of ${name}, rendered with Quarto`, { skip, timeout: 300000 }, async (t) => {
    const dir = path.join(tmp(t), name);
    fs.cpSync(path.join(ROOT, name), dir, { recursive: true });
    execFileSync(QUARTO, ["render", "talk.qmd"], { cwd: dir, stdio: "ignore", timeout: 180000 });
    await exportAndCheck(t, name, path.join(dir, "talk.html"), [960, 540]);
  });
}
