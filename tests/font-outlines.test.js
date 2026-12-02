// Glyph outlines read from the font file TeX used (font-outlines.js) must be
// the paths the page converter writes for the same glyphs, byte for byte:
// what the display list draws from them (display-list.js `outline`) is then
// what pdftocairo would have drawn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _internal, glyphOutlineSvg, glyphPieces, noteFontOutlines, noteGlyphIndices, prepareFontOutlines } from '../engine/checkpoint/font-outlines.js';
import { lineFidelity, runOutlinePieces } from '../engine/checkpoint/fidelity.js';
import { pdfPageSvgArgs } from '../engine/checkpoint/util/svg.js';

const { fixedToStr, decompose } = _internal;

test('numbers are written as cairo writes them: six decimals, more below 0.1, ties to even', () => {
  assert.equal(fixedToStr(0), '0');
  assert.equal(fixedToStr(256), '1');
  assert.equal(fixedToStr(-1728), '-6.75');
  assert.equal(fixedToStr(1250), '4.882812', '4.8828125 is a tie: to even');
  assert.equal(fixedToStr(418), '1.632812');
  assert.equal(fixedToStr(-10), '-0.0390625', 'below 0.1: six significant digits');
  assert.equal(fixedToStr(15), '0.0585938');
  assert.equal(fixedToStr(1), '0.00390625');
});

test('the path drops what cairo drops: a line on in the same direction, a degenerate line, the closing line', () => {
  // 26.6 points, already turned over; a square drawn with a split side and a closing point
  const square = [[0, 0, 1], [64, 0, 1], [128, 0, 1], [128, 128, 1], [128, 128, 1], [0, 128, 1], [0, 0, 1]];
  const path = decompose([{ pts: square }]);
  assert.deepEqual(path.ops, [['M', 0, 0], ['L', 512, 0], ['L', 512, 512], ['L', 0, 512], ['Z']]);
  // a quadratic arc: its cubic controls are cairo's 2/3 of the way, the
  // multiply and add fused and truncated (-24 + 2/3 * 60 is a hair under 16)
  const arc = decompose([{ pts: [[-6, 0, 1], [9, 9, 0], [18, 0, 1]] }]);
  assert.deepEqual(arc.ops[1], ['C', 15, 24, 48, 24, 72, 0]);
});

// The bytes are the converter's where it was measured (cairo 1.18 for arm64
// macOS, which fuses the multiply and add of its quadratic-to-cubic step,
// font-outlines.js twoThirds). A cairo built without fusing (x86-64, most
// Linux and Windows builds) may land a control point of a TrueType curve
// 1/256 pt away: there the paths must agree to that.
const FUSED = process.platform === 'darwin' && process.arch === 'arm64';
function sameOutline(mine, theirs, message) {
  if (FUSED || mine === theirs) return assert.equal(mine, theirs, message);
  const shape = (svg) => String(svg ?? '').replace(/[^MLCZ]/g, '');
  const numbers = (svg) => (String(svg ?? '').match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  assert.equal(shape(mine), shape(theirs), message);
  const a = numbers(mine);
  const b = numbers(theirs);
  assert.equal(a.length, b.length, message);
  assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= 1 / 256 + 1e-6), message);
}

const ready = ['lualatex', 'pdftocairo', 'kpsewhich'].every((tool) => spawnSync(tool, ['--version']).status === 0 ||
  spawnSync(tool, ['-v']).status === 0);

// Every glyph node a page ships, in order, with what the galley's font entry
// carries for its font (daemon.lua note_font): the converter writes one
// <use> per glyph, in the same order.
const DUMP = String.raw`
local GLYPH, HLIST, VLIST, DISC = node.id('glyph'), node.id('hlist'), node.id('vlist'), node.id('disc')
local out = io.open(tex.jobname .. '.glyphs', 'w')
local seen = {}
local function walk(head)
  for n in node.traverse(head) do
    if n.id == GLYPH then
      local f = font.getfont(n.font)
      local ch = f.characters and f.characters[n.char]
      if ch then
        if not seen[n.font] then
          seen[n.font] = true
          out:write(string.format('F\t%d\t%s\t%s\t%d\t%d\t%d\t%d\t%d\t%d\t%s\n', n.font, f.filename or '', f.name or '',
            f.size or 0, f.subfont or 0, f.slant or 0, f.extend or 1000, f.squeeze or 1000, f.mode or 0, tostring(f.width or 0)))
        end
        out:write(string.format('G\t%d\t%d\t%d\t%d\n', n.font, n.char, ch.index or -1, n.expansion_factor or 0))
      end
    elseif n.id == HLIST or n.id == VLIST then walk(n.list)
    elseif n.id == DISC then walk(n.replace) end
  end
end
luatexbase.add_to_callback('pre_shipout_filter', function(h) walk(h); out:close(); return true end, 'dump')
`;

