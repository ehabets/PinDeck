/* pindeck layout, and what makes pindeck export fail (lib/headless.mjs); the decks in docs/writing-a-deck.md.
   See test/fixtures/headless-helpers.mjs. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, EXAMPLE, NEEDS_CHROME, tmp, pindeck, hashes, exampleWith, beforeClosing, shownSlides } from "./fixtures/headless-helpers.mjs";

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
