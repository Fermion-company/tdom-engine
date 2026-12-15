// This view owns disposable sheets only. It never mounts a provisional
// snapshot, a hit map or a canonical image on a resident page.
window.TdomReopenView = class {
  constructor(sheet, shell, painted) {
    this.sheet = this.owner = sheet;
    this.painted = painted;
    this.pages = new Map();
    this.loading = new Map();
    this.limit = sheet.budget ?? (globalThis.navigator?.deviceMemory || 1) * 2 ** 22;
    this.parallel = Math.max(1, Math.floor(Math.sqrt(this.limit / 2 ** 23)));
    this.observer = new IntersectionObserver(entries => {
      if (this.closed) return;
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) {
          if (!this.pages.has(target)) this.pages.set(target, { n: Number(target.dataset.page), tries: 0 });
        } else {
          const entry = this.pages.get(target);
          if (entry?.timer) clearTimeout(entry.timer);
          this.pages.delete(target);
          this.remove(target);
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

  remove(page) {
    if (page.reopenView !== this || page.dataset.reopen === undefined) return;
    page.querySelector('svg[data-reopen]')?.remove();
    delete page.dataset.reopen;
    page.classList.add('awaiting-canonical');
  }

  update(sheet) {
    const old = this.sheet;
    if (this.closed || sheet.stream !== old.stream || sheet.epoch !== old.epoch || sheet.rev !== old.rev ||
        sheet.seq < old.seq || sheet.seq === old.seq && old.patches && !sheet.patches) return;
    this.sheet = sheet;
    // Retain already painted pixels only during the lookup. A decode
    // finishing now cannot paint the old sequence. A refusal retires it.
    if (sheet.pending) return;
    for (const [page, entry] of this.pages) {
      if (sheet.seq !== old.seq) {
        entry.tries = 0;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (!sheet.patches || !this.paint(page, entry)) this.remove(page);
    }
    this.pump();
    this.painted();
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
      const img = job.img = new Image();
      img.src = 'data:image/svg+xml;base64,' + image;
      await img.decode();
      const entry = this.pages.get(page);
      if (!entry || this.closed) return;
      const dimensions = this.size(n);
      if (!dimensions || img.naturalHeight && img.naturalWidth &&
          Math.abs(img.naturalWidth / img.naturalHeight - dimensions.w / dimensions.h) > 0.005) return;
      const bytes = image.length * 2 + (img.naturalWidth || 0) * (img.naturalHeight || 0) * 4;
      let used = 0;
      for (const other of this.pages.values()) used += other.bytes || 0;
      if (used + bytes > this.limit) return;
      entry.image = img;
      entry.bytes = bytes;
      if (this.paint(page, entry)) this.painted();
    } catch { /* no paper is preferable to an unverified replacement */ }
    finally {
      this.loading.delete(page);
      const entry = this.pages.get(page);
      if (!this.closed && entry && !entry.image && entry.tries < 3 && globalThis.setTimeout) {
        entry.timer = setTimeout(() => { entry.timer = null; this.pump(); }, 100 * entry.tries);
      }
      this.pump();
    }
  }

  // Last gate before any paint, including a late decode. One source
  // line and one printed span must own each mask. Never clamp a box
  // from another page to fit this one.
  drawable(page, entry) {
    const { patches, seq, pageCount } = this.sheet;
    const n = entry.n;
    if (this.closed || this.owner.stream !== this.sheet.stream || this.owner.epoch !== this.sheet.epoch ||
        this.owner.rev !== this.sheet.rev || pageCount !== this.owner.pageCount ||
        page.reopenView !== this || this.pages.get(page) !== entry || !entry.image ||
        !Number.isSafeInteger(n) || n < 1 || n > pageCount || !Number.isSafeInteger(seq) ||
        !Array.isArray(patches)) return false;
    let bytes = 0;
    for (const item of this.pages.values()) bytes += item.bytes || 0;
    const seen = new Set();
    for (const patch of patches) {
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
        bytes += text.length * 2 + 512;
      }
    }
    const size = this.size(n);
    return size && size.w > 0 && size.h > 0 && !size.rotation && bytes <= this.limit;
  }

  paint(page, entry) {
    if (!this.drawable(page, entry)) return false;
    const { w, h } = this.size(entry.n);
    const { patches, seq } = this.sheet;
    const make = (tag, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      return el;
    };
    const svg = make('svg', { viewBox: '0 0 ' + w + ' ' + h, 'data-reopen': seq });
    svg.append(make('image', { href: entry.image.src, width: w, height: h }));
    for (const { x, y, width, height, text } of patches.find(p => p.page === entry.n)?.rows ?? []) {
      svg.append(make('rect', { x, y, width, height, fill: 'white' }));
      if (!text) continue;
      const label = make('text', { x, y: y + height * 0.76, textLength: width, lengthAdjust: 'spacingAndGlyphs',
        'font-size': height * 0.72, 'font-family': 'serif', fill: 'black' });
      label.textContent = text;
      svg.append(label);
    }
    const old = page.querySelector('svg[data-reopen]');
    if (old) old.replaceWith(svg);
    else page.append(svg);
    page.dataset.reopen = String(seq);
    page.classList.remove('awaiting-canonical');
    return true;
  }

  close() {
    this.closed = true;
    this.observer.disconnect();
    for (const job of this.loading.values()) {
      job.controller?.abort();
      if (job.img) job.img.src = '';
    }
    for (const entry of this.pages.values()) if (entry.timer) clearTimeout(entry.timer);
    for (const page of this.shells) {
      if (page.reopenView !== this) continue;
      this.remove(page);
      delete page.reopenView;
    }
    this.pages.clear();
  }
};
