// PDF.js 5.6+ adapter. Keeps the PDF as the source of truth. No PDF script runs.
// Each layer is a tightly cropped transparent PNG in viewport pixel coordinates.
const num = (value, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new RangeError("Invalid KKB1 number");
  return n;
};

// A plain key list, not executable code. Fields in braces may contain commas.
function editFields(text) {
  const result = Object.create(null);
  for (const pair of text.split(/,(?![^{}]*\})/)) {
    const match = /^\s*([a-zA-Z]+)\s*=\s*(?:\{([^{}]*)\}|([^{}]*?))\s*$/.exec(pair);
    if (!match) throw new Error("Invalid kkbeamer edit field");
    const [, key, wrapped, plain] = match,
      value = wrapped ?? plain;
    if (["at", "duration", "group", "rank", "wait"].includes(key))
      result[key] = num(value, 0, key === "group" ? 4096 : 1e6);
    else if (["orient", "trace", "smooth"].includes(key)) result[key] = value === "true";
    else if (key === "stage") result.stage = Math.floor(num(value, 1, 4096));
    else if (key === "ease" && wrapped) readExtra(result, "bezier", value);
    else if (key === "route")
      result.route = value.split(",").map((point) => {
        const [x, y] = point.split("/");
        return [num(x, -9999, 9999), num(y, -9999, 9999)];
      });
    else if (
      ["after", "target", "ease", "enter", "exit", "path", "emphasis", "direction", "color"].includes(key) &&
      /^[A-Za-z0-9_.:@-]+$/.test(value)
    )
      result[key] = value;
    else throw new Error("Unknown kkbeamer edit field " + key);
  }
  return result;
}

function readExtra(fx, name, value) {
  const parts = value.split(",").map((s) => s.trim());
  switch (name) {
    case "exclusive":
      fx.exclusive = value;
      break;
    case "jump":
      if (value !== "return" && !/^[1-9]\d*$/.test(value)) throw Error("Invalid jump");
      fx.jump = value === "return" ? value : num(value, 1, 1e6) - 1;
      break;
    case "draggable":
      fx.draggable = value === "true";
      break;
    case "at":
    case "beat":
      fx[name] = num(value, 0, 86400);
      break;
    case "video":
    case "bookmark":
      fx[name] = value;
      break;
    case "turn":
    case "view":
      if (parts.length !== 3) throw Error("Expected 3 angles");
      fx[name] = parts.map((x) => num(x, -1e5, 1e5));
      break;
    case "vertices":
    case "target-vertices":
    case "faces": {
      if (parts.length > 2048) throw Error("Mesh is too large");
      const coords = parts.map((v) => v.split("/"));
      if (name === "faces") {
        if (!fx.vertices || coords.some((f) => f.length < 3 || f.length > 64)) throw Error("Invalid polygon");
        fx.faces = coords.map((face) => face.map((i) => Math.trunc(num(i, 1, fx.vertices.length)) - 1));
      } else {
        if (coords.some((v) => v.length !== 3)) throw Error("Expected x/y/z");
        if (name === "target-vertices" && coords.length !== fx.vertices?.length)
          throw Error("Vertex count mismatch");
        fx[name === "vertices" ? "vertices" : "deformed"] = coords.map((v) =>
          v.map((x) => num(x, -1e8, 1e8)),
        );
      }
      break;
    }
    case "variable":
      if (parts.length !== 2) throw Error("Expected variable={from,to}");
      fx.variable = parts.map((x) => num(x, -1e9, 1e9));
      break;
    case "bind-color": {
      const [expr, negative, positive] = value.split(";");
      if (!expr || ![negative, positive].every((x) => /^[a-f\d]{6}$/i.test(x?.trim())))
        throw Error("Expected bind-color={expression;negative;positive}");
      fx.tones = [negative.trim(), positive.trim()];
      (fx.bind ||= {}).tone = expr;
      break;
    }
    case "segment": {
      const coords = value.split(";");
      if (coords.length !== 4) throw Error("Expected segment={x1;y1;x2;y2}");
      coords.forEach((coord, i) => ((fx.bind ||= {})["p" + i] = coord));
      break;
    }
    case "pen":
      fx.pen = num(value, 0.01, 500);
      break;
    case "bind-x":
    case "bind-y":
    case "bind-scale":
    case "bind-angle":
    case "bind-opacity":
    case "bind-value":
      (fx.bind ||= {})[name.slice(5)] = value;
      break;
    case "follow":
      fx.follow = value;
      if (fx.path === "none") fx.path = "line";
      break;
    case "parent":
      if (!/^[\w.-]{1,48}$/.test(value)) throw Error("Invalid parent");
      fx.parent = value;
      break;
    case "contour":
      fx.contour = value !== "false" && value !== "off";
      break;
    case "pivot":
      if (parts.length !== 2) throw Error("Expected pivot={x,y}");
      fx.pivot = parts.map((x) => num(x, -1000, 1000));
      break;
    case "bezier":
      if (parts.length !== 4) throw Error("Expected four Bézier coordinates");
      fx.ease = parts.map((x, i) => (i % 2 ? num(x, -10, 10) : num(x, 0, 1)));
      break;
    case "finish":
      if (!["keep", "reset", "dim", "hide", "next-hide"].includes(value)) throw Error("Invalid finish");
      fx.finish = value;
      break;
    case "keyframes": {
      let last = -1;
      fx.frames = parts.map((s) => {
        const a = s.split("/");
        if (a.length < 3 || a.length > 7) throw Error("Expected time/x/y/angle/scale/opacity/color");
        const t = num(a[0], 0, 3600);
        if (t <= last) throw Error("Keyframe times must increase");
        last = t;
        const color = a[6];
        if (color && !/^[a-f\d]{6}$/i.test(color)) throw Error("Invalid keyframe color");
        return {
          t,
          x: num(a[1], -10000, 10000),
          y: num(a[2], -10000, 10000),
          angle: num(a[3] ?? 0, -36000, 36000),
          scale: num(a[4] ?? 1, 0.001, 100),
          opacity: num(a[5] ?? 1, 0, 1),
          color,
        };
      });
      if (last <= 0) throw Error("Empty keyframe range");
      if (fx.frames[0].t > 0) fx.frames.unshift({ t: 0, x: 0, y: 0, angle: 0, scale: 1, opacity: 1 });
      fx.duration = last;
      break;
    }
  }
}

