// The steps of a beamer frame, shown as one slide with its other steps small
// beneath it (docs/03, 「beamer」).
//
// beamer ships a page per overlay step, so a frame of three steps is three
// sheets that differ by a line. Stacked like a book's pages they hide which
// sheets are one slide; here a frame is one row: the step that is shown, at
// the paper's width, and under it the frame's other steps, small, in order.
// A click on a small step shows that one.
//
// The pages stay the viewer's own page boxes, in the viewer's own order in
// the document: this only gives each a class, a flex order and a label. So
// nothing that addresses a page by its number (exact pictures, the click
// map, the reader's place) changes.
//
// `plan` is pure. It answers nothing where the slide map is not of the paper
// that is on screen (another number of pages): a step typed in or out moves
// every later page, and a grouping by the old map would then draw two
// frames' sheets as one slide. The caller shows the plain stack until the
// map of the new paper arrives.
(function (root) {
  /**
   * map: { pages, frames: [{ index, from, to, steps }] } (GET /canonical/slides)
   * pageCount: the pages of the paper on screen
   * shown: Map(frame index -> step shown), kept by the caller
   * Returns null, or Map(page -> { frame, step, steps, shown, order }).
   */
  function plan(map, pageCount, shown) {
    if (!map || !Array.isArray(map.frames) || map.pages !== pageCount) return null;
    const out = new Map();
    for (const frame of map.frames) {
      const pick = shownStep(frame, shown);
      for (let page = frame.from; page <= frame.to; page++) {
        const step = page - frame.from + 1;
        // The shown step leads its frame's row; the others keep their order after it.
        out.set(page, { frame: frame.index, step, steps: frame.steps, shown: step === pick,
          order: frame.index * 2 + (step === pick ? 0 : 1) });
      }
    }
    return out.size === pageCount ? out : null;
  }

  // The last step by default: the slide with everything on it, which is
  // what the source reads as.
  function shownStep(frame, shown) {
    const asked = Number(shown?.get(frame.index));
    return asked >= 1 && asked <= frame.steps ? asked : frame.steps;
  }

  /** Gives the page boxes of `pagesEl` their place in the plan (or takes it away for a null plan). */
  function apply(pagesEl, steps) {
    pagesEl.classList.toggle('slide-steps', !!steps);
    for (const div of pagesEl.querySelectorAll('.page')) {
      const at = steps?.get(Number(div.dataset.page));
      div.classList.toggle('slide-step-small', !!at && !at.shown);
      div.classList.toggle('slide-step-shown', !!at && at.shown && at.steps > 1);
      if (at) {
        div.style.order = String(at.order);
        div.dataset.slideStep = `${at.step}/${at.steps}`;
        div.dataset.slideFrame = String(at.frame);
      } else {
        div.style.order = '';
        delete div.dataset.slideStep;
        delete div.dataset.slideFrame;
      }
    }
  }

  /**
   * The edit that moves a frame one place (`by` = -1 earlier, +1 later).
   * text: the source the map's lines are of; frames: the map's, with lines.
   * Only the two frames change places: whatever stands between them (blank
   * lines, a \section, a comment) stays where it is.
   * Returns null where it cannot be one exact replacement: no neighbour, or
   * a frame that does not own its lines (text before \begin{frame} on its
   * first line, or after \end{frame} on its last: moving whole lines would
   * carry that text along).
   * Else { start, end, baseValue, replacement, frames }: the replaced range
   * (1-based line and column, end exclusive), its text now and after, and
   * the map as the moved source will give it (a frame keeps its steps).
   */
  function moveFrame(text, frames, index, by) {
    const at = frames.findIndex((frame) => frame.index === index);
    const other = at + by;
    if (at < 0 || !Number.isInteger(by) || by === 0 || other < 0 || other >= frames.length) return null;
    const lo = Math.min(at, other);
    const hi = Math.max(at, other);
    const lines = String(text).split('\n');
    const owns = (frame) => Number.isInteger(frame.fromLine) && Number.isInteger(frame.toLine) &&
      frame.fromLine >= 1 && frame.toLine <= lines.length && frame.toLine >= frame.fromLine &&
      /^\s*\\begin\s*\{frame\}/.test(lines[frame.fromLine - 1]) &&
      /\\end\s*\{frame\}\s*(?:%.*)?\r?$/.test(lines[frame.toLine - 1]);
    // The places from the frame's own to the one it goes to: the frame takes
    // the far one and each frame passed steps one place the other way. What
    // stands between two places (blank lines, \section, comments) stays there.
    const places = frames.slice(lo, hi + 1);
    for (let i = 0; i < places.length; i++) {
      if (!owns(places[i]) || (i > 0 && places[i].fromLine <= places[i - 1].toLine)) return null;
    }
    const taken = by > 0 ? [...places.slice(1), places[0]] : [places[places.length - 1], ...places.slice(0, -1)];
    const out = [];
    const lineOf = new Map();
    let line = places[0].fromLine;
    taken.forEach((frame, i) => {
      if (i > 0) {
        const between = lines.slice(places[i - 1].toLine, places[i].fromLine - 1);
        out.push(...between);
        line += between.length;
      }
      lineOf.set(frame, line);
      out.push(...lines.slice(frame.fromLine - 1, frame.toLine));
      line += frame.toLine - frame.fromLine + 1;
    });
    // Pages: every frame keeps its step count.
    const order = [...frames.slice(0, lo), ...taken, ...frames.slice(hi + 1)];
    let page = 1;
    const moved = order.map((frame, i) => {
      const from = page;
      page += frame.steps;
      const fromLine = lineOf.has(frame) ? lineOf.get(frame) : frame.fromLine;
      return { ...frame, index: i + 1, was: frame.index, from, to: page - 1,
        fromLine, toLine: fromLine + frame.toLine - frame.fromLine };
    });
    const last = places[places.length - 1];
    return {
      start: { line: places[0].fromLine, column: 1 },
      end: { line: last.toLine, column: lines[last.toLine - 1].replace(/\r$/, '').length + 1 },
      baseValue: lines.slice(places[0].fromLine - 1, last.toLine).join('\n').replace(/\r$/, ''),
      replacement: out.join('\n').replace(/\r$/, ''),
      frames: moved,
    };
  }

  // ---- a slide copied, added or taken out ----
  // Like moveFrame: one replacement over whole lines of a frame that owns
  // its lines, and the slide map the changed source will give (`was`: the
  // frame's number before, null for a new one). The page count changes, so
  // the map carries `pages` too.
  const ownsLines = (lines, frame) => Number.isInteger(frame?.fromLine) && Number.isInteger(frame?.toLine) &&
    frame.fromLine >= 1 && frame.toLine <= lines.length && frame.toLine >= frame.fromLine &&
    /^\s*\\begin\s*\{frame\}/.test(lines[frame.fromLine - 1]) &&
    /\\end\s*\{frame\}\s*(?:%.*)?\r?$/.test(lines[frame.toLine - 1]);
  const remap = (order) => {
    let page = 1;
    let shift = 0;
    const frames = order.map(({ frame, was, lines }, i) => {
      const from = page;
      page += frame.steps;
      // (lines: a frame put in pushes the later ones down by its length, one taken out pulls them up)
      const fromLine = lines ? lines.fromLine : frame.fromLine + shift;
      if (lines) shift += lines.shift;
      return { ...frame, index: i + 1, was, from, to: page - 1, fromLine, toLine: fromLine + frame.toLine - frame.fromLine };
    });
    return { frames, pages: page - 1 };
  };
  // The frame's last line and what follows it on new lines.
  function after(text, frames, index, added, steps) {
    const at = frames.findIndex((frame) => frame.index === index);
    const lines = String(text).split('\n');
    const frame = frames[at];
    if (at < 0 || !ownsLines(lines, frame)) return null;
    const last = lines[frame.toLine - 1];
    const eol = last.endsWith('\r') ? '\r\n' : '\n';
    const base = last.replace(/\r$/, '');
    const fresh = { ...frame, steps, fromLine: frame.toLine + 1, toLine: frame.toLine + added.length };
    const order = frames.map((f) => ({ frame: f, was: f.index }));
    order.splice(at + 1, 0, { frame: fresh, was: null, lines: { fromLine: frame.toLine + 1, shift: added.length } });
    return {
      start: { line: frame.toLine, column: 1 },
      end: { line: frame.toLine, column: base.length + 1 },
      baseValue: base,
      replacement: [base, ...added.map((line) => line.replace(/\r$/, ''))].join(eol),
      ...remap(order),
    };
  }
  function copyFrame(text, frames, index) {
    const frame = frames.find((f) => f.index === index);
    const lines = String(text).split('\n');
    if (!frame || !ownsLines(lines, frame)) return null;
    return after(text, frames, index, lines.slice(frame.fromLine - 1, frame.toLine), frame.steps);
  }
  // An empty slide after the frame, indented as the frame's opening line is.
  function addFrame(text, frames, index) {
    const frame = frames.find((f) => f.index === index);
    const indent = /^\s*/.exec(String(text).split('\n')[(frame?.fromLine ?? 1) - 1] ?? '')[0];
    return after(text, frames, index, [`${indent}\\begin{frame}{}`, indent, `${indent}\\end{frame}`], 1);
  }
  // The frame's lines go, with the line break after them (before them, for
  // the text's last line). The only frame of a talk is not taken out.
  function dropFrame(text, frames, index) {
    const at = frames.findIndex((frame) => frame.index === index);
    const lines = String(text).split('\n');
    const frame = frames[at];
    if (at < 0 || frames.length < 2 || !ownsLines(lines, frame)) return null;
    const body = lines.slice(frame.fromLine - 1, frame.toLine).join('\n');
    const count = frame.toLine - frame.fromLine + 1;
    const order = frames.filter((f) => f !== frame).map((f) => ({ frame: f, was: f.index,
      ...(f.fromLine > frame.toLine && { lines: { fromLine: f.fromLine - count, shift: 0 } }) }));
    const range = frame.toLine < lines.length
      ? { start: { line: frame.fromLine, column: 1 }, end: { line: frame.toLine + 1, column: 1 }, baseValue: `${body}\n` }
      : frame.fromLine > 1
        ? { start: { line: frame.fromLine - 1, column: lines[frame.fromLine - 2].length + 1 },
          end: { line: frame.toLine, column: lines[frame.toLine - 1].length + 1 }, baseValue: `\n${body}` }
        : null;
    return range && { ...range, replacement: '', ...remap(order) };
  }

  // How many places frame `index` moves when dropped in gap `gap` (0 = above
  // the first frame, n = below the last). 0: it already stands there.
  function dropBy(index, gap) {
    return gap < index - 1 ? gap - (index - 1) : gap > index ? gap - index : 0;
  }

  // A rehearsal inside the editor has its own controls and clock. In
  // particular its arrow keys never drive an audience on another screen.
  function createDeck(root, { changed, present, source, picture, editMotion }) {
    const core = window.TdomPresent;
    const stage = root.querySelector('.slide-stage');
    const image = stage.querySelector('img');
    const strip = root.querySelector('.slide-strip');
    const place = root.querySelector('#slide-place');
    const jump = root.querySelector('#slide-source');
    const motion = window.TdomMotion(stage, false, root, n => go(locate(n)));
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.id = 'slide-edit-motion';
    edit.hidden = true;
    jump.before(edit);
    edit.onclick = async () => {
      const n = page(), id = map.id;
      const stale = '原稿が更新されました。組版後に編集を開き直してください。';
      async function read() {
        const result = await fetch('/slides/source', {cache:'no-store'});
        if (!result.ok || id !== map?.id || n !== page()) throw Error(stale);
        const doc = await result.json();
        if (doc.slides?.id !== id || !doc.slides.sourcePaired) throw Error(stale);
        return doc;
      }
      try {
        const doc = await read();
        await motion.edit(n, { source: doc.text, range: frame(),
          goto(line) { source(map.file, line); },
          async apply(edits, patch) {
            const latest = await read();
            if (latest.documentEpoch !== doc.documentEpoch || latest.srcRev !== doc.srcRev ||
                latest.text !== doc.text || !editMotion?.(doc, patch)) throw Error(stale);
          },
        });
      } catch (error) { root.querySelector('#motion-status').textContent = error.message; }
    };
    let map = null, pos = null, selected = null, shown = null;
    const active = () => !root.hidden;
    const page = () => active() ? core.pageOf(map, pos) : null;
    const frame = () => map?.frames.find(f => f.index === pos?.frame);
    const locate = n => {
      const f = map.frames.find(f => f.from <= n && n <= f.to);
      return f ? { frame: f.index, step: n - f.from + 1 } : null;
    };
    const exact = n => '/canonical/' + n + '.svg?c=' + map.id;
    function filmstrip() {
      selected = null;
      strip.replaceChildren(...map.frames.map(f => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.frame = String(f.index);
        const thumb = new Image();
        thumb.loading = 'lazy';
        thumb.fetchPriority = 'low';
        thumb.decoding = 'async';
        thumb.alt = '';
        thumb.src = exact(f.to);
        button.append(thumb, String(f.index));
        return button;
      }));
    }
    function render(how) {
      if (!active()) return;
      const f = frame(), n = page();
      const src = picture(n, map) || exact(n);
      if (src !== shown) {
        shown = src;
        const next = new Image();
        next.onload = () => { if (shown === src) image.src = src; };
        next.onerror = () => {
          if (shown !== src || !src.startsWith('/ship/')) return;
          shown = exact(n);
          image.src = shown;
          void motion.show(map, n, true);
        };
        next.src = src;
        void motion.show(map, n, src.startsWith('/canonical/'), how);
      }
      const label = pos.frame + ' / ' + map.frames.length + (f.steps > 1 ? '  ·  ' + pos.step + '/' + f.steps : '');
      if (place.value !== label) place.value = label;
      jump.hidden = !map.sourcePaired || !map.file || !Number.isInteger(f.fromLine);
      edit.hidden = !map.kkbeamer || !map.sourcePaired || !editMotion || !src.startsWith('/canonical/');
      edit.textContent = root.lang === 'en' ? 'Edit motion' : '動きを編集';
      const button = strip.children[pos.frame - 1];
      if (selected !== button) {
        selected?.removeAttribute('aria-current');
        selected = button;
        button.setAttribute('aria-current', 'true');
        button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    function close() {
      const last = page();
      root.hidden = true;
      motion.dispose();
      shown = selected = pos = null;
      image.removeAttribute('src');
      strip.replaceChildren();
      changed(last);
    }
    function setMap(next) {
      if (map === next) return;
      if (!active()) motion.dispose();
      if (!next?.frames?.length || (map && next.file && map.file && next.file !== map.file)) {
        if (active()) close();
      }
      map = next;
      if (active()) {
        pos = core.clamp(map, pos);
        filmstrip();
        render();
      }
      changed();
    }
    function go(next, how) {
      if (!active() || !next || (next.frame === pos.frame && next.step === pos.step)) return;
      pos = next;
      render(how);
      changed();
    }
    function toggle(n, locale) {
      if (active()) return close();
      if (!map) return;
      pos = locate(n) || core.clamp(map, null);
      root.lang = locale === 'ja' ? 'ja' : 'en';
      root.querySelector('#slide-present-now span').textContent = root.lang === 'ja' ? '発表' : 'Present';
      root.hidden = false;
      filmstrip();
      render();
      root.focus({ preventScroll: true });
      changed();
    }
    function move(how, event) {
      if (motion.command(how, event) || how === 'replay') return;
      go(core.move(map, pos, how), how);
    }
    stage.addEventListener('click', event => {
      root.focus({ preventScroll: true });
      move('next', event);
    });
    strip.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (button) {
        go({ frame: Number(button.dataset.frame), step: 1 });
        root.focus({ preventScroll: true });
      }
    });
    root.querySelectorAll('[data-move]').forEach(button =>
      button.addEventListener('click', () => move(button.dataset.move)));
    jump.addEventListener('click', () => source(map.file, frame().fromLine));
    root.querySelector('#slide-present-now').addEventListener('click', () => present(pos));
    root.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.target.closest('button') && [' ', 'Enter'].includes(event.key)) return;
      const how = { ArrowRight: 'next', ' ': 'next', Enter: 'next', ArrowLeft: 'prev',
        ArrowDown: 'next-slide', ArrowUp: 'prev-slide', Home: 'first', End: 'last',
        r: 'replay', R: 'replay', Escape: 'close' }[event.key];
      if (typeof how !== 'string') return;
      event.preventDefault();
      event.stopPropagation();
      if (how === 'close') close();
      else move(how);
    });
    return { setMap, toggle, page, active, close, render,
      prepare(n) {
        if (!active() && map?.kkbeamer && locate(n) && !picture(n, map)) motion.prepare(map, n);
      },
      goto(n) { if (active()) go(locate(n), n === page() + 1 ? 'next' : undefined); },
      snapshot() { return map ? { active: active() } : null; },
    };
  }

  root.TdomSlideSteps = Object.freeze({ createDeck, plan, shownStep, apply, moveFrame, dropBy, copyFrame, addFrame, dropFrame });
})(typeof window === 'undefined' ? globalThis : window);
