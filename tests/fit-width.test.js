// The paper's width at zoom 1 where no host names one: a length the viewer
// keeps itself, not the stylesheet's share of the pane (web/app.js
// keepOwnFitWidth). The last test measures in Chromium what the share costs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
const span = (a, b) => {
  const from = app.indexOf(a);
  assert.ok(from >= 0, `web/app.js has no "${a}"`);
  return app.slice(from, app.indexOf(b, from));
};

function viewer({ outer = 578, bar = 0, pad = [16, 16] } = {}) {
  const style = new Map();
  const context = {
    box: { outer, bar, pad },
    pagesEl: {
      get offsetWidth() { return context.box.outer; },
      get clientWidth() { return context.box.outer - context.box.bar; },
      style: { setProperty: (k, v) => style.set(k, v) },
    },
    getComputedStyle: () => ({ paddingLeft: `${context.box.pad[0]}px`, paddingRight: `${context.box.pad[1]}px` }),
    hostFitPx: 0,
  };
  vm.createContext(context);
  vm.runInContext(span('const OWN_FIT =', '\n// The paper point at the viewport centre, noted') +
    '\nthis.keepOwnFitWidth = keepOwnFitWidth; this.host = px => { hostFitPx = px; };', context);
  return { context, fit: () => style.get('--fit-width') };
}
const px = value => Number(/^([\d.]+)px$/.exec(value)?.[1]);

test('the numbers are the stylesheet\'s own', () => {
  const rule = /--fit-width:\s*min\((\d+)%,\s*(\d+)px\)/.exec(css);
  assert.ok(rule, 'style.css #pages --fit-width: min(<share>%, <most>px)');
  const v = viewer();
  assert.equal(vm.runInContext('OWN_FIT.share', v.context), Number(rule[1]) / 100);
  assert.equal(vm.runInContext('OWN_FIT.most', v.context), Number(rule[2]));
});

test('a pane with a box gets the paper\'s width as a length: the share of its content box, or the most', () => {
  const narrow = viewer({ outer: 578 });
  narrow.context.keepOwnFitWidth();
  assert.ok(Math.abs(px(narrow.fit()) - 0.92 * (578 - 32)) < 1e-9, narrow.fit());
  const wide = viewer({ outer: 1400 });
  wide.context.keepOwnFitWidth();
  assert.equal(wide.fit(), '640px');
});

test('a pane with no box yet keeps the stylesheet\'s rule, and takes the length once it has one', () => {
  const v = viewer({ outer: 0 });
  v.context.keepOwnFitWidth();
  assert.equal(v.fit(), undefined);
  v.context.box.outer = 578;
  v.context.keepOwnFitWidth();
  assert.ok(px(v.fit()) > 0);
});

test('the width follows the pane when it is resized', () => {
  const v = viewer({ outer: 578 });
  v.context.keepOwnFitWidth();
  v.context.box.outer = 700;
  v.context.keepOwnFitWidth();
  assert.ok(Math.abs(px(v.fit()) - 0.92 * (700 - 32)) < 1e-9, v.fit());
  v.context.box.outer = 400;
  v.context.keepOwnFitWidth();
  assert.ok(Math.abs(px(v.fit()) - 0.92 * (400 - 32)) < 1e-9, v.fit());
});

test('a scrollbar that comes narrows the paper; one that goes does not widen it again in the same pane', () => {
  // (narrower sheets are shorter: the bar that went would come back with the wider ones, and go again)
  const v = viewer({ outer: 578 });
  v.context.keepOwnFitWidth();
  v.context.box.bar = 10;
  v.context.keepOwnFitWidth();
  const withBar = px(v.fit());
  assert.ok(Math.abs(withBar - 0.92 * (578 - 10 - 32)) < 1e-9, v.fit());
  v.context.box.bar = 0;
  v.context.keepOwnFitWidth();
  assert.equal(px(v.fit()), withBar);
});

test('a pane whose padding changes gets the width of its new room, wider too', () => {
  const v = viewer({ outer: 578, pad: [16, 16] });
  v.context.keepOwnFitWidth();
  v.context.box.pad = [4, 4];
  v.context.keepOwnFitWidth();
  assert.ok(Math.abs(px(v.fit()) - 0.92 * (578 - 8)) < 1e-9, v.fit());
});

test('a width the host named is the host\'s: the viewer keeps none of its own then', () => {
  const v = viewer({ outer: 578 });
  v.context.host(538);
  v.context.keepOwnFitWidth();
  assert.equal(v.fit(), undefined);
});