function readTag(fx, type, a) {
  switch (type) {
    case "line":
      fx.sourceLine = num(a[0], 0, 1e8);
      break;
    case "id":
      fx.id = a[0];
      fx.frame = a[1];
      fx.key = a[1] + ":" + (a[0] || "@" + a[2]);
      fx.part = num(a[3] ?? 0, 0, 1e6);
      break;
    case "fx":
      [fx.enter, fx.emphasis, fx.path, fx.exit, fx.direction] = a;
      break;
    case "time":
      [fx.start, fx.exitStart] = a;
      fx.duration = num(a[2], 0.001, 3600);
      fx.delay = num(a[3], 0, 1e6);
      fx.hold = num(a[4], 0, 3600);
      fx.repeat = num(a[5], 1, 99);
      fx.reverse = a[6] === "true";
      fx.ease = a[7];
      break;
    case "arg":
      fx.dx = num(a[0], -10000, 10000);
      fx.dy = num(a[1], -10000, 10000);
      fx.scale = num(a[2], 0.01, 100);
      fx.angle = num(a[3], -36000, 36000);
      fx.color = "#" + (/^[a-f0-9]{6}$/i.test(a[4]) ? a[4] : "F29B32");
      fx.units = num(a[5], 0.0001, 1e8);
      break;
    case "pt":
      fx.route.push([num(a[0], -9999, 9999), num(a[1], -9999, 9999)]);
      break;
    case "move":
      fx.to = a[0];
      fx.home = a[1] === "true";
      fx.orient = a[2] === "true";
      fx.smooth = a[3] === "true";
      fx.trace = a[4] === "true";
      break;
    case "loop":
      fx.loop = true;
      break;
    case "ambient":
      fx.ambient = true;
      break;
    case "dim":
      fx.dim = true;
      break;
    case "link":
      fx.link = a;
      break;
    case "batch":
      fx.batch = a[0];
      fx.rank = num(a[1], 1, 100000);
      fx.stagger = num(a[2], 0, 60);
      break;
    case "precision":
      fx.decimals = num(a[0], 0, 5);
      break;
    case "count":
      fx.count = { from: num(a[0], -1e9, 1e9), to: num(a[1], -1e9, 1e9), decimals: num(a[2], 0, 5) };
      break;
    case "focus":
      if (!/^\d+(-\d+)?(\.\d+(-\d+)?)*$/.test(a[0])) throw Error("Invalid line range");
      fx.focus = a[0].split(".");
      break;
    case "factor":
      fx.factor = true;
      break;
    case "camera":
      fx.camera = a[0];
      break;
    case "on":
      fx.trigger = a[0];
      break;
  }
}

