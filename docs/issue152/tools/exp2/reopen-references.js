import { knownPrefix } from './reopen-context.js';

const compact = text => text.replace(/\s/g, '');
const reference = /\\(ref|eqref)\{([\p{L}\p{N}:_.-]+)\}/gu;

// Keep offsets in source units until both sides have the same literal
// commands. A splice spanning unchanged commands is ambiguous too.
export function referencePlan({line, now, ranges, start, end}) {
  const refs = [...line.matchAll(reference)], next = [...now.matchAll(reference)];
  if (!refs.length || refs.length !== next.length ||
      /[\\{}]/.test(line.replace(reference,'')) || /[\\{}]/.test(now.replace(reference,''))) return null;
  const spans = ranges ?? [[start,end]];
  if (!spans.length || spans.some(([a,b]) => !Number.isInteger(a) || !Number.isInteger(b) ||
      a < 0 || b < a || b > line.length)) return null;
  for (const [i, m] of refs.entries()) {
    if (m[0] !== next[i][0] || spans.some(([a,b]) => a < m.index + m[0].length && b > m.index)) return null;
  }
  return { line, now, refs, start: spans[0][0] };
}

// Walk the printed text once. Never backtrack to guess a split between
// neighbouring numbers. A reference cannot supply another control sequence.
export function recoverNumbers(plan, printed) {
  if (!plan) return null;
  const {line, now, refs, start} = plan;
  const values = new Map(), pieces = [];
  let source = 0, pos = 0;
  for (const m of refs) {
    const part = compact(line.slice(source, m.index));
    if (!printed.startsWith(part, pos)) return null;
    pos += part.length;
    const eq = m[1] === 'eqref';
    const pattern = eq ? /\((\d+(?:[.-]\d+)*)\)/y : /(\d+(?:[.-]\d+)*)/y;
    pattern.lastIndex = pos;
    const match = pattern.exec(printed);
    if (!match || (!eq && /[0-9]/.test(printed[pos-1]))) return null;
    if (values.has(m[2]) && values.get(m[2]) !== match[1]) return null;
    values.set(m[2], match[1]);
    pos += match[0].length;
    source = m.index + m[0].length;
    pieces.push(match[0]);
  }
  if (compact(line.slice(source)) !== printed.slice(pos)) return null;
  function expand(text) {
    let i = 0;
    return text.replace(reference, () => pieces[i++]);
  }
  return {line:expand(line), now:expand(now), prefix:compact(expand(line.slice(0,start))).length};
}

// Listing delimiters alone prove nothing. Collect only standalone blocks
// in an unmodified setup. The checkpoint must check EVERY payload line
// with its real input callback before either paragraph can be typeset.
export function listingInput(prefix) {
  const begin = prefix.search(/^\\begin\{document\}\r?$/m);
  if (begin < 0 || prefix.includes('^^')) return null;
  const preamble = prefix.slice(0,begin).split(/\r?\n/);
  const standard = /^\\documentclass(?:\[[\w,]+\])?\{(?:ltjs)?(?:book|article|report)\}$/;
  const packages = /^\\usepackage\{(?:KKluaverb|luatexja|amsmath|amssymb|xcolor)(?:,(?:amsmath|amssymb))*\}$/;
  const geometry = /^\\usepackage\[margin=\d+mm\]\{geometry\}$/;
  const metadata = /^\\(?:title|author)\{[^{}\\%]+\}$/;
  if (!preamble.includes('\\usepackage{KKluaverb}') || !preamble.every(s =>
    !s.trim() || standard.test(s) || packages.test(s) || geometry.test(s) || metadata.test(s))) return null;
  const input = [], rest = [];
  let inside = false;
  for (const s of prefix.slice(begin).split(/\r?\n/)) {
    if (!inside && s === '\\KKcodeS') inside = true;
    else if (inside && s === '\\KKcodeE') {
      input.push(s);
      inside = false;
      continue;
    } else if (s.includes('\\KK')) return null;
    (inside ? input : rest).push(s);
  }
  return !inside && input.length && knownPrefix(rest.join('\n')) ? input.join('\n')+'\n' : null;
}