test('the width is kept before a document\'s pages are made, when the pane is resized, and at the start', () => {
  // (and before the pane is emptied: a width asked of an empty pane puts its scroll at the top)
  const adopt = span('function adoptDoc(', '\n}\n');
  assert.match(adopt, /keepOwnFitWidth\(\);\n\s*pagesEl\.textContent = '';/, 'adoptDoc, before the pane is emptied');
  const resized = span('new ResizeObserver(() => {\n  keepOwnFitWidth();', '}).observe(pagesEl);');
  assert.match(resized, /keepOwnFitWidth\(\);\n\s*keepResizeAnchor\(\);/, 'before the reader\'s place is put back');
  assert.match(app, /\}\)\.observe\(pagesEl\);\nkeepOwnFitWidth\(\);\n/, 'at the start');
});

test('the host\'s width is taken even when it is the one the viewer kept itself', () => {
  const handler = span("else if (d.action === 'paper-width'", 'if (!same || ranged)');
  assert.match(handler, /const same = hostFitPx === Number\(d\.fitPx\) &&/);
});

// What the commit of a document's first pages does, a sheet at a time: ink on
// the sheet, then where a sheet stands (tryCommitProvisionalStages,
// queueCanonicalImageSwap). The real stylesheet and the real function; the
// sheets are sixty of six hundred runs of text each.
test('Chromium: with the kept length, ink put on one sheet does not lay the others out again', async t => {
  const requireHost = createRequire(new URL('../../TeX64-Pro/package.json', import.meta.url));
  let chromium;
  try { ({ chromium } = requireHost('playwright')); } catch { return t.skip('Playwright unavailable'); }
  let browser;
  try {
    // (with the pane's scrollbar: a headless browser hides it otherwise)
    browser = await chromium.launch({ args: ['--single-process', '--no-zygote', '--in-process-gpu'],
      ignoreDefaultArgs: ['--hide-scrollbars'] });
  } catch (error) { return t.skip('Chromium unavailable (' + error.message.split('\n')[0] + ')'); }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 578, height: 866 } });
  // (the embed's own frame around the pane: index.html's body, grid and section)
  await page.setContent(`<!doctype html><style>${css}</style><body class="is-embed is-embed-light" data-layout-view="preview">
    <main id="layout"><section id="preview-pane"><div id="pages"></div></section></main>`);
  const got = await page.evaluate(source => {
    const pagesEl = document.getElementById('pages');
    const runs = Array.from({ length: 600 }, (_, i) =>
      `<text x="${72 + (i % 12) * 38}" y="${90 + Math.floor(i / 12) * 13}" font-size="10">word ${i}</text>`).join('');
    pagesEl.innerHTML = Array.from({ length: 60 }, (_, n) =>
      `<div class="page" data-page="${n + 1}" style="aspect-ratio:595 / 842"><svg viewBox="0 0 595 842">${runs}</svg></div>`).join('');
    const sheets = [...pagesEl.children];
    const width = () => sheets[0].getBoundingClientRect().width;
    const commit = from => {
      const start = performance.now();
      for (const sheet of sheets.slice(from, from + 20)) {
        const svg = sheet.querySelector('svg');
        svg.replaceWith(svg.cloneNode(true));
        sheet.getBoundingClientRect();
      }
      return performance.now() - start;
    };
    const shareWidth = width();
    commit(40); // (the first layout of new nodes, in neither count)
    const share = commit(0);
    let hostFitPx = 0;
    (0, eval)(`var hostFitPx = 0; var pagesEl = document.getElementById('pages');\n${source}\nkeepOwnFitWidth();`);
    const lengthWidth = width();
    const length = commit(20);
    return { shareWidth, lengthWidth, share, length, fit: pagesEl.style.getPropertyValue('--fit-width'), bar: pagesEl.offsetWidth - pagesEl.clientWidth };
  }, span('const OWN_FIT =', '\n// The paper point at the viewport centre, noted'));
  t.diagnostic(`twenty sheets: ${Math.round(got.share)} ms with the share, ${Math.round(got.length)} ms with ${got.fit} (scrollbar ${got.bar}px)`);
  assert.match(got.fit, /^[\d.]+px$/);
  assert.ok(got.bar > 0, 'the pane has its scrollbar: what the cost was seen with');
  assert.ok(Math.abs(got.shareWidth - got.lengthWidth) < 0.5, `the paper is as wide as the stylesheet drew it: ${got.shareWidth} and ${got.lengthWidth}`);
  // (a browser in which the share costs nothing has nothing to compare)
  if (got.share > 200) assert.ok(got.length * 5 < got.share, `${got.length} ms against ${got.share} ms`);
});
