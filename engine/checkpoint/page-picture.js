// The picture of one page of a PDF, as everything exact is shown: the pages
// of the compile and of the replay, a block's chunk, the bands of the
// furniture. pdftocairo draws it with its glyphs as outlines; the engine
// compares, crops and measures that SVG. The browser is given the same
// picture with the glyphs as text (glyph-fonts.js), because it draws text
// heavier than outlines and the PDF view draws text (issue #21).
//
// That takes the size each font is set at, which the SVG does not say.
// pdf.js reads it off the page the first time a font is seen at a size; from
// then on the outlines themselves tell it, and a page that was typed on is
// ready when pdftocairo is. All of it is done on one thread for the process,
// which is not the one that reads what a compile brought (canonical.js):
// that one is busy for 100 ms and more with a book, and a page the reader
// waits for would stand behind it.

import { readFileSync } from 'node:fs';
import { PdfReader, pdfjsBuild } from './pdf-reader.js';
import { pdfPageSvgArgs } from './util/svg.js';

let reader = null;
let sizesSeen = false; // sizes have been read: the thread knows some fonts
const ask = (op, args) => (reader ??= new PdfReader(pdfjsBuild())).ask(op, args);

// What the browser is given of the pages drawn last, made as soon as they are
// drawn: it is there when the browser, told of the page, comes for it. A page
// leaves when it is asked for, all of them when another file is drawn from.
const ahead = { pdf: null, shown: new Map() }; // svg -> promise of the svg with text
const withText = (svg) => ask('text', { svg }).catch(() => svg);

/**
 * Page `page` of `pdf` as an SVG, drawn into the file `out`. `convert(args)`
 * runs pdftocairo with the arguments it is given.
 */
export async function drawPagePicture(page, pdf, out, convert) {
  const read = () => ask('places', { file: pdf, page }).catch(() => null);
  // (the first pages bring fonts for certain: read while pdftocairo draws)
  let places = sizesSeen ? null : read();
  await Promise.all([places, convert(pdfPageSvgArgs(page, pdf, out))]);
  let sized = sizesSeen ? await ask('sized', { file: out }).catch(() => null) : null;
  if (!sized) {
    places = await (places ?? read());
    if (places?.length) sized = await ask('sized', { file: out, places }).catch(() => null);
    sizesSeen = true;
  }
  // (a page pdf.js cannot read is shown as pdftocairo draws it)
  if (!sized) return readFileSync(out, 'utf8');
  if (ahead.pdf !== pdf) {
    ahead.pdf = pdf;
    ahead.shown.clear();
  }
  ahead.shown.set(sized, withText(sized));
  return sized;
}

/** The picture as the browser is given it. */
export function shownPicture(svg) {
  const made = ahead.shown.get(svg);
  ahead.shown.delete(svg);
  return made ?? withText(svg);
}
