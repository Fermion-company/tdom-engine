// Only a canonical PDF carries kkbeamer's marked content. A ship wave or a
// different generation invalidates every page, including any work in flight.
window.TdomMotion = function (paper, audience, controls = document, navigate, sync, settled) {
  const canvas = document.createElement('canvas');
  canvas.hidden = true;
  paper.append(canvas);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const status = controls.querySelector('#motion-status');
  const replay = controls.querySelector('#motion-replay');
  let deck = null, current = null, incoming = null;

  let returns = [], pending, drag, moved;
  function hide() {
    canvas.hidden = true;
    status.textContent = '';
    replay.hidden = true;
  }
  function dispose() {
    current = pending = drag = null; returns = [];
    if (!deck) return;
    incoming = null;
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
    if (!state.playing || state.looping) prefetch();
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
    d.abort.signal.throwIfAborted();
    if (controls === document && replay) {
      d.tools = animation.presenterTools({ deck: d, audience, replay, capture, receive,
        async reload() {
          if (deck !== d || !current) return;
          const n = current.page;
          current = null;
          d.player?.destroy();
          d.player = null;
          for (const entry of d.cache.values()) entry.abort.abort();
          d.cache.clear();
          d.pages.fill(undefined);
          await show({ id: d.id, file: d.file, kkbeamer: true }, n, true);
        },
      });
    }
    return { pdf, pdfjs, layers, animation };
  }

  // Both the current page and its predecessor need the preceding overlay
  // identities. Retain one more completed page for Back, but never start
  // a new extraction for it or hold on to unusually large layer sets.
  function select(map, page) {
    if (!deck || deck.id !== map.id || deck.file !== map.file) {
      dispose();
      deck = { id: map.id, file: map.file, abort: new AbortController(), cache: new Map(), pages: Array(map.pages) };
      deck.opened = open(deck);
    }
    for (const [n, entry] of deck.cache) {
      if (Math.abs(n - page) <= 1) continue;
      if (n === page - 2 && entry.pixels <= 4 * canvas.width * canvas.height) continue;
      entry.abort.abort();
      deck.cache.delete(n);
      delete deck.pages[n - 1];
    }
    return deck;
  }

  // Hover/focus on the editor's Slides button only prepares layers. Never
  // start playback, reveal the answers, or notify the projector here.
  function prepare(map, page) {
    if (current) return;
    const d = select(map, page);
    for (const n of [page, page - 1]) {
      const ready = read(d, n);
      ready?.catch(() => {
        if (deck === d && !current && d.cache.get(n)?.ready === ready) dispose();
      });
    }
  }

  function prefetch() {
    const here = current;
    if (!here?.ready || here.prefetched) return;
    requestAnimationFrame(() => {
      if (current !== here) return;
      const state = deck.player.state();
      if (here.prefetched || (state.playing && !state.looping)) return;
      here.prefetched = true;
      settled?.(true);
      read(deck, here.page + 1)?.catch(() => {});
    });
  }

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
          doc: pdf, width: 1920, direct: true, signal, onFallback(error) { throw error; },
          beforeCrop() {
            if (current?.page === n || !d.player?.state().playing || !window.requestIdleCallback) return;
            return new Promise(resolve => requestIdleCallback(resolve, { timeout: 20 }));
          },
        });
        signal.throwIfAborted();
        if (d.tools?.files.size && data.timing?.media.length) {
          await animation.loadMedia([data], {}, { files: d.tools.files, muted: audience });
          signal.throwIfAborted();
        }
        const prepared = await animation.preparePage(data);
        signal.throwIfAborted();
        d.cache.get(n).pixels = prepared.layers.reduce((sum, layer) => sum + (layer.image ? layer.w * layer.h : 0), 0);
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
    const d = select(map, page);
    if (current?.page === page) return;
    const here = { page, ready: false };
    current = here;
    d.player?.pause();
    // The static image contains all answers. Keep it behind the player
    // until the initial state (or the explicit static fallback) is ready.
    if (canvas.hidden) {
      canvas.hidden = false;
      canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    }
    delete canvas.dataset.page;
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
      canvas.hidden = !(data.transition || data.cues?.length || data.links?.length ||
        data.timing?.media?.length || data.layers.some(l => l.fx));
      d.tools?.update(data);
      if (pending?.page === page) {
        d.player.restore(pending.state);
        pending = null;
        sync?.();
      }
      if (!audience) {
        const issues = d.player.inspect().warnings;
        status.title = issues.join('\n');
        if (issues.length) status.textContent = page + '　' + issues.join(' ／ ');
      }
      if (incoming?.id === d.id && incoming.page === page) receive(incoming);
      else incoming = null;
      // PDF.js renders and reads back whole layers on this same thread.
      // During a fade or reveal, changed() will resume this at the end.
      prefetch();
      // The presenter's view of the next slide waits for the change of page
      // only: a drawing can run on for seconds after it.
      setTimeout(() => { if (current === here) settled?.(false); }, d.player.state().transitionSeconds * 1000);
    } catch (error) {
      if (current !== here) return;
      console.warn('kkbeamer: showing the static page', error);
      hide();
      if (!audience) status.textContent = page + (controls.lang === 'en' ? ' · Static page, all content visible' : ' ページ　静止画で全内容が表示されます');
      d.player?.destroy();
      d.player = null;
      settled?.(true);
    }
  }

  function point(event) {
    const rect = canvas.getBoundingClientRect();
    const s = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    return [(event.clientX - rect.left - (rect.width - canvas.width * s) / 2) / s,
      (event.clientY - rect.top - (audience || controls !== document || document.fullscreenElement ? (rect.height - canvas.height * s) / 2 : 0)) / s];
  }
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', e => {
    moved = false;
    if (!current?.ready || e.button !== 0) return;
    const start = point(e), p = deck.player, id = p.hitTest(...start);
    const offset = p.dragOffset(id), angles = p.rotation(id);
    if (!offset && !angles) return;
    drag = { start, id, offset, angles };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (!drag || !current?.ready) return;
    const { start, id, offset, angles } = drag, [x, y] = point(e);
    if (Math.hypot(x - start[0], y - start[1]) < 2 && !moved) return;
    moved = true;
    const dx = (x - start[0]) / canvas.width, dy = (y - start[1]) / canvas.width;
    if (angles) deck.player.rotateModel(id, angles[0] + 480 * dy, angles[1] + 480 * dx);
    else deck.player.drag(id, offset[0] + dx, offset[1] + dy);
    sync?.();
  });
  canvas.addEventListener('lostpointercapture', () => { drag = null; });
  function goBack() {
    pending = returns.pop();
    if (pending) navigate(pending.page);
    return true;
  }
  function command(how, event) {
    if (!current?.ready || canvas.hidden) return false;
    const player = deck.player, state = player.state();
    if (event?.target === canvas) {
      if (moved) { moved = false; return true; }
      const id = player.hitTest(...point(event));
      const dest = player.destination(id);
      if (dest != null && navigate) {
        if (dest === 'return') return goBack();
        if (dest < deck.pages.length && dest + 1 !== current.page) {
          returns.push(capture());
          navigate(dest + 1);
        }
        return true;
      }
      if (id && player.trigger(id)) return true;
    }
    if (how === 'replay') { player.replay(); return true; }
    if (how === 'prev' && state.group) return player.back();
    if (how === 'prev' && returns.length) return goBack();
    if (how !== 'next') return false;
    if (state.playing && !state.looping) { player.finish(); return true; }
    if (state.group + 1 < state.groups) return player.next();
    return false;
  }
  async function edit(page, settings) {
    if (!current?.ready || current.page !== page) throw Error('組版を待ってからもう一度お試しください。');
    const d = deck, { animation } = await d.opened;
    d.player.pause();
    return animation.openMotionEditor({ animation, page: d.pages[page - 1], previous: d.pages[page - 2],
      number: page, close() { if (deck === d && current?.page === page) d.player?.resume(); }, ...settings });
  }
  return { show, prepare, command, capture, receive, dispose, edit };
};
