/**
 * The labels of the resident document: key -> value, as blocks define them
 * (`\label`, `\bibitem`). It also remembers every key it has ever held.
 *
 * A JOB clears a reference whose label is gone from the table, because the
 * lineage it forks may still carry the definition a deleted `\label` left
 * behind (job-body.js). A key the table never held is not such a leftover:
 * the document defines it by other means, and clearing it turned every such
 * reference into ?? whenever its paragraph was typeset again. Those means
 * are xr's \externaldocument, \newlabel lines read from a file, and the
 * chapter window of a long document, whose other chapters are empty and
 * whose labels come from the last Build.
 */
export class LabelTable extends Map {
  constructor(entries) {
    super();
    this.ever = new Set();
    for (const [key, value] of entries ?? []) this.set(key, value);
  }

  // Hints are never definitions. Only literal numeric values from plain
  // labels travel from aux to TeX, and a second definition rules one out.
  beginHints(aux, hyperref = false, blocks) {
    const hints = new Map();
    for (const line of aux.split('\n')) {
      const key = /^\\newlabel\{([a-zA-Z0-9:._-]+)\}/.exec(line)?.[1];
      if (!key || key.startsWith('cite:')) continue;
      // Never copy the title (it may itself contain TeX) or page. A
      // hyperref JOB needs the same destination the live label would give it.
      const fields = /^\\newlabel\{[^{}]+\}\{\{(\d+(?:\.\d+)*)\}\{\d+\}(?:\{.*\}\{([a-zA-Z0-9:._-]*)\}\{\})?\}\r?$/.exec(line);
      const href = hyperref ? fields?.[2] : undefined;
      hints.set(key, !fields || hints.has(key) || (hyperref && !href) ? null : { value: fields[1], href });
    }
    // Labels written by packages and external documents need not have
    // any resident definition. Avoid speculating on them in the first place.
    if (blocks && hints.size) {
      const local = new Set();
      for (const { text } of blocks) {
        for (const match of text.matchAll(/\\label\s*\{([^{}]+)\}/g)) local.add(match[1]);
      }
      for (const key of hints.keys()) if (!local.has(key)) hints.delete(key);
    }
    this.hints = hints;
    this.used = new Map();
  }

  hintForJob(key) {
    const hint = this.hints.get(key);
    if (hint) this.used.set(key, hint);
    return hint;
  }

  discardHints() {
    this.hints = this.used = null;
  }

  // Reboot without hints on disagreement. A definition injected by a JOB
  // lives on in its descendants even if its own paragraph is retypeset.
  // `moved`: the document was left half laid out (reader-first.js) and may
  // have been edited since. A label that came out otherwise is then one an
  // edit moved: its key goes there, and the paragraphs that name it are
  // typeset again.
  finishHints(counts, hrefs, moved = null) {
    const used = this.used;
    this.discardHints();
    for (const [key, { value, href }] of used) {
      if (counts.get(key) !== 1 || this.get(key) !== value ||
          (href && hrefs?.get(key) !== href)) {
        if (moved) {
          this.ever.add(key);
          moved.add(key);
          continue;
        }
        throw new Error('unconfirmed opening reference');
      }
    }
  }

  set(key, value) {
    this.ever.add(key);
    return super.set(key, value);
  }
}