// PDF.js packs paths as move, line, cubic, quadratic and close commands.
// Record arc length in viewport pixels before PDF.js converts them to Path2D.
function readStroke(fx, data, matrix, width) {
  if (!ArrayBuffer.isView(data)) return;
  const pen = width * Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
  const line = (fx.stroke ||= { points: [], length: 0, pen: 0 });
  line.pen = Math.max(line.pen, pen);
  let first,
    last,
    i = 0;
  const point = () => matrix.transformPoint({ x: data[i++], y: data[i++] });
  function add(p, move = false) {
    if (!p || !Number.isFinite(p.x + p.y) || line.points.length >= 60000) throw Error("Invalid vector path");
    if (move) {
      first = p;
      line.subpaths = (line.subpaths || 0) + 1;
    } else line.length += Math.hypot(p.x - last.x, p.y - last.y);
    line.points.push([p.x, p.y, line.length]);
    last = p;
  }
  while (i < data.length) {
    const op = data[i++];
    if (op === 0) {
      const p = point();
      // PGF surrounds a circle/rectangle with pen-up moves at its anchor.
      // Only a move that starts a painted segment counts as a subpath.
      if (i < data.length && data[i] !== 0) add(p, true);
    } else if (op === 1) add(point());
    else if (op === 4) add(first);
    else if (op === 2 || op === 3) {
      const a = last,
        b = point(),
        c = point(),
        d = op === 2 ? point() : null;
      const count = Math.max(
        6,
        Math.min(
          96,
          Math.ceil(
            (Math.hypot(a.x - b.x, a.y - b.y) +
              Math.hypot(b.x - c.x, b.y - c.y) +
              (d ? Math.hypot(c.x - d.x, c.y - d.y) : 0)) /
              4,
          ),
        ),
      );
      for (let j = 1; j <= count; j++) {
        const t = j / count,
          z = 1 - t;
        const coord = (k) =>
          d
            ? z ** 3 * a[k] + 3 * z * z * t * b[k] + 3 * z * t * t * c[k] + t ** 3 * d[k]
            : z * z * a[k] + 2 * z * t * b[k] + t * t * c[k];
        add({ x: coord("x"), y: coord("y") });
      }
    } else throw Error("Unsupported vector path");
  }
}

