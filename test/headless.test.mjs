/* pindeck export and pindeck layout (lib/headless.mjs): without the editor, a login or a backend. This file:
   what needs no Chrome, and pindeck export. headless-layout.test.mjs and headless-quarto.test.mjs have the
   rest (see test/fixtures/headless-helpers.mjs). */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { notesText, cropPng, runChrome } from "../lib/headless.mjs";
import { ROOT, EXAMPLE, CHROME, NEEDS_CHROME, tmp, pindeck, hashes, pngSize, exampleWith, exportAndCheck } from "./fixtures/headless-helpers.mjs";

/* ---- Without Chrome ---------------------------------------------------------------------------------- */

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

test("Real Chrome: pindeck export of the example decks, with every slide and its notes, leaves the decks unchanged", NEEDS_CHROME, async (t) => {
  const m = await exportAndCheck(t, "ocean-example", path.join(EXAMPLE, "index.html"));
  // titles from the first heading; the example's notes
  assert.equal(m.slides[0].title, "Title of Your Talk Goes Here");
  assert.equal(m.slides[2].title, "Why Listen Underwater?");
  assert.match(m.slides[0].notes, /^Title slide\. Replace the logo/);
  // the posters, smaller: what is checked is that every one renders
  for (const f of ["portrait", "landscape"])
    await exportAndCheck(t, `ocean-poster-example ${f}`, path.join(ROOT, "ocean-poster-example", `${f}.html`), [960, 540]);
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

test("Real Chrome: a Chrome that quits in the middle of an export is tried again, and the export succeeds", NEEDS_CHROME, async (t) => {
  // a Chrome that quits at once on its second start (the first slide's picture, after the survey)
  const dir = tmp(t), count = path.join(dir, "starts"), shim = path.join(dir, "chrome");
  fs.writeFileSync(shim, `#!/bin/sh\necho x >> '${count}'\nif [ "$(wc -l < '${count}' | tr -d ' ')" = 2 ]; then echo 'crashed' >&2; exit 1; fi\nexec '${CHROME}' "$@"\n`, { mode: 0o755 });
  const deck = exampleWith(t, `<!doctype html>
<html><head><meta charset="utf-8"><title>Retry</title><link rel="stylesheet" href="vendor/reveal/reveal.css"></head>
<body><div class="reveal"><div class="slides">
  <section id="one"><h2>One</h2></section><section id="two"><h2>Two</h2></section>
</div></div><script src="vendor/reveal/reveal.js"></script><script>Reveal.initialize({ width: 1280, height: 720 });</script></body></html>`);
  const r = await pindeck(["export", deck, "--out", path.join(dir, "frames"), "--size", "640x360", "--json"], { CHROME_BIN: shim, PINDECK_JOBS: "1" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).slides.map((s) => s.title), ["One", "Two"]);
  assert.equal(fs.readFileSync(count, "utf8").trim().split("\n").length, 4, "survey, the crash, its retry, the second slide");
});
