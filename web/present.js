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

  const paper = $(audience ? 'audience-only' : 'now');
  const motion = window.TdomMotion(paper, audience, document, page => {
    const f = map.frames.find(f => f.from <= page && page <= f.to);
    if (f) go({ frame: f.index, step: page - f.from + 1 });
  }, () => channel?.postMessage({ type: 'motion', motion: motion.capture() }), audience ? null : atRest => { showNext(); if (atRest) lookAhead(); });
  window.addEventListener('pagehide', () => motion.dispose());

  let map = null;          // the slide map of the generation shown
  let notesOf = new Map(); // frame index -> [note]
  let notesFor = null;     // the generation the notes were read for
  // The time on each slide: `keys` names the slides (present-core.js
  // frameKeys), `spent` is this run's time under those names, `before` what
  // the engine had when this window opened (an earlier run's).
  let keys = new Map();
  let epoch = null;
  const spent = new Map();
  const before = new Map();
  let spentAt = null;
  let unsent = false;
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
  const timer = { ran: 0, since: null, slideSince: null, startFrame: null, pausedAt: null };
  const elapsed = () => timer.ran + (timer.since === null ? 0 : performance.now() - timer.since);
  function startTimer() {
    if (timer.since !== null) return;
    // (the slide a run's clock starts on: where its pace is counted from)
    if (!timer.ran) timer.startFrame = pos.frame;
    timer.since = performance.now();
    // (the time on the slide does not count the pause)
    if (timer.slideSince !== null && timer.pausedAt !== null) timer.slideSince += timer.since - timer.pausedAt;
    timer.pausedAt = null;
    timer.slideSince ??= timer.since;
  }
  function pauseTimer() { if (timer.since !== null) { account(); timer.ran = elapsed(); timer.pausedAt = performance.now(); timer.since = null; spentAt = null; sendTimings(); } }
  // The time since the last count goes to the slide that is up.
  function account() {
    const now = performance.now();
    const key = keys.get(pos.frame);
    if (timer.since !== null && spentAt !== null && key) {
      spent.set(key, (spent.get(key) ?? 0) + now - spentAt);
      unsent = true;
    }
    spentAt = timer.since === null ? null : now;
  }
  // Sent when the talk leaves a slide, stops, or the window goes.
  function sendTimings() {
    if (!unsent || epoch === null) return;
    unsent = false;
    const body = JSON.stringify({ documentEpoch: epoch, slides: [...spent].map(([key, ms]) => ({ key, ms })) });
    void fetch('/present/timings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => { unsent = true; });
  }
  function tick() {
    if (audience) return;
    account();
    $('elapsed').textContent = core.clock(elapsed());
    $('elapsed').classList.toggle('paused', timer.since === null);
    const toggle = $('timer-toggle');
    const label = timer.since === null ? (timer.ran ? '時計を再開する' : '時計を動かす') : '時計を止める';
    toggle.toggleAttribute('data-running', timer.since !== null);
    if (toggle.title !== label) { toggle.title = label; toggle.setAttribute('aria-label', label); }
    $('slide-time').textContent = timer.slideSince === null ? '' : core.clock(performance.now() - timer.slideSince);
    const earlier = before.get(keys.get(pos.frame));
    $('slide-before').textContent = earlier === undefined ? '' : core.clock(earlier);
    // Against the run before, at the same point of the talk. Shown from a
    // second's difference: under that the two runs are level.
    const pace = timer.since === null ? null
      : core.pace(keys, before, timer.startFrame, pos.frame, performance.now() - timer.slideSince, elapsed());
    const behind = pace ? Math.trunc(pace.behindMs / 1000) : 0;
    $('pace').textContent = !pace ? '' : behind > 0 ? `前回より ${core.clock(behind * 1000)} 遅れ` : behind < 0 ? `前回より ${core.clock(-behind * 1000)} 早い` : '前回と同じペース';
    $('pace').className = behind > 0 ? 'behind' : behind < 0 ? 'ahead' : '';
    const now = new Date();
    $('wall').textContent = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  // ---- a note, read as Markdown with TeX math (present-core.js liftMath) ----
  // The note is the author's own text, yet it is shown as text only: HTML
  // written in it is printed, not run; a link opens only to http(s), in
  // another window; a picture is its caption. A formula KaTeX cannot read
  // (a macro of the document's own, say) is shown as written, in red.
  const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let noteMarkdown = null;
  function markdown() {
    if (noteMarkdown || !window.marked) return noteMarkdown;
    noteMarkdown = new window.marked.Marked({
      gfm: true,
      breaks: true,
      renderer: {
        html: ({ text }) => escapeHtml(text),
        link({ href, tokens }) {
          const inner = this.parser.parseInline(tokens);
          return /^https?:\/\//i.test(href) ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : inner;
        },
        image: ({ text }) => escapeHtml(text),
      },
    });
    return noteMarkdown;
  }
  function noteView(note) {
    const view = document.createElement('div');
    view.className = 'note';
    const md = markdown();
    if (!md) { view.textContent = note; view.classList.add('plain'); return view; }
    const { text, maths } = core.liftMath(note);
    view.innerHTML = md.parse(text).replace(/(\d+)/g, (mark, n) => {
      const math = maths[Number(n)];
      if (!math) return '';
      if (!window.katex) return escapeHtml(math.display ? `\\[${math.tex}\\]` : `$${math.tex}$`);
      return window.katex.renderToString(math.tex, { displayMode: math.display, throwOnError: false, strict: 'ignore', trust: false });
    });
    return view;
  }

  // ---- every slide at once (G): a slide picked is where the talk goes ----
  // Each slide as it stands complete (its last step), with its number and
  // the time rehearsed on it. The talk's clock runs on beneath it.
  let picked = null; // the frame number highlighted while the overview is open
  const overviewOpen = () => !audience && !$('overview').hidden;
  function drawOverview() {
    const grid = $('overview-grid');
    grid.textContent = '';
    for (const frame of map?.frames ?? []) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.dataset.frame = String(frame.index);
      tile.className = (frame.index === pos.frame ? 'current ' : '') + (frame.index === picked ? 'picked' : '');
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.src = pictureOf(frame.to);
      const cap = document.createElement('span');
      cap.className = 'cap';
      const ms = spent.get(keys.get(frame.index)) ?? before.get(keys.get(frame.index));
      cap.innerHTML = `<b>${frame.index}</b>${frame.steps > 1 ? `<span>${frame.steps} 手</span>` : ''}${ms === undefined ? '' : `<span class="time">${core.clock(ms)}</span>`}`;
      tile.append(img, cap);
      grid.appendChild(tile);
    }
    grid.querySelector('.picked')?.scrollIntoView({ block: 'nearest' });
  }
  function setOverview(open) {
    if (audience || !map) return;
    $('overview').hidden = !open;
    if (open) { picked = pos.frame; drawOverview(); }
  }
  function pickInOverview(key) {
    const tiles = [...$('overview-grid').children];
    const at = tiles.findIndex((tile) => Number(tile.dataset.frame) === picked);
    // (a row is the tiles that stand at one height)
    const columns = tiles.filter((tile) => tile.offsetTop === tiles[0]?.offsetTop).length || 1;
    const to = at + ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[key] ?? 0);
    if (to < 0 || to >= tiles.length) return;
    tiles[at]?.classList.remove('picked');
    tiles[to].classList.add('picked');
    tiles[to].scrollIntoView({ block: 'nearest' });
    picked = Number(tiles[to].dataset.frame);
  }

  function showNext() {
    const after = core.move(map, pos, 'next');
    show($('next'), after ? core.pageOf(map, after) : null);
    $('next-label').textContent = !after ? '次' : after.frame === pos.frame ? '次（同じスライドの続き）' : '次のスライド';
  }

  // The slide after the next one, parsed while nothing moves: after the next
  // move, showNext then has it at hand and no frame of a drawing is dropped.
  let ahead = null;
  function lookAhead() {
    const next = core.move(map, pos, 'next'), after = next && core.move(map, next, 'next');
    if (!after) return;
    ahead = new Image();
    ahead.src = pictureOf(core.pageOf(map, after));
  }

  function render(how) {
    const at = core.clamp(map, pos);
    if (!at) return;
    pos = at;
    if (overviewOpen()) drawOverview();
    const page = core.pageOf(map, pos);
    show(paper, page);
    void motion.show(map, page, pictureOf(page).startsWith('/canonical/'), how);
    if (audience) return;
    // Parsing the next slide's SVG can block the first frames of a fade.
    // For animated pages the player calls showNext when the fade is over.
    if (!map.kkbeamer || !pictureOf(page).startsWith('/canonical/')) showNext();
    const frame = map.frames.find((f) => f.index === pos.frame);
    $('place').textContent = `スライド ${pos.frame} / ${map.frames.length}`;
    $('step').textContent = frame.steps > 1 ? `${pos.step} / ${frame.steps} 手目` : '';
    const notes = $('notes');
    notes.textContent = '';
    for (const note of notesOf.get(pos.frame) ?? []) notes.appendChild(noteView(note));
  }

  function go(to, fromPeer = false, how) {
    const at = core.clamp(map, to);
    if (!at) { if (to) pos = to; return; }
    const slideChanged = at.frame !== pos.frame;
    const moved = slideChanged || at.step !== pos.step;
    if (!audience && slideChanged) { account(); sendTimings(); }
    pos = at;
    if (slideChanged && timer.since !== null) timer.slideSince = performance.now();
    if (moved || fromPeer) render(how);
    if (!fromPeer && moved) channel?.postMessage({ type: 'pos', pos, how });
    history.replaceState(null, '', `#frame=${pos.frame}&step=${pos.step}`);
  }
  function step(how, event) {
    if (motion.command(how, event)) {
      if (!audience && how === 'next') startTimer();
      channel?.postMessage({ type: 'motion', how, motion: motion.capture() });
      return;
    }
    if (how === 'replay') return;
    const to = core.move(map, pos, how);
    if (!to) return;
    if (!audience && (how === 'next' || how === 'next-slide')) startTimer();
    go(to, false, how);
  }

  channel?.addEventListener('message', (ev) => {
    const data = ev.data;
    if (data?.type === 'pos') {
      // (the presenter's clock also starts when the audience's window moved the talk on)
      if (!audience && map && core.pageOf(map, core.clamp(map, data.pos)) > core.pageOf(map, pos)) startTimer();
      go(data.pos, true, data.how);
      motion.receive(data.motion);
    } else if (data?.type === 'motion') {
      if (!audience && data.how === 'next') startTimer();
      motion.receive(data.motion);
    } else if (data?.type === 'hello' && !audience) channel.postMessage({ type: 'pos', pos, motion: motion.capture() });
  });

  // ---- the paper that is current: asked for once a second ----
  async function refresh() {
    let next = null;
    try {
      next = await core.readMap(null, map);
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
            account(); // (under the names the slides had until now)
            keys = core.frameKeys(doc.text, doc.slides.frames);
            epoch = Number(doc.documentEpoch);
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
  // ---- the slide show on this very screen ----
  // The presenter's own slide is taken to the whole screen, from the slide
  // the talk is on; the talk's keys and a click go on as before, and Escape
  // (the browser's own way out of the full screen) brings the presenter's
  // screen back where the talk then stands.
  function startShow() {
    if (audience || !map) return;
    if (overviewOpen()) setOverview(false);
    const slide = $('now');
    if (document.fullscreenElement === slide) return;
    const enter = () => slide.requestFullscreen?.().catch(() => { $('message').textContent = 'この画面を全画面にできませんでした'; });
    if (document.fullscreenElement) void document.exitFullscreen().then(enter, enter);
    else void enter();
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (overviewOpen()) {
      if (ev.key === 'Escape' || ev.key === 'g' || ev.key === 'G') { ev.preventDefault(); setOverview(false); }
      else if (ev.key === 'Enter') { ev.preventDefault(); setOverview(false); go({ frame: picked, step: 1 }); }
      else if (ev.key.startsWith('Arrow')) { ev.preventDefault(); pickInOverview(ev.key); }
      return;
    }
    // (not over the slide show: the overview would open unseen beneath it and take the keys)
    if (!audience && (ev.key === 'g' || ev.key === 'G')) { ev.preventDefault(); if (document.fullscreenElement !== $('now')) setOverview(true); return; }
    if (ev.target instanceof HTMLButtonElement && (ev.key === ' ' || ev.key === 'Enter')) return;
    if (KEYS[ev.key]) { ev.preventDefault(); step(KEYS[ev.key]); return; }
    if (ev.key === 'r' || ev.key === 'R') { step('replay'); return; }
    // (Escape leaves the slide show here as well: not every shell that shows this
    // page ends the full screen on Escape by itself)
    if (ev.key === 'Escape' && document.fullscreenElement) { ev.preventDefault(); void document.exitFullscreen().catch(() => {}); return; }
    if (!audience && ev.key === 'F5') { ev.preventDefault(); startShow(); return; }
    if (ev.key === 'f' || ev.key === 'F') {
      ev.preventDefault();
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  });

  paper.addEventListener('click', (ev) => step('next', ev));
  if (audience) {
    setTimeout(() => $('audience-hint').classList.add('gone'), 4000);
    channel?.postMessage({ type: 'hello' });
  } else {
    $('motion-replay').addEventListener('click', (ev) => { ev.currentTarget.blur(); step('replay'); });
    $('go-prev').addEventListener('click', (ev) => { ev.currentTarget.blur(); step('prev'); });
    $('go-next').addEventListener('click', (ev) => { ev.currentTarget.blur(); step('next'); });
    $('open-overview').addEventListener('click', (ev) => { ev.currentTarget.blur(); setOverview(true); });
    $('overview-grid').addEventListener('click', (ev) => {
      const tile = ev.target instanceof Element ? ev.target.closest('button[data-frame]') : null;
      if (!tile) return;
      setOverview(false);
      go({ frame: Number(tile.dataset.frame), step: 1 });
    });
    $('timer-toggle').addEventListener('click', () => { if (timer.since === null) startTimer(); else pauseTimer(); tick(); });
    $('timer-reset').addEventListener('click', () => { pauseTimer(); timer.ran = 0; timer.slideSince = null; timer.startFrame = null; timer.pausedAt = null; spent.clear(); tick(); });
    window.addEventListener('pagehide', () => { account(); sendTimings(); });
    $('times-clear').addEventListener('click', () => {
      if (!window.confirm('各スライドの時間の記録をすべて消します。元には戻せません。')) return;
      pauseTimer();
      spent.clear();
      before.clear();
      unsent = false;
      void fetch('/present/timings', { method: 'DELETE' }).catch(() => {});
      tick();
    });
    fetch('/present/timings', { cache: 'no-store' }).then((res) => res.json()).then((doc) => {
      for (const slide of doc.slides ?? []) before.set(slide.key, slide.ms);
    }).catch(() => {});
    $('start-show').addEventListener('click', (ev) => { ev.currentTarget.blur(); startShow(); });
    $('open-audience').addEventListener('click', () => {
      window.open(`/present?view=audience#frame=${pos.frame}&step=${pos.step}`, 'tdom-audience', 'popup,width=1280,height=720');
    });
    setInterval(tick, 250);
    tick();
  }
  setInterval(refresh, 1000);
  void refresh();
})();
