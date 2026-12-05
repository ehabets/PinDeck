/* pindeck export and pindeck layout (lib/headless.mjs): without the editor, a login or a backend.

   The tests that render need Chrome: PINDECK_TEST_CHROME=<path to Chrome> (CI sets it for the "Real Chrome"
   step). The Quarto examples are exported only where the quarto command is installed. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { notesText, cropPng, runChrome } from "../lib/headless.mjs";
import { findExecutable } from "../lib/capabilities.mjs";
import { parse, findSlides } from "../lib/eids.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FRONT = path.join(ROOT, "front.mjs");
const EXAMPLE = path.join(ROOT, "ocean-example");
const CHROME = process.env.PINDECK_TEST_CHROME;
const NEEDS_CHROME = { skip: !CHROME && "set PINDECK_TEST_CHROME to a Chrome or Chromium executable", timeout: 300000 };
const QUARTO = findExecutable("quarto").path;

const tmp = (t, name = "pindeck-headless-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/* A stand-in Chrome that quits without output on its first `fail` runs, then prints a page with a result */
function flakyChrome(dir, fail) {
  const exe = path.join(dir, "chrome"), count = path.join(dir, "runs");
  fs.writeFileSync(exe, `#!${process.execPath}\nconst fs = require("node:fs"), f = ${JSON.stringify(count)};\n` +
    `const n = (fs.existsSync(f) ? +fs.readFileSync(f, "utf8") : 0) + 1;\nfs.writeFileSync(f, String(n));\n` +
    `if (n > ${fail}) process.stdout.write('<html><body><script id="__pindeck_headless" type="application/json">{"run":' + n + '}</script></body></html>\\n');\n`,
  { mode: 0o755 });
  return { exe, runs: () => +fs.readFileSync(count, "utf8") };
}
test("A Chrome run that quits before its output is complete is tried again, up to 3 times", async (t) => {
  const once = flakyChrome(tmp(t), 1);
  assert.deepEqual(await runChrome(once.exe, "http://127.0.0.1:9/deck/", { width: 640, height: 360 }), { run: 2 });
  const always = flakyChrome(tmp(t), 99);
  await assert.rejects(runChrome(always.exe, "http://127.0.0.1:9/deck/", { width: 640, height: 360 }), /exited early/);
  assert.equal(always.runs(), 3);
});
/* pindeck <args>, as a program would run it: { code, stdout, stderr } */
function pindeck(args, env = {}) {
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
function hashes(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out[f] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  }
  return out;
}
const pngSize = (file) => { const b = fs.readFileSync(file); assert.equal(b.subarray(1, 4).toString(), "PNG", file); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
/* A copy of the example deck with another index.html (or a change to it) */
function exampleWith(t, change) {
  const dir = path.join(tmp(t), "deck");
  fs.cpSync(EXAMPLE, dir, { recursive: true });
  const file = path.join(dir, "index.html");
  const html = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, typeof change === "function" ? change(html) : change);
  return dir;
}
const beforeClosing = (extra) => (html) => html.replace(/(\s*<!-- =+\s*CLOSING)/, `\n${extra}$1`);
/* The deck's slides as presented (hidden ones left out), from the file */
const shownSlides = (html) => findSlides(parse(html)).filter((s) => s.attrs["data-visibility"]?.value !== "hidden");

/* ---- Without Chrome ---------------------------------------------------------------------------------- */

test("notes as plain text: line breaks where the HTML breaks lines, markup removed, entities decoded", () => {
  assert.equal(notesText(""), "");
  assert.equal(notesText("One line\n   continued in the source."), "One line continued in the source.");
  assert.equal(notesText("First.<br>Second &mdash; with <em>emphasis</em> &amp; more.<br/>Third"),
    "First.\nSecond — with emphasis & more.\nThird");
  assert.equal(notesText("<p>A paragraph.</p>\n<p>Another.</p><ul><li>one</li><li>two</li></ul>"), "A paragraph.\nAnother.\none\ntwo");
  assert.equal(notesText("Keep \\(x^2\\) as written &#8212; &unknown; stays"), "Keep \\(x^2\\) as written — &unknown; stays");
});

