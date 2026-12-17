// The preview draws glyphs as the PDF view does, as text: macOS thickens
// text and leaves a path as it is, so a glyph drawn both ways has two weights
// on one sheet (issue #21). Covered here: the fonts made of outlines, the
// exact pictures rewritten with them, the live formulas of the viewer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { FIRST_CODE, glyphIndexFont, indexCharacter, outlineFont, rememberSizes, sizedAsSeen, sizedPicture, textPicture } from '../engine/checkpoint/glyph-fonts.js';
import { _internal, glyphPieces, noteFontOutlines, prepareFontOutlines, programFontFile } from '../engine/checkpoint/font-outlines.js';
import { drawPagePicture, shownPicture } from '../engine/checkpoint/page-picture.js';

const execFileP = promisify(execFile);
const has = (...tools) => tools.every((tool) => spawnSync(tool, ['--version']).status === 0 || spawnSync(tool, ['-v']).status === 0);

// what a font file holds at a character, read back by the outline reader
function glyphAt(file, ch) {
  const font = _internal.parseSfnt(file, 0);
  return _internal.cffOutline(font, _internal.parseCmap(file, 0)(ch.codePointAt(0)));
}
const emOf = (file) => {
  const at = Array.from({ length: file.readUInt16BE(4) }, (_, i) => 12 + i * 16).find((k) => file.toString('latin1', k, k + 4) === 'head');
  return file.readUInt16BE(file.readUInt32BE(at + 8) + 18);
};
const points = (contours) => contours.map((c) => c.map((p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000, p[2]]));

test('a font made of outlines has each glyph as it was drawn, at the characters from U+E000', () => {
  const square = (pen) => { pen.moveTo(10, -20); pen.lineTo(300, -20); pen.lineTo(300, 400); pen.lineTo(10, 400); };
  const curve = (pen) => { pen.moveTo(0, 0); pen.curveTo(50, 1200, 900, 1300, 1000, 0); };
  const file = outlineFont([square, () => {}, curve], 1000);
  assert.deepEqual(points(glyphAt(file, String.fromCharCode(FIRST_CODE))), [[[10, -20, 1], [300, -20, 1], [300, 400, 1], [10, 400, 1]]]);
  assert.deepEqual(points(glyphAt(file, String.fromCharCode(FIRST_CODE + 1))), [], 'a space has no ink');
  assert.deepEqual(points(glyphAt(file, String.fromCharCode(FIRST_CODE + 2)))[0].slice(0, 4), [[0, 0, 1], [50, 1200, 2], [900, 1300, 2], [1000, 0, 1]]);
  assert.equal(outlineFont([], 1000), null);
  assert.equal(outlineFont([(pen) => { pen.moveTo(0, 0); pen.lineTo(1e6, 0); }], 1000), null, 'out of the range of the format: no font');
});

test('a Type 1 math font is served as a font of its own outlines, each glyph at the character it is set with',
  { skip: !has('kpsewhich') && 'kpsewhich not installed' }, () => {
    noteFontOutlines('weight:cmmi10', { name: 'cmmi10', size: 10 });
    prepareFontOutlines('weight:cmmi10');
    const alpha = glyphPieces('weight:cmmi10', 10, 0x0b);
    if (!alpha) return; // (no Computer Modern here)
    const [{ d, set }] = alpha;
    assert.match(set.family, /^o-[0-9a-f]{8}$/);
    assert.equal(set.matrix, null);
    assert.ok(Math.abs(set.size - 10) < 1e-6);
    const file = programFontFile(set.family);
    // the same glyph at the same size: every point of the path is the font's, to the path's 1/64 pt
    const served = glyphAt(file, set.ch).flat().map(([x, y]) => [x * set.size / 1000, -y * set.size / 1000]);
    const numbers = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
    for (let i = 0; i < numbers.length; i += 2) {
      assert.ok(served.some(([x, y]) => Math.abs(x - numbers[i]) < 0.03 && Math.abs(y - numbers[i + 1]) < 0.03),
        `${numbers[i]},${numbers[i + 1]} is a point of the served glyph`);
    }
    assert.equal(programFontFile('o-00000000'), null, 'a family nobody was given');
  });

