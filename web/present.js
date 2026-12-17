// The presenter's screen and the audience's screen of a beamer talk
// (docs/03, 「beamer」). GET /present is the presenter's: the step that is
// up, what comes next, the frame's \note text, the time. GET
// /present?view=audience is the slide alone, for the projector. The windows
// of one engine keep one place between them over a BroadcastChannel; a key
// in either moves both.
//
// The slides are the exact paper's pages (/canonical/N.svg) and the place
// is a frame and a step (present-core.js), read against the slide map of
// the generation that is current. So the talk follows the source while it
// is being rehearsed: a line corrected in the editor is on both screens
// with the next exact paper, at the same slide and step.
(() => {
  const core = window.TdomPresent;
  const audience = new URLSearchParams(location.search).get('view') === 'audience';
  document.body.className = audience ? 'audience' : 'presenter';
  const $ = (id) => document.getElementById(id);
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('tdom-present') : null;

  let map = null;          // the slide map of the generation shown
  let notesOf = new Map(); // frame index -> [note]
  let notesFor = null;     // the generation the notes were read for
  const hash = new URLSearchParams(location.hash.slice(1));
  let pos = { frame: Number(hash.get('frame')) || 1, step: Number(hash.get('step')) || 1 };

  // ---- the paper ahead of the exact one ----
  // A key in the editor is on the viewer's paper in a fraction of a second,
  // from the resident run's pages (`/ship/N.svg`); the exact paper follows
  // seconds later. The presenter's screens take those pages too, while they
  // are pages of the same talk: as many pages as the slide map has, of a
  // revision later than the map's. A wave of another page count is a step
  // or a slide typed in or out; where its pages stand is in the next map,
  // so the exact paper stays up until that comes.
  let ship = null; // { gen, srcRev, pass }
  function pictureOf(page) {
    if (ship && map && ship.pageCount === map.pages && ship.srcRev > map.rev) {
      return `/ship/${page}.svg?g=${ship.gen}&r=${ship.srcRev}${ship.pass ? `&p=${ship.pass}` : ''}`;
    }
    return `/canonical/${page}.svg?c=${map.id}`;
  }
  if ('EventSource' in window) {
    const stream = new EventSource('/present/events');
    stream.addEventListener('message', (ev) => {
      let wave = null;
      try { wave = JSON.parse(ev.data); } catch { return; }
      if (wave?.kind !== 'ship-wave') return;
      ship = { gen: wave.gen, srcRev: Number(wave.srcRev), pass: wave.pass, pageCount: wave.pageCount };
      if (map) render();
    });
  }

  // ---- pictures: the new one is decoded before it replaces the old ----
  const shownSrc = new WeakMap();
  function show(paper, page, endText = '') {
    const img = paper.querySelector('img');
    const end = paper.querySelector('.end');
    if (page === null) {
      shownSrc.set(paper, null);
      img.hidden = true;
      end.hidden = false;
      if (endText) end.textContent = endText;
      return;
    }
    const src = pictureOf(page);
    if (shownSrc.get(paper) === src) return;
    shownSrc.set(paper, src);
    const next = new Image();
    next.onload = () => {
      if (shownSrc.get(paper) !== src) return;
      img.src = src;
      img.hidden = false;
      end.hidden = true;
    };
    // (a wave's page a newer key has replaced is gone: the exact paper's page stands until the next wave)
    next.onerror = () => {
      if (shownSrc.get(paper) !== src || !src.startsWith('/ship/')) return;
      shownSrc.set(paper, null);
      ship = null;
      render();
    };
    next.src = src;
  }

  // ---- time: runs from the first move forward, or from 開始 ----
  const timer = { ran: 0, since: null, slideSince: null };
  const elapsed = () => timer.ran + (timer.since === null ? 0 : performance.now() - timer.since);
  function startTimer() { if (timer.since === null) { timer.since = performance.now(); timer.slideSince ??= timer.since; } }
  function pauseTimer() { if (timer.since !== null) { timer.ran = elapsed(); timer.since = null; } }
  function tick() {
    if (audience) return;
    $('elapsed').textContent = core.clock(elapsed());
    $('elapsed').classList.toggle('paused', timer.since === null);
    $('timer-toggle').textContent = timer.since === null ? (timer.ran ? '再開' : '開始') : '一時停止';
    $('slide-time').textContent = timer.slideSince === null ? '' : `このスライド ${core.clock(performance.now() - timer.slideSince)}`;
    const now = new Date();
    $('wall').textContent = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  function render() {
    const at = core.clamp(map, pos);
    if (!at) return;
    pos = at;
    const page = core.pageOf(map, pos);
    if (audience) { show($('audience-only'), page); return; }
    show($('now'), page);
    const after = core.move(map, pos, 'next');
    show($('next'), after ? core.pageOf(map, after) : null);
    $('next-label').textContent = !after ? '次' : after.frame === pos.frame ? '次（同じスライドの続き）' : '次（次のスライド）';
    const frame = map.frames.find((f) => f.index === pos.frame);
    $('place').textContent = `スライド ${pos.frame} / ${map.frames.length}` + (frame.steps > 1 ? `　${pos.step} / ${frame.steps} 手目` : '');
    const notes = $('notes');
    notes.textContent = '';
    for (const note of notesOf.get(pos.frame) ?? []) {
      const p = document.createElement('p');
      p.textContent = note;
      notes.appendChild(p);
    }
  }

  function go(to, fromPeer = false) {
    const at = core.clamp(map, to);
    if (!at) { if (to) pos = to; return; }
    const slideChanged = at.frame !== pos.frame;
    const moved = slideChanged || at.step !== pos.step;
    pos = at;
    if (slideChanged && timer.since !== null) timer.slideSince = performance.now();
    if (moved || fromPeer) render();
    if (!fromPeer && moved) channel?.postMessage({ type: 'pos', pos });
    history.replaceState(null, '', `#frame=${pos.frame}&step=${pos.step}`);
  }
  function step(how) {
    const to = core.move(map, pos, how);
    if (!to) return;
    if (!audience && (how === 'next' || how === 'next-slide')) startTimer();
    go(to);
  }

  channel?.addEventListener('message', (ev) => {
    const data = ev.data;
    if (data?.type === 'pos') {
      // (the presenter's clock also starts when the audience's window moved the talk on)
      if (!audience && map && core.pageOf(map, core.clamp(map, data.pos)) > core.pageOf(map, pos)) startTimer();
      go(data.pos, true);
    } else if (data?.type === 'hello' && !audience) channel.postMessage({ type: 'pos', pos });
  });

  // ---- the paper that is current: asked for once a second ----
  async function refresh() {
    let next = null;
    try {
      const res = await fetch('/canonical/slides', { cache: 'no-store' });
      next = res.ok ? await res.json() : null;
    } catch { return; }
    if (!next?.frames?.length) {
      if (!map && !audience) $('message').textContent = 'beamer のスライドがまだありません（組版を待っています）';
      return;
    }
    if (map?.id !== next.id) {
      map = next;
      if (!audience) $('message').textContent = '';
      render();
    }
    if (!audience && notesFor !== map.id) {
      // (answered only while the exact paper is of the source as it stands; asked again next time otherwise)
      try {
        const res = await fetch('/slides/source', { cache: 'no-store' });
        if (res.ok) {
          const doc = await res.json();
          if (doc.slides?.id === map.id) {
            notesOf = new Map(doc.slides.frames.map((frame) => [frame.index, core.frameNotes(doc.text, frame)]));
            notesFor = map.id;
            render();
          }
        } else if (res.status === 409 && (await res.json()).reason !== 'pending') {
          notesOf = new Map();
          notesFor = map.id;
          render();
        }
      } catch { /* asked again next time */ }
    }
  }

  const KEYS = { ArrowRight: 'next', ' ': 'next', PageDown: 'next', Enter: 'next', ArrowLeft: 'prev', PageUp: 'prev', Backspace: 'prev',
    ArrowDown: 'next-slide', ArrowUp: 'prev-slide', Home: 'first', End: 'last' };
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.target instanceof HTMLButtonElement && (ev.key === ' ' || ev.key === 'Enter')) return;
    if (KEYS[ev.key]) { ev.preventDefault(); step(KEYS[ev.key]); return; }
    if (ev.key === 'f' || ev.key === 'F') {
      ev.preventDefault();
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  });

  if (audience) {
    $('audience-only').addEventListener('click', () => step('next'));
    setTimeout(() => $('audience-hint').classList.add('gone'), 4000);
    channel?.postMessage({ type: 'hello' });
  } else {
    $('now').addEventListener('click', () => step('next'));
    $('timer-toggle').addEventListener('click', () => { if (timer.since === null) startTimer(); else pauseTimer(); tick(); });
    $('timer-reset').addEventListener('click', () => { timer.ran = 0; timer.since = null; timer.slideSince = null; tick(); });
    $('open-audience').addEventListener('click', () => {
      window.open(`/present?view=audience#frame=${pos.frame}&step=${pos.step}`, 'tdom-audience', 'popup,width=1280,height=720');
    });
    setInterval(tick, 250);
    tick();
  }
  setInterval(refresh, 1000);
  void refresh();
})();