test("cropPng: the top left of a PNG, in height only and in both directions", () => {
  // a 6x4 RGBA picture, every row with another filter type, each pixel's bytes from its position
  const W = 6, H = 4, bpp = 4;
  const pixel = (x, y) => [x * 40, y * 60, (x + y) * 20, 255];
  const rows = [];
  for (let y = 0; y < H; y++) {
    const f = y % 5, line = Buffer.alloc(W * bpp), prev = y ? Buffer.from(Array.from({ length: W }, (_, x) => pixel(x, y - 1)).flat()) : Buffer.alloc(W * bpp);
    const cur = Buffer.from(Array.from({ length: W }, (_, x) => pixel(x, y)).flat());
    for (let i = 0; i < line.length; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0;
      line[i] = (cur[i] - pred) & 0xff;
    }
    rows.push(Buffer.from([f]), line);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(Buffer.concat([Buffer.from(type), data])) : 0);
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
  assert.equal(cropPng(png, W, H), png, "nothing to crop: the same picture");
  // the pixels of a cropped picture, filters undone
  const pixels = (buf) => {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    let p = 8, idat = [];
    while (p < buf.length) { const len = buf.readUInt32BE(p), type = buf.toString("latin1", p + 4, p + 8); if (type === "IDAT") idat.push(buf.subarray(p + 8, p + 8 + len)); p += 12 + len; }
    const raw = zlib.inflateSync(Buffer.concat(idat)), stride = 1 + w * bpp, out = [];
    let prev = Buffer.alloc(w * bpp);
    for (let y = 0; y < h; y++) {
      const f = raw[y * stride], cur = Buffer.alloc(w * bpp);
      for (let i = 0; i < w * bpp; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        cur[i] = (raw[y * stride + 1 + i] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0)) & 0xff;
      }
      out.push([...cur]); prev = cur;
    }
    return { w, h, out };
  };
  for (const [w, h] of [[6, 3], [4, 2]]) {
    const got = pixels(cropPng(png, w, h));
    assert.deepEqual([got.w, got.h], [w, h]);
    for (let y = 0; y < h; y++) assert.deepEqual(got.out[y], Array.from({ length: w }, (_, x) => pixel(x, y)).flat(), `row ${y} of ${w}x${h}`);
  }
  assert.throws(() => cropPng(png, 7, 2), /cannot crop/);
});

test("pindeck export and layout: usage errors and a missing browser are one line on stderr, exit code 2", async (t) => {
  const out = path.join(tmp(t), "out");
  const cases = [
    [["export", EXAMPLE], /--out/],
    [["export", EXAMPLE, "--out", out, "--size", "big"], /--size big/],
    [["export", EXAMPLE, "--out", out, "--fragments", "some"], /--fragments some/],
    [["export", "--out", out], /Name the deck/],
    [["layout", EXAMPLE, "--frobnicate"], /Unknown option --frobnicate/],
    [["export", path.join(EXAMPLE, "missing.html"), "--out", out], /No missing\.html in /],
    [["layout", path.join(os.tmpdir(), "no-such-pindeck-deck")], /does not exist/],
    [["export", EXAMPLE, "--out", out], /No browser to render the deck: CHROME_BIN: .* does not exist/, { CHROME_BIN: path.join(out, "no-chrome") }],
    [["layout", EXAMPLE], /No browser to render the deck/, { CHROME_BIN: path.join(out, "no-chrome") }],
  ];
  for (const [args, message, env] of cases) {
    const r = await pindeck(args, env);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.equal(r.stderr.trim().split("\n").length, 1, `one line: ${r.stderr}`);
    assert.match(r.stderr, /^pindeck (export|layout): /);
  }
  assert.ok(!fs.existsSync(out), "nothing written");
  const help = await pindeck(["export", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /pindeck export <deck> --out <dir>/);
});

test("pindeck layout and export refuse a deck of another framework, and change nothing", async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "talk.html"), '<html><body><div id="impress"></div><script src="impress.js"></script></body></html>');
  const before = hashes(dir);
  const r = await pindeck(["layout", path.join(dir, "talk.html")], { CHROME_BIN: CHROME || "/bin/sh" });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /impress\.js deck/);
  assert.deepEqual(hashes(dir), before);
});