test('a served OpenType font keeps its characters and has its glyphs by index too', () => {
  const file = outlineFont([(pen) => { pen.moveTo(0, 0); pen.lineTo(500, 0); pen.lineTo(0, 500); }], 1000);
  const out = glyphIndexFont(file);
  const lookup = _internal.parseCmap(out, 0);
  assert.equal(lookup(FIRST_CODE), 1);
  assert.equal(lookup(indexCharacter(1).codePointAt(0)), 1);
  assert.deepEqual(points(glyphAt(out, indexCharacter(1))), points(glyphAt(file, String.fromCharCode(FIRST_CODE))));
  const none = Buffer.from('not a font');
  assert.equal(glyphIndexFont(none), none, 'a file that cannot be read is served as it is');
});

// pdftocairo's form of a page with two fonts, one of them at two sizes
const PICTURE = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100" viewBox="0 0 100 100">
<defs>
<g>
<g id="glyph-0-0">
<path d="M 0 0 L 5 0 L 5 -7 L 0 -7 Z M 0 0 "/>
</g>
<g id="glyph-0-1">
<path d="M 1 0 C 1 -3 4 -3 4 0 Z M 1 0 "/>
</g>
<g id="glyph-1-0">
<path d="M 0 0 L 3.5 0 L 3.5 -4.9 L 0 -4.9 Z M 0 0 "/>
</g>
</g>
</defs>
<g fill="rgb(100%, 0%, 0%)" fill-opacity="1">
<use xlink:href="#glyph-0-0" x="10" y="20"/>
<use xlink:href="#glyph-0-1" x="15" y="20"/>
<use xlink:href="#glyph-1-0" x="20" y="17"/>
</g>
<path fill="none" stroke="rgb(0%, 0%, 0%)" d="M 0 50 L 100 50 "/>
</svg>
`;
const PLACES = Float64Array.from([10, 20, 10, 15, 20, 10, 20, 17, 7]);

test('an exact picture is given with its glyphs as text where they stood, the rest as it was', () => {
  const sized = sizedPicture(PICTURE, PLACES);
  assert.match(sized, /<svg data-glyph-sizes="0:10 1:7" /);
  assert.equal(sized.replace(/ data-glyph-sizes="[^"]*"/, ''), PICTURE, 'nothing else changes in what the engine reads');
  const shown = textPicture(sized);
  assert.ok(!shown.includes('<use ') && !shown.includes('glyph-0-'), 'no outline is left');
  const [a, b, c] = [0, 1].map((i) => String.fromCharCode(FIRST_CODE + i)).concat(String.fromCharCode(FIRST_CODE));
  assert.ok(shown.includes(`<text font-family="g0" font-size="10" x="10 15" y="20">${a}${b}</text>`) ||
    shown.includes(`<text font-family="g0" font-size="10" x="10 15" y="20 20">${a}${b}</text>`), shown);
  assert.match(shown, new RegExp(`<text font-family="g1" font-size="7" x="20" y="17">${c}</text>`));
  assert.ok(shown.includes('<g fill="rgb(100%, 0%, 0%)" fill-opacity="1">') && shown.includes('d="M 0 50 L 100 50 "'), 'colours and lines stay');
  // the em of each font is the size its glyphs are set at (macOS thickens by the em)
  const fonts = [...shown.matchAll(/font-family:g(\d+);src:url\(data:font\/otf;base64,([^)]*)\)/g)].map((m) => Buffer.from(m[2], 'base64'));
  assert.deepEqual(fonts.map(emOf), [640, 448]);
  assert.equal(textPicture(PICTURE), PICTURE, 'a picture without sizes is shown as it was drawn');
  assert.equal(sizedPicture(PICTURE, Float64Array.from([50, 50, 10])), PICTURE, 'no glyph found where the page sets one');
});

test('a glyph without ink, as a space, is set as text with the rest of its font', () => {
  // cairo writes such a glyph with no path in it
  const picture = PICTURE.replace('<g id="glyph-0-1">\n<path d="M 1 0 C 1 -3 4 -3 4 0 Z M 1 0 "/>\n</g>', '<g id="glyph-0-1">\n</g>');
  assert.notEqual(picture, PICTURE);
  const shown = textPicture(sizedPicture(picture, PLACES));
  assert.ok(!shown.includes('<use '), 'no glyph of the page is left as an outline');
  const [a, b] = [0, 1].map((i) => String.fromCharCode(FIRST_CODE + i));
  assert.ok(shown.includes(`<text font-family="g0" font-size="10" x="10 15" y="20">${a}${b}</text>`) ||
    shown.includes(`<text font-family="g0" font-size="10" x="10 15" y="20 20">${a}${b}</text>`), shown);
  const font = Buffer.from(/font-family:g0;src:url\(data:font\/otf;base64,([^)]*)\)/.exec(shown)[1], 'base64');
  assert.equal(emOf(font), 640);
});

test('a page whose fonts were seen needs no second reading of its sizes; one with a new font does', () => {
  const seen = new Map();
  assert.equal(sizedAsSeen(PICTURE, seen), null);
  const sized = sizedPicture(PICTURE, PLACES);
  rememberSizes(sized, seen);
  assert.equal(sizedAsSeen(PICTURE, seen), sized, 'the same picture, byte for byte');
  const other = PICTURE.replace('L 3.5 0 L 3.5 -4.9 L 0 -4.9', 'L 2.5 0 L 2.5 -3.5 L 0 -3.5');
  assert.equal(sizedAsSeen(other, seen), null, 'a glyph at a size not seen');
  // a font that was found no size is remembered as that: it stays paths without asking again
  const part = sizedPicture(PICTURE, PLACES.slice(0, 6));
  const known = new Map();
  rememberSizes(part, known);
  assert.equal(sizedAsSeen(PICTURE, known), part);
});

test('a page of a real PDF: every glyph of the picture becomes text at its place, and a page drawn again is the same picture',
  { skip: !has('lualatex', 'pdftocairo') && 'lualatex or pdftocairo not installed', timeout: 120_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tdom-glyph-weight-'));
    try {
      writeFileSync(path.join(dir, 'a.tex'), String.raw`\documentclass{article}
