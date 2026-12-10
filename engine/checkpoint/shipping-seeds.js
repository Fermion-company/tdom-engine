import path from 'node:path';
import { readFileSync } from 'node:fs';

// The .aux every \include writes beside the job's own. They are outputs of
// the run as the job's files are (shipd.lua gives each branch its own), and
// what the next run reads back through the job's .aux (auxWithIncluded).
export function includedAuxFiles(source) {
  const files = new Set();
  for (const match of String(source ?? '').matchAll(/\\include\s*\{([^{}]+)\}/g)) {
    const name = match[1].trim().replace(/\.tex$/i, '');
    if (!name || !includedAuxName(`${name}.aux`)) continue;
    files.add(`${name}.aux`);
  }
  return [...files];
}

// (a file of the run's own directory tree, named as \include writes it)
function includedAuxName(name) {
  return typeof name === 'string' && /\.aux$/.test(name) && !/[\\#%\s]/.test(name) &&
    !path.posix.isAbsolute(name) && !name.split('/').includes('..') && name !== 'driver-ship.aux';
}

const AUX_INPUT = /^\\@input\{([^{}]+)\}\r?$/;

/**
 * A run's .aux as the next run reads it: every `\@input{child.aux}` line,
 * which is what \include leaves in the job's own file, stands for the
 * lines of that child. `read(name)` gives a child's text, or null for one
 * that is not there (its line stays). `included`, when given, collects the
 * names read.
 */
export function auxWithIncluded(text, read, included = null) {
  const source = String(text ?? '');
  if (!source.includes('\\@input{')) return source;
  return source.split('\n').map((line) => {
    const name = AUX_INPUT.exec(line)?.[1];
    if (!name || !includedAuxName(name)) return line;
    const child = read(name);
    if (typeof child !== 'string') return line;
    included?.add(name);
    return child.replace(/\r?\n$/, '');
  }).join('\n');
}

/** The children `\@input` lines of `text` name that are in `dir`, by name. */
export function includedAuxOf(text, dir, maxBytes = 8 * 1024 * 1024) {
  const children = {};
  let bytes = 0;
  auxWithIncluded(text, (name) => {
    if (children[name] !== undefined) return children[name];
    try {
      const child = readFileSync(path.join(dir, name), 'utf8');
      bytes += child.length;
      if (bytes > maxBytes) return null;
      children[name] = child;
      return child;
    } catch {
      return null;
    }
  });
  return children;
}

// A completed replay is only a seed for a fresh compile when the aux
// changed solely in the terminal physical count or the page field of a
// known label. Do not import TeX commands, link targets or label values.
export function paginationAuxChange(before, after, from, to) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < 1 || from === to ||
      typeof before !== 'string' || typeof after !== 'string' ||
      before.length > 1024 * 1024 || after.length > 1024 * 1024) return false;
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  if (oldLines.length !== newLines.length) return false;
  const last = oldLines.length - (oldLines.at(-1) === '' ? 2 : 1);
  const end = (pages) => `\\gdef \\@abspage@last{${pages}}`;
  const cr = oldLines[last]?.endsWith('\r') ? '\r' : '';
  if (oldLines[last] !== end(from) + cr || newLines[last] !== end(to) + cr) return false;
  const label = /^(\\newlabel\{[^{}]+\}\{\{[^{}]*\}\{)([1-9]\d*)(\}.*\}\r?)$/;
  for (let i = 0; i < last; i++) {
    if (oldLines[i] === newLines[i]) continue;
    const prior = label.exec(oldLines[i]);
    const next = label.exec(newLines[i]);
    if (!prior || !next || prior[1] !== next[1] || prior[3] !== next[3]) return false;
  }
  return true;
}

