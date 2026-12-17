exec(open(__file__.replace('next.py','edit.py')).read().split("change('engine/")[0])
p=H/'electron/services/tdom-engine.cjs'
change(p,'paper === this.openingPaper && paper.proof && !paper.stopped','paper === this.openingPaper && !paper.stopped')
change(p,'...(preview ? { reopen: paper.stream } : {}),','...(preview ? { reopen: paper.stream, reopenState: 1 } : {}),')
change('server.js','if (openingMirror && compactResponse && projectRoot && !context.overlays.size &&','if (openingMirror && body.reopenState === 1 && compactResponse && projectRoot && !context.overlays.size &&')
change('server.js','{ reopenPreview: 1, reopenState: 1, reopenOutcome:', '{ reopenPreview: 2, reopenState: 1, reopenOutcome:')
change(p,'status?.reopenPreview === 1 && status?.reopenState === 1','status?.reopenPreview === 2 && status?.reopenState === 1')
change('engine/reopen-session.js','    if (this.paper) this.notify({ kind: \'reopen\', sheet: { ...this.sheet(), revoked: true } });',"""    if (this.savedOnly) this.updateViewer();
    else if (this.paper) this.notify({ kind: 'reopen', sheet: { ...this.sheet(), revoked: true } });""")
change('engine/reopen-session.js','    if (this.failed) return this.abort();','    if (this.failed) {\n      if (this.savedOnly) this.invalidate();\n      return this.abort();\n    }')
change('engine/reopen-session.js','if (this.savedOnly && !saved || signal.aborted)', 'if ((this.savedOnly && !saved) || signal.aborted)')