\begin{document}
Text \textbf{bold} \textit{italic} and $x^2+\alpha_i=\sum_{n=1}^{\infty} a_n$.
\[ \int_0^1 f(x)\,dx = \left(\frac{a}{b}\right)^{2} \]
\end{document}
`);
      execFileSync('lualatex', ['-interaction=batchmode', 'a.tex'], { cwd: dir, stdio: 'ignore', timeout: 90_000 });
      const pdf = path.join(dir, 'a.pdf');
      const draw = (name) => drawPagePicture(1, pdf, path.join(dir, name), (args) => execFileP('pdftocairo', args));
      const first = await draw('1.svg');
      assert.match(first, /<svg data-glyph-sizes="/);
      const uses = [...first.matchAll(/<use xlink:href="#glyph-\d+-\d+" x="([^"]*)" y="([^"]*)"\/>/g)].map((m) => [Number(m[1]), Number(m[2])]);
      assert.ok(uses.length > 40);
      const shown = await shownPicture(first);
      assert.ok(!shown.includes('xlink:href="#glyph-'));
      const set = [...shown.matchAll(/<text font-family="g\d+" font-size="[^"]*" x="([^"]*)" y="([^"]*)">([^<]*)<\/text>/g)].flatMap(([, x, y, text]) => {
        const xs = x.split(' ').map(Number);
        const ys = y.split(' ').map(Number);
        assert.equal([...text].length, xs.length, 'a place for every glyph');
        return xs.map((v, i) => [v, ys[i] ?? ys.at(-1)]);
      });
      assert.deepEqual(set, uses);
      assert.equal(await draw('2.svg'), first);
      // (what pdf.js cannot read is shown as it was drawn)
      const bare = await drawPagePicture(1, path.join(dir, 'missing.pdf'), path.join(dir, '3.svg'), async () => writeFileSync(path.join(dir, '3.svg'), PICTURE));
      assert.equal(await shownPicture(bare), PICTURE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

// the viewer's own markup of an `outline` command
const APP = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
function viewer() {
  const readyFonts = new Set();
  const part = APP.slice(APP.indexOf('const commandPiece = new WeakMap();'), APP.indexOf('function svgParts('));
  return Object.assign(Function('readyFonts', 'escapeXml', 'geometry', 'FONT_FAMILY',
    `${part}; return { rememberOutlines, pieceOfCommand };`)(readyFonts, String, {}, {}), { readyFonts });
}

test('a live formula is drawn from its outlines until the fonts are there, then as text; what a click finds is the box of its ink both times', () => {
  const view = viewer();
  view.rememberOutlines({ outlines: { a: 'M 0 0 L 5 0 L 5 -7 L 0 -7 Z M 0 0 ', b: 'M 0 0 C 0 -4 4 -4 4 0 Z M 0 0 ' } });
  const cmd = { op: 'outline', x: 100, y: 200, w: 12, gh: 7, gd: 0, g: [['a', 0, 0], ['b', 6, -3]], rules: [[0, 2, 12, 0.4]],
    t: [['o-1', 10, '', [0], 0], ['o-2', 7, '', [6], -3]], src: 'b1', mtext: 1 };
  const paths = view.pieceOfCommand(cmd);
  assert.match(paths, /^<g class="tdom-outline" transform="translate\(100 200\)"/);
  assert.equal(paths.match(/<path /g).length, 2);
  assert.ok(!paths.includes('<text'));
  view.readyFonts.add('o-1');
  assert.equal(view.pieceOfCommand(cmd), paths, 'one font of two: no glyph changes its weight alone');
  view.readyFonts.add('o-2');
  const text = view.pieceOfCommand(cmd);
  assert.ok(!text.includes('<path'));
  // the curve's top is 3 above its ends (its control points are 4 above)
  assert.match(text, /<rect class="tdom-outline" x="100" y="193" width="12" height="9.4" data-src="b1" data-math="1"/);
  assert.ok(text.includes('<text font-family="o-1" font-size="10" x="100" y="200"></text>'));
  assert.ok(text.includes('<text font-family="o-2" font-size="7" x="106" y="197"></text>'));
  assert.ok(text.includes('<rect x="100" y="202" width="12" height="0.4"/>'), 'the fraction bar is drawn as it was');
  // a glyph that cannot be set as text keeps the command on its outlines
  assert.match(view.pieceOfCommand({ ...cmd, t: undefined }), /<path /);
});

test('a slanted or stretched font is set under its matrix, each glyph at its own place', () => {
  const view = viewer();
  view.rememberOutlines({ outlines: { a: 'M 0 0 L 5 0 L 5 -7 Z M 0 0 ' } });
  view.readyFonts.add('o-1');
  const text = view.pieceOfCommand({ op: 'outline', x: 100, y: 200, g: [['a', 0, 0], ['a', 8, 0]], t: [['o-1', 10, '', [0, 8], 0, [1.2, -0.2, 1]]], src: 'b1' });
  const [, a, c, d, x, y] = /transform="matrix\(([^ ]+) 0 ([^ ]+) ([^ ]+) 0 0\)" font-family="o-1" font-size="10" x="([^"]*)" y="([^"]*)"/.exec(text);
  x.split(' ').map(Number).forEach((v, i) => {
    assert.ok(Math.abs(v * a + y * c - (100 + 8 * i)) < 0.002 && Math.abs(y * d - 200) < 0.002, 'under the matrix it stands where TeX put it');
  });
});