// Keep graphics state, clipping, text matrices, dependencies and marked-content
// stacks intact. Suppress only paint operations from the other layers.
function partition({ fnArray, argsArray }, ops, viewport) {
  const states = [],
    timing = { bpm: 120, marks: Object.create(null), media: [] };
  let matrix = new DOMMatrix(viewport.transform),
    width = 1;
  const paint = new Set(
    Object.entries(ops)
      .filter(([k]) =>
        /^(show|nextLineShow|paint(?!Form)|shadingFill|constructPath|stroke|fill|eoFill|closeStroke)/.test(k),
      )
      .map(([, v]) => v),
  );
  const painted = new Set();
  const owner = new Int32Array(fnArray.length).fill(-1);
  const layers = [],
    containers = [],
    cues = [],
    edits = Object.create(null),
    stack = [];
  let hex = "",
    fx = null,
    transition = null;
  for (let i = 0; i < fnArray.length; ++i) {
    const op = fnArray[i],
      args = argsArray[i];
    if (op === ops.save) states.push([matrix, width]);
    else if (op === ops.restore && states.length) [matrix, width] = states.pop();
    else if (op === ops.transform) matrix = matrix.multiply(new DOMMatrix(args));
    else if (op === ops.setLineWidth) width = args[0];
    if (op === ops.beginMarkedContentProps || op === ops.beginMarkedContent) {
      stack.push(fx);
      const tag = args[0];
      if (typeof tag !== "string" || !/^KKB1:[\w:.+-]{1,121}$/.test(tag)) continue;
      const [, type, ...a] = tag.split(":");
      if (type === "data") {
        if (!/^[a-f\d]+$/i.test(a[1]) || hex.length > 131072) throw Error("Invalid kkbeamer data");
        hex += a[1];
      } else if (type === "done") {
        const value = new TextDecoder().decode(
          Uint8Array.from(hex.match(/../g) || [], (h) => parseInt(h, 16)),
        );
        hex = "";
        if (a[0] === "timing" || a[0] === "media") {
          const media = a[0] === "media";
          const [id, opts] = media ? value.split("|") : ["", value];
          const obj = media ? { id, step: 0, volume: 1, from: 0 } : timing;
          if (media) {
            if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(id)) throw Error("Invalid media ID");
            timing.media.push(obj);
          }
          for (const pair of opts.split(",")) {
            if (!pair.trim()) continue;
            const [k, v] = pair.split("=").map((x) => x.trim());
            if (media && ["trigger", "bookmark"].includes(k)) obj[k] = v;
            else if (media && ["at", "beat", "duration", "from", "volume", "step"].includes(k))
              obj[k] = num(v, 0, k === "volume" ? 1 : 86400);
            else if (!media && /^wait(-\d+)?$/.test(k)) obj[k] = num(v, 0, 3600);
            else if (!media && k === "bpm") obj.bpm = num(v, 1, 2000);
            else throw Error("Invalid timing field " + k);
          }
        } else if (a[0] === "mark") {
          const [id, t] = value.split("|");
          timing.marks[id] = num(t, 0, 86400);
        } else if (a[0] === "edit") {
          const sep = value.indexOf("|"),
            key = value.slice(0, sep);
          if (!/^[a-z]\d+\.(enter|action|exit|focus)$/.test(key)) throw Error("Invalid edit key");
          edits[key] = editFields(value.slice(sep + 1));
        } else if (fx) readExtra(fx, a[0], value.trim());
      } else if (type === "obj") {
        const parent = fx;
        fx = { route: [] };
        if (parent) {
          if (!parent.container) {
            parent.container = true;
            parent.id ||= "group." + containers.length;
            containers.push(parent);
          }
          fx.parent = parent.id;
        }
      } else if (type === "code")
        fx = {
          code: a[0],
          line: num(a[2], 1, 100000),
          key: "code:" + a[0] + "." + a[1],
          id: a[3],
          duration: 0.28,
          units: 960,
          direction: "right",
          enter: "none",
          exit: "none",
          path: "none",
          emphasis: "none",
        };
      else if (type === "cue") {
        fx = { route: [] };
        cues.push(fx);
      } else if (type === "page")
        transition = { type: a[0], duration: num(a[1], 0.001, 3600), direction: a[2] };
      else if (fx) readTag(fx, type, a);
    } else if (op === ops.endMarkedContent) {
      fx = stack.pop() || null;
    } else if (paint.has(op) && !(op === ops.constructPath && args[0] === ops.endPath)) {
      if (fx) {
        const stroke = op === ops.constructPath && (args[0] === ops.stroke || args[0] === ops.closeStroke);
        const fill = op === ops.constructPath && (args[0] === ops.fill || args[0] === ops.eoFill);
        if (stroke) readStroke(fx, args[1]?.[0], matrix, width);
        if (painted.has(fx)) delete fx.outline;
        else if (fx.id && fx.contour !== false && (stroke || fill)) {
          const line = {};
          if (fill) readStroke(line, args[1]?.[0], matrix, width);
          const path = stroke ? fx.stroke : line.stroke;
          if (path?.subpaths === 1 && path.length > 0)
            fx.outline = { fill, pen: path.pen, points: path.points };
        }
        painted.add(fx);
      }
      if (!layers.length || layers.at(-1) !== fx) layers.push(fx);
      owner[i] = layers.length - 1;
    }
  }
  if (layers.length > 2048 || cues.length > 4096)
    throw new Error(`レイヤー ${layers.length} 件、追加操作 ${cues.length} 件（上限 2048 / 4096）`);
  if ([...layers, ...cues].some((f) => f && (!f.key || !f.duration || !f.units || !f.enter || !f.direction)))
    throw new Error("Invalid KKB1 layer metadata");
  return { owner, layers, cues, transition, edits, containers, timing };
}

function addContainers(layers, containers) {
  // Real paint remains in PDF order. Empty parent rows only carry a bounding
  // box and tracks, with no bitmap allocation or double rendering.
  for (const fx of containers.reverse()) {
    const children = layers.filter((l) => (l.parent || l.fx?.parent) === fx.id);
    if (!children.length) continue;
    const x = Math.min(...children.map((l) => l.x)),
      y = Math.min(...children.map((l) => l.y));
    const w = Math.max(...children.map((l) => l.x + l.w)) - x,
      h = Math.max(...children.map((l) => l.y + l.h)) - y;
    layers.splice(layers.indexOf(children[0]), 0, { fx, x, y, w, h, virtual: true });
  }
}

