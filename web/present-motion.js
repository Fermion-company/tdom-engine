// Only a canonical PDF carries kkbeamer's marked content. A ship wave or a
// different generation invalidates every page, including any work in flight.
window.TdomMotion = function (paper, audience, controls = document) {
  const canvas = document.createElement('canvas');
  canvas.hidden = true;
  paper.append(canvas);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const status = controls.querySelector('#motion-status');
  const replay = controls.querySelector('#motion-replay');
  let deck = null, current = null, incoming = null;

  function hide() {
    canvas.hidden = true;
    status.textContent = '';
    replay.hidden = true;
  }
  function dispose() {
    current = null;
    if (!deck) return;
    delete canvas.dataset.page;
    delete canvas.dataset.playing;
    deck.abort.abort();
    for (const entry of deck.cache.values()) entry.abort.abort();
    deck.player?.destroy();
    void deck.task?.destroy().catch(() => {});
    deck = null;
    canvas.width = canvas.height = 0;
    hide();
  }
  function changed(state) {
    canvas.dataset.group = String(state.group);
    canvas.dataset.playing = String(state.playing);
    if (audience) return;
    replay.hidden = reduced.matches || !(state.duration || state.group === 0 && state.transition);
    const en = controls.lang === 'en';
    status.textContent = state.groups > 1 ? (en ? 'Step ' : '動き ') + (state.group + 1) + ' / ' + state.groups
      : state.playing ? (en ? 'Playing' : '再生中') : state.triggers.length ? (en ? 'Click a figure' : '図をクリック') : '';
  }
  reduced.addEventListener('change', () => deck?.player?.reduce(reduced.matches));

  async function open(d) {
    const [pdfjs, layers, animation] = await Promise.all([
      import('/host/web/pdfjs/pdf.min.mjs'),
      import('/kkbeamer/pdf-layers.mjs'),
      import('/kkbeamer/animation.mjs'),
    ]);
    d.abort.signal.throwIfAborted();
    const base = location.origin + '/host/web/pdfjs/';
    pdfjs.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
    d.task = pdfjs.getDocument({
      url: '/canonical.pdf?c=' + encodeURIComponent(d.id), isEvalSupported: false,
      cMapUrl: base + 'cmaps/', cMapPacked: true, standardFontDataUrl: base + 'standard_fonts/',
      wasmUrl: base + 'wasm/',
    });
    const pdf = await d.task.promise;
    if (pdf.numPages !== d.pages.length) throw Error('Slide map and PDF disagree');
    return { pdf, pdfjs, layers, animation };
  }

  // Keep the preceding page for overlay identities and the next for quick
  // advances. A jump cancels extractions outside that window.
  function read(d, n) {
    if (n < 1 || n > d.pages.length) return;
    if (d.cache.has(n)) return d.cache.get(n).ready;
    const abort = new AbortController();
    const ready = d.opened.then(async ({ pdf, pdfjs, layers, animation }) => {
      const signal = abort.signal;
      signal.throwIfAborted();
      const page = await pdf.getPage(n);
      try {
        signal.throwIfAborted();
        const data = await layers.extractPage(page, pdfjs, {
          width: 1920, direct: true, signal, onFallback(error) { throw error; },
          beforeCrop() {
            if (current?.page === n || !d.player?.state().playing || !window.requestIdleCallback) return;
            return new Promise(resolve => requestIdleCallback(resolve, { timeout: 20 }));
          },
        });
        signal.throwIfAborted();
        const prepared = await animation.preparePage(data);
        signal.throwIfAborted();
        d.pages[n - 1] = prepared;
        return prepared;
      } finally { page.cleanup(); }
    });
    d.cache.set(n, { ready, abort });
    return ready;
  }
  function receive(message) {
    if (!message) return;
    incoming = message;
    if (!current?.ready || current.page !== message.page || deck.id !== message.id) return;
    incoming = null;
    if (message.state.change && !deck.player.state().transitionSeconds) deck.player.replay();
    deck.player.restore(message.state, Math.max(0, Date.now() - message.at) / 1000);
  }
  function capture() {
    if (!current?.ready) return null;
    return { page: current.page, id: deck.id, state: deck.player.capture(), at: Date.now() };
  }
  async function show(map, page, canonical, how) {
    if (!canonical || !map.kkbeamer) { dispose(); return; }
    if (!deck || deck.id !== map.id || deck.file !== map.file) {
      dispose();
      deck = { id: map.id, file: map.file, abort: new AbortController(), cache: new Map(), pages: Array(map.pages) };
      deck.opened = open(deck);
    }
    if (current?.page === page) return;
    const d = deck, here = { page, ready: false };
    current = here;
    d.player?.pause();
    for (const [n, entry] of d.cache) {
      if (Math.abs(n - page) <= 1) continue;
      entry.abort.abort();
      d.cache.delete(n);
      delete d.pages[n - 1];
    }
    try {
      const [data, , { animation }] = await Promise.all([read(d, page), read(d, page - 1), d.opened]);
      if (current !== here) return;
      const end = how === 'prev';
      if (!d.player) {
        d.player = animation.createPlayer(canvas, d.pages, {
          liveMotion: () => !canvas.hasAttribute('data-offline'),
          initialIndex: page - 1, initialEnd: end, reducedMotion: reduced.matches, onChange: changed,
        });
      } else {
        d.player.show(page - 1, how === 'next' || how === 'next-slide', end);
      }
      here.ready = true;
      canvas.dataset.page = String(page);
      canvas.hidden = !(data.transition || data.cues?.length || data.layers.some(l => l.fx));
      if (incoming?.id === d.id && incoming.page === page) receive(incoming);
      else incoming = null;
      // Let the first frame reach the compositor before PDF.js uses the
      // following refreshes to prepare successive layers of the next page.
      requestAnimationFrame(() => {
        if (current === here) read(d, page + 1)?.catch(() => {});
      });
    } catch (error) {
      if (current !== here) return;
      console.warn('kkbeamer: showing the static page', error);
      hide();
      d.player?.destroy();
      d.player = null;
    }
  }

  function command(how, event) {
    if (!current?.ready || canvas.hidden) return false;
    const player = deck.player, state = player.state();
    if (event?.target === canvas) {
      // object-fit: contain, with the presenter aligned to the top.
      const rect = canvas.getBoundingClientRect();
      const s = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      const x = (event.clientX - rect.left - (rect.width - canvas.width * s) / 2) / s;
      const y = (event.clientY - rect.top - (audience || controls !== document ? (rect.height - canvas.height * s) / 2 : 0)) / s;
      const id = player.hitTest(x, y);
      if (id && player.trigger(id)) return true;
    }
    if (how === 'replay') { player.replay(); return true; }
    if (how === 'prev' && state.group) return player.back();
    if (how !== 'next') return false;
    if (state.playing && !state.looping) { player.finish(); return true; }
    if (state.group + 1 < state.groups) return player.next();
    return false;
  }
  return { show, command, capture, receive, dispose };
};
