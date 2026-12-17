// A verified Build is the backing paper of an otherwise empty shell.
// Only its masks and outlines depend on the edit sequence. Resident
// surfaces are never eligible for painting.
window.TdomReopenView = class {
  constructor(sheet, shell, painted, ask = () => {}) {
    this.sheet = this.owner = sheet;
    this.painted = () => {
      if (this.destination && [...this.destination.pages].every(p => p.openingPaper)) {
        this.scrollToPaper(this.destination.top);
      }
      painted();
    };
    this.ask = ask;
    this.pages = new Map();
    this.loading = new Map();
    this.parked = new Map();
    this.limit = sheet.budget ?? (globalThis.navigator?.deviceMemory || 1) * 2 ** 22;
    this.parallel = Math.max(1, Math.floor(Math.sqrt(this.limit / 2 ** 23)));
    this.observer = new IntersectionObserver(entries => {
      if (this.closed) return;
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) {
          if (this.pages.has(target)) {
            this.pages.get(target).requested = false;
            continue;
          }
          const entry = this.parked.get(target) ?? { n: Number(target.dataset.page), tries: 0 };
          this.parked.delete(target);
          this.pages.set(target, entry);
          if (entry.image && this.paint(target, entry)) this.painted();
        } else {
          const entry = this.pages.get(target);
          if (this.destination?.pages.has(target)) continue;
          if (entry?.timer) clearTimeout(entry.timer);
          this.pages.delete(target);
          if (entry?.image) {
            this.hold(target);
            this.parked.set(target, entry);
          } else if (entry && globalThis.setTimeout) {
            // The old and new intersection sets straddle a scroll. Give
            // the viewport a chance to settle before dropping its cover.
            if (this.settling) clearTimeout(this.settling);
            this.settling = setTimeout(() => {
              this.settling = null;
              if (!this.closed) this.painted();
            }, 100);
          }
        }
      }
      this.pump();
    });
    this.shells = Array.from({ length: sheet.pageCount }, (_, i) => shell(i + 1));
    for (const page of this.shells) {
      page.reopenView = this;
      const box = this.size(Number(page.dataset.page));
      if (page.style && box) page.style.aspectRatio = box.w + ' / ' + box.h;
      this.observer.observe(page);
    }
  }

  size(n) {
    return this.sheet.papers ? this.sheet.papers[n - 1] : this.sheet;
  }

  // Intersection notifications and the host's viewport snapshot can straddle
  // a scroll. Check the two edges before surrendering the static paper.
  static covers(required, viewport, pages) {
    if (!required.length) return false;
    const first = required[0][0], last = required[required.length - 1][0];
    if (last - first + 1 !== required.length) return false;
    const before = pages.get(first - 1), after = pages.get(last + 1);
    return !(before && before.getBoundingClientRect().bottom > viewport.top ||
      after && after.getBoundingClientRect().top < viewport.bottom);
  }

  // Once Live has displaced the host cover, do not scroll an empty
  // shell into it. Keep the last complete viewport while fetching the
  // destination. A failed request leaves the reader on that viewport.
  protectScroll(root) {
    if (this.root || this.closed || !root.addEventListener) return;
    this.root = root;
    this.top = root.scrollTop;
    this.scrolled = () => {
      if (root.scrollTop !== this.top) this.scrollToPaper(root.scrollTop);
    };
    this.wheel = e => {
      if (!e.cancelable || e.ctrlKey || e.shiftKey || !e.deltaY) return;
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? root.clientHeight : 1;
      const top = (this.destination?.top ?? root.scrollTop) + e.deltaY * scale;
      e.preventDefault();
      this.scrollToPaper(top);
    };
    root.addEventListener('scroll', this.scrolled);
    root.addEventListener('wheel', this.wheel, { passive: false });
  }

  scrollToPaper(top) {
    const root = this.root;
    if (this.closed || !root) return;
    top = Math.max(0, Math.min(top, root.scrollHeight - root.clientHeight));
    const y = root.getBoundingClientRect().top + top - root.scrollTop;
    const pages = new Set();
    let lo = 0, hi = this.shells.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.shells[mid].getBoundingClientRect().bottom <= y) lo = mid + 1;
      else hi = mid;
    }
    for (; lo < this.shells.length; lo++) {
      const page = this.shells[lo];
      if (page.getBoundingClientRect().top >= y + root.clientHeight) break;
      pages.add(page);
    }
    for (const [page, entry] of this.pages) {
      if (!entry.requested || pages.has(page)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.image) this.parked.set(page, entry);
      this.pages.delete(page);
    }
    this.destination = { top, pages };
    for (const page of pages) {
      if (this.pages.has(page)) continue;
      const entry = this.parked.get(page) ?? { n: Number(page.dataset.page), tries: 0 };
      this.parked.delete(page);
      entry.requested = true;
      this.pages.set(page, entry);
      if (entry.image) this.paint(page, entry);
    }
    if (pages.size && [...pages].every(p => p.openingPaper)) {
      this.destination = null;
      for (const page of pages) this.pages.get(page).requested = false;
      root.scrollTop = top;
      this.top = root.scrollTop;
    } else {
      root.scrollTop = this.top;
      this.pump();
    }
  }

  remove(page) {
    if (page.reopenView !== this || !page.openingPaper) return;
    page.openingPaper.remove();
    delete page.openingPaper;
    delete page.dataset.reopen;
    if (!page.provisionalDl && !page.classList.contains?.('is-final')) page.classList.add('awaiting-canonical');
  }

  revoke() {
    this.clearRetention();
    this.revoked = this.sheet.seq;
    for (const page of this.pages.keys()) this.hold(page);
    this.painted();
  }

  clearRetention() {
    if (this.retention) clearTimeout(this.retention);
    this.retention = null;
  }

  // The old frame is a cover, never evidence of the new revision.
  hold(page) {
    if (page.reopenView !== this || !page.openingPaper) return;
    page.openingPaper.removeAttribute?.('data-reopen');
    page.openingPaper.setAttribute('data-opening-hold', '');
    delete page.dataset.reopen;
  }

  discard() {
    for (const [page, entry] of [...this.pages, ...this.parked]) this.unmask(page, entry);
  }

  unmask(page, entry) {
    if (page.reopenView !== this || !page.openingPaper) return;
    const svg = page.openingPaper;
    if (svg.replaceChildren) {
      svg.replaceChildren(svg.firstElementChild);
      delete svg.openingRows;
      svg.removeAttribute('data-reopen');
    } else {
      const clean = this.background(entry);
      svg.replaceWith(clean);
      page.openingPaper = clean;
    }
    delete page.dataset.reopen;
  }

  update(sheet) {
    const old = this.sheet;
    if (this.closed || sheet.stream !== old.stream || sheet.epoch !== old.epoch || sheet.rev !== old.rev ||
        sheet.seq <= this.revoked || sheet.seq < old.seq || sheet.seq === old.seq && old.patches && !sheet.patches && !sheet.revoked) return;
    this.sheet = sheet;
    if (sheet.revoked) return this.revoke();
    // Expire a lost response, not a burst of edits outpacing the worker.
    if (!sheet.pending || sheet.seq !== old.seq) this.clearRetention();
    for (const [page, entry] of this.pages) {
      if (sheet.seq !== old.seq) {
        entry.tries = 0;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (!sheet.pending && sheet.patches && this.paint(page, entry)) continue;
      if (page.provisionalDl || page.classList.contains?.('is-final')) this.remove(page);
      else this.hold(page);
      if (sheet.pending && page.openingPaper && !this.retention && globalThis.setTimeout) {
        this.retention = setTimeout(() => {
          this.retention = null;
          if (!this.closed && this.sheet.pending) this.ask();
        }, 1500);
      }
    }
    this.pump();
    this.painted();
  }

  used() {
    let bytes = 0;
    for (const job of this.loading.values()) bytes += job.reserved || 0;
    for (const entry of this.pages.values()) bytes += entry.bytes || 0;
    for (const entry of this.parked.values()) bytes += entry.bytes;
    // An offscreen page can return before another decode finishes.
    // Retain its backing only while visible pages don't need the room.
    for (const [page, entry] of this.parked) {
      if (bytes <= this.limit) break;
      if (page.openingPaper?.openingRows?.length || this.destination?.pages.has(page)) continue;
      this.remove(page);
      this.parked.delete(page);
      bytes -= entry.bytes;
    }
    return bytes;
  }

  pump() {
    if (this.closed) return;
    for (const [page, entry] of this.pages) {
      if (this.loading.size >= this.parallel) break;
      if (entry.image || entry.timer || entry.tries >= 3 || this.loading.has(page)) continue;
      const job = { controller: globalThis.AbortController && new AbortController() };
      this.loading.set(page, job);
      entry.tries++;
      void this.load(page, entry.n, job);
    }
  }

  async load(page, n, job) {
    const { stream, epoch } = this.sheet;
    try {
      const query = new URLSearchParams({ stream, epoch, page: n });
      const result = await fetch('/reopen-page?' + query, { cache: 'no-store', signal: job.controller?.signal });
      if (!result.ok || this.closed || !this.pages.has(page)) return;
      const { image } = await result.json();
      if (this.closed || !this.pages.has(page) || image.length * 2 > this.limit / 4) return;
      const dimensions = this.size(n);
      if (!dimensions || !(dimensions.w > 0 && dimensions.h > 0)) return;
      job.reserved = image.length * 2 + Math.ceil(dimensions.w * 4/3) * Math.ceil(dimensions.h * 4/3) * 4;
      if (this.used() > this.limit) return;
      const img = job.img = new Image();
      img.src = 'data:image/svg+xml;base64,' + image;
      await img.decode();
      if (this.closed || page.reopenView !== this) return;
      if (img.naturalHeight && img.naturalWidth &&
          Math.abs(img.naturalWidth / img.naturalHeight - dimensions.w / dimensions.h) > 0.005) return;
      if (img.naturalWidth && img.naturalHeight) {
        job.reserved = image.length * 2 + img.naturalWidth * img.naturalHeight * 4;
      }
      if (this.used() > this.limit) return;
      const entry = this.pages.get(page);
      if (!entry) {
        // The bitmap belongs to the Build, never to an edit. An in-flight
        // decode may finish offscreen; cache only its unmarked background.
        this.parked.set(page, { n, image: img, bytes: job.reserved, tries: 0 });
        job.reserved = 0;
        return;
      }
      entry.image = img;
      entry.bytes = job.reserved;
      job.reserved = 0;
      if (this.paint(page, entry)) this.painted();
    } catch { /* no paper is preferable to an unverified replacement */ }
    finally {
      this.loading.delete(page);
      const entry = this.pages.get(page);
      if (!this.closed && entry?.requested && !entry.image && entry.tries >= 3) {
        this.scrollToPaper(this.top);
      }
      if (!this.closed && entry && !entry.image && entry.tries < 3 && globalThis.setTimeout) {
        entry.timer = setTimeout(() => { entry.timer = null; this.pump(); }, 100 * entry.tries);
      }
      this.pump();
    }
  }

  // Last gate before any paint, including a late decode. One
  // paragraph and one set of outlines must own each mask. Never clamp a box
  // from another page to fit this one.
  drawable(page, entry, background = false) {
    const { patches, seq, pageCount } = this.sheet;
    const n = entry.n;
    if (this.closed || this.owner.stream !== this.sheet.stream || this.owner.epoch !== this.sheet.epoch ||
        this.owner.rev !== this.sheet.rev || pageCount !== this.owner.pageCount ||
        page.reopenView !== this || this.pages.get(page) !== entry || !entry.image ||
        !Number.isSafeInteger(n) || n < 1 || n > pageCount || !Number.isSafeInteger(seq) ||
        !background && (seq <= this.revoked || this.sheet.pending || !Array.isArray(patches)) || page.provisionalDl ||
        page.classList.contains?.('is-final') || page.querySelector('svg') && !page.openingPaper) return false;
    let bytes = this.used();
    const seen = new Set();
    for (const patch of background ? [] : patches) {
      const box = this.size(patch.page);
      if (seen.has(patch.page) || !Number.isSafeInteger(patch.page) || patch.page < 1 ||
          patch.page > pageCount || !box || box.rotation || !Array.isArray(patch.rows)) return false;
      seen.add(patch.page);
      const placed = [];
      for (const row of patch.rows) {
        const { x, y, width, height, text } = row;
        if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || !(width > 0 && height > 0) ||
            x + width > box.w || y + height > box.h || typeof text !== 'string' ||
            placed.some(p => p.x < x + width && x < p.x + p.width && p.y < y + height && y < p.y + p.height)) return false;
        placed.push(row);
        const { paths, glyphs, delta, bottom } = row;
        if (!Array.isArray(paths) || !Array.isArray(glyphs) || !glyphs.length || glyphs.length !== [...text].length ||
            !Number.isFinite(delta) || !Number.isFinite(bottom) || bottom > box.h || y + height > bottom ||
            y + height + delta > bottom || height + delta <= 0 || delta && patch.rows.length !== 1) return false;
        for (const d of paths) {
          if (typeof d !== 'string' || !d.startsWith('M ') || !/^[MLCZ0-9. -]+$/.test(d)) return false;
          bytes += d.length * 2;
        }
        for (const [id, gx, gy] of glyphs) {
          if (!Number.isInteger(id) || !paths[id] || !Number.isFinite(gx) || !Number.isFinite(gy) ||
              gx < x - 0.5 || gx >= x + width || gy < y || gy > y + height + delta) return false;
          bytes += paths[id].length * 2 + 256;
        }
        bytes += text.length * 2 + 512;
      }
    }
    const size = this.size(n);
    const base = this.owner.papers?.[n - 1] ?? this.owner;
    return size && size.w === base.w && size.h === base.h && size.w > 0 && size.h > 0 && !size.rotation && bytes <= this.limit;
  }

  make(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  background(entry) {
    const { w, h } = this.size(entry.n);
    const svg = this.make('svg', { viewBox: '0 0 ' + w + ' ' + h });
    svg.append(this.make('image', { href: entry.image.src, width: w, height: h }));
    return svg;
  }

  paint(page, entry) {
    if (!page.openingPaper && (this.sheet.pending || !this.sheet.patches ||
        this.sheet.seq <= this.revoked) && this.drawable(page, entry, true)) {
      page.openingPaper = this.background(entry);
      page.append(page.openingPaper);
      page.classList.remove('awaiting-canonical');
      return true;
    }
    if (!this.drawable(page, entry)) return false;
    const { patches, seq } = this.sheet;
    const old = page.openingPaper;
    const svg = old?.replaceChildren ? old : this.background(entry);
    if (old === svg) this.unmask(page, entry);
    svg.removeAttribute?.('data-opening-hold');
    svg.openingRows = patches.find(p => p.page === entry.n)?.rows;
    svg.setAttribute('data-reopen', seq);
    for (const row of svg.openingRows ?? []) {
      const { x, y, width, height, delta, bottom, text, paths, glyphs } = row;
      svg.append(this.make('rect', { x, y, width, height: delta ? bottom - y : height, fill: 'white' }));
      if (delta) {
        const top = y + height + delta;
        const tail = bottom - y - height - Math.max(0, delta);
        if (tail > 0) {
          const clip = this.make('svg', { x, y: top, width, height: tail,
            viewBox: [x, top, width, tail].join(' '), overflow: 'hidden',
            style: 'width:' + width + 'px;height:' + tail + 'px' });
          const { w, h } = this.size(entry.n);
          clip.append(this.make('image', { href: entry.image.src, y: delta, width: w, height: h }));
          svg.append(clip);
        }
      }
      const chars = [...text];
      for (const [i, [id, gx, gy]] of glyphs.entries()) {
        svg.append(this.make('path', { d: paths[id], transform: 'translate(' + gx + ' ' + gy + ')',
          fill: '#000', 'data-char': chars[i] }));
      }
      const description = this.make('desc', {});
      description.textContent = text;
      svg.append(description);
    }
    if (!old) page.append(svg);
    else if (svg !== old) old.replaceWith(svg);
    page.openingPaper = svg;
    page.dataset.reopen = String(seq);
    page.classList.remove('awaiting-canonical');
    return true;
  }

  // A clock can request exact pixels, never approve an incorrect baseline.
  static spacing(page, row, ask = () => {}) {
    if (!row?.delta && !row?.lines?.length) return null;
    const lines = row.lines?.map(l => l.y) ?? [...new Set(row.glyphs.map(g => g[2]))].sort((a,b) => a-b);
    const last = lines.at(-1);
    const step = lines.length > 1 ? last - lines.at(-2) : Math.abs(row.delta);
    if (!(step > 0)) return null;
    let timer, done = false;
    const finish = () => {
      done = true;
      if (timer) clearTimeout(timer);
    };
    return {
      finish,
      wait(dl) {
        if (done || dl.page !== page) return false;
        const following = dl.commands.filter(c => c.op === 'glyphs' && c.y > last + step / 2);
        const next = following.reduce((a,c) => !a || c.y < a.y ? c : a, null);
        // A declined edit may itself add another line after the last
        // verified one. Check the adjacent baselines on both sides of
        // that boundary, even if the held frame had no height change.
        const matches = next && Math.abs(next.y - last - step) <= 0.5 && dl.commands.every(c => {
          if (c.op !== 'glyphs') return true;
          if (c.line != null && c.src === next.src && c.line === next.line) return Math.abs(c.y - next.y) <= 0.5;
          const offset = (c.y - last) / step;
          return offset < -0.5 || offset >= 2.5 || Math.abs(c.y - last - Math.round(offset) * step) <= 0.5;
        });
        if (matches) {
          if (timer) clearTimeout(timer);
          timer = null;
          return false;
        }
        timer ??= setTimeout(() => { if (!done) ask(); }, 4000);
        return true;
      },
    };
  }

  freeze() {
    this.closed = true;
    if (this.root) {
      this.root.removeEventListener('scroll', this.scrolled);
      this.root.removeEventListener('wheel', this.wheel);
      this.root = this.destination = null;
    }
    this.clearRetention();
    this.observer.disconnect();
    if (this.settling) clearTimeout(this.settling);
    for (const job of this.loading.values()) {
      job.controller?.abort();
      if (job.img) job.img.src = '';
    }
    for (const entry of this.pages.values()) if (entry.timer) clearTimeout(entry.timer);
  }

  // An unconfirmed frame stays together until the visible replacement
  // group is ready. Never use one of its rows as a resident list.
  take(confirmed, ask) {
    const papers = new Map();
    for (const [page, entry] of [...this.parked, ...this.pages]) {
      const svg = page.openingPaper;
      if (!svg || page.reopenView !== this) continue;
      const current = confirmed && page.dataset.reopen === String(this.sheet.seq);
      this.hold(page);
      if (svg.openingRows?.length) {
        if (!current) papers.atomic = true;
        svg.openingSpacing = this.constructor.spacing(entry.n, svg.openingRows[0], ask);
      }
      papers.set(entry.n, svg);
    }
    return papers;
  }

  close(keepBackground = false) {
    this.freeze();
    for (const page of this.shells) {
      if (page.reopenView !== this) continue;
      if (keepBackground && page.openingPaper) {
        this.unmask(page, this.pages.get(page) ?? this.parked.get(page));
        delete page.openingPaper;
      } else this.remove(page);
      delete page.reopenView;
    }
    this.loading.clear();
    this.pages.clear();
    this.parked.clear();
  }
};