/* ---- With Chrome ------------------------------------------------------------------------------------- */

test("Real Chrome: pindeck export of every example deck, with every slide and its notes, leaves the decks unchanged", NEEDS_CHROME, async (t) => {
  const decks = [
    ["ocean-example", path.join(EXAMPLE, "index.html")],
    ["ocean-poster-example portrait", path.join(ROOT, "ocean-poster-example", "portrait.html")],
    ["ocean-poster-example landscape", path.join(ROOT, "ocean-poster-example", "landscape.html")],
  ];
  if (QUARTO) for (const name of ["quarto-katex-example", "quarto-mathjax-example"]) {
    // rendered in a copy: rendering writes beside the source
    const dir = path.join(tmp(t), name);
    fs.cpSync(path.join(ROOT, name), dir, { recursive: true });
    execFileSync(QUARTO, ["render", "talk.qmd"], { cwd: dir, stdio: "ignore", timeout: 180000 });
    decks.push([name, path.join(dir, "talk.html")]);
  } else t.diagnostic("quarto is not installed: the Quarto examples are not exported");

  for (const [name, file] of decks) {
    const deckDir = path.dirname(file), before = hashes(deckDir);
    const out = path.join(tmp(t), "frames");
    const r = await pindeck(["export", file, "--out", out, "--json"]);
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    assert.equal(r.stderr, "");
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.deepEqual(JSON.parse(r.stdout), manifest, "--json prints the manifest");
    assert.deepEqual([manifest.width, manifest.height], [1920, 1080]);
    assert.ok(manifest.title, `${name}: the deck's title`);

    const html = fs.readFileSync(file, "utf8"), slides = shownSlides(html);
    assert.equal(manifest.slides.length, slides.length, `${name}: every slide`);
    manifest.slides.forEach((s, i) => {
      assert.equal(s.number, i + 1);
      for (const key of ["id", "title", "notes", "notesHtml"]) assert.equal(typeof s[key], "string", `${name} slide ${s.number}: ${key}`);
      assert.deepEqual(s.images, [`slide-${String(i + 1).padStart(3, "0")}.png`]);
      assert.deepEqual(pngSize(path.join(out, s.images[0])), [1920, 1080]);
      // the notes as written in the deck, and as text
      const aside = slides[i].children.find((c) => c.name === "aside" && /\bnotes\b/.test(c.attrs.class?.value || ""));
      const written = aside ? html.slice(aside.contentStart, aside.closeStart).trim() : "";
      assert.equal(s.notesHtml, written, `${name} slide ${s.number}: notes as HTML`);
      assert.equal(s.notes, notesText(written));
      if (!written) assert.equal(s.notes, "");
    });
    assert.deepEqual(fs.readdirSync(out).sort(), ["manifest.json", ...manifest.slides.map((s) => s.images[0])].sort());
    assert.deepEqual(hashes(deckDir), before, `${name}: the deck's files are byte-for-byte unchanged`);
  }
  // titles from the first heading; the example's notes
  const m = JSON.parse((await pindeck(["export", EXAMPLE, "--out", path.join(tmp(t), "again"), "--json"])).stdout);
  assert.equal(m.slides[0].title, "Title of Your Talk Goes Here");
  assert.equal(m.slides[2].title, "Why Listen Underwater?");
  assert.match(m.slides[0].notes, /^Title slide\. Replace the logo/);
});