const DOCS = {
  // Type 1 Computer Modern and AMS fonts through pdftex.map, a CFF OpenType
  // text font, T1-encoded Type 1 through an .enc file, a TrueType font with
  // composite glyphs, SlantFont and ExtendFont, and font expansion
  type1: String.raw`\documentclass{article}
\usepackage{amssymb}
\usepackage{fontspec}
\usepackage{microtype}
\newfontfamily\dejavu{DejaVuSans.ttf}
\begin{document}
Text fi ffl --- $x^2+y^2=z^2$, $\frac{1}{2}\sqrt{a+b}\sum_{i=1}^n \int_0^\infty e^{-x}\,dx \le \mathbb{R}\subsetneq\mathfrak{g}$
\[ \left(\frac{a}{b}\right)^{\!2} \Bigg\{ \alpha\beta\Gamma \nabla\partial \infty \Big\} \widehat{xyz} \overbrace{a+b} \]
{\fontencoding{T1}\selectfont \"a\c{c}\'e\^o\~n\aa{} \AE\ss{} \textit{italic} \textbf{Bold}}
{\dejavu ÉàçñÅß ǺǻőűḱṕẁǕ}
{\font\x=ptmro8r \x Slanted} {\font\y=pplr8rn \y Extended}

Expansion paragraph with words that will need stretching and shrinking across lines so the
glyphs are drawn wider and narrower here and there, more text, more text, a long enough paragraph.
\end{document}
`,
  // unicode-math: an OpenType MATH font, its script style (ssty) and size
  // variants, which only the glyph index names
  opentypeMath: String.raw`\documentclass{article}
\usepackage{unicode-math}
\begin{document}
$x^2+y^2=z^2$, $\sum_{i=1}^n \int_0^\infty \mathbb{R}\subsetneq\mathfrak{g}$
\[ \left(\frac{a}{b}\right)^{\!2} \Bigg\{ \alpha\nabla \Big\} \widehat{xyz} \overbrace{a+b} \sqrt{\frac{1}{\frac{a}{b}}} \]
\end{document}
`,
  // virtual fonts (mathptmx, psnfss: ptm*8t over ptm*8r, a fontinst
  // placeholder rule), luaotfload's squeeze, slant, extend and embolden
  virtual: String.raw`\documentclass{article}
\usepackage[T1]{fontenc}
\usepackage{mathptmx}
\begin{document}
Times é fi ffl ÆŒ \textsl{slanted} \textit{italic} \textbf{Bold}. $x^2+\alpha\int_0^1 f\,dx \sum_{i=1}^n \Gamma \le \infty \sqrt{ab}$
{\fontfamily{phv}\selectfont Helvetica é}
{\font\a={file:lmroman10-regular.otf:embolden=2} \a Bold ab}
{\font\b={file:lmroman10-regular.otf:squeeze=0.8} \b Squeeze ab}
{\font\c={file:lmroman10-regular.otf:slant=0.2;extend=1.2} \c Slant ab}
\end{document}
`,
  // luatexja: a CID-keyed CFF font
  japanese: String.raw`\documentclass{article}
\usepackage{luatexja}
\begin{document}
日本語の本文です。「括弧」、句読点。漢字とかなとカナ。数式 $x^2$ と和文。
\end{document}
`,
};

