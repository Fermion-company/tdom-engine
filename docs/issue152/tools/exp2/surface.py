exec(open(__file__.replace('surface.py','edit.py')).read().split("change('engine/")[0])
p='engine/reopen-session.js'
change(p,"import { reopenPaper }", "import { readState } from './checkpoint/reopen-state.js';\nimport { reopenPaper }")
change(p,"typeset, load = reopenPaper", "typeset, savedOnly = false, load = reopenPaper")
change(p,"this.controller = new AbortController();","this.savedOnly = savedOnly;\n    this.controller = new AbortController();")
change(p,"  expand(value) {", """  // The host keeps its PDF surface and its ordinary viewport. The live
  // iframe only transports the verified rows during its staging phase.
  surface() {
    if (!this.savedOnly || this.closed) return null;
    const { stream, epoch, seq, pending, patches } = this;
    const patch = patches?.[0];
    const size = patch && this.paper?.papers[patch.page - 1];
    return { stream, epoch, seq, pending, patch, size, reset: patches?.length === 0 };
  }

  updateViewer() {
    if (this.savedOnly) this.notify({ kind: 'opening-patch', surface: this.surface() });
    else this.notify({ kind: 'reopen', sheet: this.sheet() });
  }

  async prepare(proof) {
    const { signal } = this.controller;
    const saved = this.savedOnly && await readState(this.cwd, this.file, proof, signal);
    if (this.savedOnly && !saved || signal.aborted) return null;
    const paper = await this.load(this.work, this.file, proof, this.cwd, signal);
    if (paper && saved) paper.saved = saved;
    return paper;
  }

  expand(value) {""")
change(p,"      const loading = this.loading ??= this.load(this.work, this.file, proof, this.cwd, this.controller.signal);","""      if (this.savedOnly) {
        if (proof) this.initialProof = proof;
        if (!this.loading && source === this.initialProof?.source) {
          this.pending = false;
          this.patches = [];
          this.updateViewer();
          return true;
        }
      }
      const loading = this.loading ??= this.prepare(proof ?? this.initialProof);""")
change(p,"      if (!paper || this.closed) return false;", """      if (this.closed) return false;
      if (!paper) {
        if (!this.savedOnly) return false;
        this.outcome = { seq, result: 'no-state' };
        this.pending = false;
        this.updateViewer();
        return true;
      }""")
p=E/p
s=p.read_text().replace("    this.notify({ kind: 'reopen', sheet: this.sheet() });","    this.updateViewer();")
s=s.replace("this.typeset = this.source = this.base = this.patches = null;", "this.typeset = this.source = this.base = this.initialProof = this.patches = null;")
p.write_text(s)
change('server.js','reopenPreview: 1, reopenOutcome:', 'reopenPreview: 1, reopenState: 1, reopenOutcome:')
change('server.js',"const sheet = req.headers['x-tdom-reopen'] === '1' && reopening?.sheet();", "const sheet = !reopening?.savedOnly && req.headers['x-tdom-reopen'] === '1' && reopening?.sheet();")
change('server.js','{ failedStream: reopening.stream } : {}, 503);','{ failedStream: reopening.stream } : { opening: reopening?.surface() }, 503);')
change('server.js','owner = reopening = new ReopenSession({ base: text,','owner = reopening = new ReopenSession({ savedOnly: true, base: text,')
change('web/app.js','function openEventStream() {',"""function forwardOpening(surface) {
  if (!embeddedHost || !surface || surface.epoch < (documentReset.pending?.epoch ?? documentReset.adoptedEpoch)) return;
  window.parent.postMessage({ source: 'tdom-embed', activationId: embedActivationId,
    action: 'opening-patch', documentEpoch: surface.epoch, surface }, '*');
}
function openEventStream() {""")
change('web/app.js',"if (response.status === 503 && docResync.handoff && response.json)", "if (response.status === 503 && response.json)")
change('web/app.js',"if (docResync.boot === read && status.failedStream","if (docResync.boot === read && status.opening) forwardOpening(status.opening);\n        if (docResync.boot === read && status.failedStream")
change('web/app.js',"const msg = JSON.parse(ev.data);\n      if (!resolveStreamLists(msg))", "const msg = JSON.parse(ev.data);\n      if (msg.kind === 'opening-patch') return forwardOpening(msg.surface);\n      if (!resolveStreamLists(msg))")
change(H/'electron/services/tdom-engine.cjs','this.openingPreview = status?.reopenPreview === 1;','this.openingPreview = status?.reopenPreview === 1 && status?.reopenState === 1;')
