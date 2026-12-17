exec(open(__file__.replace('host.py','edit.py')).read().split("change('engine/")[0])
p=H/'Resources/web/pdf-viewer.js'
change(p,'import { fallbackPaperEditor }', 'import { openingPatch } from "./pdf-opening-patch.js";\nimport { fallbackPaperEditor }')
change(p,'  const isLiveHeld =', '  const opening = openingPatch(pdfViewer, eventBus, () => liveActivation, isLivePending);\n  const isLiveHeld =')
change(p,'    liveActivation = null;', '    opening.clear();\n    liveActivation = null;')
change(p,'    liveActivation = {','    opening.clear();\n    liveActivation = {')
change(p,'        document.body.classList.remove("is-live-pending");','        opening.clear();\n        document.body.classList.remove("is-live-pending");')
change(p,'    if (data.action === "opening-failed") {','    if (data.action === "opening-patch") return opening.receive(data.surface);\n    if (data.action === "opening-failed") {')
change('engine/reopen-session.js','return { stream, epoch, seq, pending, patch, size, reset:', 'return { stream, epoch, seq, pending, patch, size, budget, reset:')
