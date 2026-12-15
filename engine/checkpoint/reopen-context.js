// Check the state between checkpoint zero and the candidate, never execute
// a macro to find out whether it was harmless. Child inputs and unrecognised
// groups are opaque even when the following text happened to align.
const commands = new Set([
  'frontmatter', 'mainmatter', 'maketitle', 'tableofcontents', 'chapter', 'section',
  'subsection', 'subsubsection', 'label', 'footnote', 'ref', 'par', 'clearpage', 'newpage',
]);
const math = new Set(['int', 'infty', 'frac', 'label', ',']);

export function knownPrefix(prefix) {
  if (prefix.includes('^^')) return false;
  const begin = /\\begin\s*\{document\}/g;
  const m = begin.exec(prefix);
  if (!m || begin.test(prefix) || prefix.slice(0, m.index).split('\n').at(-1).trim()) return false;
  let depth = 0, equation = false;
  const tokens = /%[^\r\n]*|\\([A-Za-z@]+|[^\r\n])|[{}$~#&^_\\]/g;
  tokens.lastIndex = m.index + m[0].length;
  let t;
  while ((t = tokens.exec(prefix))) {
    const name = t[1];
    if (t[0][0] === '%') continue;
    if (t[0] === '{') { depth++; continue; }
    if (t[0] === '}') { if (--depth < 0) return false; continue; }
    if (name === 'begin' || name === 'end') {
      const env = /\s*\{([A-Za-z]+)\}/y;
      env.lastIndex = tokens.lastIndex;
      const match = env.exec(prefix);
      if (!match || depth) return false;
      tokens.lastIndex = env.lastIndex;
      if (match[1] === 'verbatim' && name === 'begin' && !equation) {
        const end = prefix.indexOf('\\end{verbatim}', tokens.lastIndex);
        if (end < 0) return false;
        tokens.lastIndex = end + '\\end{verbatim}'.length;
      } else {
        if (match[1] !== 'equation' || equation !== (name === 'end')) return false;
        equation = !equation;
      }
    } else if (equation ? !math.has(name) && !['^', '_'].includes(t[0]) : !commands.has(name)) {
      return false;
    }
  }
  return !depth && !equation;
}

// Standard Japanese characters share the normal break class. Keep each
// punctuation mark, small kana and other prohibited edge distinct.
function kind(c) {
  if (/[ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶー々ヽヾゝゞ]/u.test(c)) return c;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(c)) return 'ja';
  if (/\p{Script=Latin}/u.test(c)) return 'latin';
  if (/[0-9]/.test(c)) return 'number';
  return c;
}

export function knownJoins(before, after) {
  function* joins(text) {
    let last = 'start', gap = '';
    for (const c of text) {
      if (/\s/u.test(c)) { gap += c; continue; }
      const next = kind(c);
      yield JSON.stringify([last, gap, next]);
      last = next;
      gap = '';
    }
    yield JSON.stringify([last, gap, 'end']);
  }
  const seen = new Set(joins(before));
  for (const pair of joins(after)) if (!seen.has(pair)) return false;
  return true;
}

export function knownBreaks(before, after) {
  const edges = rows => rows.slice(1).map((r,i) => JSON.stringify([
    kind(rows[i].glyphs.at(-1).text), kind(r.glyphs[0].text),
  ]));
  const seen = new Set(edges(before));
  return edges(after).every(pair => seen.has(pair));
}