test("Real Chrome: --fragments each and --size, stale pictures removed, nothing of the deck on Chrome's command line", NEEDS_CHROME, async (t) => {
  const dir = tmp(t), out = path.join(dir, "frames"), argsLog = path.join(dir, "chrome-args.log");
  const shim = path.join(dir, "chrome");
  fs.writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argsLog}'\nexec '${CHROME}' "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "slide-099.png"), "old");
  fs.writeFileSync(path.join(out, "keep.txt"), "not ours");
  const r = await pindeck(["export", EXAMPLE, "--out", out, "--fragments", "each", "--size", "1280x720"], { CHROME_BIN: shim });
  assert.equal(r.code, 0, r.stderr);
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(m.fragments, "each");
  assert.deepEqual([m.width, m.height], [1280, 720]);
  // slide 3: two bullets that are fragments; slide 6: a diagram in three steps
  assert.deepEqual(m.slides[2].images, ["slide-003-1.png", "slide-003-2.png", "slide-003-3.png"]);
  assert.deepEqual(m.slides[5].images, ["slide-006-1.png", "slide-006-2.png", "slide-006-3.png", "slide-006-4.png"]);
  assert.deepEqual(m.slides[0].images, ["slide-001-1.png"], "a slide without fragments: one step");
  for (const s of m.slides) for (const f of s.images) assert.deepEqual(pngSize(path.join(out, f)), [1280, 720]);
  // each step adds to the picture
  const sizes = m.slides[2].images.map((f) => fs.statSync(path.join(out, f)).size);
  assert.ok(sizes[0] < sizes[1] && sizes[1] < sizes[2], `step pictures grow: ${sizes}`);
  assert.ok(!fs.existsSync(path.join(out, "slide-099.png")), "a picture of an earlier export is removed");
  assert.equal(fs.readFileSync(path.join(out, "keep.txt"), "utf8"), "not ours");
  const args = fs.readFileSync(argsLog, "utf8");
  assert.ok(args.includes("pindeck-start.html"));
  assert.doesNotMatch(args, /http:\/\//, "no server address on Chrome's command line");
});

