# Writing a deck

[← README](../README.md)

This page is for a person or a program that writes a deck as a file, without the editor, and then turns it into pictures or checks it with the command line. A deck is one HTML file of [reveal.js](https://revealjs.com) slides. `pindeck export` writes one picture per slide and a manifest with the notes as text. `pindeck layout` reports what does not fit. Neither command needs the editor, a login or an assistant, and neither changes the deck's files.

* [Where to start](#where-to-start)
* [The smallest valid deck](#the-smallest-valid-deck)
* [Slides and speaker notes](#slides-and-speaker-notes)
* [Figures](#figures)
* [Math](#math)
* [theme.css and brand.css](#themecss-and-brandcss)
* [Checking the result](#checking-the-result)
* [A complete example](#a-complete-example)

## Where to start

Copy `ocean-example/` and replace its `index.html`. The folder has everything a deck needs, with no network access: reveal.js, KaTeX and the Inter font in `vendor/`, the styles in `theme.css` and `brand.css`, and `deck.js`, which renders the math, adds the footer to content slides and starts reveal.js. Its `README.md` lists the layouts and classes. Its `CLAUDE.md` has the rules an assistant follows in the editor, and they apply here too.

Every file the deck uses must be inside its folder. Both commands serve the deck folder and nothing outside it, so a picture at `../shared/logo.svg` does not load, and export stops and names it.

## The smallest valid deck

reveal.js needs a `<div class="reveal">` holding a `<div class="slides">`, with one `<section>` per slide, and needs to be started. This deck is valid when it sits in a folder that has `vendor/reveal/` (a copy of `ocean-example/`, for instance):

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>My Talk</title>
  <link rel="stylesheet" href="vendor/reveal/reset.css">
  <link rel="stylesheet" href="vendor/reveal/reveal.css">
</head>
<body>
<div class="reveal"><div class="slides">
  <section id="hello">
    <h2>Hello</h2>
    <aside class="notes">What the speaker says on this slide.</aside>
  </section>
</div></div>
<script src="vendor/reveal/reveal.js"></script>
<script>Reveal.initialize({ width: 1280, height: 720, hash: true });</script>
</body>
</html>
```

It has no styles beyond reveal.js's own. For PinDeck's look, write the deck as in the [complete example](#a-complete-example) below. It loads `theme.css`, `brand.css` and `deck.js`.

## Slides and speaker notes

The canvas is 1280 × 720 px, as set in `deck.js` (`Reveal.initialize`). Pictures at other sizes are this slide, scaled: at 1920 × 1080 it is 1.5 times as large. A picture of a different shape gets bars at the sides or above and below, as when presenting on such a screen.

A content slide in the Ocean layout:

```html
<section class="slide" id="why-listen">
  <div class="slide-head"><p class="kicker">Motivation</p><h2>Why Listen Underwater?</h2></div>
  <div class="slide-body">
    <ul class="bullets">
      <li><strong>Light fades</strong> within tens of meters, <strong>sound travels</strong> for kilometers</li>
      <li class="fragment">Passive monitoring does not disturb marine life</li>
    </ul>
  </div>
  <div class="refs">A. Author, "Title of the paper," <em>Journal</em>, 2025.</div>
  <aside class="notes">Light is gone within tens of meters, but sound carries for kilometers.<br>
    That is why we listen.</aside>
</section>
```

* **One `<section class="slide">` per slide**, directly inside `<div class="slides">`. A `<section>` that holds other sections is a vertical stack, and its slides come in that order. Export numbers the slides in presentation order, vertical slides included.
* **Give every slide an `id`** that is unique in the deck. The manifest and the layout report name slides by it, and reveal.js uses it in the slide's address. A slide without one gets `"id": ""`.
* **The title** is the slide's first heading (`h1` to `h6`). The manifest copies its text, or gives an empty string when there is none.
* **Kinds:** `title-slide`, `section-slide` (a divider) and `closing-slide` on the `<section>` choose those layouts. Every other slide is a content slide with a footer, and its content must stay above the footer rule (y = 652, named in the deck's `<meta name="pindeck:footer-top">`). Use `.slide-head` (with `.kicker` and `h2`) for the title and `.slide-body` for everything else. `ocean-example/README.md` lists the building blocks: `.cols`, `.stack`, `figure.fig`, `.callout`, `table.results`, `.eq-list`, `.stats`, `svg.diagram` and more.
* **Speaker notes** are an `<aside class="notes">` inside the slide, best as its last child. Write them as plain text. `<br>` breaks a line, and `<p>` or list items are fine too. A `data-notes="..."` attribute on the `<section>` works as well, as in reveal.js. Line breaks in the source are spaces, as everywhere in HTML. The manifest has the notes twice: as written (`notesHtml`) and as plain text (`notes`), with line breaks where the HTML breaks lines, the markup removed and entities such as `&amp;` decoded. Notes are read from the file, not from the page: TeX in the notes stays TeX, so write math in the notes in words.
* **Build steps:** `class="fragment"` on an element shows it one step later, and `data-fragment-index="2"` sets the order. By default export shows every slide in its final state. `--fragments each` makes one picture per step: step 1 is the slide before its first fragment. The notes belong to the slide, not to a step.
* **Hidden slides** (`data-visibility="hidden"` on the `<section>`) are skipped when presenting, and both commands skip them too.
* **Do not write `data-eid` attributes.** The editor adds them when it opens a deck. The commands add them only in memory, to name the elements in the layout report.

## Figures

Put figures in the deck folder, as `figures/<name>.svg` or `.png`, and place them in a `figure.fig`:

```html
<figure class="fig">
  <img src="figures/transmission_loss.svg" alt="Transmission loss over range" style="width:100%">
  <figcaption>Spherical spreading plus absorption</figcaption>
</figure>
```

SVG stays sharp at every picture size. Give a figure a width (here the column's) so the slide's layout does not depend on the file's own size. A block diagram can be an inline `<svg class="diagram" viewBox="...">` with the classes in `ocean-example/README.md`. Export waits until every picture on the slide has loaded, and stops with the slide's number and the file's name when one cannot.

## Math

`deck.js` renders TeX with KaTeX: `\( ... \)` inline and `\[ ... \]` for display. Single dollar signs are not math. Macros shared by the whole deck are defined once in `deck.js` (`\vect`, `\norm`, `\E`, `\dd`), and new ones go there too.

```html
<li>Sound speed in sea water \(c \approx 1500\) m/s</li>
<div class="eq">\[ y(t) = \frac{1}{M}\sum_{m=1}^{M} x_m\big(t - \tau_m\big) \]</div>
```

A deck that uses MathJax (version 2, 3 or 4) instead works the same way. Export waits until the math is rendered. It stops if TeX is left unrendered on a slide (a TeX error, or a math library that did not load), or if KaTeX does not know a command, so a picture never shows raw or half-rendered math.

## theme.css and brand.css

* **`brand.css`** is the fixed identity: the palette, the backgrounds and waves of the title, divider and closing slides, the footer and the logos. It is loaded last and **must not be edited**. The editor locks it for the assistant. Swap it as a whole for another organization's look, never per talk.
* **`theme.css`** is the look of the talk: type sizes, spacing, layouts and components. It **may be edited**. Change the variables in `:root` first (`--fs-body`, `--fs-title`, `--body-top`), and scope new slide-level rules to `.reveal .slides section.slide`. reveal.js copies slide classes onto a full-window background element, so an unscoped rule paints outside the slide.
* **`deck.js`** holds the math macros, the footer markup (its text comes from the `data-` attributes of `<div class="reveal">`) and the call that starts reveal.js. It may be edited, but keep `width: 1280, height: 720`, which the layout depends on.

## Checking the result

Both commands need Chrome or Chromium where they run, found as for PDF export (`CHROME_BIN` chooses one), and work on a server without a display.

```bash
pindeck layout my-talk            # what does not fit, per slide; exit code 0, 1 or 2
pindeck layout my-talk --json     # the same as JSON
pindeck export my-talk --out frames                     # frames/slide-001.png, ..., frames/manifest.json
pindeck export my-talk --out frames --fragments each    # frames/slide-003-1.png, slide-003-2.png, ...
pindeck export my-talk --out frames --size 3840x2160 --json
```

(From a clone of the repository: `node front.mjs export ...`.)

**`pindeck layout`** checks every slide as it looks with all build steps shown. It runs the checks the assistant runs in the editor:

* an element extends outside the slide
* an element reaches below the footer rule (content slides, when the deck names it)
* an element clips its content (it has `overflow: hidden` and more content than room)
* two elements overlap, ignoring elements nested in each other and the parts of an SVG

It also reports pictures that did not load and math that did not render (`render`). It does not check text size: the JSON gives every element's font size, so the caller can apply its own minimum. Exit code 0 means no slide has a problem, 1 means at least one does, and 2 means the check could not run (no deck, no browser, a slide that did not render). With `--json`:

```json
{
  "title": "My Talk", "width": 1280, "height": 720, "ok": false,
  "slides": [
    { "number": 2, "id": "why-listen", "eid": "why-listen-underwater", "title": "Why Listen Underwater?",
      "issues": ["/slide-body extends outside the slide (box x=64..1216, y=168..900)"],
      "render": [],
      "elements": [ { "eid": "why-listen-underwater/slide-body", "tag": "div.slide-body",
                      "x": 64, "y": 168, "w": 1152, "h": 732 }, "..." ] }
  ]
}
```

The issues name elements by PinDeck's element ids, relative to the slide: `/slide-body` is `why-listen-underwater/slide-body` in `elements`. These ids are made from the slide's title and the elements' tags and classes. They are not in the file, so find the element by its `tag`, box and `text` in `elements`. Boxes are in slide pixels (1280 × 720), measured from the top left.

**`pindeck export`** writes into `--out`: `slide-001.png`, `slide-002.png`, ... (`slide-003-1.png`, ... with `--fragments each`; every slide gets `-1`, also one without fragments) at `--size` (default 1920x1080), and `manifest.json`:

```json
{
  "title": "My Talk", "width": 1920, "height": 1080, "fragments": "last",
  "slides": [
    { "number": 1, "id": "title", "title": "Listening to the Ocean", "images": ["slide-001.png"],
      "notes": "Welcome.\nToday: why we listen to the ocean instead of looking at it.",
      "notesHtml": "Welcome.<br>Today: why we listen to the ocean instead of looking at it." }
  ]
}
```

A slide without notes has `"notes": ""` and `"notesHtml": ""`. `--json` prints the manifest too. Before each picture, export waits until the fonts, the pictures and the math on the slide have rendered. If one slide does not render, it prints one line naming the slide and the reason, exits with 1, and writes nothing to `--out`. Exit code 2 means it could not start: no deck, no browser, or a deck that does not open. Pictures of an earlier export that this one did not make (`slide-*.png`) are removed from `--out`. Nothing else is written outside it.

## A complete example

Three slides in PinDeck's layout, with notes, a figure and math. Save it as `index.html` in a copy of `ocean-example/` (which has `figures/transmission_loss.svg`), then run `pindeck layout <folder>` and `pindeck export <folder> --out frames`.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <title>Listening to the Ocean</title>
  <meta name="pindeck:footer-top" content="652">
  <meta name="pindeck:locked" content=".slide-foot, .logo">
  <link rel="stylesheet" href="vendor/reveal/reset.css">
  <link rel="stylesheet" href="vendor/reveal/reveal.css">
  <link rel="stylesheet" href="vendor/katex/katex.min.css">
  <link rel="stylesheet" href="theme.css">
  <link rel="stylesheet" href="brand.css">
</head>
<body>
<div class="reveal" data-short-title="Listening to the Ocean" data-authors="A. Author" data-institute="Institute Name">
<div class="slides">

  <section class="slide title-slide" id="title">
    <img class="logo" src="assets/logo-placeholder-light.svg" alt="Logo">
    <div class="event">Example Conference 2026<br>City, Country</div>
    <div class="title-block">
      <h1>Listening to the Ocean</h1>
      <p class="subtitle">Why sound tells us more than light under water</p>
    </div>
    <div class="author-block">
      <div class="authors"><strong>A. Author</strong> and B. Author</div>
      <div class="institute">Institute Name · City, Country</div>
    </div>
    <aside class="notes">Welcome.<br>Today: why we listen to the ocean instead of looking at it.</aside>
  </section>

  <section class="slide" id="sound-travels">
    <div class="slide-head"><p class="kicker">Background</p><h2>Sound Travels Far</h2></div>
    <div class="slide-body">
      <div class="cols wide-left">
        <ul class="bullets">
          <li>Sound speed in sea water \(c \approx 1500\) m/s</li>
          <li>Loss grows with range: spreading plus absorption</li>
          <li class="fragment">High frequencies fade first</li>
        </ul>
        <figure class="fig">
          <img src="figures/transmission_loss.svg" alt="Transmission loss over range" style="width:100%">
          <figcaption>Spreading plus absorption</figcaption>
        </figure>
      </div>
    </div>
    <aside class="notes">Sound in sea water is about four times faster than in air.
      The figure shows how the loss grows with range, and that high frequencies fade first.</aside>
  </section>

  <section class="slide" id="beamformer">
    <div class="slide-head"><p class="kicker">Method</p><h2>Delay and Sum</h2></div>
    <div class="slide-body">
      <div class="eq">\[ y(t) = \frac{1}{M}\sum_{m=1}^{M} x_m\big(t - \tau_m(\theta)\big) \]</div>
      <div class="callout"><strong>Array gain:</strong> \(10 \log_{10} M\) dB in uncorrelated noise.</div>
    </div>
    <aside class="notes">The beamformer delays each hydrophone's signal and averages them.
      With M hydrophones, the gain in uncorrelated noise is ten times the log of M decibels.</aside>
  </section>

</div>
</div>
<script src="vendor/reveal/reveal.js"></script>
<script src="vendor/reveal/plugin/notes/notes.js"></script>
<script src="vendor/katex/katex.min.js"></script>
<script src="vendor/katex/auto-render.min.js"></script>
<script src="deck.js"></script>
</body>
</html>
```

The notes of the third slide say the math in words: the manifest's `notes` gives the notes exactly as written, without markup.
