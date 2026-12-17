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
    if (at < 0 || (by !== 1 && by !== -1) || other < 0 || other >= frames.length) return null;
    const first = frames[Math.min(at, other)];
    const second = frames[Math.max(at, other)];
    const lines = String(text).split('\n');
    const owns = (frame) => Number.isInteger(frame.fromLine) && Number.isInteger(frame.toLine) &&
      frame.fromLine >= 1 && frame.toLine <= lines.length && frame.toLine >= frame.fromLine &&
      /^\s*\\begin\s*\{frame\}/.test(lines[frame.fromLine - 1]) &&
      /\\end\s*\{frame\}\s*(?:%.*)?\r?$/.test(lines[frame.toLine - 1]);
    if (!owns(first) || !owns(second) || second.fromLine <= first.toLine) return null;
    const cut = (from, to) => lines.slice(from - 1, to).join('\n');
    const a = cut(first.fromLine, first.toLine);
    const between = lines.slice(first.toLine, second.fromLine - 1);
    const b = cut(second.fromLine, second.toLine);
    const join = (x, y) => [x, ...between, y].join('\n');
    // Pages: the two frames trade places and keep their step counts.
    const order = frames.map((frame) => frame);
    order[Math.min(at, other)] = second;
    order[Math.max(at, other)] = first;
    let page = 1;
    let line = 0;
    const moved = order.map((frame, i) => {
      const from = page;
      page += frame.steps;
      // (lines: only the two that moved change; the second's start shifts by the difference in length)
      const span = frame.toLine - frame.fromLine;
      const fromLine = frame === second ? first.fromLine
        : frame === first ? first.fromLine + (second.toLine - second.fromLine) + 1 + between.length
        : frame.fromLine;
      line = fromLine + span;
      return { ...frame, index: i + 1, was: frame.index, from, to: page - 1, fromLine, toLine: line };
    });
    return {
      start: { line: first.fromLine, column: 1 },
      end: { line: second.toLine, column: lines[second.toLine - 1].replace(/\r$/, '').length + 1 },
      baseValue: join(a, b).replace(/\r$/, ''),
      replacement: join(b.replace(/\r$/, ''), a).replace(/\r$/, ''),
      frames: moved,
    };
  }

  root.TdomSlideSteps = Object.freeze({ plan, shownStep, apply, moveFrame });
})(typeof window === 'undefined' ? globalThis : window);