// A line of the aux family that differs from its certified one in a page
// number alone: the page field of a label, or of a contents entry (in the
// .aux and in the contents file LaTeX copies it to).
const PAGE_OF_LABEL = /^(\\newlabel\{[^{}]+\}\{\{[^{}]*\}\{)([1-9]\d*)(\}.*\}\r?)$/;
const PAGE_OF_ENTRY = /^((?:\\@writefile\{[A-Za-z0-9]+\}\{)?\\contentsline \{.*\{)([1-9]\d*)(\}\{[^{}]*\}(?:%|(?:\\protected@file@percent ?)?\})?\r?)$/;

/**
 * `after` (the outputs a complete replay wrote where they differ from the
 * certified run's, by extension) is `before` but for page numbers: a
 * heading or a labelled object that went to another page. Like
 * paginationAuxChange, this only decides what may seed a fresh compile; it
 * imports no TeX command, link target or label value.
 */
export function pageNumberOutputsChange(before, after) {
  const names = Object.keys(before ?? {});
  if (!names.length || names.length !== Object.keys(after ?? {}).length) return false;
  for (const name of names) {
    const was = before[name];
    const now = after[name];
    if (!/^(?:aux|toc|lof|lot)$/.test(name) || typeof was !== 'string' || typeof now !== 'string' ||
        was.length > 1024 * 1024 || now.length > 1024 * 1024 || was === now) return false;
    const oldLines = was.split('\n');
    const newLines = now.split('\n');
    if (oldLines.length !== newLines.length) return false;
    for (let i = 0; i < oldLines.length; i++) {
      if (oldLines[i] === newLines[i]) continue;
      const pattern = name === 'aux' && oldLines[i].startsWith('\\newlabel') ? PAGE_OF_LABEL : PAGE_OF_ENTRY;
      const prior = pattern.exec(oldLines[i]);
      const next = pattern.exec(newLines[i]);
      if (!prior || !next || prior[1] !== next[1] || prior[3] !== next[3]) return false;
    }
  }
  return true;
}

export function shippingLabelSeed(pages, blockLabelIdx, labelTable, shipLabelOverrides) {
  const blockPage = new Map();
  for (const page of pages) {
    for (const d of page.draw ?? []) {
      const bid = d.u?.blockId;
      if (bid && !blockPage.has(bid)) blockPage.set(bid, page.number);
    }
  }
  const labelPage = new Map();
  for (const [bid, keys] of blockLabelIdx) {
    for (const k of keys) {
      if (!labelPage.has(k)) labelPage.set(k, blockPage.get(bid) ?? 1);
    }
  }
  const labelSeed = [...labelTable].map(([k, v]) => [
    k,
    [shipLabelOverrides.get(k) ?? v, labelPage.get(k) ?? 1],
  ]);
  for (const [k, v] of shipLabelOverrides) {
    if (!labelTable.has(k)) labelSeed.push([k, [v, labelPage.get(k) ?? 1]]);
  }
  return labelSeed;
}

function readGroup(text, at) {
  while (at < text.length && /\s/.test(text[at])) at++;
  if (text[at] !== '{') return null;
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return { value: text.slice(at + 1, i), end: i + 1 };
  }
  return null;
}

// (a "%" that is not "\%": TeX reads the rest of the line as a comment)
function hasComment(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '%') return true;
  }
  return false;
}

function balanced(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * A line of an .aux that is one \newlabel and nothing else, cut at the page:
 * \newlabel{name}{{head}{page}tail}. Two such lines that agree in name, head
 * and tail differ in the page alone.
 */
export function labelPageParts(line) {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (!text.startsWith('\\newlabel{') || hasComment(text)) return null;
  const name = readGroup(text, 9);
  if (!name || !name.value || /[{}\\\s]/.test(name.value.replace(/ /g, '')) || text[name.end] !== '{') return null;
  const record = readGroup(text, name.end);
  if (!record || record.end !== text.length || record.value[0] !== '{') return null;
  const head = readGroup(record.value, 0);
  if (!head || record.value[head.end] !== '{') return null;
  const page = readGroup(record.value, head.end);
  if (!page) return null;
  const tail = record.value.slice(page.end);
  if (!balanced(tail)) return null;
  return { name: name.value, head: head.value, page: page.value, tail };
}

/**
 * The labels of the .aux a chain boots from whose page the chain asks TeX to
 * watch: every label a \newlabel line of its own defines. cleveref's own
 * records (name@cref) are left as they are: cleveref cuts their page apart
 * with delimited macros and reads it through one macro of its own, which is
 * watched instead. The boot run answers for each name whether the label it
 * holds could be watched.
 */
export function pageWatchCandidates(aux) {
  const names = new Set();
  const text = String(aux ?? '');
  if (text.length > 4 * 1024 * 1024) return [];
  for (const line of text.split('\n')) {
    const parts = labelPageParts(line);
    if (parts && !parts.name.endsWith('@cref')) names.add(parts.name);
    if (names.size > 20000) return [];
  }
  return [...names];
}

/**
 * Every value a canonical aux writes for each label, in write order.
 * beamer writes the same overlay label once per slide it is active on and
 * again for each \againframe (tex64-internal #76). Such a label has no
 * single promised value mid-run: TeX consumed the last one, while a replay
 * reports each definition as it happens.
 */
export function auxLabelValues(aux) {
  const values = new Map();
  const text = String(aux ?? '');
  const re = /\\newlabel\s*(?=\{)/g;
  let m;
  while ((m = re.exec(text))) {
    const key = readGroup(text, re.lastIndex);
    const record = key ? readGroup(text, key.end) : null;
    const first = record ? readGroup(record.value, 0) : null;
    if (!first) continue;
    const list = values.get(key.value) ?? [];
    list.push(first.value);
    values.set(key.value, list);
    re.lastIndex = record.end;
  }
  return values;
}
