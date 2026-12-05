/* Shared by the tests of pindeck export and pindeck layout (lib/headless.mjs): test/headless*.test.mjs.

   The tests that render need Chrome: PINDECK_TEST_CHROME=<path to Chrome> (CI sets it for the "Real Chrome"
   step). They are in three files, so that none comes near the 5 minutes a test file may take on a slow
   runner: headless.test.mjs (export), headless-layout.test.mjs (layout, failures, the docs' examples) and
   headless-quarto.test.mjs (the Quarto examples, where the quarto command is installed). */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { notesText } from "../../lib/headless.mjs";
import { parse, findSlides } from "../../lib/eids.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FRONT = path.join(ROOT, "front.mjs");
export const EXAMPLE = path.join(ROOT, "ocean-example");
export const CHROME = process.env.PINDECK_TEST_CHROME;
export const NEEDS_CHROME = { skip: !CHROME && "set PINDECK_TEST_CHROME to a Chrome or Chromium executable", timeout: 300000 };

export const tmp = (t, name = "pindeck-headless-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
/* pindeck <args>, as a program would run it: { code, stdout, stderr } */
export function pindeck(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [FRONT, ...args], {
      env: { ...process.env, PINDECK_HOME: path.join(os.tmpdir(), "pindeck-headless-home"), ...(CHROME ? { CHROME_BIN: CHROME } : {}), ...env } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
/* Every file of a folder with its SHA-256, to show that nothing in it changed */
export function hashes(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out[f] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  }
  return out;
}
export const pngSize = (file) => { const b = fs.readFileSync(file); assert.equal(b.subarray(1, 4).toString(), "PNG", file); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
/* A copy of the example deck with another index.html (or a change to it) */
export function exampleWith(t, change) {
  const dir = path.join(tmp(t), "deck");
  fs.cpSync(EXAMPLE, dir, { recursive: true });
  const file = path.join(dir, "index.html");
  const html = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, typeof change === "function" ? change(html) : change);
  return dir;
}
export const beforeClosing = (extra) => (html) => html.replace(/(\s*<!-- =+\s*CLOSING)/, `\n${extra}$1`);
/* The deck's slides as presented (hidden ones left out), from the file */
export const shownSlides = (html) => findSlides(parse(html)).filter((s) => s.attrs["data-visibility"]?.value !== "hidden");

/* Exports a deck file and checks the result: every slide, its picture at the size, its notes as written and
   as text, nothing else in the output folder, and the deck's files byte-for-byte unchanged. The manifest. */
export async function exportAndCheck(t, name, file, size = [1920, 1080]) {
  const deckDir = path.dirname(file), before = hashes(deckDir);
  const out = path.join(tmp(t), "frames");
  const r = await pindeck(["export", file, "--out", out, "--size", size.join("x"), "--json"]);
  assert.equal(r.code, 0, `${name}: ${r.stderr}`);
  assert.equal(r.stderr, "");
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.deepEqual(JSON.parse(r.stdout), manifest, "--json prints the manifest");
  assert.deepEqual([manifest.width, manifest.height], size);
  assert.ok(manifest.title, `${name}: the deck's title`);

  const html = fs.readFileSync(file, "utf8"), slides = shownSlides(html);
  assert.equal(manifest.slides.length, slides.length, `${name}: every slide`);
  manifest.slides.forEach((s, i) => {
    assert.equal(s.number, i + 1);
    for (const key of ["id", "title", "notes", "notesHtml"]) assert.equal(typeof s[key], "string", `${name} slide ${s.number}: ${key}`);
    assert.deepEqual(s.images, [`slide-${String(i + 1).padStart(3, "0")}.png`]);
    assert.deepEqual(pngSize(path.join(out, s.images[0])), size);
    // the notes as written in the deck, and as text
    const aside = slides[i].children.find((c) => c.name === "aside" && /\bnotes\b/.test(c.attrs.class?.value || ""));
    const written = aside ? html.slice(aside.contentStart, aside.closeStart).trim() : "";
    assert.equal(s.notesHtml, written, `${name} slide ${s.number}: notes as HTML`);
    assert.equal(s.notes, notesText(written));
    if (!written) assert.equal(s.notes, "");
  });
  assert.deepEqual(fs.readdirSync(out).sort(), ["manifest.json", ...manifest.slides.map((s) => s.images[0])].sort());
  assert.deepEqual(hashes(deckDir), before, `${name}: the deck's files are byte-for-byte unchanged`);
  return manifest;
}
