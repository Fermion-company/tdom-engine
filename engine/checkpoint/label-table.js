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
  beginHints(aux) {
    const hints = new Map();
    for (const line of aux.split('\n')) {
      const key = /^\\newlabel\{([a-zA-Z0-9:._-]+)\}/.exec(line)?.[1];
      if (!key || key.startsWith('cite:')) continue;
      const value = /^\\newlabel\{[^{}]+\}\{\{(\d+(?:\.\d+)*)\}\{\d+\}(?:\{\}\{[a-zA-Z0-9:._-]*\}\{\})?\}\r?$/.exec(line)?.[1];
      hints.set(key, hints.has(key) ? undefined : value);
    }
    this.hints = hints;
    this.used = new Map();
  }

  forJob(key) {
    const value = this.get(key);
    if (value !== undefined || !this.hints) return value;
    const hint = this.hints.get(key);
    if (hint !== undefined) this.used.set(key, hint);
    return hint;
  }

  discardHints() {
    this.hints = this.used = null;
  }

  // Reboot without hints on disagreement. A definition injected by a JOB
  // lives on in its descendants even if its own paragraph is retypeset.
  finishHints(counts) {
    const used = this.used;
    this.discardHints();
    for (const [key, value] of used) {
      if (counts.get(key) !== 1 || this.get(key) !== value) throw new Error('unconfirmed opening reference');
    }
  }

  set(key, value) {
    this.ever.add(key);
    return super.set(key, value);
  }
}
