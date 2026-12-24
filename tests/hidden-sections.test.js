import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// `display` in a rule of ours beats the browser's `[hidden] { display: none }`.
// The slide deck is a <section hidden> until a deck is open; its bar stood
// over every document that is not one.
test('a hidden section stays hidden: every rule that lays out <section> or <aside> by tag is undone for [hidden]', () => {
  const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<section id="editor-slides" hidden/);
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ at: m.index, selectors: m[1].split(',').map(s => s.trim()), body: m[2] }));
  for (const tag of ['section', 'aside']) {
    const shown = rules.filter(r => r.selectors.includes(tag) && /display:\s*(?!none)/.test(r.body));
    const gone = rules.filter(r => r.selectors.includes(`${tag}[hidden]`) && /display:\s*none/.test(r.body));
    assert.ok(shown.length && gone.length, tag);
    assert.ok(gone.at(-1).at > shown.at(-1).at);
  }
  // and nothing lays the deck out by its id while it is hidden
  for (const r of rules) for (const s of r.selectors) {
    if (/#editor-slides$/.test(s)) assert.doesNotMatch(r.body, /display:/, s);
  }
});