// PDF.js optimizes its display list separately from getOperatorList(). For
// example q cm re f Q may become a single constructPath. Only the display
// indices are valid for operationsFilter. Keep the version-sensitive access
// here and never guess an offset if the two streams disagree.
function displayList(task) {
  return task._internalRenderTask?.operatorList;
}

function scanBounds(boxes, owner, width, height) {
  const rects = [];
  if (!boxes?.isEmpty || boxes.length !== owner.length) return rects;
  for (let i = 0; i < owner.length; i++) {
    const id = owner[i];
    if (id < 0 || rects[id] === null) continue;
    if (boxes.isEmpty(i)) {
      rects[id] = null;
      continue;
    }
    const r = (rects[id] ??= [width, height, 0, 0]);
    r[0] = Math.min(r[0], Math.max(0, Math.floor(boxes.minX(i) * width) - 8));
    r[1] = Math.min(r[1], Math.max(0, Math.floor(boxes.minY(i) * height) - 8));
    r[2] = Math.max(r[2], Math.min(width, Math.ceil(boxes.maxX(i) * width) + 8));
    r[3] = Math.max(r[3], Math.min(height, Math.ceil(boxes.maxY(i) * height) + 8));
  }
  return rects;
}

// The embedded viewer can draw the crop directly. Exported decks still need
// portable PNGs, and never hold a DOM reference.
function crop(canvas, fx, direct, bounds) {
  const [ox, oy, right, bottom] = bounds || [0, 0, canvas.width, canvas.height];
  const w = right - ox,
    h = bottom - oy;
  if (w <= 0 || h <= 0) return crop(canvas, fx, direct);
  const ctx = canvas.getContext("2d");
  const data = ctx.getImageData(ox, oy, w, h).data;
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4 + 3;
    let l = 0,
      r = w - 1;
    while (l < w && !data[row + l * 4]) l++;
    if (l === w) continue;
    while (!data[row + r * 4]) r--;
    x0 = Math.min(x0, l);
    x1 = Math.max(x1, r);
    y0 = Math.min(y0, y);
    y1 = y;
  }
  if (bounds && (x1 < 0 || x0 === 0 || y0 === 0 || x1 === w - 1 || y1 === h - 1))
    return crop(canvas, fx, direct);
  if (x1 < 0) return null;
  if (fx?.count || fx?.outline) {
    let best = -1;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const k = (y * w + x) * 4;
        if (data[k + 3] > best) {
          if (fx.count) fx.count.color = "rgb(" + data.slice(k, k + 3).join(",") + ")";
          if (fx.outline) fx.outline.rgba = Array.from(data.slice(k, k + 4));
          best = data[k + 3];
        }
      }
  }
  if (fx?.outline) {
    const shape = fx.outline;
    shape.points = shape.points.map(([x, y]) => [
      (x - ox - x0) / (x1 - x0 + 1),
      (y - oy - y0) / (y1 - y0 + 1),
    ]);
    // Clipped boundaries cannot be reconstructed from the original path.
    if (shape.points.some(([x, y]) => x < -0.02 || x > 1.02 || y < -0.02 || y > 1.02)) delete fx.outline;
  }
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext("2d").drawImage(canvas, -x0 - ox, -y0 - oy);
  return {
    x: x0 + ox,
    y: y0 + oy,
    w: out.width,
    h: out.height,
    ...(direct ? { image: out } : { src: out.toDataURL() }),
    fx,
  };
}

