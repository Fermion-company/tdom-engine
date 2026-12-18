// The presenter's place in a beamer talk and what stands around it
// (docs/03, 「beamer」). Pure: web/present.js draws from these.
//
// A place is { frame, step }: the frame's number in the talk and the overlay
// step within it. It is kept by frame and step, not by page, so a line typed
// into an earlier slide during a rehearsal does not move the talk to another
// slide: the page is read from the slide map of the paper that is current.
(function (root) {
  const frameAt = (map, index) => map?.frames?.find((frame) => frame.index === index) ?? null;

  // The nearest place the map has: the frame if it is there (else the last
  // one), the step within what the frame has now.
  function clamp(map, pos) {
    const frames = map?.frames ?? [];
    if (!frames.length) return null;
    const index = Math.min(Math.max(Math.trunc(Number(pos?.frame)) || 1, 1), frames.length);
    const frame = frames[index - 1];
    const step = Math.min(Math.max(Math.trunc(Number(pos?.step)) || 1, 1), frame.steps);
    return { frame: frame.index, step };
  }

  function pageOf(map, pos) {
    const frame = frameAt(map, pos?.frame);
    return frame ? frame.from + pos.step - 1 : null;
  }

  /**
   * how: 'next' / 'prev' (a step; over a frame's end into the next frame's
   * first step, back into the previous frame's last: the way the slide
   * looked when it was left), 'next-slide' / 'prev-slide' (a frame; its
   * first step), 'first', 'last'.
   * Returns the place, or null where there is none further.
   */
  function move(map, pos, how) {
    const at = clamp(map, pos);
    if (!at) return null;
    const frames = map.frames;
    const i = frames.findIndex((frame) => frame.index === at.frame);
    const frame = frames[i];
    if (how === 'next') {
      if (at.step < frame.steps) return { frame: at.frame, step: at.step + 1 };
      return i + 1 < frames.length ? { frame: frames[i + 1].index, step: 1 } : null;
    }
    if (how === 'prev') {
      if (at.step > 1) return { frame: at.frame, step: at.step - 1 };
      return i > 0 ? { frame: frames[i - 1].index, step: frames[i - 1].steps } : null;
    }
    if (how === 'next-slide') return i + 1 < frames.length ? { frame: frames[i + 1].index, step: 1 } : null;
    if (how === 'prev-slide') return at.step > 1 ? { frame: at.frame, step: 1 } : i > 0 ? { frame: frames[i - 1].index, step: 1 } : null;
    if (how === 'first') return { frame: frames[0].index, step: 1 };
    if (how === 'last') return { frame: frames[frames.length - 1].index, step: frames[frames.length - 1].steps };
    return null;
  }

  // The text of \note{...} and \note[item]{...} in a frame's lines, one
  // entry per note, as the source has it (comments dropped). A frame without
  // lines (the map did not pair with the source) has none to show.
  function frameNotes(text, frame) {
    if (!Number.isInteger(frame?.fromLine) || !Number.isInteger(frame?.toLine)) return [];
    const body = String(text).split('\n').slice(frame.fromLine - 1, frame.toLine)
      .map((line) => line.replace(/(^|[^\\])%.*$/, '$1')).join('\n');
    const notes = [];
    const re = /\\note\s*(?:<[^>]*>\s*)?(?:\[[^\]]*\]\s*)?\{/g;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      let depth = 1;
      let i = re.lastIndex;
      for (; i < body.length && depth > 0; i++) {
        if (body[i] === '\\') i += 1;
        else if (body[i] === '{') depth += 1;
        else if (body[i] === '}') depth -= 1;
      }
      if (depth !== 0) break;
      const note = body.slice(re.lastIndex, i - 1).replace(/\r/g, '').split('\n').map((line) => line.trim()).join('\n').trim();
      if (note) notes.push(note);
      re.lastIndex = i;
    }
    return notes;
  }

  // What a time rehearsed is kept under: the frame's opening line (its
  // \\begin{frame} with options and title), and which of the frames opening
  // with that very line it is. So a time stays with its slide when slides
  // are moved or others are typed in around it, and is let go when the
  // slide is given another title. Returns Map(frame index -> key); empty
  // where the frames have no lines.
  function frameKeys(text, frames) {
    const lines = String(text).split('\n');
    const seen = new Map();
    const keys = new Map();
    for (const frame of frames ?? []) {
      if (!Number.isInteger(frame?.fromLine)) return new Map();
      const head = (lines[frame.fromLine - 1] ?? '').replace(/(^|[^\\])%.*$/, '$1').replace(/\s+/g, ' ').trim();
      const nth = (seen.get(head) ?? 0) + 1;
      seen.set(head, nth);
      keys.set(frame.index, `${head}#${nth}`);
    }
    return keys;
  }

  /**
   * Where the talk stands against the run before: how long that run took to
   * come as far as this one has.
   * keys: Map(frame index -> slide name); before: Map(slide name -> ms) of
   * the earlier run; start: the frame this run's clock started on; current:
   * the frame that is up; onCurrent: ms since the talk came to it; elapsed:
   * this run's clock.
   * The earlier run's time to here is its time on every slide from `start`
   * up to the one before `current`, and of `current` as much as has been
   * spent on it now (no more than it took then: staying longer is falling
   * behind). Returns { behindMs } (negative: ahead), or null where the
   * comparison has no ground: the talk is before its starting slide, or a
   * slide on the way has no earlier time.
   */
  function pace(keys, before, start, current, onCurrent, elapsed) {
    if (!Number.isInteger(start) || !Number.isInteger(current) || current < start) return null;
    let then = 0;
    for (let index = start; index <= current; index++) {
      const ms = before.get(keys.get(index));
      if (!Number.isFinite(ms)) return null;
      then += index < current ? ms : Math.min(ms, Math.max(0, onCurrent));
    }
    return { behindMs: elapsed - then };
  }

  // m:ss, or h:mm:ss from an hour on.
  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const two = (n) => String(n).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
  }

  // A note is written as Markdown with TeX math in it. Before Markdown reads
  // it the math is lifted out, so that Markdown does not take a formula's
  // _ and * for emphasis: each formula ($…$, \(…\), and for display $$…$$ or
  // \[…\]) becomes a mark that Markdown passes through untouched, and is put
  // back typeset afterwards. Code (`…` and ``` fences) is left as written.
  // A $ with no partner in its paragraph stays a $.
  // Returns { text, maths: [{ tex, display }] }; the mark for maths[n] is
  // mathMark(n).
  const mathMark = (n) => `${n}`;
  function liftMath(note) {
    const src = String(note);
    const maths = [];
    let text = '';
    const put = (tex, display) => { text += mathMark(maths.length); maths.push({ tex: tex.trim(), display }); };
    for (let i = 0; i < src.length;) {
      const ch = src[i];
      if (ch === '`') {
        let ticks = 1;
        while (src[i + ticks] === '`') ticks += 1;
        const close = src.indexOf('`'.repeat(ticks), i + ticks);
        const end = close < 0 ? (ticks >= 3 ? src.length : i + ticks) : close + ticks;
        text += src.slice(i, end);
        i = end;
      } else if (ch === '\\' && (src[i + 1] === '(' || src[i + 1] === '[')) {
        const display = src[i + 1] === '[';
        const close = src.indexOf(display ? '\\]' : '\\)', i + 2);
        if (close < 0) { text += src.slice(i, i + 2); i += 2; continue; }
        put(src.slice(i + 2, close), display);
        i = close + 2;
      } else if (ch === '\\' && i + 1 < src.length) {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (ch === '$') {
        const display = src[i + 1] === '$';
        const open = display ? 2 : 1;
        let close = -1;
        for (let j = i + open; j < src.length; j++) {
          if (src[j] === '\\') { j += 1; continue; }
          if (!display && src[j] === '\n' && src[j + 1] === '\n') break;
          if (src[j] === '$' && (!display || src[j + 1] === '$')) { close = j; break; }
        }
        const tex = close < 0 ? '' : src.slice(i + open, close);
        // (as TeX and Markdown both have it: no formula is empty, and an
        // inline one neither opens nor closes on a space, so "$5 and $6" is money)
        if (!tex.trim() || (!display && (/^\s|\s$/.test(tex)))) { text += ch; i += 1; continue; }
        put(tex, display);
        i = close + open;
      } else {
        text += ch;
        i += 1;
      }
    }
    return { text, maths };
  }

  // An editor Build imported by the host can have an exact PDF but no
  // matching .nav. It can be played by physical page. Never infer frame
  // ownership, overlay groups or editable ranges from a count alone.
  async function readMap(id = null, previous = null, current = null) {
    const res = await fetch('/canonical/slides' + (id ? '?c=' + id : ''), { cache: 'no-store' });
    if (res.ok) return res.json();
    if (res.status !== 404) return null;
    if (previous?.pageOnly && !id) {
      const status = await fetch('/status', { cache: 'no-store' }).then(r => r.json());
      if (status.canonical?.id === previous.id && status.documentEpoch === previous.epoch) return previous;
    }
    const doc = current ?? await fetch('/doc', { cache: 'no-store' }).then(r => r.json());
    const paper = doc.canonical;
    if (doc.previewPolicy !== 'shipping-exact' || !paper?.id || (id && id !== paper.id) ||
        paper.rev !== doc.layoutSrcRev || !Number.isSafeInteger(paper.pageCount) || paper.pageCount < 1) return null;
    const text = doc.source.replace(/(^|[^\\])%[^\n]*/gm, '$1');
    if (!/\\(?:documentclass|LoadClass|LoadClassWithOptions)\s*(?:\[[^\]]*\]\s*)?\{\s*beamer\s*\}/.test(text)) return null;
    return {
      id: paper.id, rev: paper.rev, pages: paper.pageCount, epoch: doc.documentEpoch,
      kkbeamer: /\bkkbeamer\b|\\kkb(?:animate|object|transition|beamersetup)\b/.test(text),
      sourcePaired: false, pageOnly: true,
      frames: Array.from({ length: paper.pageCount }, (_, i) => ({ index: i + 1, from: i + 1, to: i + 1, steps: 1 })),
    };
  }

  root.TdomPresent = Object.freeze({ readMap, clamp, pageOf, move, frameNotes, frameKeys, pace, clock, liftMath, mathMark });
})(typeof window === 'undefined' ? globalThis : window);