test('every glyph of a page is the converter\'s outline, byte for byte, at its place in a virtual font\'s character',
  { skip: !ready && 'lualatex, pdftocairo or kpsewhich not installed', timeout: 300_000 }, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'tdom-font-outlines-'));
    try {
      writeFileSync(path.join(root, 'dump.lua'), DUMP);
      let compared = 0;
      for (const [name, body] of Object.entries(DOCS)) {
        writeFileSync(path.join(root, `${name}.tex`), `\\directlua{dofile("dump.lua")}${body}`);
        // (a TeX installation without a document's packages or fonts, the
        // Windows runner's: that document is left out, the others compared)
        try {
          execFileSync('lualatex', ['-interaction=nonstopmode', '-halt-on-error', `${name}.tex`], { cwd: root, stdio: 'ignore', timeout: 120_000 });
        } catch {
          t.diagnostic(`${name}: not compiled here`);
          continue;
        }
        const svgPath = path.join(root, `${name}.svg`);
        execFileSync('pdftocairo', pdfPageSvgArgs(1, path.join(root, `${name}.pdf`), svgPath), { timeout: 60_000 });
        const svg = readFileSync(svgPath, 'utf8');
        const cut = svg.indexOf('</defs>');
        const defs = new Map([...svg.slice(0, cut).matchAll(/<g id="(glyph-\d+-\d+)">\s*([\s\S]*?)\s*<\/g>/g)].map((m) => [m[1], m[2]]));
        const uses = [...svg.slice(cut).matchAll(/<use xlink:href="#(glyph-[^"]+)" x="([^"]+)" y="([^"]+)"/g)]
          .map((m) => [m[1], Number(m[2]), Number(m[3])]);
        const glyphs = [];
        const sizes = new Map();
        for (const line of readFileSync(path.join(root, `${name}.glyphs`), 'utf8').split('\n')) {
          const [kind, ...f] = line.split('\t');
          if (kind === 'F') {
            const [fid, file, fontName, size, sub, sl, xt, sq, md, mw] = f;
            const key = `${name}:${fid}`;
            sizes.set(key, Math.round(Number(size) / 65781.76 * 1e6) / 1e6);
            noteFontOutlines(key, { file, name: fontName, size: sizes.get(key), sub: Number(sub) || undefined,
              sl: Number(sl) || undefined, xt: Number(xt) === 1000 ? undefined : Number(xt),
              sq: Number(sq) === 1000 ? undefined : Number(sq), md: Number(md) || undefined, mw: Number(mw) || undefined });
            prepareFontOutlines(key);
          } else if (kind === 'G') {
            const [fid, char, index, expansion] = f.map(Number);
            if (index >= 0) noteGlyphIndices(`${name}:${fid}`, [char, index]);
            glyphs.push({ key: `${name}:${fid}`, char, expansion });
          }
        }
        // (a virtual font's character is the glyphs it is made of: one <use> each)
        let u = 0;
        for (let k = 0; k < glyphs.length; k++) {
          const { key, char, expansion } = glyphs[k];
          const pieces = glyphPieces(key, sizes.get(key), char, null, expansion);
          const where = `${name} glyph ${k} (${key} slot ${char})`;
          assert.ok(pieces, `${where} has an outline`);
          const first = u;
          for (const piece of pieces.filter((p) => !p.rule)) {
            const [id, x, y] = uses[u++] ?? [];
            sameOutline(piece.d ? `<path d="${piece.d}"/>` : '', defs.get(id), `${where} is the converter's`);
            // where it stands in the character: to the converter's thousandth
            assert.ok(Math.abs(x - uses[first][1] - (piece.x - pieces[0].x)) < 0.02 &&
              Math.abs(y - uses[first][2] - (piece.y - pieces[0].y)) < 0.02, `${where} stands where the character puts it`);
            compared++;
          }
        }
        assert.equal(u, uses.length, `${name}: every <use> accounted for`);
      }
      assert.ok(compared > 100, `${compared} glyphs compared`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('a run of a font the browser is not given is drawn from outlines, and its line needs no picture',
  { skip: !ready && 'kpsewhich not installed' }, () => {
    noteFontOutlines('Fcmmi', { file: '', name: 'cmmi10', size: 9.96264 });
    const fonts = new Map([['Fcmmi', { tier: 'twin', file: '', name: 'cmmi10' }]]);
    const run = { f: 'Fcmmi', s: 9.96264, t: 'xy', x: 10, dy: 0, w: 10, gh: 5, gd: 2, m: 1, gp: [0, 5.7] };
    const pieces = runOutlinePieces(run, fonts);
    assert.equal(pieces.length, 2);
    assert.equal(pieces[1].x, 5.7);
    assert.equal(`<path d="${pieces[0].d}"/>`, glyphOutlineSvg('Fcmmi', 9.96264, 120));
    assert.equal(lineFidelity({ k: 'box', runs: [run] }, fonts).exact, false);
    assert.equal(lineFidelity({ k: 'box', runs: [{ ...run, gp: undefined }] }, fonts).exact, true, 'without its glyphs\' places');
  });

test('a stroked render mode other than fill, stroke or both is not drawn from outlines', () => {
  noteFontOutlines('Finvisible', { file: '', name: 'cmr10', size: 9.96264, md: 3 });
  assert.equal(prepareFontOutlines('Finvisible'), null);
});
