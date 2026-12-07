/* Tab and Shift+Tab in a bullet (lib/eids.mjs): the bullet's source moves one level in or out, with its own
   sub-bullets, and the lines around it keep the file's indentation. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indentBullet, outdentBullet, assignEids, parse, walk } from "../lib/eids.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const deck = (list) => `<div class="slides">
  <section data-eid="s">
    <h2 data-eid="s/title">Points</h2>
${list}
  </section>
</div>`;
// the bullets as an outline: "a" at the top, "  b" one level in
function outline(html) {
  const out = [];
  walk(parse(html), (n) => {
    if (n.name !== "li") return;
    let depth = 0;
    for (let p = n.parent; p; p = p.parent) if (p.name === "li") depth++;
    out.push("  ".repeat(depth) + n.attrs["data-eid"].value.replace("s/", ""));
  });
  return out;
}

const flat = deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha</li>
      <li data-eid="s/b">Beta</li>
      <li data-eid="s/c">Gamma</li>
    </ul>`);

test("Tab: the bullet goes under the one above it, in a new sub-list of the same kind, indented like the file", () => {
  const r = indentBullet(flat, "s/b");
  assert.equal(r.changed, true);
  assert.deepEqual(outline(r.html), ["a", "  b", "c"]);
  assert.equal(r.html, deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha
        <ul>
          <li data-eid="s/b">Beta</li>
        </ul>
      </li>
      <li data-eid="s/c">Gamma</li>
    </ul>`));
  // a numbered list gets a numbered sub-list
  const ol = indentBullet(flat.replace(/<(\/?)ul/g, "<$1ol"), "s/b").html;
  assert.match(ol, /Alpha\n\s+<ol>\n\s+<li data-eid="s\/b">/);
});

test("Tab again: the next bullet joins the sub-list after its last bullet", () => {
  const once = indentBullet(flat, "s/b").html;
  const twice = indentBullet(once, "s/c");
  assert.deepEqual(outline(twice.html), ["a", "  b", "  c"]);
  assert.match(twice.html, /\n {10}<li data-eid="s\/b">Beta<\/li>\n {10}<li data-eid="s\/c">Gamma<\/li>\n {8}<\/ul>\n {6}<\/li>\n {4}<\/ul>/);
});

test("Tab and Shift+Tab undo each other, so the file is as it was", () => {
  assert.equal(outdentBullet(indentBullet(flat, "s/b").html, "s/b").html, flat);
  const nested = indentBullet(indentBullet(flat, "s/b").html, "s/c").html;
  assert.equal(outdentBullet(nested, "s/c").html, indentBullet(flat, "s/b").html);
});

test("Shift+Tab in the middle of a sub-list: the bullets below it become its own, so the order stays", () => {
  const html = deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha
        <ul data-eid="s/sub">
          <li data-eid="s/b">Beta</li>
          <li data-eid="s/c">Gamma</li>
          <li data-eid="s/d">Delta</li>
        </ul>
      </li>
      <li data-eid="s/e">Epsilon</li>
    </ul>`);
  const r = outdentBullet(html, "s/c");
  assert.deepEqual(outline(r.html), ["a", "  b", "c", "  d", "e"]);
  assert.equal(r.html, deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha
        <ul data-eid="s/sub">
          <li data-eid="s/b">Beta</li>
        </ul>
      </li>
      <li data-eid="s/c">Gamma
        <ul>
          <li data-eid="s/d">Delta</li>
        </ul>
      </li>
      <li data-eid="s/e">Epsilon</li>
    </ul>`));
  // the first sub-bullet out: the sub-list goes when nothing is left in it
  const first = outdentBullet(html, "s/b");
  assert.deepEqual(outline(first.html), ["a", "b", "  c", "  d", "e"]);
  assert.match(first.html, /<li data-eid="s\/a">Alpha<\/li>\n {6}<li data-eid="s\/b">Beta\n/);
  assert.doesNotMatch(first.html, /s\/sub/);
});

test("A bullet moves with its own sub-bullets; bullets below it join them", () => {
  const html = deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha</li>
      <li data-eid="s/b">Beta
        <ul data-eid="s/sub">
          <li data-eid="s/b1">One</li>
        </ul>
      </li>
    </ul>`);
  const r = indentBullet(html, "s/b");
  assert.deepEqual(outline(r.html), ["a", "  b", "    b1"]);
  assert.match(r.html, /\n {14}<li data-eid="s\/b1">One<\/li>\n {12}<\/ul>\n {10}<\/li>\n {8}<\/ul>\n {6}<\/li>/);
  assert.equal(outdentBullet(r.html, "s/b").html, html);

  const three = deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha
        <ul data-eid="s/sub">
          <li data-eid="s/b">Beta
            <ul data-eid="s/sub2">
              <li data-eid="s/b1">One</li>
            </ul>
          </li>
          <li data-eid="s/c">Gamma</li>
        </ul>
      </li>
    </ul>`);
  assert.deepEqual(outline(outdentBullet(three, "s/b").html), ["a", "b", "  b1", "  c"]);
});

test("Bullets written on one line stay on one line", () => {
  const html = deck(`    <ul data-eid="s/list"><li data-eid="s/a">Alpha</li><li data-eid="s/b">Beta</li></ul>`);
  const r = indentBullet(html, "s/b");
  assert.match(r.html, /<ul data-eid="s\/list"><li data-eid="s\/a">Alpha<ul><li data-eid="s\/b">Beta<\/li><\/ul><\/li><\/ul>/);
  assert.equal(outdentBullet(r.html, "s/b").html, html);
});

test("What cannot move is refused with a reason, and nothing changes", () => {
  assert.deepEqual(indentBullet(flat, "s/a"), { error: "The first bullet of a list cannot be indented." });
  assert.deepEqual(outdentBullet(flat, "s/b"), { error: "This bullet is already at the top level." });
  assert.deepEqual(indentBullet(flat, "s/title"), { error: "Only bullets in a list can be indented." });
  for (const eid of ["s/nope", "", 7, null]) {
    assert.ok(indentBullet(flat, eid).error);
    assert.ok(outdentBullet(flat, eid).error);
  }
});

test("The example deck: indenting a top-level bullet keeps its class and the ids of everything else", () => {
  const html = assignEids(fs.readFileSync(path.join(ROOT, "ocean-example", "index.html"), "utf8")).html;
  const ids = (h) => { const s = []; walk(parse(h), (n) => { const v = n.attrs?.["data-eid"]?.value; if (v) s.push(v); }); return s.sort(); };
  const r = indentBullet(html, "why-listen-underwater/li-2");
  assert.equal(r.changed, true);
  assert.match(r.html, /<ul>\n {12}<li class="fragment" data-eid="why-listen-underwater\/li-2">/);
  const again = assignEids(r.html).html;
  assert.deepEqual(ids(again).filter((id) => !ids(html).includes(id)).length, 1, "only the new sub-list gets an id");
  assert.ok(ids(html).every((id) => ids(again).includes(id)));
  assert.equal(outdentBullet(r.html, "why-listen-underwater/li-2").html, html);
});

test("Text saved after a move is re-indented to where the bullet is now", async () => {
  const { setInner } = await import("../lib/eids.mjs");
  const moved = indentBullet(deck(`    <ul data-eid="s/list">
      <li data-eid="s/a">Alpha</li>
      <li data-eid="s/b">Beta
        <ul data-eid="s/sub">
          <li data-eid="s/b1">One</li>
        </ul>
      </li>
    </ul>`), "s/b").html;
  // the text as the editor showed it before the move, one level less deep
  const typed = `Beta typed\n        <ul data-eid="s/sub">\n          <li data-eid="s/b1">One</li>\n        </ul>\n      `;
  const r = setInner(moved, "s/b", [], typed);
  assert.match(r.html, /<li data-eid="s\/b">Beta typed\n {12}<ul data-eid="s\/sub">\n {14}<li data-eid="s\/b1">One<\/li>\n {12}<\/ul>\n {10}<\/li>/);
  // text without line breaks is saved as it is
  assert.match(setInner(flat, "s/b", [], "Beta  as typed").html, /<li data-eid="s\/b">Beta  as typed<\/li>/);
});