test("Real Chrome: pindeck layout passes the example and fails a deck with an overflowing slide", NEEDS_CHROME, async (t) => {
  const ok = await pindeck(["layout", EXAMPLE, "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  const report = JSON.parse(ok.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual([report.width, report.height], [1280, 720]);
  assert.equal(report.slides.length, shownSlides(fs.readFileSync(path.join(EXAMPLE, "index.html"), "utf8")).length);
  for (const s of report.slides) { assert.deepEqual(s.issues, []); assert.deepEqual(s.render, []); assert.ok(s.elements.length); }
  const kicker = report.slides[2].elements.find((e) => e.tag === "p.kicker");
  assert.equal(kicker.text, "Motivation");
  assert.match(kicker.font, /^\d+px/);

  const bullets = Array.from({ length: 14 }, (_, i) => `<li>Bullet ${i + 1}, which takes a line of its own</li>`).join("");
  const deck = exampleWith(t, beforeClosing(`  <section class="slide" id="too-much">
    <div class="slide-head"><p class="kicker">Test</p><h2>Too Much</h2></div>
    <div class="slide-body"><ul class="bullets">${bullets}</ul></div>
  </section>`));
  const before = hashes(deck);
  const text = await pindeck(["layout", deck]);
  assert.equal(text.code, 1, text.stderr);
  assert.match(text.stdout, /^Slide 13 "Too Much" \(id too-much\):\n {2}- \/slide-body extends outside the slide/m);
  assert.match(text.stdout, /1 of 14 slides have problems\./);
  const json = JSON.parse((await pindeck(["layout", deck, "--json"])).stdout);
  assert.equal(json.ok, false);
  const bad = json.slides.filter((s) => s.issues.length);
  assert.deepEqual(bad.map((s) => s.id), ["too-much"]);
  assert.ok(bad[0].elements.some((e) => e.eid === "too-much/slide-body"), "the element the issue names");
  assert.deepEqual(hashes(deck), before, "layout leaves the deck unchanged");
  // export does not judge the layout: the slide renders
  const exp = await pindeck(["export", deck, "--out", path.join(tmp(t), "frames")]);
  assert.equal(exp.code, 0, exp.stderr);
});

test("Real Chrome: a picture that does not load or math that does not render fails, naming the slide, and writes nothing", NEEDS_CHROME, async (t) => {
  const cases = [
    [(h) => h.replace("figures/transmission_loss.svg", "figures/missing.svg"),
      /^pindeck export: Slide 4 "Sound Travels Far, but Not at Every Frequency": picture figures\/missing\.svg did not load$/],
    [(h) => h.replace('<script src="vendor/katex/auto-render.min.js"></script>', "")
      .replace("<script src=\"deck.js\"></script>", "<script>window.renderMathInElement = () => {};</script><script src=\"deck.js\"></script>"),
      /^pindeck export: Slide 4 "Sound Travels Far, but Not at Every Frequency": math was not rendered .*"\\\(c \\approx 1500/],
    [(h) => h.replace("\\nabla^2 p", "\\nablaa^2 p"), /^pindeck export: Slide 7 "Signal Model": math error: KaTeX does not know \\nablaa$/],
  ];
  for (const [change, message] of cases) {
    const deck = exampleWith(t, change), out = path.join(tmp(t), "frames");
    const r = await pindeck(["export", deck, "--out", out]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr.trim(), message);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.ok(!fs.existsSync(out), "nothing written when a slide does not render");
  }
  const deck = exampleWith(t, cases[0][0]);
  const r = await pindeck(["layout", deck, "--json"]);
  assert.equal(r.code, 1);
  const slide = JSON.parse(r.stdout).slides[3];
  assert.deepEqual(slide.render, ["picture figures/missing.svg did not load"]);
});

test("Real Chrome: vertical slides in order, hidden slides left out, data-notes, a slide without a heading", NEEDS_CHROME, async (t) => {
  const deck = exampleWith(t, `<!doctype html>
<html><head><meta charset="utf-8"><title>Order</title>
<link rel="stylesheet" href="vendor/reveal/reset.css"><link rel="stylesheet" href="vendor/reveal/reveal.css"></head>
<body><div class="reveal"><div class="slides">
  <section id="one"><h2>One</h2><aside class="notes">First &amp; foremost.</aside></section>
  <section>
    <section id="two-a"><h3>Two A</h3></section>
    <section id="two-b" data-notes="Said from an attribute."><p>No heading here</p></section>
  </section>
  <section id="secret" data-visibility="hidden"><h2>Hidden</h2></section>
  <section id="three"><h2>Three</h2><p class="fragment">later</p><aside class="notes"><p>Para one.</p><p>Para two.</p></aside></section>
</div></div>
<script src="vendor/reveal/reveal.js"></script>
<script>Reveal.initialize({ width: 1280, height: 720, hash: true });</script>
</body></html>`);
  const r = await pindeck(["export", deck, "--out", path.join(tmp(t), "frames"), "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.equal(m.title, "Order");
  assert.deepEqual(m.slides.map((s) => [s.number, s.id, s.title]), [[1, "one", "One"], [2, "two-a", "Two A"], [3, "two-b", ""], [4, "three", "Three"]]);
  assert.deepEqual(m.slides.map((s) => s.notes), ["First & foremost.", "", "Said from an attribute.", "Para one.\nPara two."]);
  assert.equal(m.slides[0].notesHtml, "First &amp; foremost.");
  assert.deepEqual(m.slides[1].notesHtml, "");
  const layout = await pindeck(["layout", deck]);
  assert.equal(layout.code, 0, layout.stdout + layout.stderr);
  assert.match(layout.stdout, /No problems on 4 slides\./);
});

test("Real Chrome: the example decks in docs/writing-a-deck.md pass layout and export", NEEDS_CHROME, async (t) => {
  const doc = fs.readFileSync(path.join(ROOT, "docs", "writing-a-deck.md"), "utf8");
  const decks = [...doc.matchAll(/```html\n(<!doctype html>[\s\S]*?)```/g)].map((x) => x[1]);
  assert.equal(decks.length, 2, "the smallest deck and the complete example");
  for (const [html, count] of [[decks[0], 1], [decks[1], 3]]) {
    const deck = exampleWith(t, html);
    const layout = await pindeck(["layout", deck]);
    assert.equal(layout.code, 0, layout.stdout + layout.stderr);
    const r = await pindeck(["export", deck, "--out", path.join(tmp(t), "frames"), "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const m = JSON.parse(r.stdout);
    assert.equal(m.slides.length, count);
    for (const s of m.slides) { assert.ok(s.id && s.title && s.notes, `slide ${s.number} has an id, a title and notes`); }
  }
});
