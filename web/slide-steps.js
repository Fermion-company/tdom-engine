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

  root.TdomSlideSteps = Object.freeze({ plan, shownStep, apply });
})(typeof window === 'undefined' ? globalThis : window);