export async function extractPage(
  page,
  pdfjs,
  { width = 1600, doc, signal, direct = false, plain = false, beforeCrop, onFallback = console.warn } = {},
) {
  const unit = page.getViewport({ scale: 1 });
  const scale = Math.min(width / unit.width, 8192 / Math.max(unit.width, unit.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  canvas.getContext("2d", { willReadFrequently: true });
  const base = { w: canvas.width, h: canvas.height };
  // Resolve only internal GoTo destinations. Never execute PDF actions.
  if (doc) {
    base.pageCount = doc.numPages;
    base.links = [];
    for (const a of await page.getAnnotations({ intent: "display" })) {
      if (!a.dest || !a.rect) continue;
      try {
        const dest = typeof a.dest === "string" ? await doc.getDestination(a.dest) : a.dest;
        if (!dest) continue;
        const index = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0]);
        if (index < 0 || index >= doc.numPages) continue;
        const [x, y, x2, y2] = viewport.convertToViewportRectangle(a.rect);
        base.links.push({
          x: Math.min(x, x2),
          y: Math.min(y, y2),
          w: Math.abs(x2 - x),
          h: Math.abs(y2 - y),
          index,
        });
      } catch {
        (base.warnings ??= []).push("PDF の移動先を取得できませんでした");
      }
    }
  }
  const annotationMode = pdfjs.AnnotationMode.DISABLE;
  async function render(filter, recordOperations = false) {
    signal?.throwIfAborted();
    // PDF.js paints a transparent background with source-over, which does
    // not erase the preceding layer when this canvas is reused.
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
    let last = -1;
    const task = page.render({
      viewport,
      canvas,
      annotationMode,
      recordOperations,
      background: "rgba(0,0,0,0)",
      operationsFilter: filter
        ? (i) => {
            last = i;
            return filter(i);
          }
        : null,
    });
    const cancel = () => task.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await task.promise;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    return { list: displayList(task), count: last + 1 };
  }
  try {
    // A dry run obtains the complete cached display stream without consuming
    // its typed paths (the first paint replaces those with Path2D objects).
    const probe = await render(() => false);
    const list = probe.list ?? (await page.getOperatorList({ annotationMode }));
    const { layers, owner, cues, transition, edits, containers, timing } = partition(
      list,
      pdfjs.OPS,
      viewport,
    );
    if (layers.length > 1 && (!probe.list || probe.count !== owner.length))
      throw new Error("PDF.js の描画命令とレイヤーを対応付けられません");
    // If this page was already rendered, PDF.js may have cached Path2D.
    // Only recover geometry from the unoptimized list, never paint indices.
    if (
      list.fnArray.some(
        (op, i) => op === pdfjs.OPS.constructPath && list.argsArray[i][1]?.[0] instanceof Path2D,
      )
    ) {
      const raw = partition(await page.getOperatorList({ annotationMode }), pdfjs.OPS, viewport);
      if (raw.layers.length === layers.length)
        layers.forEach((fx, i) => {
          const orig = raw.layers[i];
          if (fx && orig?.key === fx.key) {
            if (orig.stroke) fx.stroke = orig.stroke;
            if (orig.outline) fx.outline = orig.outline;
          }
        });
    }
    if (plain && layers.length === 1 && !layers[0] && !containers.length) {
      // The caller reads the objects themselves and needs no picture.
      return { ...base, transition, cues, edits, timing, layers: [{ x: 0, y: 0, ...base, fx: null }] };
    }
    let bounds = [];
    if (layers.length > 128) {
      await render(null, true);
      bounds = scanBounds(page.recordedBBoxes, owner, base.w, base.h);
    }
    const result = { ...base, transition, cues, edits, timing, layers: [] };
    let pixels = 0;
    for (let n = 0; n < layers.length; n++) {
      const pass = await render(layers.length === 1 ? null : (i) => owner[i] === -1 || owner[i] === n);
      if (layers.length > 1 && (pass.count !== owner.length || pass.list !== list))
        throw new Error("PDF.js の描画命令が再生準備中に変わりました");
      // Readback scans a full page. While prefetching, let the host submit
      // the current animation frame before spending idle time on the scan.
      if (beforeCrop) await beforeCrop();
      signal?.throwIfAborted();
      const layer = crop(canvas, layers[n], direct, bounds[n]);
      if (layer) {
        if (layer.fx?.container) {
          layer.parent = layer.fx.id;
          layer.fx = null;
        }
        pixels += layer.w * layer.h;
        if (pixels > 96 * 1024 * 1024) throw new Error("ページ内の画像データが大きすぎます");
        result.layers.push(layer);
      }
    }
    // A completely blank slide is a valid page, including in a live draft.
    if (!layers.length) {
      await render(null);
      result.layers.push({ x: 0, y: 0, ...base, src: canvas.toDataURL(), fx: null });
    }
    addContainers(result.layers, containers);
    return result;
  } catch (err) {
    signal?.throwIfAborted();
    onFallback(err);
    await render(null);
    return {
      ...base,
      transition: null,
      warnings: ["静止画で全内容が表示されます　" + err.message],
      layers: [{ x: 0, y: 0, ...base, src: canvas.toDataURL(), fx: null }],
    };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
