// kkbeamer canvas player. All times are seconds. Each click group owns a
// local clock. Seeking or going backwards never depends on a previous draw.
const PI = Math.PI,
  TAU = 2 * PI;
const clamp = (x) => Math.max(0, Math.min(1, x));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);
export const rand = (n) => (((Math.sin(n * 157.35 + 34.7) * 18543.8) % 1) + 1) % 1;
function ease(t, kind) {
  if (t <= 0 || t >= 1) return clamp(t);
  if (Array.isArray(kind)) {
    const [x1, y1, x2, y2] = kind;
    const cubic = (a, b, x) => 3 * x * (1 - x) * ((1 - x) * a + x * b) + x * x * x;
    let lo = 0,
      hi = 1;
    for (let i = 0; i < 22; i++) {
      const x = (lo + hi) / 2;
      if (cubic(x1, x2, x) < t) lo = x;
      else hi = x;
    }
    return cubic(y1, y2, (lo + hi) / 2);
  }
  switch (kind) {
    case "linear":
      return t;
    case "in":
      return t ** 3;
    case "out":
      return 1 - (1 - t) ** 3;
    case "spring":
      return 1 - Math.cos(t * 10) * Math.exp(-6 * t);
    default:
      return smooth(t);
  }
}
function vector(direction) {
  return [
    Number(direction.includes("right")) - Number(direction.includes("left")),
    Number(direction.includes("down")) - Number(direction.includes("up")),
  ];
}

// The editor names events independently of the drawing order. An edited
// schedule must never reorder layers in the canvas (including opaque covers).
function applyEdits(plan) {
  const { events, groups, triggers, warnings, page, items } = plan;
  if (!page.edits || !Object.keys(page.edits).length) return;
  const byKey = new Map(events.map((e) => [e.key, e]));
  const waits = new Map();
  for (const [key, edit] of Object.entries(page.edits)) {
    const event = byKey.get(key);
    if (!event || (edit.target && edit.target !== event.id)) {
      warnings.push("編集した対象が見つかりません　" + key);
      continue;
    }
    if (!event.trigger && edit.group != null) event.group = Math.floor(edit.group);
    if (event.trigger && edit.stage != null) {
      const ch = triggers.get(event.trigger);
      if (edit.stage <= ch.stage) {
        event.stage = edit.stage;
        event.reason = "ボタン " + event.trigger + " の " + edit.stage + " 回目";
      } else warnings.push("ボタンの段階を確認してください　" + event.trigger);
    }
    if (edit.at != null) event.at = edit.at;
    if (edit.duration != null) event.duration = edit.duration;
    if (edit.rank != null) event.rank = edit.rank;
    if (edit.after) waits.set(event, edit.after);
    if (edit.at != null) event.reason = "時刻指定";
    {
      const track = [
        ...(items[event.layer]?.tracks ?? []),
        ...[...plan.cameras, ...plan.variables].flatMap((c) => c.tracks),
      ].find((t) => t[event.kind] === event);
      if (track) {
        track.f = { ...track.f };
        for (const field of ["ease", "enter", "exit", "path", "emphasis", "direction"])
          if (edit[field]) track.f[field] = edit[field];
        if (edit.color) track.f.color = "#" + edit.color;
        if (edit[event.kind]) event.effect = edit[event.kind];
        if (edit.emphasis || edit.path)
          event.effect = [track.f.emphasis, track.f.path].filter((x) => x !== "none").join(" + ");
        if (edit.route) {
          track.target = null;
          Object.assign(track.f, {
            path: "custom",
            route: edit.route,
            to: "",
            smooth: edit.smooth,
            orient: edit.orient,
            trace: edit.trace,
          });
          event.effect = "custom";
        }
      }
    }
  }
  const pending = new Set();
  function resolve(e) {
    if (!waits.has(e)) return true;
    if (pending.has(e)) return false;
    pending.add(e);
    const parent = byKey.get(waits.get(e));
    const valid = parent && parent.stage === e.stage && parent.trigger === e.trigger && resolve(parent);
    if (valid) {
      e.group = parent.group;
      e.at = parent.at + parent.duration + (page.edits[e.key].at || 0);
      e.reason = parent.key + " の後";
    } else warnings.push("開始の依存関係を確認してください　" + e.key);
    pending.delete(e);
    waits.delete(e);
    return !!valid;
  }
  for (const e of events) resolve(e);
  const order = [...new Set([0, ...events.filter((e) => !e.trigger).map((e) => e.group)])].sort(
    (a, b) => a - b,
  );
  groups.length = order.length;
  groups.fill(0);
  for (const channel of triggers.values()) channel.duration = 0;
  for (const e of events) {
    const end = e.at + e.duration;
    if (e.trigger) {
      const channel = triggers.get(e.trigger);
      channel.duration = Math.max(channel.duration, end);
    } else {
      e.group = order.indexOf(e.group);
      groups[e.group] = Math.max(groups[e.group], end);
    }
  }
  events.sort((a, b) => (a.group ?? Infinity) - (b.group ?? Infinity) || a.rank - b.rank);
}

// Scalar expressions in PDFs are data. Only these operators and functions
// are accepted. Parse once, then evaluate against a numeric map per frame.
const scalarFns = new Map(
  "sin cos tan asin acos atan atan2 sqrt exp log abs floor ceil round min max sign"
    .split(" ")
    .map((k) => [k, Math[k]]),
);
export function compileExpression(source, names) {
  if (source.length > 512) throw Error("式が長すぎます");
  const tokens = source.match(/[A-Za-z][A-Za-z0-9_]*|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|\S/g) || [];
  if (tokens.length > 160) throw Error("式が複雑すぎます");
  let i = 0;
  const requireToken = (c) => {
    if (tokens[i++] !== c) throw Error("式に " + c + " が必要です");
  };
  function expr(min = 0) {
    const a = tokens[i++];
    let left;
    if (a === "(") {
      left = expr();
      requireToken(")");
    } else if (a === "-" || a === "+") {
      const rhs = expr(3);
      left = (m) => (a === "-" ? -rhs(m) : rhs(m));
    } else if (Number.isFinite(+a)) left = () => +a;
    else if (a === "pi") left = () => Math.PI;
    else if (scalarFns.has(a) && tokens[i] === "(") {
      i++;
      const fn = scalarFns.get(a),
        args = [expr()];
      while (tokens[i] === ",") {
        i++;
        args.push(expr());
      }
      requireToken(")");
      if (fn.length !== args.length) throw Error(a + " の引数の数が違います");
      left = (m) => fn(...args.map((f) => f(m)));
    } else if (names.has(a)) left = (m) => m.get(a);
    else throw Error("未定義の変数または関数　" + (a ?? source));
    while (i < tokens.length) {
      const op = tokens[i],
        p = op === "^" ? 3 : op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (!p || p < min) break;
      i++;
      const l = left,
        r = expr(op === "^" ? p : p + 1);
      left = (m) =>
        op === "^"
          ? l(m) ** r(m)
          : op === "*"
            ? l(m) * r(m)
            : op === "/"
              ? l(m) / r(m)
              : op === "+"
                ? l(m) + r(m)
                : l(m) - r(m);
    }
    return left;
  }
  const run = expr();
  if (i !== tokens.length) throw Error("式を解釈できません　" + source);
  return (m) => {
    const v = run(m);
    return Number.isFinite(v) && Math.abs(v) <= 1e9 ? v : NaN;
  };
}

function updateVariables(plan, group, time) {
  const map = plan.triggerTimes.valuesByName;
  map.clear();
  for (const control of plan.variables) {
    const { f, action } = control.tracks[0],
      [a, b] = f.variable;
    const p = progress(action, group, time, plan.triggerTimes);
    if (p < 0 && map.has(f.id)) continue;
    const v = p < 0 ? 0 : p === 1 ? 1 : (p * f.repeat) % 1;
    map.set(f.id, mix(a, b, ease(f.reverse ? 1 - Math.abs(2 * v - 1) : v, f.ease)));
  }
}

export function timeline(page, previous) {
  const seen = new Set(previous?.layers.map((l) => l.fx?.key));
  const oldIds = new Set(previous?.layers.map((l) => l.fx?.id));
  const groups = [0],
    triggers = new Map(),
    ids = new Map(),
    warnings = [...(page.warnings || [])],
    events = [];
  const timing = page.timing || { bpm: 120, marks: {}, media: [] };
  function clockAt(f) {
    if (f.bookmark) {
      if (Object.hasOwn(timing.marks, f.bookmark)) return timing.marks[f.bookmark];
      warnings.push("ブックマークが見つかりません　" + f.bookmark);
    }
    if (f.beat != null) return (f.beat * 60) / timing.bpm;
    return f.at;
  }
  const items = page.layers.map((layer, index) => ({ layer, index, tracks: [] }));
  let layerNumber = 0,
    cueNumber = 0,
    focusNumber = 0;
  const slots = new Map(items.filter((i) => i.layer.fx).map((i) => [i, "l" + ++layerNumber]));
  for (const item of items) {
    const id = item.layer.fx?.id;
    if (!id) continue;
    if (ids.has(id)) warnings.push("ID が重複しています　" + id);
    else ids.set(id, item);
  }
  for (const item of items) {
    const parent = item.layer.parent || item.layer.fx?.parent;
    if (!parent) continue;
    const ancestor = ids.get(parent);
    if (!ancestor) {
      warnings.push("親が見つかりません　" + parent);
      continue;
    }
    let p = ancestor;
    while (p && p !== item) p = p.parent;
    if (p) {
      warnings.push("グループが循環しています　" + parent);
      continue;
    }
    item.parent = ancestor;
  }
  let base = 0,
    firstPart;
  function record(item, f, cue) {
    const slot = cue ? "c" + ++cueNumber : slots.get(item);
    const at = clockAt(f);
    if (at != null) f = { ...f, delay: f.delay + at };
    const rest = !cue && seen.has(f.key);
    const match = !cue && f.id && page.transition?.type === "morph" && oldIds.has(f.id);
    const animated =
      f.vertices ||
      f.variable ||
      f.count ||
      f.frames ||
      f.camera ||
      f.emphasis !== "none" ||
      f.path !== "none" ||
      f.home;
    const track = { f, target: ids.get(f.follow || f.to)?.layer };
    if (f.follow) {
      track.follow = ids.get(f.follow);
      if (!track.follow) {
        warnings.push("追従先が見つかりません　" + f.follow);
        track.f = { ...f, path: "none" };
      }
    }
    if (f.to && !track.target) warnings.push("移動先が見つかりません　" + f.to);
    let trigger = f.trigger;
    if (trigger && !ids.has(trigger)) {
      warnings.push("クリック対象が見つかりません　" + trigger);
      trigger = null;
    }
    if (trigger && !triggers.has(trigger))
      triggers.set(trigger, { duration: 0, base: 0, stage: 0, toggle: false, layer: ids.get(trigger).layer });
    const channel = triggers.get(trigger);
    if (channel) channel.exclusive ||= f.exclusive || channel.layer.fx.exclusive;
    if (channel && (f.enter !== "none" || f.exit !== "none")) channel.toggle = true;
    function add(kind, e) {
      if (f.loop && !e.trigger && e.duration && (kind === "action" || (!animated && kind === "enter")))
        e.loop = true;
      if (f.ambient && !e.trigger && e.duration && (kind === "action" || (!animated && kind === "enter")))
        e.ambient = true;
      track[kind] = e;
      if (e.group === -1) return;
      const end = e.at + e.duration;
      if (channel) channel.duration = Math.max(channel.duration, end);
      else groups[e.group] = Math.max(groups[e.group], end);
      events.push(
        Object.assign(e, {
          key: slot + "." + kind,
          rank: events.length + 1,
          layer: item.index ?? item.target?.index,
          sourceLine: f.sourceLine,
          id: item.layer.fx.id || item.layer.fx.key,
          kind,
          effect:
            kind === "enter"
              ? f.enter
              : kind === "exit"
                ? f.exit
                : f.home
                  ? "home"
                  : f.vertices
                    ? "3D"
                    : f.variable
                      ? "変数 " + f.id
                      : f.frames
                        ? "keyframes"
                        : f.count
                          ? "count"
                          : f.camera
                            ? "camera " + f.camera
                            : [f.emphasis, f.path].filter((v) => v !== "none").join(" + "),
        }),
      );
    }
    function schedule(kind, start, delay, duration) {
      if (rest && !trigger) {
        add(kind, { group: -1 });
        return;
      }
      if (channel) {
        if (!channel.stage || start === "click") {
          channel.stage++;
          channel.duration = channel.base = 0;
        }
        if (start === "after") channel.base = channel.duration;
        add(kind, {
          trigger,
          stage: channel.stage,
          at: channel.base + delay,
          duration,
          reason: "ボタン " + trigger + " の " + channel.stage + " 回目",
        });
      } else {
        if (start === "click") {
          groups.push(0);
          base = 0;
        }
        if (start === "after") base = groups.at(-1);
        add(kind, {
          group: groups.length - 1,
          at: base + delay,
          duration,
          reason: start === "click" ? "クリック" : start === "after" ? "先行動作の終了後" : "同時開始",
        });
      }
    }
    if (f.part && firstPart && firstPart.f.trigger === f.trigger && !rest) {
      for (const k of ["enter", "action", "exit"]) {
        const e = firstPart[k];
        if (e && e.group !== -1) add(k, { ...e, at: e.at + f.delay - firstPart.f.delay });
      }
    } else {
      if (!match && f.enter !== "none" && (!rest || trigger))
        schedule(
          "enter",
          f.start,
          f.delay,
          f.enter === "appear" ? 0 : f.duration * (animated ? 1 : f.repeat),
        );
      if (animated)
        schedule(
          "action",
          track.enter ? "after" : f.start,
          track.enter ? 0 : f.delay,
          f.duration * f.repeat * (f.reverse ? 2 : 1),
        );
      if (f.exit !== "none") {
        const onlyExit = cue && !animated && !track.enter;
        schedule(
          "exit",
          onlyExit ? f.start : f.exitStart,
          f.hold + (onlyExit ? f.delay : 0),
          f.exit === "disappear" ? 0 : f.duration * (animated || track.enter ? 1 : f.repeat),
        );
      }
      firstPart = track;
    }
    if (!cue) Object.assign(item, track);
    if (track.enter || track.action || track.exit) item.tracks.push(track);
  }
  // Tables can be typeset row-first and presented column-first.
  const batches = new Map(),
    focuses = new Map();
  for (const item of items) {
    const fx = item.layer.fx;
    if (!fx?.batch) continue;
    if (!batches.has(fx.batch)) batches.set(fx.batch, []);
    batches.get(fx.batch).push(item);
  }
  for (const item of items) {
    const f = item.layer.fx;
    if (!f) continue;
    if (f.code) {
      if (f.focus) {
        if (!focuses.has(f.code)) {
          const stages = f.focus.map((range) => {
            const [a, b = a] = range.split("-").map(Number);
            groups.push(f.duration);
            base = 0;
            const event = {
              key: "f" + ++focusNumber + ".focus",
              rank: events.length + 1,
              layer: item.index,
              reason: "クリック",
              group: groups.length - 1,
              at: 0,
              duration: f.duration,
              id: "code",
              effect: "行 " + range,
              kind: "focus",
            };
            events.push(event);
            return { event, a, b };
          });
          focuses.set(f.code, stages);
        }
        item.focus = focuses.get(f.code);
      }
      continue;
    }
    if (f.link) {
      const ends = f.link.map((id) => ids.get(id));
      if (ends.every(Boolean)) item.ends = ends;
      else warnings.push("接続先が見つかりません　" + f.link.join("/"));
    }
    if (!f.batch) {
      record(item, f, false);
      continue;
    }
    const batch = batches.get(f.batch);
    if (!batch) continue;
    batches.delete(f.batch);
    let rank = 0,
      previous;
    for (const child of batch.sort((a, b) => a.layer.fx.rank - b.layer.fx.rank)) {
      const fx = child.layer.fx;
      record(
        child,
        {
          ...fx,
          part: 0,
          start: rank === fx.rank ? "with" : fx.start,
          delay: fx.delay + (fx.start === "with" ? (fx.rank - 1) * fx.stagger : 0),
        },
        false,
      );
      if (previous?.layer.fx.dim) previous.dim = child.enter;
      previous = child;
      rank = fx.rank;
    }
  }
  firstPart = null;
  const cameras = [],
    variables = [];
  for (const cue of page.cues || []) {
    if (cue.variable) {
      const control = { layer: { fx: cue }, tracks: [] };
      record(control, cue, true);
      variables.push(control);
      continue;
    }
    if (cue.camera) {
      const target = ids.get(cue.id);
      if (!target && cue.camera !== "home") {
        warnings.push("カメラの対象が見つかりません　" + cue.id);
        continue;
      }
      const control = { layer: { fx: cue }, tracks: [], target };
      record(control, cue, true);
      cameras.push(control);
      continue;
    }
    const item = ids.get(cue.id);
    if (item) record(item, cue, true);
    else {
      warnings.push("操作対象が見つかりません　" + cue.id);
      firstPart = null;
    }
  }
  const buttons = new Map();
  for (const [id, item] of ids)
    if (item.layer.fx.jump != null || item.layer.fx.draggable || item.layer.fx.vertices)
      buttons.set(id, item.layer.fx);
  for (const [i, link] of (page.links || []).entries()) buttons.set("@link" + i, { jump: link.index, link });
  for (const [id, f] of buttons)
    if (Number.isInteger(f.jump) && f.jump >= page.pageCount)
      warnings.push("移動先ページが見つかりません　" + id + " → " + (f.jump + 1));
  const plan = {
    buttons,
    rotation: new Map(),
    strokes: [],
    page,
    items,
    groups,
    events,
    triggers,
    cameras,
    variables,
    warnings,
    triggerTimes: new Map(),
    hits: new Map(),
  };
  plan.triggerTimes.stages = new Map();
  plan.triggerTimes.drag = new Map();
  plan.triggerTimes.valuesByName = new Map();
  const names = new Set(variables.map((c) => c.layer.fx.id));
  const stack = new Set(),
    done = new Set();
  function resolveFollow(item) {
    if (done.has(item)) return;
    stack.add(item);
    for (const track of item.tracks)
      if (track.follow) {
        if (stack.has(track.follow) || stack.size > 64) {
          warnings.push("追従先が循環しています　" + track.f.follow);
          delete track.follow;
        } else resolveFollow(track.follow);
      }
    stack.delete(item);
    done.add(item);
  }
  for (const item of items) {
    resolveFollow(item);
    const fx = item.layer.fx;
    if (fx?.bind)
      try {
        item.bind = Object.entries(fx.bind).map(([k, expr]) => [k, compileExpression(expr, names)]);
      } catch (e) {
        warnings.push((fx.id || "図形") + "　" + e.message);
      }
  }
  applyEdits(plan);
  for (const ch of triggers.values()) ch.steps = Array(ch.stage).fill(0);
  for (const e of events)
    if (e.trigger) {
      const ch = triggers.get(e.trigger);
      ch.steps[e.stage - 1] = Math.max(ch.steps[e.stage - 1], e.at + e.duration);
    }
  plan.media = timing.media.map((m) => {
    const at = clockAt(m) ?? 0;
    const duration = m.duration ?? Math.max(0, (m.element?.duration || 0) - m.from);
    const end = at + duration;
    if (!m.element) warnings.push("メディアを読み込めません　" + m.id);
    if (m.trigger) {
      const ch = triggers.get(m.trigger);
      if (ch) ch.steps[0] = Math.max(ch.steps[0], end);
      else warnings.push("音声・動画のボタンが見つかりません　" + m.trigger);
    } else if (groups[m.step] != null) groups[m.step] = Math.max(groups[m.step], end);
    else warnings.push("音声・動画のステップが見つかりません　" + m.step);
    return { ...m, at, end };
  });
  for (const ch of triggers.values()) ch.duration = ch.steps.reduce((a, b) => a + b, 0);
  for (const e of events)
    if (e.ambient) {
      e.offset = groups.slice(0, e.group).reduce((a, b) => a + b, 0) + e.at;
      plan.ambient = true;
    }
  return plan;
}

function progress(event, group, time, clocks) {
  if (event.freeze != null) return event.freeze;
  if (event.ambient && group >= event.group && clocks?.ambient != null && Number.isFinite(time)) {
    if (group === event.group && time < event.at) return -1;
    return (Math.max(0, clocks.ambient - event.offset) / event.duration) % 1;
  }
  if (event.trigger) {
    if (!clocks.has(event.trigger)) return -1;
    const stage = clocks.stages?.get(event.trigger) ?? 1;
    if (event.stage > stage) return -1;
    if (event.stage < stage) return 1;
    time = clocks.get(event.trigger);
  } else {
    if (group < event.group) return -1;
    if (group > event.group) return 1;
  }
  if (time < event.at) return -1;
  if (event.loop && clocks?.live && Number.isFinite(time)) return ((time - event.at) / event.duration) % 1;
  return event.duration ? clamp((time - event.at) / event.duration) : 1;
}

// Offset from the typeset position. Polyline segments have constant speed
// before easing, even if the user supplied unevenly spaced waypoints.
function polyline(points, t) {
  if (t <= 0) return points[0];
  if (t >= 1) return points.at(-1);
  const lengths = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));
  let d = clamp(t) * lengths.reduce((s, x) => s + x, 0);
  for (let i = 0; i < lengths.length; ++i) {
    if (d <= lengths[i]) return points[i].map((x, k) => mix(x, points[i + 1][k], d / (lengths[i] || 1)));
    d -= lengths[i];
  }
  return points.at(-1);
}
// Catmull-Rom through the supplied waypoints, sampled once per path.
const smoothRoutes = new WeakMap();
function curveSamples(route) {
  if (smoothRoutes.has(route)) return smoothRoutes.get(route);
  const pts = [[0, 0], ...route],
    line = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i - 1] || pts[i],
      b = pts[i],
      c = pts[i + 1],
      d = pts[i + 2] || c;
    for (let j = 1; j <= 24; j++) {
      const t = j / 24;
      line.push(
        [0, 1].map(
          (k) =>
            b[k] +
            0.5 *
              t *
              (c[k] -
                a[k] +
                t * (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k] + t * (3 * (b[k] - c[k]) + d[k] - a[k]))),
        ),
      );
    }
  }
  smoothRoutes.set(route, line);
  return line;
}
export function offset(f, t) {
  const theta = TAU * t,
    s = Math.sin(theta),
    c = Math.cos(theta);
  const x = f.dx,
    y = f.dy;
  // Rotate normalized paths into the vector (dx,dy).
  const xy = (a, b) => [a * x - b * y, a * y + b * x];
  switch (f.path) {
    case "custom":
      return polyline(f.smooth ? curveSamples(f.route) : [[0, 0], ...f.route], t);
    case "line":
      return xy(t, 0);
    // Two revolutions of a rolling disk. The trochoid's point lies outside it.
    case "cycloid":
    case "trochoid": {
      const r = f.path === "cycloid" ? 1 : 1.8;
      return xy(t - (r * Math.sin(2 * theta)) / (2 * TAU), (r * (Math.cos(2 * theta) - 1)) / (2 * TAU));
    }
    case "cardioid":
      return xy(((1 - c) * -c) / 2, ((1 - c) * s) / 2);
    case "astroid":
      return xy((1 - c ** 3) / 2, s ** 3 / 2);
    case "deltoid":
      return xy((3 - 2 * c - Math.cos(2 * theta)) / 5, (2 * s - Math.sin(2 * theta)) / 5);
    case "rose":
      return xy(0.5 * c * Math.sin(4 * theta), 0.5 * s * Math.sin(4 * theta));
    case "lissajous":
      return xy(0.5 * Math.sin(3 * theta), 0.45 * Math.sin(2 * theta));
    case "spirograph":
      return xy(
        (12 - 5 * Math.cos(3 * theta) - 7 * Math.cos(5 * theta)) / 24,
        (5 * Math.sin(3 * theta) - 7 * Math.sin(5 * theta)) / 24,
      );
    case "arc":
      return xy(t, -1.6 * t * (1 - t));
    case "curve":
      return xy(1 - Math.cos((t * PI) / 2), Math.sin((t * PI) / 2) - t);
    case "s-curve":
      return xy(t, -0.25 * s);
    case "wave":
      return xy(t, -0.055 * Math.sin(2 * theta));
    case "decaying-wave":
      return xy(t, -0.3 * (1 - t) * Math.sin(3 * theta));
    case "zigzag":
      return xy(t, 0.18 * Math.asin(Math.sin(3 * theta)));
    case "bounce":
      return xy(t, -0.5 * Math.abs(Math.sin(2 * theta)) * (1 - t));
    case "loop":
      return xy(t - 0.32 * s, 0.32 * (c - 1));
    case "circle":
      return xy(s / 2, (1 - c) / 2);
    case "figure-eight":
      return xy(0.5 * s, 0.24 * Math.sin(2 * theta));
    case "vertical-eight":
      return xy(0.24 * Math.sin(2 * theta), 0.5 * s);
    case "loop-de-loop":
      return xy(t - 0.23 * Math.sin(2 * theta), 0.24 * (Math.cos(2 * theta) - 1));
    case "football":
      return xy((1 - c) / 2, 0.36 * s * Math.abs(s));
    case "peanut":
      return xy(s / 2, 0.22 * c * (1 + 1.9 * s * s) - 0.22);
    case "teardrop":
      return xy((1 - c) / 2, 0.32 * s * (1 - c));
    case "crescent":
      return xy((1 - c) / 2, 0.45 * Math.abs(s) - 0.14 * s);
    case "trapezoid":
      return xy(
        ...polyline(
          [
            [0, 0],
            [0.25, -0.6],
            [0.75, -0.6],
            [1, 0],
            [0, 0],
          ],
          t,
        ),
      );
    case "plus":
      return xy(
        ...polyline(
          [
            [0, 0],
            [0.35, 0],
            [0.35, -0.35],
            [0.65, -0.35],
            [0.65, 0],
            [1, 0],
            [1, 0.3],
            [0.65, 0.3],
            [0.65, 0.65],
            [0.35, 0.65],
            [0.35, 0.3],
            [0, 0.3],
            [0, 0],
          ],
          t,
        ),
      );
    case "spiral":
      return xy(t * Math.cos(2 * theta), t * Math.sin(2 * theta));
    case "spring":
      return xy(t - 0.09 * Math.sin(5 * theta), 0.12 * (Math.cos(5 * theta) - 1));
    case "heart":
      return xy(
        s ** 3 / 2,
        (5 - 13 * c + 5 * Math.cos(2 * theta) + 2 * Math.cos(3 * theta) + Math.cos(4 * theta)) / 32,
      );
    case "turn":
      return polyline(
        [
          [0, 0],
          [x, 0],
          [x, y || x / 2],
        ],
        t,
      );
    case "stairs":
      return xy(
        ...polyline(
          [
            [0, 0],
            [0.33, 0],
            [0.33, 0.25],
            [0.66, 0.25],
            [0.66, 0.5],
            [1, 0.5],
          ],
          t,
        ),
      );
    case "heartbeat":
      return xy(
        ...polyline(
          [
            [0, 0],
            [0.3, 0],
            [0.4, 0.1],
            [0.5, -0.4],
            [0.6, 0.2],
            [0.7, 0],
            [1, 0],
          ],
          t,
        ),
      );
    case "triangle":
    case "square":
    case "diamond":
    case "pentagon":
    case "hexagon":
    case "octagon":
    case "star":
    case "star-4":
    case "star-6":
    case "star-8": {
      const n = {
        triangle: 3,
        square: 4,
        diamond: 4,
        pentagon: 5,
        hexagon: 6,
        octagon: 8,
        star: 10,
        "star-4": 8,
        "star-6": 12,
        "star-8": 16,
      }[f.path];
      const a = f.path === "square" ? -PI * 0.75 : -PI * 0.5;
      return xy(
        ...polyline(
          Array.from({ length: n + 1 }, (_, i) => {
            const r = f.path.startsWith("star") && i % 2 ? 0.21 : 0.5;
            return [
              r * Math.cos(a + (TAU * i) / n) - 0.5 * Math.cos(a),
              r * Math.sin(a + (TAU * i) / n) - 0.5 * Math.sin(a),
            ];
          }),
          t,
        ),
      );
    }
    default:
      return [0, 0];
  }
}

// Sample a traced path once per track, independent of the frame rate.
const traceSamples = new WeakMap();
function trailPoints(path) {
  let line = traceSamples.get(path);
  if (!line) {
    line = Array.from({ length: 241 }, (_, i) => offset(path, i / 240));
    traceSamples.set(path, line);
  }
  return line;
}

// Clip paths are shared by object entrances, reversed exits and whole pages.
function mask(ctx, kind, t, w, h, direction) {
  const [dx, dy] = vector(direction),
    vertical = dx === 0;
  const d = Math.hypot(w, h);
  const rect = (...args) => ctx.rect(...args);
  const line = (...args) => ctx.lineTo(...args);
  function band(i, n, p) {
    if (vertical) rect((i * w) / n, dy < 0 ? h * (1 - p) : 0, w / n + 0.4, h * p);
    else rect(dx < 0 ? w * (1 - p) : 0, (i * h) / n, w * p, h / n + 0.4);
  }
  ctx.beginPath();
  switch (kind) {
    case "ink": {
      // Fixed harmonics keep the leading edge continuous when scrubbing.
      const q = t * 1.1;
      for (let i = 0; i <= 180; i++) {
        const a = (TAU * i) / 180;
        const r =
          q *
          (1 +
            0.09 * Math.sin(5 * a + 3 * t) +
            0.065 * Math.cos(9 * a - 2 * t) +
            0.03 * Math.sin(23 * a) +
            0.02 * Math.cos(43 * a));
        line(w * (0.42 + r * Math.cos(a)), h * (0.56 + r * Math.sin(a)));
      }
      break;
    }
    case "iris": {
      // Rotate the aperture as the blades retract.
      for (let i = 0; i < 7; i++) {
        const a = (TAU * i) / 7 + 1.4 * t;
        line(w / 2 + 0.57 * d * t * Math.cos(a), h / 2 + 0.57 * d * t * Math.sin(a));
      }
      break;
    }
    case "rings":
    case "spiral-wipe": {
      const spiral = kind === "spiral-wipe",
        n = spiral ? 6 : 5;
      const radius = d / (2 * n);
      if (spiral) {
        // A single coil, with a front exactly one revolution wide.
        const end = TAU * (n + 1) * t;
        for (let side = 0; side <= 1; side++) {
          for (let j = 0; j <= 300; j++) {
            const a = end * (side ? 1 - j / 300 : j / 300);
            const r = radius * Math.max(0, a / TAU - side);
            line(w / 2 + r * Math.sin(a), h / 2 - r * Math.cos(a));
          }
        }
      } else
        for (let i = 0; i < n; i++) {
          const r = radius * (i + 0.5);
          const outer = r + (radius * t) / 2,
            inner = r - (radius * t) / 2;
          ctx.moveTo(w / 2 + outer, h / 2);
          ctx.arc(w / 2, h / 2, outer, 0, TAU);
          ctx.moveTo(w / 2 + inner, h / 2);
          ctx.arc(w / 2, h / 2, inner, 0, TAU, true);
        }
      break;
    }
    case "halftone": {
      const step = Math.max(w, h) / 22;
      for (let i = 0; i <= Math.ceil(w / step); i++)
        for (let j = 0; j <= Math.ceil(h / step); j++) {
          const x = step * i,
            y = step * j;
          const p = clamp(1.9 * t - 0.9 * clamp((x + y) / (w + h)));
          if (!p) continue;
          const r = step * 0.73 * p;
          ctx.moveTo(x + r, y);
          ctx.arc(x, y, r, 0, TAU);
        }
      break;
    }
    case "zipper": {
      const n = 18;
      for (let i = 0; i < n; i++) {
        const p = clamp(t * 1.36 - 0.36 * (dx < 0 || dy < 0 ? 1 - i / (n - 1) : i / (n - 1)));
        const a = (i * w) / n,
          b = (i * h) / n;
        if (vertical) rect(a, i % 2 ? h * (1 - p) : 0, w / n + 0.35, h * p);
        else rect(i % 2 ? w * (1 - p) : 0, b, w * p, h / n + 0.35);
      }
      break;
    }
    case "brushstroke": {
      const n = 95;
      for (let i = 0; i < n; i++) {
        const y = i / n;
        const lead = 0.18 * rand(i) + 0.11 * Math.cos(6 * y) + 0.055 * Math.sin(23 * y);
        band(i, n, clamp(1.55 * t - 0.36 + lead));
      }
      break;
    }
    case "wipe":
      band(0, 1, t);
      break;
    case "split":
    case "split-out":
      if (vertical) rect(0, (h * (1 - t)) / 2, w, h * t);
      else rect((w * (1 - t)) / 2, 0, w * t, h);
      break;
    case "split-in":
      if (vertical) {
        rect(0, 0, w, (h * t) / 2);
        rect(0, h * (1 - t / 2), w, (h * t) / 2);
      } else {
        rect(0, 0, (w * t) / 2, h);
        rect(w * (1 - t / 2), 0, (w * t) / 2, h);
      }
      break;
    case "box":
    case "box-out":
      rect((w * (1 - t)) / 2, (h * (1 - t)) / 2, w * t, h * t);
      break;
    case "box-in":
      rect(0, 0, w, h);
      rect((w * t) / 2, (h * t) / 2, w * (1 - t), h * (1 - t));
      ctx.clip("evenodd");
      return;
    case "shape":
    case "circle":
      ctx.arc(w / 2, h / 2, (d * t) / 2, 0, TAU);
      break;
    case "diamond":
      ctx.moveTo(w / 2 - w * t, h / 2);
      line(w / 2, h / 2 - h * t);
      line(w / 2 + w * t, h / 2);
      line(w / 2, h / 2 + h * t);
      break;
    case "plus":
      rect((w * (1 - t)) / 2, 0, w * t, h);
      rect(0, (h * (1 - t)) / 2, w, h * t);
      break;
    case "wheel":
    case "pinwheel":
    case "wedge": {
      const n = kind === "wedge" ? 1 : kind === "wheel" ? 4 : 8;
      for (let i = 0; i < n; i++) {
        const a = (TAU * i) / n - PI / 2 - (kind === "wedge" ? PI * t : 0);
        ctx.moveTo(w / 2, h / 2);
        ctx.arc(w / 2, h / 2, d, a, a + (TAU * t) / n);
      }
      break;
    }
    case "blinds":
      for (let i = 0; i < 10; i++) {
        if (vertical) rect(0, ((i + (dy < 0 ? 1 - t : 0)) * h) / 10, w, (h * t) / 10);
        else rect(((i + (dx < 0 ? 1 - t : 0)) * w) / 10, 0, (w * t) / 10, h);
      }
      break;
    case "bars":
    case "strips":
    case "wind": {
      const count = kind === "strips" ? 12 : 60;
      for (let i = 0; i < count; i++) {
        const start = kind === "strips" ? i / count : rand(i);
        band(i, count, clamp((t - start * 0.6) * 2.5));
      }
      break;
    }
    case "checkerboard":
    case "dissolve":
    case "glitter":
    case "honeycomb": {
      const n = kind === "checkerboard" ? 12 : kind === "honeycomb" ? 22 : 48;
      const m = Math.max(4, Math.round((n * h) / w)),
        a = w / n,
        b = h / m;
      for (let i = 0; i <= n; i++)
        for (let j = 0; j <= m; j++) {
          const x = i * a,
            y = j * b,
            seed = rand(i + 101 * j);
          if (kind === "checkerboard") rect(x, y, (a + 0.5) * clamp(t * 2 - ((i + j) % 2)), b + 0.5);
          else if (kind === "honeycomb") {
            const r = 0.72 * Math.max(a, b) * clamp(2 * t - seed);
            for (let k = 0; k < 6; k++) {
              const px = x + ((j % 2) * a) / 2 + r * Math.cos((TAU * k) / 6),
                py = y + r * Math.sin((TAU * k) / 6);
              if (!k) ctx.moveTo(px, py);
              else line(px, py);
            }
          } else if (
            t >
            (kind === "glitter"
              ? seed * 0.4 + 0.6 * (vertical ? (dy < 0 ? 1 - j / m : j / m) : dx < 0 ? 1 - i / n : i / n)
              : seed)
          )
            rect(x, y, a + 0.5, b + 0.5);
        }
      break;
    }
    default:
      return;
  }
  ctx.clip();
}

// Sample each piece from the original local rectangle. Resting pieces use
// integer boundaries to avoid seams. No frame-to-frame particle state.
const pieces = new Set(["confetti", "sand", "accordion"]);
function assemble(ctx, image, kind, t, w, h) {
  if (t <= 0) return;
  if (t >= 1) {
    ctx.drawImage(image, 0, 0, w, h);
    return;
  }
  const folded = kind === "accordion",
    dust = kind === "sand";
  const side = Math.max(w, h) / (dust ? 38 : 14);
  const cols = folded ? 12 : Math.max(1, Math.round(w / side)),
    rows = folded ? 1 : Math.max(1, Math.round(h / side));
  const pitch = Math.max(w, h);
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const x = Math.round((w * i) / cols),
        y = Math.round((h * j) / rows);
      const a = Math.round((w * (i + 1)) / cols) - x,
        b = Math.round((h * (j + 1)) / rows) - y;
      if (!a || !b) continue;
      const key = i + 67 * j,
        seed = rand(key + 100),
        phase = rand(key + 200);
      const delay = dust ? (0.47 * i) / cols + 0.24 * seed : 0.42 * seed;
      const u = folded ? t : clamp((t - delay) / (1 - delay));
      if (!u) continue;
      if (u === 1) {
        ctx.drawImage(image, x, y, a, b, x, y, a, b);
        continue;
      }
      ctx.save();
      const z = 1 - u;
      if (folded) {
        const slope = (i % 2 ? -1 : 1) * Math.sin((z * PI) / 2) * 0.55;
        ctx.translate(w / 2 + (x - w / 2) * t, (-slope * a) / 2);
        ctx.transform(t, slope, 0, 1, 0, 0);
        ctx.globalAlpha *= 1 - z * (i % 2 ? 0.46 : 0.12);
      } else {
        const q = z * z;
        const sx = dust ? q * (0.18 + 0.37 * phase) : q * (phase - 0.5) * 1.15;
        const sy = dust
          ? z * (seed - 0.5) * 0.46 - 0.08 * Math.sin(5 * z + phase * 6) * z
          : -q * (0.28 + 0.46 * rand(key + 350));
        ctx.translate(x + a / 2 + sx * pitch, y + b / 2 + sy * pitch);
        ctx.rotate((phase - 0.5) * z * (dust ? 4 : 10));
        if (dust) ctx.scale(u, u);
        else ctx.scale(Math.cos(z * TAU * (0.6 + seed)), 1);
        ctx.globalAlpha *= clamp(3 * u);
        ctx.translate(-a / 2, -b / 2);
      }
      ctx.drawImage(image, x, y, a, b, 0, 0, a, b);
      ctx.restore();
    }
}

export function applyEntrance(ctx, kind, t, layer, page, dir, exiting) {
  const { x, y, w, h } = layer,
    z = 1 - t;
  let [dx, dy] = vector(dir);
  if (exiting) {
    dx = -dx;
    dy = -dy;
  }
  const tx = dx * (dx > 0 ? -x - w : x - page.w),
    ty = dy * (dy > 0 ? -y - h : y - page.h);
  const fade = (n = t) => {
    ctx.globalAlpha *= clamp(n);
  };
  const scale = (s) => ctx.scale(s, s);
  const peak = Math.sin(PI * t);
  if (kind === "random") kind = ["zoom", "fly", "wipe", "spin", "bounce"][Math.floor(rand(x + y) * 5)];
  switch (kind) {
    case "appear":
    case "disappear":
      break;
    case "fade":
      fade();
      break;
    case "magnet":
      ctx.translate((page.w / 2 - x - w / 2) * z, (page.h / 2 - y - h / 2) * z);
      scale(t + 0.18 * peak);
      fade(clamp(t * 4));
      break;
    case "domino":
      ctx.translate(-w / 2, h / 2);
      ctx.rotate(z * PI * 0.48);
      ctx.translate(w / 2, -h / 2);
      fade(clamp(t * 5));
      break;
    case "elastic": {
      const s = Math.sin(4 * PI * t) * Math.exp(-4 * t);
      ctx.scale(1 - 0.43 * s, t + 1.25 * s);
      fade(clamp(t * 4));
      break;
    }
    case "stamp":
      scale(1 + 2 * z ** 5 - 0.12 * Math.sin(PI * t) * Math.exp(-((t - 0.48) ** 2) / 0.018));
      ctx.rotate(-0.25 * z);
      fade(clamp(t * 2));
      break;
    case "bar":
      ctx.translate(0, (h * (1 - t)) / 2);
      ctx.scale(1, t);
      break;
    case "crawl":
    case "fly":
      ctx.translate(tx * z, ty * z);
      break;
    case "float":
      fade();
      ctx.translate(-dx * page.w * 0.06 * z, -dy * page.h * 0.1 * z);
      break;
    case "rise":
    case "sink":
      fade();
      ctx.translate(0, (kind === "rise" ? 1 : -1) * page.h * 0.16 * z);
      break;
    case "drift":
      fade();
      scale(1 + 0.35 * z);
      ctx.translate(w * 0.12 * z, -h * 0.25 * z);
      break;
    case "glide":
      fade();
      ctx.translate(tx * 0.36 * z, ty * 0.36 * z);
      scale(0.6 + 0.4 * t);
      break;
    case "arc":
      ctx.translate(tx * z, ty * z - peak * page.h * 0.32);
      ctx.rotate(-z * 0.5);
      break;
    case "zoom":
      scale(t);
      fade(3 * t);
      break;
    case "grow-turn":
      scale(t);
      ctx.rotate(-z * PI * 0.7);
      break;
    case "spin":
      fade(2 * t);
      ctx.rotate(-TAU * z);
      break;
    case "spiral":
      scale(t);
      ctx.rotate(-TAU * z);
      ctx.translate(z * page.w * 0.35, 0);
      break;
    case "faded-zoom":
      scale(0.45 + 0.55 * t);
      fade();
      break;
    case "faded-swivel":
      fade();
      ctx.scale(Math.cos(TAU * z), 1);
      break;
    case "swivel":
      ctx.scale(Math.cos(PI * 1.5 * z), 1);
      break;
    case "flip":
      ctx.scale(1, Math.cos(1.5 * PI * z));
      fade(2 * t);
      break;
    case "fold":
    case "unfold": {
      const a = kind === "fold" ? 1 : -1;
      ctx.translate((a * w * z) / 2, 0);
      ctx.transform(t, a * 0.45 * z, 0, 1, 0, 0);
      break;
    }
    case "bounce":
    case "drop": {
      const b =
        t < 1 / 2.75
          ? 7.5625 * t * t
          : t < 2 / 2.75
            ? 7.5625 * (t - 1.5 / 2.75) ** 2 + 0.75
            : t < 2.5 / 2.75
              ? 7.5625 * (t - 2.25 / 2.75) ** 2 + 0.9375
              : 7.5625 * (t - 2.625 / 2.75) ** 2 + 0.984375;
      ctx.translate(0, -(y + h) * (1 - b));
      if (kind === "bounce") ctx.rotate(0.3 * (1 - b));
      break;
    }
    case "boomerang":
      ctx.translate(tx * z, ty * z + peak * page.h * 0.32);
      ctx.rotate(-TAU * z);
      scale(1 - 0.55 * peak);
      break;
    case "swing":
      ctx.translate(0, -h / 2);
      ctx.rotate(z * 2.4 * Math.sin(9 * t + 1));
      ctx.translate(0, h / 2);
      fade(4 * t);
      break;
    case "slingshot":
      ctx.translate(tx * z * Math.cos(PI * t), ty * z * Math.cos(PI * t));
      ctx.scale(1 + 0.45 * peak, 1 - 0.3 * peak);
      break;
    case "light-speed":
      ctx.translate(tx * z, ty * z);
      ctx.transform(1, 0, 0.8 * z, 1, 0, 0);
      fade(4 * t);
      break;
    case "whip":
      ctx.translate(tx * z, ty * z);
      ctx.rotate(-z * PI);
      ctx.scale(1 + z * 2, 1);
      break;
    case "credits":
      ctx.translate(0, z * (page.h - y));
      break;
    case "compress":
      ctx.scale(1 + z * 1.5, 1);
      fade();
      break;
    case "expand":
      ctx.scale(t, 1);
      fade();
      break;
    case "stretch":
      ctx.scale(1, t);
      break;
    case "contract":
      scale(1 + 1.5 * z);
      fade();
      break;
    case "shimmer":
      fade(t + 0.24 * Math.sin(t * PI * 5));
      break;
    case "flash":
      fade(Math.min(1, t * 4));
      ctx.filter = "brightness(" + (1 + z * 4) + ")";
      break;
    default:
      ctx.translate(-w / 2, -h / 2);
      mask(ctx, kind === "peek" ? "wipe" : kind, t, w, h, dir);
      if (kind === "peek") ctx.translate(-w * dx * z, -h * dy * z);
      ctx.translate(w / 2, h / 2);
  }
}

const tinted = new WeakMap();
function tint(layer, color) {
  if (tinted.get(layer)?.color !== color) {
    const c = document.createElement("canvas");
    c.width = layer.w;
    c.height = layer.h;
    const ctx = c.getContext("2d");
    ctx.drawImage(layer.image, 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, c.width, c.height);
    tinted.set(layer, { color, canvas: c });
  }
  return tinted.get(layer).canvas;
}

// Draw classroom annotations in the object's local coordinates.
function annotate(ctx, k, w, h, t, color) {
  if (t <= 0) return;
  const pen = Math.max(1, Math.min(w, h) * 0.054),
    pad = 3 * pen;
  ctx.save();
  ctx.lineWidth = pen;
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.strokeStyle = color;
  ctx.beginPath();
  if (k === "encircle") {
    for (let i = 0; i <= 120; i++) {
      const u = (t * i) / 120,
        a = -PI * 0.36 + u * TAU * 1.09;
      ctx.lineTo(
        (w * 0.64 + pad) * Math.cos(a) * (1 + 0.025 * Math.sin(3 * a)),
        (h * 0.64 + pad) * Math.sin(a) - h * 0.065 * Math.cos(a) + pad * (u - 0.5),
      );
    }
  } else if (k === "brackets") {
    for (const side of [-1, 1]) {
      const x = side * (w / 2 + pad),
        y = h / 2 + pad;
      ctx.moveTo(x - side * pad, -y);
      ctx.lineTo(x - side * pad * (1 - clamp(t * 5)), -y);
      if (t > 0.2) ctx.lineTo(x, y * (2 * clamp((t - 0.2) / 0.6) - 1));
      if (t > 0.8) ctx.lineTo(x - side * pad * (t - 0.8) * 5, y);
    }
  } else {
    const n = Math.min(32, Math.max(3, Math.round(w / (pen * 7))));
    for (let i = 0; i <= n * 14; i++) {
      const u = (t * i) / (n * 14);
      ctx.lineTo((u - 0.5) * w, h / 2 + pad * 0.8 + pen * Math.sin(TAU * u * n));
    }
  }
  ctx.stroke();
  ctx.restore();
}

export function emphasize(ctx, layer, t, f, drawSource) {
  const { w, h } = layer,
    k = f.emphasis,
    wave = Math.sin(TAU * t),
    pulse = Math.sin(PI * t);
  const scale = (s) => ctx.scale(s, s);
  const color = f.color,
    opacity = clamp(t);
  const filter = (type, n) => {
    ctx.filter = type + "(" + n + ")";
  };
  switch (k) {
    case "encircle":
    case "brackets":
    case "squiggle":
      annotate(ctx, k, w, h, opacity, color);
      break;
    case "sparkles":
    case "sonar":
    case "echo":
    case "crosshair":
    case "magnify": {
      if (!opacity || opacity === 1) break;
      const m = Math.min(w, h);
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = Math.max(1, 0.035 * m);
      if (k === "sparkles") {
        for (let i = 0; i < 9; i++) {
          const u = clamp(t * 1.6 - 0.6 * rand(i));
          if (!u || u === 1) continue;
          const a = (TAU * i) / 9 + 0.3,
            r = m * (0.07 + 0.1 * rand(i + 12)) * Math.sin(PI * u);
          ctx.save();
          ctx.translate(
            (w / 2 + m * (0.15 + 0.34 * u)) * Math.cos(a),
            (h / 2 + m * (0.15 + 0.34 * u)) * Math.sin(a),
          );
          ctx.rotate(0.4 * u);
          ctx.beginPath();
          ctx.moveTo(0, -r);
          for (let j = 0; j < 4; j++) {
            ctx.quadraticCurveTo(0, 0, r, 0);
            ctx.rotate(PI / 2);
          }
          ctx.fill();
          ctx.restore();
        }
      } else if (k === "sonar") {
        const alpha = ctx.globalAlpha;
        for (let i = 0; i < 3; i++) {
          const u = clamp(1.6 * t - 0.3 * i);
          ctx.globalAlpha = alpha * Math.sin(PI * u) * (1 - u * 0.35);
          ctx.beginPath();
          ctx.ellipse(0, 0, w / 2 + m * u, h / 2 + m * u, 0, 0, TAU);
          ctx.stroke();
        }
      } else if (k === "echo") {
        const alpha = ctx.globalAlpha;
        for (let i = 3; i >= 1; i--) {
          ctx.globalAlpha = alpha * 0.22 * pulse * (4 - i);
          ctx.drawImage(tint(layer, color), -w / 2 - i * m * 0.29 * t, -h / 2 - i * m * 0.06 * t);
        }
      } else if (k === "crosshair") {
        ctx.globalAlpha *= clamp((1 - t) * 6);
        const dist = m * (0.08 + 0.8 * (1 - t) ** 3);
        for (const a of [-1, 1])
          for (const b of [-1, 1]) {
            const x = a * (w / 2 + dist),
              y = b * (h / 2 + dist);
            ctx.beginPath();
            ctx.moveTo(x - a * m * 0.24, y);
            ctx.lineTo(x, y);
            ctx.lineTo(x, y - b * m * 0.24);
            ctx.stroke();
          }
      } else {
        const radius = 0.38 * m * clamp(6 * Math.min(t, 1 - t)),
          x = (t - 0.5) * w,
          y = -0.08 * h;
        ctx.drawImage(layer.image, -w / 2, -h / 2);
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, TAU);
        ctx.stroke();
        ctx.save();
        ctx.clip();
        ctx.translate(x, y);
        ctx.scale(1.65, 1.65);
        ctx.drawImage(layer.image, -w / 2 - x, -h / 2 - y);
        ctx.restore();
        const d = radius / Math.SQRT2;
        ctx.beginPath();
        ctx.moveTo(x + d, y + d);
        ctx.lineTo(x + 1.7 * d, y + 1.7 * d);
        ctx.lineWidth *= 2;
        ctx.lineCap = "round";
        ctx.stroke();
        ctx.restore();
        return true;
      }
      ctx.restore();
      break;
    }
    case "none":
      break;
    case "breathing":
      scale(1 + 0.09 * pulse * pulse);
      ctx.globalAlpha *= 1 - 0.16 * pulse * pulse;
      break;
    case "pendulum":
      ctx.translate(0, -h);
      ctx.rotate(0.85 * Math.exp(-2.8 * t) * Math.sin(3 * TAU * t));
      ctx.translate(0, h);
      break;
    case "pulse":
      scale(1 + 0.14 * pulse);
      break;
    case "spin":
      ctx.rotate((t * f.angle * PI) / 180);
      break;
    case "grow":
      scale(mix(1, f.scale, t));
      break;
    case "shrink":
      scale(mix(1, 1 / f.scale, t));
      break;
    case "grow-shrink":
      scale(mix(1, f.scale, pulse));
      break;
    case "vertical-grow":
      ctx.scale(1, mix(1, f.scale, t));
      break;
    case "wave":
      ctx.translate(0, -h * 0.22 * wave);
      ctx.rotate(0.13 * wave);
      break;
    case "shake":
      ctx.translate(Math.sin(t * TAU * 4) * pulse * w * 0.08, 0);
      break;
    case "teeter":
      ctx.rotate(0.16 * pulse * Math.sin(TAU * 3 * t));
      break;
    case "swing":
      ctx.translate(0, -h / 2);
      ctx.rotate(wave * 0.4);
      ctx.translate(0, h / 2);
      break;
    case "wobble":
      ctx.transform(1, 0.1 * wave, 0.26 * wave, 1, 0, 0);
      break;
    case "bounce":
      ctx.translate(0, -h * 0.65 * Math.abs(Math.sin(t * 3 * PI)) * (1 - t));
      break;
    case "heartbeat":
      scale(1 + 0.22 * Math.max(0, Math.sin(t * TAU * 2)) ** 3);
      break;
    case "pop":
      scale(1 + 0.32 * Math.sin(3 * PI * t) * (1 - t));
      break;
    case "blast":
      scale(1 + 0.4 * pulse);
      filter("brightness", 1 + 2 * pulse);
      break;
    case "blink":
      ctx.globalAlpha *= Math.cos(t * TAU) ** 2;
      break;
    case "flash":
      ctx.globalAlpha *= 1 - pulse ** 6;
      break;
    case "flicker":
      ctx.globalAlpha *= 0.6 + 0.4 * Math.cos(10 * PI * t);
      break;
    case "transparency":
      ctx.globalAlpha *= 1 - 0.65 * opacity;
      break;
    case "darken":
      filter("brightness", 1 - 0.55 * opacity);
      break;
    case "lighten":
      filter("brightness", 1 + opacity);
      break;
    case "desaturate":
      filter("grayscale", opacity);
      break;
    case "contrast":
      filter("contrast", 1 + 2 * opacity);
      break;
    case "complement":
      filter("hue-rotate", opacity * 180 + "deg");
      break;
    case "glow":
      ctx.shadowColor = color;
      ctx.shadowBlur = pulse * h * 0.3;
      break;
    case "bold":
      ctx.drawImage(layer.image, -w / 2 + Math.max(1, h * 0.025) * opacity, -h / 2);
      break;
    case "underline":
    case "highlight":
      ctx.save();
      ctx.fillStyle = color;
      if (k === "highlight") {
        ctx.globalAlpha *= 0.44;
        ctx.fillRect(-w / 2, -h * 0.55, w * opacity, h * 1.1);
      } else ctx.fillRect(-w / 2, h * 0.6, w * opacity, Math.max(1, h * 0.055));
      ctx.restore();
      break;
    case "brush":
    case "color-wave":
    case "shimmer":
    case "color":
    case "color-pulse": {
      drawSource(layer.image);
      ctx.save();
      if (k === "color-wave" || k === "shimmer" || k === "brush") {
        ctx.beginPath();
        const len = k === "brush" ? w : w * 0.28;
        ctx.rect(-w / 2 + (w + len) * opacity - len, -h / 2, len, h);
        if (k === "brush") {
          ctx.beginPath();
          ctx.rect(-w / 2, -h / 2, w * opacity, h);
        }
        ctx.clip();
      } else ctx.globalAlpha *= k === "color" ? opacity : pulse;
      drawSource(tint(layer, k === "shimmer" ? "#ffffff" : color));
      ctx.restore();
      return true;
    }
  }
  return false;
}

export function eventOrigin(plan, event) {
  const item = plan.items[event.layer];
  if (!item) return;
  const clocks = new Map();
  if (event.trigger) clocks.set(event.trigger, event.at);
  const pose = poseOf(plan.page, item, event.group ?? 0, event.at, clocks);
  const { x, y, w, h } = item.layer;
  return [x + w / 2 + pose.x, y + h / 2 + pose.y];
}

function interpolateColor(a, b, t) {
  return (
    "#" +
    [0, 2, 4]
      .map((i) =>
        Math.round(mix(parseInt(a.slice(i, i + 2), 16), parseInt(b.slice(i, i + 2), 16), clamp(t)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function keyPose(pose, f, cycle, unit) {
  const frames = f.frames,
    at = cycle * frames.at(-1).t;
  let i = 1;
  while (i < frames.length - 1 && frames[i].t < at) i++;
  const a = frames[i - 1],
    b = frames[i],
    t = ease((at - a.t) / (b.t - a.t), f.ease);
  const lerp = (k) => mix(a[k], b[k], t);
  pose.x += lerp("x") * unit;
  pose.y += lerp("y") * unit;
  pose.rotation += (lerp("angle") * PI) / 180;
  pose.sx *= lerp("scale");
  pose.sy *= lerp("scale");
  pose.opacity *= clamp(lerp("opacity"));
  if (a.color && b.color) pose.tone = interpolateColor(a.color, b.color, t);
  else if (a.color || b.color) pose.tone = "#" + (a.color || b.color);
}

export function poseOf(page, item, group, time, clocks) {
  const pose = { x: 0, y: 0, sx: 1, sy: 1, rotation: 0, opacity: 1, visible: true, styles: [], traces: [] };
  const l = item.layer;
  let pivot = l.fx?.pivot;
  if (item.bind) {
    const b = {},
      unit = page.w / l.fx.units;
    for (const [k, run] of item.bind) {
      b[k] = run(clocks.valuesByName);
      if (!Number.isFinite(b[k])) {
        pose.visible = false;
        return pose;
      }
    }
    pose.x = (b.x || 0) * unit;
    pose.y = (b.y || 0) * unit;
    pose.sx = pose.sy = b.scale ?? 1;
    pose.rotation = ((b.angle || 0) * PI) / 180;
    pose.opacity = clamp(b.opacity ?? 1);
    if (b.tone != null) pose.tone = "#" + l.fx.tones[b.tone >= 0 ? 1 : 0];
    if (b.p0 != null) pose.segment = [b.p0 * unit, b.p1 * unit, b.p2 * unit, b.p3 * unit];
    pose.value = b.value;
  }
  let initial = true;
  for (const track of item.tracks) {
    const { f, enter, exit, action, target } = track;
    const end = exit || action || enter;
    if (end && f.finish && progress(end, group, time, clocks) >= 1) {
      if (f.finish === "reset") continue;
      if (f.finish === "hide" || (f.finish === "next-hide" && group > end.group)) {
        pose.visible = false;
        continue;
      }
      if (f.finish === "dim") pose.opacity *= 0.3;
    }
    if (enter) {
      const p = progress(enter, group, time, clocks);
      if (p < 0) {
        if (initial) pose.visible = false;
      } else {
        pose.visible = true;
        if (p < 1) pose.entry = { f, p: action ? p : (p * f.repeat) % 1 };
        else pose.entry = null;
        pose.exit = null;
      }
    }
    initial = false;
    if (action) {
      const p = progress(action, group, time, clocks);
      if (f.count) pose.number = 0;
      if (p >= 0) {
        const cycle = p === 1 ? 1 : (p * f.repeat) % 1;
        const phase = f.reverse ? 1 - Math.abs(2 * cycle - 1) : cycle;
        const u = ease(phase, f.ease);
        if (f.vertices) pose.modelPhase = u;
        if (f.pivot) pivot = f.pivot;
        if (f.frames) keyPose(pose, f, phase, page.w / f.units);
        if (f.count) pose.number = clamp(u);
        if (f.home) {
          for (const trail of pose.traces) trail.alpha *= 1 - u;
          pose.x *= 1 - u;
          pose.y *= 1 - u;
          pose.rotation *= 1 - u;
          pose.sx = mix(pose.sx, 1, u);
          pose.sy = mix(pose.sy, 1, u);
          for (const style of pose.styles) style.t *= 1 - u;
          if (p === 1 && !f.reverse) pose.styles.length = 0;
        }
        if (f.path !== "none" && (!f.to || target)) {
          const unit = page.w / f.units;
          // "to" uses the original anchor. "follow" samples its current pose.
          const dest = track.follow ? poseOf(page, track.follow, group, time, clocks) : { x: 0, y: 0 };
          const path = target
            ? {
                ...f,
                dx: (dest.x + target.x + target.w / 2 - l.x - l.w / 2 - pose.x) / unit,
                dy: (dest.y + target.y + target.h / 2 - l.y - l.h / 2 - pose.y) / unit,
              }
            : f;
          // Keep only the parameters. Rebuild the stroke from the same clock
          // as the object so a seek or a reverse never leaves stale pixels.
          if (f.trace && u > 0) pose.traces.push({ path, unit, u, x: pose.x, y: pose.y, alpha: 1 });
          const [x, y] = offset(path, u);
          pose.x += x * unit;
          pose.y += y * unit;
          if (f.orient) {
            const [ax, ay] = offset(path, Math.max(0, u - 0.002)),
              [bx, by] = offset(path, Math.min(1, u + 0.002));
            pose.rotation = Math.atan2(by - ay, bx - ax) + (f.reverse && cycle > 0.5 && cycle < 1 ? PI : 0);
          }
        }
        switch (f.emphasis) {
          case "none":
            break;
          case "spin":
            pose.rotation += ((f.angle * PI) / 180) * u;
            break;
          case "grow":
          case "shrink": {
            const s = mix(1, f.emphasis === "grow" ? f.scale : 1 / f.scale, u);
            pose.sx *= s;
            pose.sy *= s;
            break;
          }
          case "vertical-grow":
            pose.sy *= mix(1, f.scale, u);
            break;
          default:
            pose.styles.push({ f, t: u });
        }
      }
    }
    if (exit) {
      const p = progress(exit, group, time, clocks);
      if (p >= 1) pose.visible = false;
      else if (p >= 0) pose.exit = { f, p: action || enter ? p : (p * f.repeat) % 1 };
    }
  }
  const drag = clocks.drag?.get(l.fx?.id);
  if (drag) {
    pose.x += drag[0] * page.w;
    pose.y += drag[1] * page.w;
  }
  if (pivot) {
    const dx = (pivot[0] - 0.5) * l.w,
      dy = (pivot[1] - 0.5) * l.h;
    const c = Math.cos(pose.rotation),
      s = Math.sin(pose.rotation);
    pose.x += dx - dx * pose.sx * c + dy * pose.sy * s;
    pose.y += dy - dx * pose.sx * s - dy * pose.sy * c;
  }
  return pose;
}

// Turn any interval of a stroke into a canvas path, including disjoint strokes.
function strokePart(ctx, l, lo, hi) {
  const { points, length } = l.fx.stroke;
  ctx.beginPath();
  for (let i = 1; i < points.length; i++) {
    const [x, y, a] = points[i - 1],
      [u, v, b] = points[i];
    if (b <= a || b < lo * length || a > hi * length) continue;
    const at = (t) => [mix(x, u, t) - l.x - l.w / 2, mix(y, v, t) - l.y - l.h / 2];
    ctx.moveTo(...at(clamp((lo * length - a) / (b - a))));
    ctx.lineTo(...at(clamp((hi * length - a) / (b - a))));
  }
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.stroke();
}
const inkBuffers = new WeakMap();
function drawInk(ctx, l, image, p) {
  if (p <= 0) return;
  const { w, h } = l;
  let surface = inkBuffers.get(l);
  if (!surface) {
    surface = document.createElement("canvas");
    surface.width = w;
    surface.height = h;
    inkBuffers.set(l, surface);
  }
  const g = surface.getContext("2d");
  g.clearRect(0, 0, w, h);
  g.save();
  g.translate(w / 2, h / 2);
  g.lineWidth = l.fx.stroke.pen + 3;
  strokePart(g, l, 0, p);
  g.globalCompositeOperation = "source-in";
  g.drawImage(image, -w / 2, -h / 2);
  g.restore();
  ctx.drawImage(surface, -w / 2, -h / 2);
}
function scan(ctx, l, t, color) {
  if (t <= 0 || t >= 1) return;
  ctx.save();
  const p = t * 1.25;
  ctx.strokeStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 9;
  if (l.fx.stroke?.length) {
    ctx.lineWidth = l.fx.stroke.pen + 2;
    strokePart(ctx, l, p - 0.25, p);
    ctx.strokeStyle = "white";
    ctx.lineWidth *= 0.43;
    strokePart(ctx, l, p - 0.16, p - 0.035);
  } else {
    const x = l.w * (p - 0.625);
    ctx.beginPath();
    ctx.rect(-l.w / 2, -l.h / 2, l.w, l.h);
    ctx.clip();
    ctx.fillStyle = color;
    ctx.globalAlpha *= 0.55;
    ctx.fillRect(x - l.w * 0.06, -l.h / 2, l.w * 0.12, l.h);
  }
  ctx.restore();
}
function countLabel(ctx, l, t) {
  const { from, to, decimals, color } = l.fx.count;
  const s = mix(from, to, t).toFixed(decimals);
  ctx.fillStyle = color;
  ctx.font = "600 " + l.h + "px sans-serif";
  ctx.textAlign = "center";
  const m = ctx.measureText(s);
  const sy = l.h / (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent || l.h);
  const sx = l.w / ctx.measureText(to.toFixed(decimals)).width;
  ctx.save();
  ctx.scale(sx, sy);
  ctx.fillText(s, 0, (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
  ctx.restore();
}
// Local image effects. All randomness depends on an index or the playback time.
const filters = new Set([
  "pixelate",
  "glitch",
  "chromatic",
  "liquid",
  "smoke",
  "burn",
  "origami",
  "typewriter",
  "scramble",
]);
const pixelBuffers = new WeakMap();
function filterImage(ctx, l, image, kind, t, color) {
  const { w, h } = l,
    z = 1 - t;
  ctx.save();
  ctx.translate(-w / 2, -h / 2);
  if (kind === "pixelate") {
    let tiny = pixelBuffers.get(l);
    if (!tiny) {
      tiny = document.createElement("canvas");
      pixelBuffers.set(l, tiny);
    }
    const step = 1 + z * z * Math.max(w, h) * 0.22;
    tiny.width = Math.max(1, Math.round(w / step));
    tiny.height = Math.max(1, Math.round(h / step));
    tiny.getContext("2d").drawImage(image, 0, 0, tiny.width, tiny.height);
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha *= clamp(t * 4);
    ctx.drawImage(tiny, 0, 0, w, h);
  } else if (kind === "glitch" || kind === "liquid") {
    const wave = kind === "liquid",
      count = Math.min(h, wave ? 100 : 17);
    ctx.globalAlpha *= clamp(3 * t);
    for (let i = 0; i < count; i++) {
      const y = Math.round((h * i) / count),
        dh = Math.round((h * (i + 1)) / count) - y;
      const d = wave
        ? Math.sin((i / count) * 10 - t * 12) * z * 0.3
        : (rand(i + 37 * Math.floor(t * 17)) - 0.5) * z * 0.9;
      if (!wave && rand(i + Math.floor(t * 20)) < 0.25 * z) continue;
      ctx.drawImage(image, 0, y, w, dh, d * w, y, w, dh);
    }
  } else if (kind === "chromatic") {
    const alpha = ctx.globalAlpha;
    for (const [dir, c] of [
      [1, "#F3265B"],
      [-1, "#09D8EE"],
    ]) {
      ctx.globalAlpha = alpha * 0.8 * Math.sin(PI * t);
      ctx.drawImage(tint(l, c), dir * w * z * 0.22, 0);
    }
    ctx.globalAlpha = alpha * t;
    ctx.drawImage(image, 0, 0);
  } else if (kind === "smoke") {
    const alpha = ctx.globalAlpha;
    for (let i = 0; i < 6; i++) {
      ctx.globalAlpha = alpha * t * (i === 5 ? 1 : 0.35);
      ctx.filter = "blur(" + Math.min(32, z * Math.min(w, h) * 0.14) + "px)";
      ctx.drawImage(image, w * z * 0.2 * Math.sin(2 * i + 4 * t), -h * z * (i / 6));
    }
  } else if (kind === "burn") {
    const edge = [];
    for (let i = 0; i <= 100; i++) {
      const x =
        w *
        (1.32 * t - 0.16 + 0.085 * Math.cos(i * 0.23) + 0.04 * Math.sin(i * 0.85) + 0.045 * (rand(i) - 0.5));
      edge.push([x, (h * i) / 100]);
    }
    ctx.beginPath();
    ctx.moveTo(0, 0);
    for (const p of edge) ctx.lineTo(...p);
    ctx.lineTo(0, h);
    ctx.clip();
    ctx.drawImage(image, 0, 0);
    ctx.beginPath();
    for (const p of edge) ctx.lineTo(...p);
    ctx.shadowColor = "#ff6700";
    ctx.shadowBlur = 10;
    ctx.strokeStyle = "#ff9c29";
    ctx.lineWidth = Math.max(2, w * 0.035);
    ctx.stroke();
    ctx.strokeStyle = "#fff9ba";
    ctx.lineWidth *= 0.36;
    ctx.stroke();
  } else if (kind === "origami") {
    const alpha = ctx.globalAlpha;
    // Four triangular sheets hinge away from the middle.
    for (let i = 0; i < 4; i++) {
      const u = clamp(t * 1.55 - 0.18 * i),
        r = Math.sin((PI * u) / 2);
      if (!u) continue;
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.scale(w, h);
      ctx.rotate((i * PI) / 2);
      ctx.scale(1, r);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(-0.504, -0.5);
      ctx.lineTo(0.504, -0.5);
      ctx.closePath();
      ctx.clip();
      ctx.rotate((-i * PI) / 2);
      ctx.globalAlpha = alpha * (0.4 + 0.6 * u);
      ctx.drawImage(image, -0.5, -0.5, 1, 1);
      ctx.restore();
    }
  } else {
    const n = Math.max(1, Math.min(100, Math.round((1.45 * w) / h))),
      part = w / n;
    const count = Math.floor(t * n);
    if (count) ctx.drawImage(image, 0, 0, count * part, h, 0, 0, count * part, h);
    ctx.fillStyle = color;
    if (kind === "typewriter") {
      const x = (n === 1 ? t : count) * part;
      if (n === 1 && t > 0) ctx.drawImage(image, 0, 0, x, h, 0, 0, x, h);
      ctx.fillRect(x, 0, Math.max(2, h * 0.065), h);
    } else {
      ctx.font = "bold " + 0.94 * h + "px monospace";
      ctx.textBaseline = "middle";
      const chars = "0123456789ABCDEFG?#+%";
      for (let i = count; i < n; i++) {
        const c = chars[Math.floor(rand(i + Math.floor(t * 24) + l.x) * chars.length)];
        ctx.fillText(c, i * part, h * 0.5, part);
      }
    }
  }
  ctx.restore();
}

function linkTransform(ctx, item, plan, group, time) {
  const [a, b] = item.ends.map((other) => {
    const pose = poseOf(plan.page, other, group, time, plan.triggerTimes);
    const { x, y, w, h } = other.layer;
    return { x: x + w / 2, y: y + h / 2, w, h, pose };
  });

  if (!a.pose.visible || !b.pose.visible) return false;
  const x = b.x - a.x,
    y = b.y - a.y,
    d = Math.hypot(x, y);
  if (d < 1) return true;
  const u = x + b.pose.x - a.pose.x,
    v = y + b.pose.y - a.pose.y;
  // Align the shaft with the moving rectangles, preserving the edge offsets.
  const distance = Math.hypot(u, v);
  const radius = (p, x, y, length, sx = 1, sy = 1) =>
    0.5 * length * Math.min((p.w * sx) / Math.abs(x), (p.h * sy) / Math.abs(y));
  if (distance < 1) return false;
  const left = radius(a, x, y, d),
    right = radius(b, x, y, d);
  const start = radius(a, u, v, distance, a.pose.sx, a.pose.sy),
    end = radius(b, u, v, distance, b.pose.sx, b.pose.sy);
  if (distance <= start + end || d <= left + right) return false;
  ctx.translate(a.x + a.pose.x, a.y + a.pose.y);
  ctx.rotate(Math.atan2(v, u));
  ctx.translate(start, 0);
  ctx.scale((distance - start - end) / (d - left - right), 1);
  ctx.translate(-left, 0);
  ctx.rotate(-Math.atan2(y, x));
  ctx.translate(-a.x, -a.y);
  return true;
}

function mediaClock(plan, m, group, time) {
  if (m.trigger)
    return plan.triggerTimes.stages.get(m.trigger) === 1 ? (plan.triggerTimes.get(m.trigger) ?? -1) : -1;
  return group < m.step ? -1 : group > m.step ? m.end : time;
}

function drawItem(ctx, plan, item, group, time) {
  if (item.layer.virtual) return;
  if (item.parent) {
    ctx.save();
    const chain = [];
    for (let p = item.parent; p; p = p.parent) chain.push(p);
    for (const parent of chain.reverse()) {
      const pose = poseOf(plan.page, parent, group, time, plan.triggerTimes);
      if (!pose.visible) {
        ctx.restore();
        return;
      }
      const l = parent.layer,
        x = l.x + l.w / 2,
        y = l.y + l.h / 2;
      ctx.translate(x + pose.x, y + pose.y);
      ctx.rotate(pose.rotation);
      ctx.scale(pose.sx, pose.sy);
      ctx.globalAlpha *= pose.opacity;
      for (const [stage, exiting] of [
        [pose.entry, false],
        [pose.exit, true],
      ])
        if (stage) {
          const { f, p } = stage,
            v = clamp(ease(p, f.ease));
          applyEntrance(
            ctx,
            exiting ? f.exit : f.enter,
            exiting ? 1 - v : v,
            l,
            plan.page,
            f.direction,
            exiting,
          );
        }
      for (const { f, t } of pose.styles)
        if (
          [
            "pulse",
            "shake",
            "wave",
            "teeter",
            "wobble",
            "bounce",
            "breathing",
            "transparency",
            "blink",
            "pendulum",
            "grow-shrink",
          ].includes(f.emphasis)
        )
          emphasize(ctx, l, t, f, () => {});
      if (plan.triggers.has(l.fx.id) || plan.buttons.has(l.fx.id))
        plan.hits.set(l.fx.id, { inverse: ctx.getTransform().inverse(), w: l.w, h: l.h });
      ctx.translate(-x, -y);
    }
    drawLayer(ctx, plan, item, group, time);
    ctx.restore();
  } else drawLayer(ctx, plan, item, group, time);
}

// Project a triangle mesh into a local depth buffer. The same CPU path works
// in the offline player, headless video renderer, and embedded WebViews.
const modelBuffers = new WeakMap();
export function drawModel(ctx, l, t, drag) {
  const f = l.fx;
  let buf = modelBuffers.get(l);
  if (!buf) {
    const size = Math.min(1200, Math.max(l.w, l.h)),
      canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const dest = canvas.getContext("2d"),
      pixels = dest.createImageData(size, size);
    const all = f.vertices.concat(f.deformed || []);
    const center = [0, 1, 2].map((i) => {
      const values = all.map((v) => v[i]);
      return (Math.min(...values) + Math.max(...values)) / 2;
    });
    const radius = Math.max(1e-8, ...all.map((v) => Math.hypot(...v.map((x, i) => x - center[i]))));
    const faces = f.faces.flatMap((a, face) => a.slice(2).map((j, i) => [a[0], a[i + 1], j, face]));
    buf = { size, canvas, dest, pixels, center, radius, faces, depth: new Float32Array(size * size) };
    modelBuffers.set(l, buf);
  }
  const { size, canvas, dest, pixels, center, radius, faces, depth } = buf;
  const angles = (f.view || [-20, 25, 0]).map((a, i) => ((a + f.turn[i] * t + (drag?.[i] || 0)) * PI) / 180);
  const [cx, cy, cz] = angles.map(Math.cos),
    [sx, sy, sz] = angles.map(Math.sin);
  const pts = f.vertices.map((v, i) => {
    let [x, y, z] = v.map((a, j) => (mix(a, f.deformed?.[i][j] ?? a, t) - center[j]) / radius);
    [y, z] = [y * cx - z * sx, z * cx + y * sx];
    [x, z] = [x * cy + z * sy, z * cy - x * sy];
    [x, y] = [x * cz - y * sz, x * sz + y * cz];
    const q = 1 / (4 - z);
    return [size * (0.5 + 1.8 * x * q), size * (0.5 - 1.8 * y * q), q, x, y, z];
  });
  const rgb = f.color
    .slice(1)
    .match(/../g)
    .map((x) => parseInt(x, 16));
  const data = pixels.data;
  data.fill(0);
  depth.fill(0);
  for (const [ia, ib, ic, face] of faces) {
    const a = pts[ia],
      b = pts[ib],
      c = pts[ic];
    const dx = b[0] - a[0],
      dy = b[1] - a[1],
      ex = c[0] - a[0],
      ey = c[1] - a[1],
      area = dx * ey - dy * ex;
    if (Math.abs(area) < 1e-6) continue;
    const [u, v, w] = b.slice(3).map((x, i) => x - a[3 + i]),
      [j, k, h] = c.slice(3).map((x, i) => x - a[3 + i]);
    const nx = v * h - w * k,
      ny = w * j - u * h,
      nz = u * k - v * j;
    const dot = (-0.4 * nx + 0.64 * ny + 0.65 * nz) / (Math.hypot(nx, ny, nz) || 1);
    const light = 0.38 + 0.68 * Math.abs(dot);
    const color = rgb.map((x) => Math.min(255, Math.round(x * light + ((face * 7) % 4) * 6)));
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))),
      x1 = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))),
      y1 = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const rx = x + 0.5 - a[0],
          ry = y + 0.5 - a[1];
        const s = (rx * ey - ry * ex) / area,
          r = (dx * ry - dy * rx) / area;
        if (s < 0 || r < 0 || s + r > 1) continue;
        const d = a[2] + (b[2] - a[2]) * s + (c[2] - a[2]) * r,
          p = y * size + x;
        if (d <= depth[p]) continue;
        depth[p] = d;
        data[4 * p] = color[0];
        data[4 * p + 1] = color[1];
        data[4 * p + 2] = color[2];
        data[4 * p + 3] = 255;
      }
  }
  dest.putImageData(pixels, 0, 0);
  const side = Math.min(l.w, l.h);
  ctx.drawImage(canvas, -side / 2, -side / 2, side, side);
}

function drawLayer(ctx, plan, item, group, time) {
  const l = item.layer,
    { fx, w, h, x, y } = l;
  if (!fx) {
    ctx.drawImage(l.image, x, y);
    return;
  }
  const pose = poseOf(plan.page, item, group, time, plan.triggerTimes);
  if (!pose.visible) return;
  ctx.save();
  ctx.globalAlpha *= pose.opacity;
  if (pose.traces.length) {
    ctx.save();
    ctx.lineCap = ctx.lineJoin = "round";
    for (const { path, unit, u, x: ox, y: oy, alpha } of pose.traces) {
      if (alpha <= 0) continue;
      ctx.strokeStyle = path.color;
      ctx.lineWidth = 2.4 * unit;
      ctx.globalAlpha = clamp(alpha);
      ctx.beginPath();
      const n = Math.ceil(240 * u),
        samples = trailPoints(path);
      for (let i = 0; i <= n; i++) {
        // Spring easing can travel past the end of the sampled interval.
        const [a, b] = i === n ? offset(path, u) : (samples[i] ?? offset(path, i / 240));
        ctx.lineTo(x + w / 2 + ox + a * unit, y + h / 2 + oy + b * unit);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
  if (item.ends && !linkTransform(ctx, item, plan, group, time)) {
    ctx.restore();
    return;
  }
  ctx.translate(x + w / 2 + pose.x, y + h / 2 + pose.y);
  if (item.dim) ctx.globalAlpha *= 1 - 0.69 * clamp(progress(item.dim, group, time, plan.triggerTimes));
  if (item.focus) {
    let light = 1;
    for (const { event, a, b } of item.focus) {
      const u = progress(event, group, time);
      if (u < 0) break;
      light = mix(light, fx.line >= a && fx.line <= b ? 1 : 0.27, smooth(u));
    }
    ctx.globalAlpha *= light;
  }
  ctx.rotate(pose.rotation);
  ctx.scale(pose.sx, pose.sy);
  let assembly, ink, filterFx;
  for (const [stage, exiting] of [
    [pose.entry, false],
    [pose.exit, true],
  ]) {
    if (!stage) continue;
    const { f, p } = stage,
      kind = exiting ? f.exit : f.enter;
    const v = ["bounce", "drop", "crawl", "credits"].includes(kind) ? p : clamp(ease(p, f.ease));
    const visibility = exiting ? 1 - v : v;
    if (filters.has(kind)) filterFx = { kind, visibility, color: f.color };
    else if (kind === "draw") {
      if (l.fx.stroke?.length) ink = visibility;
      else applyEntrance(ctx, "wipe", visibility, l, plan.page, f.direction, exiting);
    } else if (pieces.has(kind)) assembly = { kind, visibility };
    else applyEntrance(ctx, kind, visibility, l, plan.page, f.direction, exiting);
  }
  if (plan.triggers.has(fx.id) || plan.buttons.has(fx.id))
    plan.hits.set(fx.id, { inverse: ctx.getTransform().inverse(), w, h });
  const drawSource = (image) => {
    if (filterFx) return filterImage(ctx, l, image, filterFx.kind, filterFx.visibility, filterFx.color);
    if (ink != null) return drawInk(ctx, l, image, ink);
    if (!assembly) return ctx.drawImage(image, -w / 2, -h / 2);
    ctx.save();
    ctx.translate(-w / 2, -h / 2);
    assemble(ctx, image, assembly.kind, assembly.visibility, w, h);
    ctx.restore();
  };
  let painted = false;
  for (const { f, t } of pose.styles) {
    // Keep the cached image and select each cue's own parameters.
    if (emphasize(ctx, l, t, f, drawSource)) painted = true;
  }
  const video = fx.video && plan.media.findLast(
    (m) => m.id === fx.video && mediaClock(plan, m, group, time) >= m.at,
  )?.element;
  if (!painted && fx.faces && fx.turn) {
    drawModel(ctx, l, pose.modelPhase ?? 0, plan.rotation?.get(fx.id));
  } else if (!painted && video?.readyState >= 2 && video.videoWidth) {
    const scale = Math.min(w / video.videoWidth, h / video.videoHeight);
    const a = scale * video.videoWidth,
      b = scale * video.videoHeight;
    ctx.drawImage(video, -a / 2, -b / 2, a, b);
  } else if (!painted && pose.segment) {
    const [x1, y1, x2, y2] = pose.segment;
    ctx.strokeStyle = pose.tone || fx.color;
    ctx.lineWidth = ((fx.pen || 2) * plan.page.w) / fx.units;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  } else if (!painted && pose.value != null) {
    ctx.fillStyle = pose.tone || fx.color;
    ctx.font = "600 " + l.h * 1.25 + "px sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText(pose.value.toFixed(fx.decimals ?? 2).replace(/^-0(\.0+)?$/, "0$1"), 0, 0);
  } else if (!painted && pose.number < 1) countLabel(ctx, l, pose.number);
  else if (!painted) drawSource(pose.tone ? tint(l, pose.tone) : l.image);
  for (const { f, t } of pose.styles) if (f.emphasis === "scan") scan(ctx, l, t, f.color);
  ctx.restore();
}

const litCopies = new WeakMap();
function frameCamera(ctx, plan, group, time) {
  const { w, h } = plan.page;
  let zoom = 1,
    x = 0,
    y = 0;
  for (const { tracks, target } of plan.cameras) {
    const { action, f } = tracks[0];
    const p = progress(action, group, time, plan.triggerTimes);
    if (p < 0) continue;
    const t = clamp(ease(p, f.ease));
    let scale = 1,
      tx = 0,
      ty = 0;
    if (f.camera === "focus") {
      const l = target.layer,
        pose = poseOf(plan.page, target, group, time, plan.triggerTimes);
      scale = Math.max(1, Math.min(f.scale, w / (l.w * pose.sx * 1.1), h / (l.h * pose.sy * 1.1)));
      tx = Math.max(w * (1 - scale), Math.min(0, w / 2 - scale * (l.x + l.w / 2 + pose.x)));
      ty = Math.max(h * (1 - scale), Math.min(0, h / 2 - scale * (l.y + l.h / 2 + pose.y)));
    }
    x = mix(x, tx, t);
    y = mix(y, ty, t);
    zoom = mix(zoom, scale, t);
  }
  ctx.translate(x, y);
  ctx.scale(zoom, zoom);
}
export function paint(ctx, plan, group, time, omit = null) {
  ctx.save();
  ctx.scale(ctx.canvas.width / plan.page.w, ctx.canvas.height / plan.page.h);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, plan.page.w, plan.page.h);
  plan.hits.clear();
  updateVariables(plan, group, time);
  if (plan.cameras.length) frameCamera(ctx, plan, group, time);
  for (const [id, { link }] of plan.buttons)
    if (link) {
      const { x, y, w, h } = link;
      plan.hits.set(id, {
        inverse: ctx
          .getTransform()
          .translate(x + w / 2, y + h / 2)
          .inverse(),
        w,
        h,
      });
    }
  const lights = [];
  for (const item of plan.items)
    if (!omit?.has(item.layer)) {
      drawItem(ctx, plan, item, group, time);
      if (item.tracks.some((track) => track.f.emphasis === "spotlight")) {
        const { x, y, w, h } = item.layer;
        const p = poseOf(plan.page, item, group, time, plan.triggerTimes);
        for (const { f, t } of p.styles)
          if (p.visible && f.emphasis === "spotlight" && t > 0 && t < 1) {
            lights.push({
              x: x + w / 2 + p.x,
              y: y + h / 2 + p.y,
              w: w * p.sx,
              h: h * p.sy,
              angle: p.rotation,
              strength: smooth(clamp(Math.min(t, 1 - t) * 5)),
            });
          }
      }
    }
  if (lights.length) {
    ctx.beginPath();
    for (const light of lights) {
      ctx.save();
      ctx.translate(light.x, light.y);
      ctx.rotate(light.angle);
      const pad = plan.page.w * 0.014;
      ctx.roundRect(-light.w / 2 - pad, -light.h / 2 - pad, light.w + 2 * pad, light.h + 2 * pad, pad * 0.7);
      ctx.restore();
    }
    // Repaint the lit region from an unshaded copy. Overlapping lights stay lit.
    let copy = litCopies.get(ctx.canvas);
    if (!copy || copy.width !== ctx.canvas.width || copy.height !== ctx.canvas.height) {
      copy = document.createElement("canvas");
      copy.width = ctx.canvas.width;
      copy.height = ctx.canvas.height;
      litCopies.set(ctx.canvas, copy);
    }
    copy.getContext("2d").drawImage(ctx.canvas, 0, 0);
    ctx.fillStyle = "rgba(3,12,20," + 0.68 * Math.max(...lights.map((l) => l.strength)) + ")";
    ctx.fillRect(0, 0, plan.page.w, plan.page.h);
    ctx.clip();
    ctx.resetTransform();
    ctx.drawImage(copy, 0, 0);
  }
  ctx.restore();
}

// Morph matches explicit user IDs. Unmatched content dissolves, each matched
// pair translates and scales independently, with its own cross-fade.
// Repeated operators are matched by neighbor context, then by distance.
// The labels are opaque TeX identities, not parsed mathematical semantics.
function mathKey(l) {
  const id = l?.fx?.id;
  return id?.startsWith("math.") ? id.slice(0, id.lastIndexOf(".")) : null;
}
export function matchTerms(oldTerms, newTerms) {
  const edges = [];
  for (const [i, l] of oldTerms.entries())
    for (const [j, r] of newTerms.entries()) {
      if (mathKey(l) !== mathKey(r)) continue;
      let score = 0;
      for (const delta of [-1, 1, -2, 2]) {
        const k = mathKey(oldTerms[i + delta]);
        if (k && k === mathKey(newTerms[j + delta])) score += 3 - Math.abs(delta);
      }
      const distance = Math.abs((i + 0.5) / oldTerms.length - (j + 0.5) / newTerms.length);
      edges.push({ i, j, rank: score - distance });
    }
  const pairs = [],
    usedOld = new Set(),
    usedNew = new Set();
  for (const { i, j } of edges.sort((a, b) => b.rank - a.rank)) {
    if (usedOld.has(i) || usedNew.has(j)) continue;
    usedOld.add(i);
    usedNew.add(j);
    pairs.push([oldTerms[i], newTerms[j]]);
  }
  // A repeated factor may fan out from, or collapse into, a single copy.
  // Never clone an operator merely because it occurs more than once.
  for (const { i, j } of edges) {
    if (!oldTerms[i].fx.factor || !newTerms[j].fx.factor || (usedOld.has(i) && usedNew.has(j))) continue;
    usedOld.add(i);
    usedNew.add(j);
    pairs.push([oldTerms[i], newTerms[j]]);
  }
  return pairs;
}
// Match outlines once, in the local coordinates of the two painted boxes.
// Matching winding and start point avoids twists when TikZ starts at a
// different corner. Compound paths, embedded text and photos keep the blend.
export function contourPair(a, b) {
  if (!a || !b || a.fill !== b.fill || !a.rgba || !b.rgba) return null;
  const distance = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;
  const closed = (p) => p.fill || distance(p.points[0], p.points.at(-1)) < 1e-8;
  const loop = closed(a);
  if (loop !== closed(b)) return null;
  const prepare = (p) => {
    const points = p.points.filter((v, i, all) => !i || distance(v, all[i - 1]) > 1e-14);
    if (loop && distance(points[0], points.at(-1)) < 1e-8) points.pop();
    return points;
  };
  let left = prepare(a),
    right = prepare(b);
  if (Math.min(left.length, right.length) < (loop ? 3 : 2)) return null;
  const area = (ps) =>
    ps.reduce((sum, [x, y], i) => {
      const p = ps[(i + 1) % ps.length];
      return sum + x * p[1] - y * p[0];
    }, 0);
  if (
    loop
      ? area(left) * area(right) < 0
      : distance(left[0], right[0]) + distance(left.at(-1), right.at(-1)) >
        distance(left[0], right.at(-1)) + distance(left.at(-1), right[0])
  )
    right.reverse();
  if (left.length !== right.length || left.length > 256) {
    const count = Math.min(384, Math.max(128, left.length, right.length));
    const sample = (ps) => {
      if (loop) ps.push(ps[0]);
      const lengths = [0];
      for (let i = 1; i < ps.length; i++)
        lengths.push(lengths[i - 1] + Math.sqrt(distance(ps[i - 1], ps[i])));
      let j = 1;
      return Array.from({ length: count }, (_, i) => {
        const t = (i * lengths.at(-1)) / (loop ? count : count - 1);
        while (j < ps.length - 1 && lengths[j] < t) j++;
        const u = (t - lengths[j - 1]) / (lengths[j] - lengths[j - 1]);
        return ps[j - 1].map((v, k) => mix(v, ps[j][k], u));
      });
    };
    left = sample(left);
    right = sample(right);
  }
  if (loop) {
    let best = Infinity,
      start = 0;
    for (let i = 0; i < right.length; i++) {
      let error = 0;
      for (let j = 0; j < left.length && error < best; j++)
        error += distance(left[j], right[(j + i) % right.length]);
      if (error < best) {
        best = error;
        start = i;
      }
    }
    right = right.slice(start).concat(right.slice(0, start));
  }
  return { left, right, loop };
}

function drawContour(ctx, pair, a, b, [x, y, w, h], t, pen) {
  const c = a.rgba.map((v, i) => mix(v, b.rgba[i], t));
  ctx.fillStyle = ctx.strokeStyle = "rgb(" + c.slice(0, 3).join(",") + ")";
  ctx.globalAlpha *= c[3] / 255;
  ctx.beginPath();
  for (let i = 0; i < pair.left.length; i++) {
    const l = pair.left[i],
      r = pair.right[i];
    const px = x + w * mix(l[0], r[0], t),
      py = y + h * mix(l[1], r[1], t);
    if (i) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  }
  if (pair.loop) ctx.closePath();
  if (a.fill) ctx.fill();
  else {
    ctx.lineWidth = pen;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
}

function makeMorph(oldPlan, nextPlan, w, h) {
  const oldById = new Map(),
    pairs = [],
    omit = new Set();
  const math = (plan) => plan.items.map((i) => i.layer).filter(mathKey);
  const before = math(oldPlan),
    after = math(nextPlan);
  for (const item of oldPlan.items) {
    const l = item.layer;
    if (!l.fx?.id || l.virtual || mathKey(l)) continue;
    const pose = poseOf(oldPlan.page, item, oldPlan.groups.length - 1, Infinity, oldPlan.triggerTimes);
    if (pose.visible) oldById.set(l.fx.id, { l, pose });
  }
  for (const { layer: l } of nextPlan.items) {
    if (l.virtual) continue;
    const prev = oldById.get(l.fx?.id);
    if (!prev) continue;
    const { l: src, pose } = prev;
    // A morph starts at the final position of the preceding cue.
    const from = {
      ...src,
      x: src.x + pose.x + ((1 - pose.sx) * src.w) / 2,
      y: src.y + pose.y + ((1 - pose.sy) * src.h) / 2,
      w: src.w * pose.sx,
      h: src.h * pose.sy,
      rotation: pose.rotation % TAU,
    };
    pairs.push([from, l, 0, contourPair(src.fx.outline, l.fx.outline)]);
    omit.add(src);
    omit.add(l);
    oldById.delete(l.fx.id);
  }
  const terms = matchTerms(before, after);
  for (const [l, r] of terms) {
    const dx = r.x + r.w / 2 - l.x - l.w / 2;
    const crosses = terms.some(([a, b]) => (a.x - l.x) * (b.x - r.x) < 0);
    pairs.push([l, r, crosses ? -Math.sign(dx) * Math.min(h * 0.16, Math.abs(dx) * 0.52) : 0]);
  }
  for (const l of [...before, ...after]) omit.add(l);
  const lost = before.filter((l) => !terms.some(([a]) => l === a));
  const added = after.filter((l) => !terms.some(([, b]) => l === b));

  const a = snapshot(oldPlan, w, h, true, omit),
    b = snapshot(nextPlan, w, h, false, omit);
  const buffer = document.createElement("canvas");
  buffer.width = w;
  buffer.height = h;
  const blend = buffer.getContext("2d");
  return (ctx, t) => {
    ctx.drawImage(a, 0, 0);
    ctx.globalAlpha = t;
    ctx.drawImage(b, 0, 0);
    ctx.globalAlpha = 1;
    function fadeTerms(layers, page, alpha) {
      if (!alpha) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.scale(w / page.w, h / page.h);
      for (const l of layers) ctx.drawImage(l.image, l.x, l.y);
      ctx.restore();
    }
    fadeTerms(lost, oldPlan.page, clamp(1 - 2.5 * t));
    fadeTerms(added, nextPlan.page, clamp(2.5 * t - 1.5));
    for (const [from, to, lift = 0, contour] of pairs) {
      const box = ["x", "y", "w", "h"].map((k) => {
        const horizontal = k === "x" || k === "w";
        const dim = horizontal ? "w" : "h";
        return mix(from[k] / oldPlan.page[dim], to[k] / nextPlan.page[dim], t) * (horizontal ? w : h);
      });
      box[1] += lift * Math.sin(Math.PI * t);
      ctx.save();
      if (from.rotation) {
        const x = box[0] + box[2] / 2,
          y = box[1] + box[3] / 2;
        ctx.translate(x, y);
        ctx.rotate(from.rotation * (1 - t));
        ctx.translate(-x, -y);
      }
      if (contour) {
        const a = from.fx.outline,
          b = to.fx.outline;
        drawContour(
          ctx,
          contour,
          a,
          b,
          box,
          t,
          mix((a.pen * w) / oldPlan.page.w, (b.pen * w) / nextPlan.page.w, t),
        );
      } else if (from.image === to.image || (from.src && from.src === to.src))
        ctx.drawImage(from.image, ...box);
      else {
        // Add premultiplied colors on a transparent surface. Two source-over
        // passes on the slide itself would leak the background at mid-morph.
        const left = Math.floor(box[0]) - 1,
          top = Math.floor(box[1]) - 1;
        const bw = Math.ceil(box[2]) + 3,
          bh = Math.ceil(box[3]) + 3;
        blend.clearRect(left, top, bw, bh);
        blend.globalCompositeOperation = "lighter";
        blend.globalAlpha = 1 - t;
        blend.drawImage(from.image, ...box);
        blend.globalAlpha = t;
        blend.drawImage(to.image, ...box);
        ctx.drawImage(buffer, left, top, bw, bh, left, top, bw, bh);
      }
      ctx.restore();
    }
  };
}

function snapshot(plan, w, h, end = false, omit = null) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  paint(c.getContext("2d"), plan, end ? plan.groups.length - 1 : 0, end ? Infinity : 0, omit);
  return c;
}

// Perspective projection of narrow strips along a rotating page. The same
// projected shared edge drives both faces, so the cube never opens a gap.
function cube(ctx, a, b, t, w, h, dx, dy) {
  const vertical = dy !== 0,
    span = vertical ? h : w,
    cross = vertical ? w : h;
  const theta = (t * PI) / 2,
    sign = dx || dy;
  const project = (u, z) => {
    const depth = u * Math.sin(theta) + z * Math.cos(theta);
    const scale = 3.5 / (3.5 + (Math.sin(theta) + Math.cos(theta)) / 2 - depth);
    return [span * (0.5 + sign * (z * Math.sin(theta) - u * Math.cos(theta)) * scale), scale];
  };
  function face(img, fn) {
    for (let i = 0; i < 120; i++) {
      const l = i / 120,
        r = (i + 1) / 120;
      const [start, k] = fn(l),
        [end] = fn(r);
      const d = Math.min(start, end),
        len = Math.abs(end - start) + 1,
        pad = (cross * (1 - k)) / 2;
      if (vertical) ctx.drawImage(img, 0, l * h, w, h / 120, pad, d, w * k, len);
      else ctx.drawImage(img, l * w, 0, w / 120, h, d, pad, len, h * k);
    }
  }
  face(a, (u) => project(sign * (0.5 - u), 0.5));
  face(b, (u) => project(0.5, sign * (u - 0.5)));
}

// Project each slat separately. The folding face changes at edge-on.
function panels(ctx, a, b, kind, t, w, h) {
  const flap = kind === "split-flap";
  const count = flap ? 5 : 9;
  for (let i = 0; i < count; i++) {
    const x = Math.round((i * w) / count),
      width = Math.round(((i + 1) * w) / count) - x;
    const u = clamp(t * 1.32 - (0.32 * i) / (count - 1));
    if (u === 0 || u === 1) {
      ctx.drawImage(u ? b : a, x, 0, width, h, x, 0, width, h);
      continue;
    }
    if (flap) {
      const mid = Math.floor(h / 2);
      ctx.drawImage(b, x, 0, width, mid, x, 0, width, mid);
      ctx.drawImage(a, x, mid, width, h - mid, x, mid, width, h - mid);
      const top = u < 0.5,
        r = Math.abs(Math.cos(PI * u)),
        len = r * (top ? mid : h - mid);
      const y = top ? mid - len : mid;
      if (len > 0) {
        ctx.drawImage(top ? a : b, x, top ? 0 : mid, width, top ? mid : h - mid, x, y, width, len);
        ctx.fillStyle = "rgba(0,0,0," + 0.55 * (1 - r) + ")";
        ctx.fillRect(x, y, width, len);
      }
      ctx.fillStyle = "rgba(0,0,0," + 0.65 * Math.sin(PI * u) + ")";
      ctx.fillRect(x, mid - h * 0.003, width, h * 0.006);
    } else {
      // Two faces share a traveling ridge, with opposing light falloff.
      const p = (1 - Math.cos(PI * u)) / 2,
        edge = width * p;
      const shade = 0.58 * Math.sin(PI * u);
      ctx.drawImage(b, x, 0, width, h, x, 0, edge, h);
      ctx.drawImage(a, x, 0, width, h, x + edge, 0, width - edge, h);
      ctx.fillStyle = "rgba(0,0,0," + shade * (1 - p) + ")";
      ctx.fillRect(x, 0, edge, h);
      ctx.fillStyle = "rgba(0,0,0," + shade * p + ")";
      ctx.fillRect(x + edge, 0, width - edge, h);
    }
  }
}

// Integrate a half-frame shutter without redrawing 32 full-size snapshots.
// A wipe exposes each pixel for a fraction of the shutter. A push moves
// both pages as one strip. Its mip levels shrink along the travel axis only.
function liveSweep(a, b, fx) {
  const [dx, dy] = vector(fx.direction);
  if (Math.abs(dx) + Math.abs(dy) !== 1) return null;
  const w = a.width,
    h = a.height,
    span = dx ? w : h;
  if (fx.type === "wipe") {
    return (ctx, t, width) => {
      const x = (dx < 0 ? 1 - t : t) * w,
        y = (dy < 0 ? 1 - t : t) * h;
      const u = (dx * width) / 2,
        v = (dy * width) / 2;
      const edge = ctx.createLinearGradient(x - u, y - v, x + u, y + v);
      edge.addColorStop(0, "#000");
      edge.addColorStop(1, "#0000");
      ctx.save();
      ctx.drawImage(a, 0, 0);
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = edge;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "destination-over";
      ctx.drawImage(b, 0, 0);
      ctx.restore();
    };
  }
  if (fx.type !== "push" || span > 4096) return null;
  const levels = [];
  const sw = dx ? 2 * w : w,
    sh = dy ? 2 * h : h;
  function level(n) {
    if (levels[n]) return levels[n];
    const c = document.createElement("canvas");
    c.width = Math.ceil(sw / (dx ? 2 ** n : 1));
    c.height = Math.ceil(sh / (dy ? 2 ** n : 1));
    const g = c.getContext("2d");
    if (n) g.drawImage(level(n - 1), 0, 0, c.width, c.height);
    else {
      g.drawImage(a, dx > 0 ? w : 0, dy > 0 ? h : 0);
      g.drawImage(b, dx < 0 ? w : 0, dy < 0 ? h : 0);
    }
    return (levels[n] = c);
  }
  return (ctx, t, width) => {
    const pos = (dx + dy > 0 ? 1 - t : t) * span;
    const lod = Math.min(5, Math.max(0, Math.log2(width / 3)));
    const lo = Math.floor(lod),
      f = lod - lo;
    // Three overlapping samples approximate the box exposure. Interpolate
    // adjacent resolutions so changing velocity never snaps between them.
    ctx.save();
    let weight = 0;
    for (const n of [lo, lo + 1]) {
      const add = n === lo ? 1 - f : f;
      if (!add) continue;
      const image = level(n);
      for (const offset of [-1, 0, 1]) {
        const at = Math.min(span, Math.max(0, pos + (offset * width) / 3));
        weight += add;
        ctx.globalAlpha = add / weight;
        ctx.drawImage(image, dx ? -at : 0, dy ? -at : 0, sw, sh);
      }
    }
    ctx.restore();
  };
}

export function transition(ctx, a, b, fx, progress, morph) {
  const w = ctx.canvas.width,
    h = ctx.canvas.height;
  const t = smooth(clamp(progress)),
    z = 1 - t;
  if (t <= 0 || t >= 1) {
    ctx.drawImage(t <= 0 ? a : b, 0, 0);
    return;
  }
  const [dx, dy] = vector(fx.direction);
  const tx = dx * w,
    ty = dy * h;
  let kind = fx.type;
  if (kind === "random")
    kind = ["wipe", "push", "flip", "circle", "dissolve"][Math.floor(rand(b.width + fx.duration) * 5)];
  ctx.save();
  ctx.fillStyle = "#111519";
  ctx.fillRect(0, 0, w, h);
  const center = (img, x, y, sx, sy = sx, angle = 0) => {
    ctx.save();
    ctx.translate(w / 2 + x, h / 2 + y);
    ctx.rotate(angle);
    ctx.scale(sx, sy);
    ctx.drawImage(img, -w / 2, -h / 2);
    ctx.restore();
  };
  const fade = () => {
    ctx.drawImage(a, 0, 0);
    ctx.globalAlpha = t;
    ctx.drawImage(b, 0, 0);
  };
  switch (kind) {
    case "confetti":
    case "sand":
    case "accordion":
      ctx.drawImage(a, 0, 0);
      assemble(ctx, b, kind, t, w, h);
      break;
    case "split-flap":
    case "prism":
      panels(ctx, a, b, kind, t, w, h);
      break;
    case "filmstrip": {
      const zoom = 1 - 0.21 * Math.sin(PI * t),
        gap = h * 0.06;
      const shift = (h + gap) * smooth(clamp((progress - 0.12) / 0.76));
      ctx.translate(w / 2, h / 2);
      ctx.scale(zoom, zoom);
      ctx.translate(-w / 2, -h / 2 + shift);
      ctx.drawImage(a, 0, 0);
      ctx.drawImage(b, 0, -h - gap);
      ctx.fillStyle = "#f2eddf";
      for (let j = -24; j < 16; j++)
        for (const x of [-0.035 * w, 1.014 * w]) {
          ctx.beginPath();
          ctx.roundRect(x, (j * h) / 12, 0.021 * w, 0.048 * h, w * 0.004);
          ctx.fill();
        }
      break;
    }
    case "cut":
      ctx.drawImage(b, 0, 0);
      break;
    case "fade":
      fade();
      break;
    case "morph":
      if (morph) morph(ctx, t);
      else fade();
      break;
    case "fade-black":
    case "flash":
      ctx.fillStyle = kind === "flash" ? "white" : "black";
      ctx.fillRect(0, 0, w, h);
      ctx.globalAlpha = Math.abs(1 - 2 * t);
      ctx.drawImage(t < 0.5 ? a : b, 0, 0);
      break;
    case "push":
    case "pan":
      ctx.drawImage(a, tx * t, ty * t);
      ctx.drawImage(b, -tx * z, -ty * z);
      if (kind === "pan") {
        ctx.fillStyle = "rgba(10,23,30," + 0.3 * Math.sin(PI * t) + ")";
        ctx.fillRect(0, 0, w, h);
      }
      break;
    case "cover":
    case "fly":
      ctx.drawImage(a, 0, 0);
      center(b, -tx * z, -ty * z, kind === "fly" ? 0.7 + 0.3 * t : 1);
      break;
    case "uncover":
    case "reveal":
      center(b, 0, 0, kind === "reveal" ? 0.8 + 0.2 * t : 1);
      ctx.drawImage(a, tx * t, ty * t);
      break;
    case "zoom":
    case "fall":
    case "rotate":
    case "vortex":
      if (kind === "fall") {
        ctx.drawImage(b, 0, 0);
        center(a, 0, h * t * 1.4, 1, 1, t * 0.45);
        break;
      }
      center(a, 0, 0, 1 + 0.5 * t);
      ctx.globalAlpha = t;
      center(
        b,
        0,
        0,
        0.35 + 0.65 * t,
        0.35 + 0.65 * t,
        kind === "zoom" ? 0 : kind === "rotate" ? (-z * PI) / 2 : -z * TAU,
      );
      break;
    case "flip": {
      const v = Math.abs(Math.cos(t * PI));
      center(t < 0.5 ? a : b, 0, 0, dx ? v : 1, dy ? v : 1);
      break;
    }
    case "cube":
      cube(ctx, a, b, t, w, h, dx, dy);
      break;
    case "switch":
    case "gallery": {
      const s = Math.sin(PI * t),
        d = kind === "switch" ? 0.58 * s : t;
      const old = () => center(a, tx * d, ty * d, 1 - s * 0.28);
      const dest = () =>
        center(b, -tx * (kind === "switch" ? d : z), -ty * (kind === "switch" ? d : z), 1 - s * 0.28);
      if (t < 0.5) {
        dest();
        old();
      } else {
        old();
        dest();
      }
      break;
    }
    case "curtain":
    case "doors":
      ctx.drawImage(b, 0, 0);
      for (let i = 0; i < 2; i++) {
        const x = i ? w - (w * z) / 2 : 0;
        ctx.drawImage(a, (i * w) / 2, 0, w / 2, h, x, 0, (w * z) / 2, h);
        if (kind === "curtain") {
          for (let k = 0; k < 15; k++) {
            const g = ctx.createLinearGradient(x + (k * w * z) / 30, 0, x + ((k + 1) * w * z) / 30, 0);
            g.addColorStop(0, "rgba(0,0,0,0)");
            g.addColorStop(0.5, "rgba(0,0,0," + t * 0.65 + ")");
            g.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = g;
            ctx.fillRect(x + (k * w * z) / 30, 0, (w * z) / 30, h);
          }
        }
      }
      break;
    case "shred":
    case "fracture": {
      ctx.drawImage(b, 0, 0);
      const n = kind === "shred" ? 46 : 12,
        m = kind === "shred" ? 1 : 7;
      for (let i = 0; i < n * m; i++) {
        const x = ((i % n) * w) / n,
          y = (Math.floor(i / n) * h) / m,
          p = clamp(t * 1.6 - rand(i) * 0.6);
        ctx.save();
        ctx.translate(x + w / (2 * n), y + h / (2 * m) + p * p * h * 1.2);
        ctx.rotate((rand(i + 1) - 0.5) * p * 2);
        ctx.globalAlpha = 1 - p;
        ctx.drawImage(a, x, y, w / n, h / m, -w / (2 * n), -h / (2 * m), w / n + 1, h / m + 1);
        ctx.restore();
      }
      break;
    }
    case "ripple": {
      ctx.drawImage(a, 0, 0);
      ctx.globalAlpha = t;
      for (let y = 0; y < h; y += 3) {
        const delta = Math.sin((y / h) * 10 * PI - TAU * t) * w * 0.025 * Math.sin(PI * t);
        ctx.drawImage(b, 0, y, w, 3, delta, y, w, 3);
      }
      break;
    }
    case "page-curl": {
      ctx.drawImage(b, 0, 0);
      const x = w * z;
      ctx.drawImage(a, 0, 0, x, h, 0, 0, x, h);
      const d = w * 0.14 * Math.sin(PI * t);
      const g = ctx.createLinearGradient(x - d, 0, x + d * 0.5, 0);
      g.addColorStop(0, "#8880");
      g.addColorStop(0.46, "#ddd");
      g.addColorStop(0.65, "#fff");
      g.addColorStop(0.68, "#1117");
      g.addColorStop(1, "#1110");
      ctx.fillStyle = g;
      ctx.fillRect(x - d, 0, d * 1.5, h);
      break;
    }
    default:
      ctx.drawImage(a, 0, 0);
      mask(ctx, kind, t, w, h, fx.direction);
      ctx.drawImage(b, 0, 0);
  }
  ctx.restore();
}

// The PDF supplies IDs only. The host explicitly supplies each media asset.
export async function loadMedia(pages, assets, { files, muted = false } = {}) {
  await Promise.all(
    pages.flatMap((page) =>
      (page.timing?.media || []).map(async (m) => {
        const file = files?.get(m.id);
        const data = Object.hasOwn(assets, m.id) ? assets[m.id] : null;
        // A file chosen by the presenter can be shared as a Blob without
        // converting the entire video to a string on each screen.
        const type = file?.type || /^data:((?:audio|video)\/[\w.+-]+);base64,/.exec(data)?.[1];
        if (!type || !/^(audio|video)\//.test(type)) return;
        const el = document.createElement(type.startsWith("video/") ? "video" : "audio");
        el.muted = muted;
        el.preload = "auto";
        el.playsInline = true;
        el.volume = m.volume;
        const src = file ? URL.createObjectURL(file) : data;
        try {
          await new Promise((resolve) => {
            const timer = setTimeout(() => done(false), 15000);
            function done(ok) {
              clearTimeout(timer);
              el.onloadeddata = el.onerror = null;
              if (ok) m.element = el;
              else el.removeAttribute("src");
              resolve();
            }
            el.onloadeddata = () => done(true);
            el.onerror = () => done(false);
            el.src = src;
          });
        } finally {
          if (file) URL.revokeObjectURL(src);
        }
      }),
    ),
  );
}

export async function preparePage(page) {
  const layers = await Promise.all(
    page.layers.map(async (layer) => {
      if (layer.image || layer.virtual) return layer;
      if (!layer.src.startsWith("data:image/png;base64,")) throw new Error("Expected PNG layer");
      const image = new Image();
      image.src = layer.src;
      await image.decode();
      return { ...layer, image };
    }),
  );
  return { ...page, layers };
}

// Public interface for an embedded viewer. No keyboard handlers are installed
// here. The host owns shortcuts, page selection, and presenter synchronization.
export function createPlayer(canvas, pages, options = {}) {
  if (!pages.length) throw new Error("Empty slide deck");
  const ctx = canvas.getContext("2d");
  let index = 0,
    group = 0,
    plan,
    elapsed = 0,
    duration = 0,
    change = 0,
    drawTransition = null,
    sample = null;
  let reduced = options.reducedMotion ?? false,
    speed = 1,
    paused = false,
    job = null,
    last = null;
  const active = new Map(),
    history = [],
    branches = [];
  const stageOf = (id) => plan.triggerTimes.stages.get(id) ?? 0;
  const limitOf = (id) => plan.triggers.get(id).steps[Math.max(0, stageOf(id) - 1)];
  const clearChannel = (id) => {
    active.delete(id);
    plan.triggerTimes.delete(id);
    plan.triggerTimes.stages.delete(id);
  };
  function savePosition(list) {
    if (list.length >= 128) list.shift();
    list.push({ index, snapshot: capture(), paused });
  }
  function revisit(list) {
    const pos = list.pop();
    if (!pos) return false;
    if (pos.index !== index) load(pos.index);
    restore(pos.snapshot);
    if (pos.paused) pause();
    return true;
  }
  const busy = () => elapsed < duration || active.size > 0;
  const running = () => busy() || plan.triggerTimes.live || plan.triggerTimes.ambient != null;
  const state = () => ({
    index,
    group,
    groups: plan.groups.length,
    playing: running() && !paused,
    looping: !busy() && (plan.triggerTimes.live || plan.triggerTimes.ambient != null),
    paused,
    time: elapsed,
    duration,
    speed,
    transition: plan.page.transition,
    transitionSeconds: change,
    triggers: [...plan.triggers.keys()],
    buttons: [...plan.buttons.keys()].filter((k) => !k.startsWith("@link")),
    canReturn: branches.length > 0,
    stages: Object.fromEntries(plan.triggerTimes.stages),
    pending: [...plan.triggers.keys()].filter((id) => stageOf(id) < plan.triggers.get(id).steps.length),
    activated: [...plan.triggerTimes.keys()],
    wait: plan.page.timing?.["wait-" + group] ?? plan.page.timing?.wait,
    variables: Object.fromEntries(plan.triggerTimes.valuesByName),
    atEnd: index === pages.length - 1 && group === plan.groups.length - 1,
  });
  const notify = () => options.onChange?.(state());
  function cancel() {
    if (job !== null) cancelAnimationFrame(job);
    job = last = null;
  }
  let manual = !!options.manual;
  const stopMedia = () => plan?.media.forEach((m) => m.element?.pause());
  function mediaTime(m) {
    return mediaClock(plan, m, group, elapsed - change);
  }
  function mediaTimes() {
    if (paused) return [];
    return plan.media.flatMap((m, n) => {
      const t = mediaTime(m);
      return t >= m.at && t < m.end && m.volume
        ? [{ id: m.id, key: index + "." + n, position: t - m.at + m.from, speed, volume: m.volume }]
        : [];
    });
  }
  function syncMedia(exact = false) {
    const pending = [];
    for (const m of plan.media) {
      const el = m.element;
      if (!el) continue;
      const t = mediaTime(m);
      const playing = !paused && !options.silent && t >= m.at && t < m.end;
      const local = Math.max(
        0,
        Math.min(el.duration, m.from + Math.min(m.end - m.at, Math.max(0, t - m.at))),
      );
      if (!playing) el.pause();
      if (Math.abs(el.currentTime - local) > (exact ? 0.00001 : 0.09)) el.currentTime = local;
      if (exact && el.seeking && el.tagName === "VIDEO")
        pending.push(new Promise((resolve) => el.addEventListener("seeked", resolve, { once: true })));
      if (playing) {
        el.playbackRate = Math.min(8, Math.max(0.25, speed));
        if (el.paused && !m.starting) {
          m.starting = true;
          el.play()
            .catch((err) => {
              if (err.name === "NotAllowedError") options.onMediaBlocked?.();
            })
            .finally(() => (m.starting = false));
        }
      }
    }
    return pending;
  }
  async function renderMedia() {
    if (!plan.media.length) return;
    await Promise.all(syncMedia(true));
    draw();
  }
  function setManual(value) {
    manual = value;
    cancel();
    if (!manual) update();
  }
  function advance(dt) {
    if (!manual || paused || !running() || !Number.isFinite(dt) || dt < 0) return;
    last = 0;
    tick(dt * 1000);
  }
  function draw(dt = 0) {
    if (plan.media.length) syncMedia();
    // Scrubbing, recording and stopped frames always use the exact pose.
    // Cap exposure even if a frame was missed, so a stall cannot amplify blur.
    const shutter = dt && !reduced && options.liveMotion?.() ? Math.min(dt / 2, speed / 120) : 0;
    const moving = elapsed < change;
    const render = (dest, time) =>
      moving ? drawTransition(dest, time / change, shutter) : paint(dest, plan, group, time - change);
    const offset = shutter / 3;
    if (
      offset &&
      elapsed - offset > (moving ? 0 : change) &&
      elapsed + offset < (moving ? change : duration) &&
      (moving ? plan.page.transition.type === "morph" : !active.size)
    ) {
      if (!sample || sample.canvas.width !== canvas.width || sample.canvas.height !== canvas.height) {
        const buffer = document.createElement("canvas");
        buffer.width = canvas.width;
        buffer.height = canvas.height;
        sample = buffer.getContext("2d");
      }
      render(ctx, elapsed - offset);
      render(sample, elapsed + offset);
      ctx.globalAlpha = 0.5;
      ctx.drawImage(sample.canvas, 0, 0);
      ctx.globalAlpha = 1;
      // Sample the displayed time last so the hit boxes use the central pose.
      render(sample, elapsed);
      ctx.globalAlpha = 1 / 3;
      ctx.drawImage(sample.canvas, 0, 0);
      ctx.globalAlpha = 1;
    } else render(ctx, elapsed);
    drawWriting();
    options.onTime?.(Math.min(elapsed, duration), duration);
  }
  function tick(now) {
    job = null;
    const dt = last === null ? 0 : Math.max(0, (now - last) / 1000) * speed;
    last = now;
    const wasPlaying = elapsed < duration;
    if (plan.triggerTimes.ambient != null)
      plan.triggerTimes.ambient += Math.max(0, dt - Math.max(0, change - elapsed));
    elapsed = plan.triggerTimes.live ? elapsed + dt : Math.min(duration, elapsed + dt);
    let changed = wasPlaying && elapsed >= duration;
    for (const [id, dir] of active) {
      const limit = limitOf(id),
        t = plan.triggerTimes.get(id) + dir * dt;
      if (dir < 0 && t <= 0) {
        clearChannel(id);
        changed = true;
      } else if (dir > 0 && t >= limit) {
        plan.triggerTimes.set(id, limit);
        active.delete(id);
        changed = true;
      } else plan.triggerTimes.set(id, t);
    }
    draw(dt);
    if (!manual && running()) job = requestAnimationFrame(tick);
    if (changed || !running()) notify();
  }
  function update() {
    cancel();
    draw();
    if (!manual && !paused && running()) job = requestAnimationFrame(tick);
    notify();
  }
  function finish() {
    if (plan.triggerTimes.ambient != null) plan.triggerTimes.ambient += duration - Math.max(change, elapsed);
    plan.triggerTimes.live = false;
    elapsed = duration;
    paused = false;
    for (const [id, dir] of active) {
      if (dir < 0) clearChannel(id);
      else plan.triggerTimes.set(id, limitOf(id));
    }
    active.clear();
    update();
  }
  function begin(g, old = null, end = false, time = null, advance = false) {
    group = g;
    change = 0;
    drawTransition = null;
    const fx = plan.page.transition;
    if (old && fx && fx.type !== "cut" && !reduced) {
      change = fx.duration;
      const { width: w, height: h } = canvas;
      const a = snapshot(old, w, h, true),
        b = snapshot(plan, w, h);
      const morph = fx.type === "morph" ? makeMorph(old, plan, w, h) : null;
      const sweep = options.liveMotion && liveSweep(a, b, fx);
      drawTransition = (dest, p, shutter) => {
        if (sweep && shutter) {
          const span = vector(fx.direction)[0] ? w : h;
          const width = (6 * p * (1 - p) * span * shutter) / change;
          if (width > 1) return sweep(dest, smooth(p), width);
        }
        transition(dest, a, b, fx, p, morph);
      };
    }
    duration = change + plan.groups[g];
    plan.triggerTimes.live =
      !end && !reduced && time === null && plan.events.some((e) => e.group === g && e.loop);
    elapsed = end || reduced ? duration : Math.min(duration, Math.max(0, time ?? 0));
    if (plan.ambient && !reduced && plan.events.some((e) => e.ambient && e.group <= g)) {
      const start =
        advance && plan.triggerTimes.ambient != null
          ? plan.triggerTimes.ambient
          : plan.groups.slice(0, g).reduce((a, b) => a + b, 0);
      plan.triggerTimes.ambient = start + Math.max(0, elapsed - change);
      for (const e of plan.events) if (e.ambient && e.group === g) e.offset = start + e.at;
    } else delete plan.triggerTimes.ambient;
    paused = time !== null && (elapsed < duration || plan.triggerTimes.ambient != null);
    update();
  }
  function load(i) {
    stopMedia();
    active.clear();
    index = i;
    plan = timeline(pages[i], pages[i - 1]);
    if (canvas.width !== plan.page.w) canvas.width = plan.page.w;
    if (canvas.height !== plan.page.h) canvas.height = plan.page.h;
  }
  function show(i, animate = false, end = false) {
    if (!Number.isInteger(i) || !pages[i]) return false;
    const old = plan;
    if (!animate) {
      history.length = 0;
      branches.length = 0;
    }
    load(i);
    begin(end ? plan.groups.length - 1 : 0, animate && !end ? old : null, end);
    return true;
  }
  function next() {
    if (plan.triggerTimes.live) {
      finish();
      if (group + 1 === plan.groups.length && !pages[index + 1]) return true;
    }
    if (busy()) {
      finish();
      return true;
    }
    if (group + 1 < plan.groups.length) {
      savePosition(history);
      begin(group + 1, null, false, null, true);
      return true;
    }
    if (pages[index + 1]) savePosition(history);
    return show(index + 1, true);
  }
  function back() {
    if (branches.length && history.length <= branches.at(-1).depth) return returnFromJump();
    if (history.length) return revisit(history);
    if (group > 0) {
      active.clear();
      begin(group - 1, null, true);
      return true;
    }
    if (!index) return false;
    return show(index - 1, false, true);
  }
  function seek(i, g = 0, time = Infinity) {
    if (!Number.isInteger(i) || !pages[i]) return;
    history.length = branches.length = 0;
    load(i);
    begin(Math.max(0, Math.min(plan.groups.length - 1, Math.trunc(g) || 0)), null, false, time);
  }
  function replay() {
    active.clear();
    plan.triggerTimes.clear();
    plan.triggerTimes.stages.clear();
    plan.triggerTimes.drag.clear();
    begin(group, index > 0 && group === 0 ? timeline(pages[index - 1], pages[index - 2]) : null);
  }
  function jump(i) {
    if (!Number.isInteger(i) || !pages[i]) return false;
    savePosition(branches);
    branches.at(-1).depth = history.length;
    load(i);
    begin(0);
    return true;
  }
  function returnFromJump() {
    if (!branches.length) return false;
    history.length = Math.min(history.length, branches.at(-1).depth);
    return revisit(branches);
  }
  function rotateModel(id, x, y) {
    if (!plan.buttons.get(id)?.vertices || ![x, y].every(Number.isFinite)) return false;
    plan.rotation.set(id, [x, y, 0]);
    draw();
    notify();
    return true;
  }
  function ink(action, x, y, pressure = 1, color = "#d0402b", width = 3, t = 0) {
    if (action === "undo") plan.strokes.pop();
    else if (action === "clear") plan.strokes = [];
    else {
      if (![x, y, pressure, width, t].every(Number.isFinite) || !/^#[0-9a-f]{6}$/i.test(color)) return false;
      if (action === "start")
        plan.strokes.push({ color, width: Math.min(50, Math.max(0.1, width)), points: [] });
      const stroke = plan.strokes.at(-1);
      if (!stroke) return false;
      stroke.points.push([x, y, Math.max(0.1, clamp(pressure)), t]);
    }
    draw();
    return true;
  }
  function drawWriting() {
    if (!plan.strokes.length) return;
    ctx.save();
    ctx.lineJoin = ctx.lineCap = "round";
    const w = canvas.width;
    for (const stroke of plan.strokes) {
      ctx.strokeStyle = stroke.color;
      for (let i = 0; i < stroke.points.length; i++) {
        const [x, y, p] = stroke.points[i],
          [u, v] = stroke.points[Math.max(0, i - 1)];
        ctx.lineWidth = (stroke.width * p * w) / 960;
        ctx.beginPath();
        ctx.moveTo(u * w, v * w);
        ctx.lineTo(x * w, y * w);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  function drag(id, x, y) {
    if (!plan.buttons.get(id)?.draggable || ![x, y].every(Number.isFinite)) return false;
    // Store offsets as fractions of slide width for different displays.
    plan.triggerTimes.drag.set(id, [x, y]);
    draw();
    notify();
    return true;
  }
  function trigger(id) {
    if (elapsed < change) return false;
    const dest = plan.buttons.get(id)?.jump;
    if (dest != null) return dest === "return" ? returnFromJump() : jump(dest);
    const ch = plan.triggers.get(id);
    if (!ch) return false;
    if (ch.exclusive)
      for (const [key, other] of plan.triggers)
        if (key !== id && other.exclusive === ch.exclusive) clearChannel(key);
    const prev = stageOf(id);
    if (prev === ch.steps.length && prev > 1) {
      clearChannel(id);
      update();
      return true;
    }
    const reverse = prev === 1 && ch.steps.length === 1 && ch.toggle && active.get(id) !== -1;
    const stage = Math.min(prev + 1, ch.steps.length);
    plan.triggerTimes.stages.set(id, stage);
    const limit = limitOf(id);
    if (reduced || !limit) {
      active.delete(id);
      if (reverse) clearChannel(id);
      else plan.triggerTimes.set(id, limit);
    } else {
      if (!ch.toggle || !prev || stage > prev) plan.triggerTimes.set(id, 0);
      active.set(id, reverse ? -1 : 1);
    }
    paused = false;
    update();
    return true;
  }
  function hitTest(x, y) {
    if (elapsed < change) return null;
    // Coordinates are in canvas backing pixels, including on Retina displays.
    for (const [id, box] of [...plan.hits].reverse()) {
      const p = box.inverse.transformPoint({ x, y });
      if (Math.abs(p.x) <= box.w / 2 + 4 && Math.abs(p.y) <= box.h / 2 + 4) return id;
    }
    return null;
  }
  function scrub(seconds) {
    if (!Number.isFinite(seconds)) return;
    plan.triggerTimes.live = false;
    const at = Math.max(0, Math.min(duration, seconds));
    if (plan.triggerTimes.ambient != null)
      plan.triggerTimes.ambient += Math.max(0, at - change) - Math.max(0, elapsed - change);
    elapsed = at;
    paused = running();
    update();
  }
  function pause() {
    if (running()) {
      paused = true;
      stopMedia();
      cancel();
      notify();
    }
  }
  function resume() {
    if (paused) {
      paused = false;
      update();
    }
  }
  // A second presentation window may join mid-build. Transfer only clocks
  // and trigger IDs, never canvas pixels or PDF data.
  function capture() {
    return {
      rotation: [...plan.rotation],
      strokes: structuredClone(plan.strokes),
      stages: [...plan.triggerTimes.stages],
      drag: [...plan.triggerTimes.drag],
      group,
      elapsed,
      change,
      live: !!plan.triggerTimes.live,
      ambient: plan.triggerTimes.ambient,
      offsets: plan.events.filter((e) => e.ambient).map((e) => e.offset),
      triggers: [...plan.triggerTimes].map(([id, time]) => [id, time, active.get(id) ?? 0]),
    };
  }
  function restore(snapshot, lag = 0) {
    const g = snapshot?.group;
    if (!Number.isInteger(g) || g < 0 || g >= plan.groups.length || !Number.isFinite(snapshot.elapsed))
      return;
    active.clear();
    plan.triggerTimes.clear();
    plan.rotation = new Map(snapshot.rotation || []);
    plan.strokes = structuredClone(snapshot.strokes || []);
    plan.triggerTimes.drag = new Map(snapshot.drag || []);
    plan.triggerTimes.stages = new Map(snapshot.stages || []);
    // Keep the receiver's own transition if both screens are entering the same slide.
    if (group !== g || !snapshot.change) {
      group = g;
      change = 0;
      drawTransition = null;
    }
    duration = change + plan.groups[group];
    plan.triggerTimes.live = !reduced && !!snapshot.live;
    if (!reduced && Number.isFinite(snapshot.ambient)) {
      plan.triggerTimes.ambient = snapshot.ambient + lag;
      plan.events
        .filter((e) => e.ambient)
        .forEach((e, i) => {
          if (Number.isFinite(snapshot.offsets?.[i])) e.offset = snapshot.offsets[i];
        });
    } else delete plan.triggerTimes.ambient;
    const t = Math.max(0, snapshot.elapsed - (snapshot.change || 0) + change + lag);
    elapsed = reduced ? duration : plan.triggerTimes.live ? t : Math.min(duration, t);
    for (const [id, time, dir] of snapshot.triggers) {
      const channel = plan.triggers.get(id);
      if (!channel) continue;
      const limit = limitOf(id);
      const at = reduced ? (dir < 0 ? 0 : limit) : Math.max(0, Math.min(limit, time + dir * lag));
      if (dir < 0 && at === 0) continue;
      plan.triggerTimes.set(id, at);
      if ((dir < 0 && at > 0) || (dir > 0 && at < limit)) active.set(id, dir);
    }
    paused = false;
    update();
  }
  show(options.initialIndex ?? 0, false, options.initialEnd ?? false);
  return {
    capture,
    restore,
    next,
    back,
    show,
    replay,
    state,
    seek,
    scrub,
    pause,
    resume,
    trigger,
    jump,
    returnFromJump,
    drag,
    ink,
    rotateModel,
    rotation: (id) => (plan.buttons.get(id)?.vertices ? plan.rotation.get(id) || [0, 0, 0] : null),
    destination: (id) => plan.buttons.get(id)?.jump,
    dragOffset: (id) => (plan.buttons.get(id)?.draggable ? plan.triggerTimes.drag.get(id) || [0, 0] : null),
    hitTest,
    finish,
    destroy() {
      cancel();
      stopMedia();
    },
    setManual,
    advance,
    renderMedia,
    mediaTimes,
    inspect: () => ({
      events: plan.events.map((e) => ({ ...e })),
      groups: [...plan.groups],
      warnings: [...plan.warnings],
    }),
    setSpeed(value) {
      if (Number.isFinite(value)) {
        speed = Math.max(0.1, Math.min(8, value));
        notify();
      }
    },
    reduce(value) {
      reduced = value;
      if (value) {
        delete plan.triggerTimes.ambient;
        finish();
      }
    },
  };
}

// A performance stores player commands with wall-clock times. The same clock
// can run in real time for rehearsal or in fixed increments for video export.
const recordedOps = new Set([
  "show",
  "seek",
  "next",
  "back",
  "replay",
  "trigger",
  "jump",
  "returnFromJump",
  "drag",
  "scrub",
  "pause",
  "resume",
  "finish",
  "reduce",
  "setSpeed",
  "ink",
  "rotateModel",
]);
export function performanceRecorder(player, now = () => performance.now() / 1000) {
  let log, start;
  const api = { ...player };
  for (const op of recordedOps)
    if (player[op])
      api[op] = (...args) => {
        const t = log ? now() - start : 0;
        const result = player[op](...args);
        if (log && result !== false) {
          const { index, group, activated } = player.state();
          log.events.push({ t, op, args, index, group, activated });
        }
        return result;
      };
  api.startRecording = () => {
    start = now();
    const { index, speed, paused } = player.state();
    log = { format: "kkb-show-1", initial: { index, speed, paused, snapshot: player.capture() }, events: [] };
  };
  api.stopRecording = () => {
    if (!log) return;
    log.duration = now() - start;
    const result = log;
    log = null;
    return result;
  };
  return api;
}
export function replayPerformance(player, log) {
  if (
    log?.format !== "kkb-show-1" ||
    !Array.isArray(log.events) ||
    log.events.length > 500000 ||
    !Number.isFinite(log.duration) ||
    log.duration < 0 ||
    log.duration > 86400
  )
    throw Error("発表記録を読み込めません");
  let last = 0,
    index = 0;
  for (const e of log.events) {
    if (
      !recordedOps.has(e.op) ||
      typeof player[e.op] !== "function" ||
      !Array.isArray(e.args) ||
      e.args.length > 8 ||
      !Number.isFinite(e.t) ||
      e.t < last ||
      e.t > log.duration
    )
      throw Error("発表記録の操作が不正です");
    last = e.t;
  }
  const { initial } = log;
  player.setManual(true);
  player.setSpeed(initial.speed);
  if (!player.show(initial.index)) throw Error("収録開始ページが見つかりません");
  player.restore(initial.snapshot);
  if (initial.paused) player.pause();
  last = 0;
  return {
    sample(time) {
      const t = Math.min(time, log.duration);
      if (t < last) throw Error("発表の再生時刻が逆順です");
      while (index < log.events.length && log.events[index].t <= t) {
        const e = log.events[index++];
        player.advance(e.t - last);
        last = e.t;
        player[e.op](...e.args);
      }
      player.advance(t - last);
      last = t;
      return t < log.duration;
    },
    stop() {
      player.pause();
      player.setManual(false);
    },
  };
}

// Shared by the offline player and the TeX64 slide editor. Editing changes
// a page's timing overrides, never the PDF pixels or the author's macros.
const editorStart = (n) => "% kkbeamer begin page " + n;
const editorEnd = (n) => "% kkbeamer end page " + n;
export function editBlock(n, edits) {
  if (!Number.isInteger(n) || n < 1) throw Error("Invalid page");
  const lines = [editorStart(n)];
  for (const [key, values] of Object.entries(edits)) {
    if (!/^[lcf]\d+\.(enter|action|exit|focus)$/.test(key)) throw Error("Invalid event");
    const fields = [];
    for (let [k, v] of Object.entries(values)) {
      if (v == null) continue;
      if (k === "route") v = v.map((pair) => pair.join("/")).join(",");
      if (!/^[a-z]+$/i.test(k) || !/^[a-z0-9@:.,/-]+$/i.test(v.toString().replaceAll("_", "a")))
        throw Error("Invalid setting " + k);
      fields.push(k + "=" + (k === "route" || Array.isArray(v) ? "{" + v + "}" : v));
    }
    if (fields.length) lines.push("\\kkbEdit{" + n + "}{" + key + "}{" + fields.join(",") + "}");
  }
  lines.push(editorEnd(n));
  return lines.length === 2 ? "" : lines.join("\n") + "\n";
}

// Return a minimal replacement so TeX64 can verify the source revision and
// apply it as one undoable edit. Use full lines and keep CRLF where present.
export function motionSourceEdit(text, n, edits) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n",
    lines = text.split(/\r?\n/);
  let lo = lines.indexOf(editorStart(n)),
    hi = lines.indexOf(editorEnd(n));
  if (lo === -1 && hi === -1) {
    lo = hi = lines.findIndex((s) => /^\s*\\begin\s*\{document\}/.test(s));
    if (lo < 0) throw Error("原稿に \\begin{document} が見つかりません。");
  } else if (
    lo < 0 ||
    hi <= lo ||
    lines.lastIndexOf(editorStart(n)) !== lo ||
    lines.lastIndexOf(editorEnd(n)) !== hi ||
    lines.slice(lo + 1, hi).some((s) => !s.startsWith("\\kkbEdit{" + n + "}{"))
  ) {
    throw Error("編集範囲に別の記述があります。TeX をコピーして確認してください。");
  } else hi++;
  const start = { line: lo + 1, column: 1 },
    end = { line: hi + 1, column: 1 };
  const prefix = lines
    .slice(0, lo)
    .map((s) => s + nl)
    .join("");
  const baseValue = lines
    .slice(lo, hi)
    .map((s) => s + nl)
    .join("");
  const replacement = editBlock(n, edits).replaceAll("\n", nl);
  return { start, end, baseValue, replacement, text: prefix + replacement + lines.slice(hi).join(nl) };
}

export function motionSourceLine(text, event, range) {
  if (!text || !event) return null;
  const lines = text.split(/\r?\n/);
  let low = range?.fromLine,
    high = range?.toLine || event.sourceLine;
  if (!high || high > lines.length) return null;
  if (!low) {
    low = high;
    while (low > 1 && !/\\begin\s*\{frame\}/.test(lines[low - 1])) low--;
  }
  const cue = event.key.startsWith("c");
  const named = event.id.replace(/\.\d+$/, "");
  const candidates = [],
    matches = [];
  for (let i = low; i <= high; i++) {
    const line = lines[i - 1].split(/(?<!\\)%/)[0];
    if (
      !(
        cue
          ? /\\kkb(play|camera|var)\b/
          : /\\kkb(animate|animatetext|object|morph|count|math|chart|serieschart|obj|model|group|textmorph|paragraph)\b|kkb (fx|draw|bar|scan)|\\begin\{(kkbanimation|kkbsteps|kkbtableanim|codeblock|terminal)\}/
      ).test(line)
    )
      continue;
    candidates.push(i);
    if (
      line.includes("{" + event.id + "}") ||
      line.includes("id=" + event.id) ||
      line.includes("id=" + named) ||
      line.includes("id={" + named + "}")
    )
      matches.push(i);
  }
  const index = parseInt(event.key.slice(1), 10) - 1;
  return matches.length === 1 ? matches[0] : candidates[index] || matches[0] || low;
}

const editorTemplate = `
<style>
:host{color-scheme:light}
*{box-sizing:border-box}
dialog{border:0;padding:0;max-width:none;max-height:none;width:min(1240px,97vw);height:min(900px,96dvh);border-radius:14px;color:#153834;background:#f4f7f6;font:14px system-ui,sans-serif;box-shadow:0 15px 55px #06272130}
dialog::backdrop{background:#071c1bb0}
main{height:100%;display:grid;grid-template-rows:auto minmax(0,1.6fr) minmax(145px,1fr) auto;gap:10px;padding:16px}
header,footer,.line,.tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header,footer{justify-content:space-between}
strong{font-size:18px;letter-spacing:-.5px}
section{display:grid;grid-template-columns:minmax(0,1fr) 302px;min-height:0;gap:14px}
#stage{min-height:0;display:flex;align-items:center;justify-content:center;background:#e1ebe8;border-radius:9px;overflow:hidden}
canvas{display:block;max-width:100%;max-height:100%;height:auto;width:auto;cursor:crosshair;touch-action:none;background:white}
aside,#rows{overflow:auto;background:white;border:1px solid #d1ded9;border-radius:9px;padding:12px}
aside{display:flex;flex-direction:column;gap:11px}
button,input,select,textarea,.load{border:1px solid #bdcfca;border-radius:6px;font:inherit;color:inherit;background:white;padding:6px 9px;min-width:0}
button,.load{cursor:pointer;white-space:nowrap}
button:hover,button.active,.load:hover{border-color:#007a65;background:#ebf7f4}
button:disabled{opacity:.42;cursor:default}
.primary{background:#006b59;color:white;border-color:#006b59}
.primary:hover{background:#005648}
label{display:flex;align-items:center;gap:5px}
#props{display:grid;grid-template-columns:1fr 1fr;gap:9px}
#props label{display:grid;font-size:12px;color:#3f605a}
#props input,#props select{width:100%;font-size:14px;color:#123c35}
#after-label{grid-column:1/-1}
#title{font-weight:650;overflow-wrap:anywhere}
#summary,#message,.hint{font-size:12px;line-height:1.5;color:#516b64}
#message{color:#99401d;max-width:50ch}
#rows{padding:0 10px 10px}
#rows .legend,.row{display:grid;grid-template-columns:minmax(160px,24%) 1fr 85px;gap:10px;align-items:center}
.legend{position:sticky;top:0;background:white;z-index:2;padding:9px 6px;border-bottom:1px solid #cddbd6;font-size:12px;color:#48685d}
.row{padding:6px;border-bottom:1px solid #e6eeeb;border-radius:4px;cursor:pointer}
.row.selected{background:#dcf1ea}
.row.drop{border-top:3px solid #006b59}
.row button{display:block;text-overflow:ellipsis;overflow:hidden;width:100%;padding:4px 0;background:transparent;border:0;text-align:left;cursor:grab}
.row small{font-variant-numeric:tabular-nums;text-align:right}
.track{background:repeating-linear-gradient(to right,#d6e1dd 0 1px,transparent 1px 10%);height:26px;position:relative}
.bar{position:absolute;top:2px;height:22px;min-width:14px;background:#579b8d;border-radius:5px;cursor:move;touch-action:none}
.selected .bar{background:#007661}
.bar i{position:absolute;right:0;top:0;bottom:0;border-left:2px solid #ffffff90;width:10px;cursor:ew-resize}
#source-box{position:absolute;inset:64px 18px 60px;background:#f5f8f7;border:1px solid #c6d9d0;padding:14px;z-index:5;border-radius:8px;overflow:auto}
textarea{width:100%;height:38%;margin:10px 0;font:13px/1.5 monospace;white-space:pre;tab-size:2}
[hidden]{display:none!important}
@media(max-width:750px){main{padding:8px;grid-template-rows:auto minmax(240px,1fr) minmax(140px,.65fr) auto;overflow:auto}
section{grid-template-columns:1fr;grid-template-rows:minmax(125px,1fr) minmax(110px,1fr);gap:6px}
#rows .legend,.row{grid-template-columns:125px 1fr 50px;gap:4px;font-size:12px}
button,input,select,.load{font-size:12px;padding:5px 6px}
#props{grid-template-columns:repeat(3,1fr)}#after-label{grid-column:span 2}
aside{padding:6px;gap:6px}strong{font-size:15px}}
</style>
<dialog><main>
<header><strong id="heading"></strong><div class="tools">
<button id="undo">元に戻す</button><button id="redo">やり直す</button>
<button id="play">段階を再生</button><button id="solo">選択だけ再生</button>
<button id="close">閉じる</button></div></header>
<section>
<div id="stage"><canvas aria-label="図形を選択、経路を編集"></canvas></div>
<aside>
<div id="title"></div>
<div id="summary"></div>
<div id="props">
<label>開始段階<input id="group" type="number" min="0" step="1"></label>
<label>開始・遅延（秒）<input id="at" type="number" min="0" max="3600" step=".05"></label>
<label>長さ（秒）<input id="duration" type="number" min="0" max="3600" step=".05"></label>
<label>速度曲線<select id="ease"><option>smooth</option><option>linear</option><option>in</option><option>out</option><option>spring</option></select></label>
<label id="after-label">次の効果の終了を待つ<select id="after"></select></label>
</div>
<div class="tools"><button id="earlier">↑ 前へ</button><button id="later">↓ 後へ</button>
<button id="reset">指定を戻す</button></div>
<div class="tools"><button id="copy">効果をコピー</button><button id="paste" disabled>貼り付け</button></div>
<div class="tools"><button id="route">経路を編集</button><button id="source">原稿を見る</button></div>
<div id="path-controls" hidden>
<div class="line"><label><input type="checkbox" id="smooth">曲線</label><label><input type="checkbox" id="orient">向き</label><label><input type="checkbox" id="trace">軌跡</label></div>
<button id="remove">末尾の点を削除</button>
<div class="hint">図の上でクリックして点を追加。丸をドラッグして曲線を調整します。</div>
</div>
<div class="hint">行をドラッグして順序を変更。バーを動かすと開始時刻、右端で長さを調整。Shift ＋ クリックで複数選択。</div>
</aside></section>
<div id="rows"></div>
<footer><span id="message" role="status"></span><div class="tools">
<button id="tex">TeX と差分</button><button class="primary" id="apply">再生に反映</button></div></footer>
<div id="source-box" hidden>
<div class="line"><strong>TeX 原稿</strong><label class="load">原稿を開く<input type="file" accept=".tex" id="file" hidden></label>
<button id="goto">該当行へ</button><button id="download">変更済み原稿を保存</button><button id="snippet">指定をコピー</button>
<button id="dismiss">編集に戻る</button></div>
<textarea id="text" readonly placeholder="元の .tex ファイルを開くと、対応する行を表示できます。"></textarea>
<div class="hint">このページの設定をプリアンブルに挿入、または以前の編集範囲を置換します。</div>
<textarea id="block" readonly></textarea>
<div id="source-status" role="status"></div>
</div>
</main></dialog>`;

export function openMotionEditor({
  animation,
  page,
  previous,
  number,
  source = "",
  range,
  apply,
  goto,
  close,
}) {
  const host = document.createElement("div");
  host.id = "kkb-editor";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = editorTemplate;
  document.body.append(host);
  const $ = (id) => root.getElementById(id),
    dialog = root.querySelector("dialog");
  const canvas = root.querySelector("canvas"),
    ctx = canvas.getContext("2d");
  canvas.width = page.w;
  canvas.height = page.h;
  const undo = [],
    redo = [],
    chosen = new Set();
  const round = (n) => Math.round(n * 1000) / 1000;
  const limit = (n, max = 3600) => round(Math.max(0, Math.min(n, max)));
  let edits = structuredClone(page.edits || {}),
    plan,
    current,
    clipboard,
    job,
    route = null,
    origin,
    drag;
  const trackOf = (e) =>
    [
      ...(plan.items[e?.layer]?.tracks || []),
      ...[...plan.cameras, ...plan.variables].flatMap((c) => c.tracks),
    ].find((track) => track[e?.kind] === e);
  const stageOf = (e) =>
    e.trigger ? "▶ " + e.trigger + " · " + e.stage : e.group ? "クリック " + e.group : "ページ表示";
  const selected = () => plan.events.filter((e) => chosen.has(e.key));
  const label = (e) => e.id + " ・ " + e.effect;
  const stop = () => {
    cancelAnimationFrame(job);
    job = null;
  };
  const position = (ev) => {
    const box = canvas.getBoundingClientRect();
    return [
      ((ev.clientX - box.left) * canvas.width) / box.width,
      ((ev.clientY - box.top) * canvas.height) / box.height,
    ];
  };
  function startEdit() {
    undo.push(structuredClone(edits));
    if (undo.length > 80) undo.shift();
    redo.length = 0;
  }
  function set(e, changes) {
    const value = (edits[e.key] ??= {});
    if (/^[\w.@:-]+$/.test(e.id)) value.target = e.id;
    for (const [key, v] of Object.entries(changes)) {
      if (v == null) delete value[key];
      else value[key] = v;
    }
  }
  function change(changes) {
    startEdit();
    for (const e of selected()) set(e, typeof changes === "function" ? changes(e) : changes);
    refresh();
  }
  function select(e, add = false) {
    if (!e) return;
    if (!add) chosen.clear();
    if (add && chosen.has(e.key) && chosen.size > 1) chosen.delete(e.key);
    else chosen.add(e.key);
    route = null;
    refresh();
    root.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }
  function reorder(a, b) {
    if (!a || !b || a === b || a.trigger !== b.trigger) return;
    const rows = plan.events.filter((e) => e.trigger === a.trigger);
    const from = rows.indexOf(a),
      to = rows.indexOf(b);
    const slots = rows.map((e) => ({ group: e.group, stage: e.stage, at: e.at }));
    rows.splice(from, 1);
    rows.splice(to, 0, a);
    startEdit();
    rows.forEach((e, i) => set(e, { ...slots[i], rank: i + 1, after: null }));
    select(a);
  }
  function boxFor(e) {
    const layer = page.layers[e.layer];
    return layer && { x: layer.x, y: layer.y, w: layer.w, h: layer.h };
  }
  function draw() {
    stop();
    const unit = page.w / (trackOf(current)?.f.units || 960);
    ctx.save();
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, page.w, page.h);
    for (const l of page.layers) if (!l.virtual) ctx.drawImage(l.image, l.x, l.y);
    const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
    ctx.lineWidth = 2 * ratio;
    for (const e of selected()) {
      const b = boxFor(e);
      if (!b) continue;
      ctx.strokeStyle = "#008675";
      ctx.strokeRect(b.x - 3 * ratio, b.y - 3 * ratio, b.w + 6 * ratio, b.h + 6 * ratio);
    }
    if (route && current) {
      const b = boxFor(current);
      origin = [b.x + b.w / 2, b.y + b.h / 2];
      // Use the actual pose at the start of a later move.
      if (animation.eventOrigin) origin = animation.eventOrigin(plan, current) || origin;
      ctx.translate(...origin);
      ctx.scale(unit, unit);
      ctx.lineWidth = (2 * ratio) / unit;
      ctx.strokeStyle = "#008675";
      ctx.beginPath();
      ctx.moveTo(0, 0);
      // The playback engine caches samples by array identity. A drag edits
      // waypoints in place, so use a fresh key for each new polyline.
      const path = { path: "custom", route: route.slice(), smooth: $("smooth").checked };
      for (let i = 1; i <= 140; i++) ctx.lineTo(...animation.offset(path, i / 140));
      ctx.stroke();
      ctx.globalAlpha = 0.42;
      ctx.drawImage(
        page.layers[current.layer].image,
        route.at(-1)[0] - b.w / 2 / unit,
        route.at(-1)[1] - b.h / 2 / unit,
        b.w / unit,
        b.h / unit,
      );
      ctx.globalAlpha = 1;
      for (const [x, y] of route) {
        ctx.fillStyle = "#fff";
        ctx.beginPath();
        ctx.arc(x, y, (5 * ratio) / unit, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  function play(solo) {
    if (!current) return;
    stop();
    const p = animation.timeline({ ...page, edits }, previous);
    const target = p.events.find((e) => e.key === current.key);
    const group = target.group ?? 0;
    const duration = solo
      ? target.duration
      : target.trigger
        ? p.triggers.get(target.trigger).steps[target.stage - 1]
        : p.groups[group];
    const start = performance.now();
    if (solo) {
      for (const e of p.events) {
        if (e === target) continue;
        // Freeze each other track at the instant just before the selection.
        if (e.trigger !== target.trigger || e.stage !== target.stage || e.group !== target.group) continue;
        const t = target.at - 0.00001;
        e.freeze = t < e.at ? -1 : e.duration ? Math.min(1, (t - e.at) / e.duration) : 1;
      }
    }
    function tick(now) {
      const elapsed = Math.min(duration, (now - start) / 1000),
        time = elapsed + (solo ? target.at : 0);
      if (target.trigger) {
        p.triggerTimes.stages.set(target.trigger, target.stage);
        p.triggerTimes.set(target.trigger, time);
      }
      animation.paint(ctx, p, group, time);
      if (elapsed < duration) job = requestAnimationFrame(tick);
    }
    job = requestAnimationFrame(tick);
  }
  function make(tag, cls, text) {
    const n = document.createElement(tag);
    n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function rows() {
    const list = $("rows"),
      top = list.scrollTop;
    const legend = make("div", "legend");
    const length = Math.max(1, ...plan.events.map((e) => e.at + e.duration)) * 1.2;
    legend.append(
      make("span", "", "対象と効果"),
      make("span", "", "各段階の開始から " + round(length) + " 秒まで"),
      make("span", "", "長さ"),
    );
    list.replaceChildren(legend);
    for (const e of plan.events) {
      const row = make("div", "row" + (chosen.has(e.key) ? " selected" : ""));
      row.dataset.key = e.key;
      const button = make("button", "", stageOf(e) + "　" + label(e));
      button.draggable = true;
      button.title = button.textContent;
      button.onclick = (v) => select(e, v.shiftKey || v.metaKey || v.ctrlKey);
      button.ondragstart = (v) => v.dataTransfer.setData("text/plain", e.key);
      row.ondragover = (v) => {
        v.preventDefault();
        row.classList.add("drop");
      };
      row.ondragleave = () => row.classList.remove("drop");
      row.ondrop = (v) => {
        v.preventDefault();
        row.classList.remove("drop");
        reorder(
          plan.events.find((x) => x.key === v.dataTransfer.getData("text/plain")),
          e,
        );
      };
      const track = make("div", "track"),
        bar = make("div", "bar");
      const duration = make("small", "", round(e.duration) + " s");
      const handle = make("i", "");
      bar.title = round(e.at) + " → " + round(e.at + e.duration) + " 秒";
      const position = (at, d) => {
        bar.style.left = (100 * at) / length + "%";
        bar.style.width = (100 * d) / length + "%";
        duration.textContent = round(d) + " s";
      };
      position(e.at, e.duration);
      bar.onpointerdown = (ev) => {
        ev.preventDefault();
        stop();
        const resize = ev.target === handle,
          x = ev.clientX,
          scale = length / track.clientWidth;
        bar.setPointerCapture(ev.pointerId);
        let delta = 0;
        bar.onpointermove = (v) => {
          delta = round((v.clientX - x) * scale);
          position(resize ? e.at : limit(e.at + delta), resize ? limit(e.duration + delta) : e.duration);
        };
        bar.onpointercancel = () => refresh();
        bar.onpointerup = () => {
          if (!chosen.has(e.key)) {
            chosen.clear();
            chosen.add(e.key);
          }
          if (!delta) {
            refresh();
            return;
          }
          change((v) =>
            resize ? { duration: limit(v.duration + delta) } : { at: limit(v.at + delta), after: null },
          );
        };
      };
      bar.append(handle);
      track.append(bar);
      row.append(button, track, duration);
      list.append(row);
    }
    list.scrollTop = top;
  }
  function refresh() {
    plan = animation.timeline({ ...page, edits }, previous);
    if (!chosen.size && plan.events.length) chosen.add(plan.events[0].key);
    current = selected()[0];
    $("undo").disabled = !undo.length;
    $("redo").disabled = !redo.length;
    $("message").textContent = plan.warnings.join(" ／ ");
    $("heading").textContent = number + " ページ　アニメーション編集";
    $("title").textContent = !current
      ? "このページには動作がありません"
      : chosen.size > 1
        ? chosen.size + " 件を選択中"
        : label(current);
    for (const control of root.querySelectorAll("aside input,aside select,aside button,#play,#solo"))
      control.disabled = !current;
    if (current) {
      const e = current,
        f = trackOf(e)?.f,
        edit = edits[e.key] || {};
      $("summary").textContent =
        stageOf(e) + "　" + e.reason + "　" + round(e.at) + " → " + round(e.at + e.duration) + " 秒";
      $("group").disabled = !!e.trigger;
      $("group").value = e.group ?? 0;
      $("group").max = plan.groups.length;
      $("at").value = round(edit.after ? edit.at || 0 : e.at);
      $("duration").value = round(e.duration);
      $("ease").querySelector("[data-curve]")?.remove();
      if (Array.isArray(f?.ease)) {
        const option = new Option("ベジェ曲線", "curve");
        option.dataset.curve = "";
        option.disabled = true;
        $("ease").add(option);
        $("ease").value = "curve";
      } else $("ease").value = f?.ease || "smooth";
      $("after").replaceChildren(new Option("段階の先頭を基準にする", ""));
      for (const x of plan.events)
        if (x.trigger === e.trigger && x.stage === e.stage && !chosen.has(x.key))
          $("after").add(new Option(stageOf(x) + "　" + label(x), x.key));
      $("after").value = edit.after || "";
      $("paste").disabled = !clipboard || selected().some((x) => x.kind !== clipboard.kind);
      $("route").disabled =
        chosen.size !== 1 ||
        !f ||
        e.kind !== "action" ||
        !!(f.camera || f.variable || f.vertices || f.count || f.home);
      $("route").classList.toggle("active", !!route);
      $("path-controls").hidden = !route;
      $("remove").disabled = !route || route.length < 2;
    }
    rows();
    draw();
  }
  $("undo").onclick = () => {
    if (undo.length) {
      redo.push(edits);
      edits = undo.pop();
      route = null;
      refresh();
    }
  };
  $("redo").onclick = () => {
    if (redo.length) {
      undo.push(edits);
      edits = redo.pop();
      route = null;
      refresh();
    }
  };
  $("reset").onclick = () => {
    startEdit();
    for (const key of chosen) delete edits[key];
    route = null;
    refresh();
  };
  $("play").onclick = () => play(false);
  $("solo").onclick = () => play(true);
  for (const key of ["at", "duration", "group", "ease", "after"])
    $(key).onchange = () => {
      const v = $(key).value;
      if (key === "after") change({ after: v || null, at: 0 });
      else if (key === "group") change({ group: Math.floor(limit(+v, plan.groups.length)), after: null });
      else change({ [key]: key === "ease" ? v : limit(+v) });
    };
  for (const [id, d] of [
    ["earlier", -1],
    ["later", 1],
  ])
    $(id).onclick = () => {
      const group = plan.events.filter((e) => e.trigger === current.trigger);
      reorder(current, group[group.indexOf(current) + d]);
    };
  $("copy").onclick = () => {
    const f = trackOf(current)?.f || {},
      v = { duration: current.duration, ease: f.ease, direction: f.direction };
    if (current.kind === "action") {
      Object.assign(v, { path: f.path, emphasis: f.emphasis, color: f.color?.slice(1) });
      if (f.path === "custom")
        Object.assign(v, { route: f.route, smooth: f.smooth, orient: f.orient, trace: f.trace });
    } else if (current.kind !== "focus") v[current.kind] = f[current.kind];
    clipboard = { kind: current.kind, v };
    refresh();
  };
  $("paste").onclick = () => change(clipboard.v);
  function pathSettings() {
    return {
      route: structuredClone(route),
      smooth: $("smooth").checked,
      orient: $("orient").checked,
      trace: $("trace").checked,
    };
  }
  $("route").onclick = () => {
    if (route) {
      route = null;
      refresh();
      return;
    }
    const f = trackOf(current).f;
    route = f.route?.length ? structuredClone(f.route) : [[f.dx, f.dy]];
    for (const key of ["smooth", "orient", "trace"]) $(key).checked = !!f[key];
    refresh();
    $("path-controls").scrollIntoView({ block: "nearest" });
  };
  for (const key of ["smooth", "orient", "trace"]) $(key).onchange = () => change(pathSettings());
  $("remove").onclick = () => {
    if (route?.length > 1) {
      route.pop();
      change(pathSettings());
    }
  };
  function routePoint(ev) {
    const scale = trackOf(current).f.units / page.w;
    return position(ev).map((v, i) => Math.max(-9999, Math.min(9999, Math.round((v - origin[i]) * scale))));
  }
  canvas.onpointerdown = (ev) => {
    if (route) {
      ev.preventDefault();
      canvas.setPointerCapture(ev.pointerId);
      const p = routePoint(ev),
        r = (12 * trackOf(current).f.units) / canvas.getBoundingClientRect().width;
      drag = route.findIndex((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) <= r);
      if (drag < 0) drag = route.push(p) - 1;
      draw();
      return;
    }
    const [x, y] = position(ev);
    const options = plan.events
      .filter((e) => {
        const b = boxFor(e);
        return b && x >= b.x - 3 && x <= b.x + b.w + 3 && y >= b.y - 3 && y <= b.y + b.h + 3;
      })
      .reverse();
    select(options[(options.indexOf(current) + 1) % options.length], ev.shiftKey || ev.metaKey);
  };
  canvas.onpointermove = (ev) => {
    if (drag != null) {
      route[drag] = routePoint(ev);
      draw();
    }
  };
  canvas.onpointerup = () => {
    if (drag != null) {
      drag = null;
      change(pathSettings());
    }
  };
  canvas.onpointercancel = () => {
    drag = null;
    route = null;
    refresh();
  };
  function showSource() {
    $("source-box").hidden = false;
    $("text").value = source;
    $("block").value = editBlock(number, edits);
    const line = motionSourceLine(source, current, range);
    $("goto").disabled = !line;
    $("download").disabled = !source;
    $("source-status").textContent = "";
    if (source)
      try {
        const patch = motionSourceEdit(source, number, edits);
        $("source-status").textContent =
          patch.start.line +
          " 行目から " +
          (patch.end.line - patch.start.line) +
          " 行を " +
          (patch.replacement.split("\n").length - 1) +
          " 行に変更";
        if (patch.baseValue)
          $("block").value =
            patch.baseValue
              .split(/\r?\n/)
              .map((s) => "- " + s)
              .join("\n") +
            "\n" +
            patch.replacement
              .split(/\r?\n/)
              .map((s) => "+ " + s)
              .join("\n");
      } catch (e) {
        $("source-status").textContent = e.message;
        $("download").disabled = true;
      }
    if (line) {
      const lines = $("text").value.split("\n"),
        start = lines.slice(0, line - 1).reduce((sum, s) => sum + s.length + 1, 0);
      $("text").focus();
      $("text").setSelectionRange(start, start + (lines[line - 1] || "").length);
      $("text").scrollTop = Math.max(0, (line - 3) * 19.5);
      $("goto").textContent = line + " 行目へ";
    }
  }
  $("source").onclick = $("tex").onclick = showSource;
  $("file").onchange = async () => {
    source = await $("file").files[0].text();
    showSource();
  };
  $("file").parentElement.hidden = !!goto;
  $("goto").onclick = () => {
    if (goto) {
      goto(motionSourceLine(source, current, range));
      dialog.close();
    } else showSource();
  };
  $("dismiss").onclick = () => {
    $("source-box").hidden = true;
  };
  $("snippet").onclick = async () => {
    try {
      await navigator.clipboard.writeText(editBlock(number, edits));
      $("source-status").textContent = "コピーしました";
    } catch {
      $("block").value = editBlock(number, edits);
      $("block").select();
      $("source-status").textContent = "選択した指定をコピーしてください";
    }
  };
  $("download").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([motionSourceEdit(source, number, edits).text], { type: "text/plain;charset=utf-8" }),
    );
    a.download = ($("file").files[0]?.name || "slides.tex").replace(/\.tex$/i, "") + "-edited.tex";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $("apply").textContent = goto ? "原稿に反映" : "再生に反映";
  $("apply").onclick = async () => {
    try {
      if (plan.warnings.some((w) => w.includes("依存関係")))
        throw Error("開始条件の循環や参照先を確認してください。");
      await apply(edits, goto ? motionSourceEdit(source, number, edits) : null);
      dialog.close();
    } catch (e) {
      $("message").textContent = e.message;
    }
  };
  $("close").onclick = () => dialog.close();
  dialog.onclose = () => {
    stop();
    host.remove();
    close?.();
  };
  dialog.onkeydown = (ev) => ev.stopPropagation();
  dialog.showModal();
  refresh();
  return dialog;
}

// Only the TeX64 presenter uses this bridge. The normal presenter keeps
// its three-page cache. Loading a whole deck is an explicit rehearsal action.
export function presenterTools({ deck, audience, replay, reload, capture, receive }) {
  const abort = deck.abort.signal;
  const files = new Map();
  const channel =
    typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kkbeamer-media-" + deck.id) : null;
  const tools = document.createElement("span");
  const input = document.createElement("input");
  const button = (id, text, action) => {
    const b = document.createElement("button");
    b.id = id;
    b.type = "button";
    b.textContent = text;
    b.style.cssText = "font:inherit;font-size:13px;width:auto;padding:0 9px;white-space:nowrap";
    b.onclick = () => {
      b.blur();
      action();
    };
    tools.append(b);
    return b;
  };
  const assets = button("kkb-assets", "素材を選択", () => input.click());
  const studio = button("kkb-rehearse", "記録と再生", rehearse);
  input.type = "file";
  input.accept = "audio/*,video/*";
  input.multiple = true;
  input.hidden = true;
  tools.append(input);
  if (!audience) replay.after(tools);

  const send = () => {
    if (files.size) channel?.postMessage({ files, position: capture() });
  };
  channel?.addEventListener("message", async ({ data }) => {
    if (!audience) {
      if (data?.hello) send();
      return;
    }
    if (!(data?.files instanceof Map) || abort.aborted) return;
    files.clear();
    for (const [name, file] of data.files) if (file instanceof File) files.set(name, file);
    await reload();
    if (!abort.aborted && data.position) receive(data.position);
  });
  if (audience) channel?.postMessage({ hello: true });
  input.onchange = async () => {
    for (const file of input.files) {
      if (/^(audio|video)\//.test(file.type)) files.set(file.name.replace(/\.[^.]+$/, ""), file);
    }
    input.value = "";
    if (!files.size) return;
    assets.disabled = true;
    try {
      await reload();
      if (!abort.aborted) send();
    } finally {
      assets.disabled = false;
    }
  };
  abort.addEventListener(
    "abort",
    () => {
      channel?.close();
      tools.remove();
      files.clear();
    },
    { once: true },
  );

  async function rehearse() {
    const dialog = document.createElement("dialog"),
      top = document.createElement("div");
    const close = document.createElement("button"),
      info = document.createElement("span");
    dialog.id = "kkb-rehearsal";
    dialog.style.cssText =
      "background:var(--panel);color:var(--text);width:96vw;height:94vh;max-width:none;max-height:none;border:1px solid var(--panel-border);padding:0;border-radius:10px;overflow:hidden";
    top.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;height:42px;padding:0 16px;font-size:13px";
    close.type = "button";
    close.textContent = "閉じる";
    close.style.cssText = "font:inherit;width:auto;padding:0 10px";
    close.onclick = () => dialog.close();
    top.append(info, close);
    dialog.append(top);
    document.body.append(dialog);
    const work = new AbortController();
    const stop = () => dialog.close();
    abort.addEventListener("abort", stop, { once: true });
    const resume = deck.player && !deck.player.state().paused;
    deck.player?.pause();
    dialog.onkeydown = (e) => e.stopPropagation();
    dialog.onclose = () => {
      abort.removeEventListener("abort", stop);
      work.abort();
      dialog.remove();
      if (!abort.aborted) {
        studio.focus({ preventScroll: true });
        studio.blur();
        if (resume) deck.player?.resume();
      }
    };
    dialog.showModal();
    try {
      const { pdf, pdfjs, layers } = await deck.opened;
      // A transition overlays two full pages in one coordinate system.
      // Reuse the high-resolution cache only if it covers the whole deck.
      const reuse = deck.cache.size === pdf.numPages;
      const width = Math.min(1280, Math.round(Math.sqrt(180_000_000 / pdf.numPages)));
      const pages = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        work.signal.throwIfAborted();
        info.textContent = "記録用のページを準備しています　" + n + " / " + pdf.numPages;
        const cached = deck.cache.get(n);
        const data = await cached?.ready;
        work.signal.throwIfAborted();
        if (reuse && data) {
          // Don't share playing media elements between rehearsal and stage.
          pages.push({
            ...data,
            timing: data.timing && { ...data.timing, media: data.timing.media.map(({ element, ...m }) => m) },
          });
          continue;
        }
        const page = await pdf.getPage(n);
        try {
          pages.push(
            await layers.extractPage(page, pdfjs, {
              doc: pdf,
              width,
              direct: true,
              signal: work.signal,
            }),
          );
        } finally {
          page.cleanup();
        }
      }
      work.signal.throwIfAborted();
      const frame = document.createElement("iframe");
      frame.title = "発表の記録と再生";
      frame.style.cssText = "display:block;width:100%;height:calc(100% - 42px);border:0";
      frame.kkbeamer = { deck: pages, extras: { files } };
      frame.srcdoc = recordingView;
      info.textContent = "記録と再生　投影画面には反映されません";
      dialog.append(frame);
    } catch (e) {
      if (!work.signal.aborted) info.textContent = "記録用のページを開けません　" + e.message;
    }
  }
  return {
    files,
    update(page) {
      const missing = (page.timing?.media || []).filter((m) => !m.element).map((m) => m.id);
      assets.textContent = missing.length ? "素材を選択 (" + missing.length + ")" : "素材を選択";
      assets.title = missing.length
        ? "必要なファイル名　" + missing.join("、")
        : "素材のIDと同じ名前の音声・動画を選択";
    },
  };
}

const recordingView = "<!doctype html>\n<html lang=\"ja\">\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"color-scheme\" content=\"light\">\n<title>kkbeamer ｜ アニメーション</title>\n<style>\n*{box-sizing:border-box}\n:root{--ink:#163632;--accent:#006c60;--line:#cedbd6;color:var(--ink);background:#eef2ef;font:14px system-ui,sans-serif}\nbody{margin:0;display:grid;place-items:center;min-height:100svh}\nmain{width:min(96vw,1580px,calc(max(300px,100svh - 220px)*var(--aspect,1.778) + var(--side,0px)));margin:12px 0}\nheader,footer,nav,.row,.rail,.actions,.sideTitle{display:flex;align-items:center;gap:9px}\nheader,footer,.sideTitle{justify-content:space-between}\nheader,footer{min-height:60px;flex-wrap:wrap}\nstrong{font-size:22px;letter-spacing:-.7px}\n.workspace{display:flex;gap:16px;align-items:stretch}\n.stage{flex:1;min-width:0}\ncanvas{display:block;width:100%;height:auto;box-shadow:0 6px 26px #062d2412;background:white;cursor:pointer;touch-action:none}\ncanvas:fullscreen{object-fit:contain;background:#101917;box-shadow:none}\nbutton,select{font:inherit;background:white;border:1px solid var(--line);padding:.56em .9em;border-radius:7px;color:inherit;cursor:pointer}\nbutton:hover,select:hover{border-color:var(--accent)}\nbutton[aria-pressed=true],button[aria-expanded=true]{background:#d2e8e1;color:#00574d;border-color:#a5cfc2}\n#next{background:var(--accent);border-color:var(--accent);color:white}\nbutton:disabled{opacity:.45;cursor:default}\n#page,#time,.duration{font-variant-numeric:tabular-nums}\n#status{font-size:13px;color:#527069}\n#time{white-space:nowrap;font-size:12px;color:#526862}\n.rail{padding-top:12px;gap:14px}\ninput{accent-color:var(--accent)}\ninput[type=range]{width:100%;min-width:32px;cursor:pointer}\n#pause{padding:4px 8px;font-size:13px;white-space:nowrap}\n#targets{flex-wrap:wrap}\n#targets button{font-size:13px;padding:5px 12px}\n#targets:empty,.actions:empty,[hidden]{display:none}\naside{position:relative;width:288px;background:white;border:1px solid var(--line);border-radius:10px;overflow:hidden}\n.inside{position:absolute;inset:0;overflow:auto;padding:10px 14px 14px}\n.sideTitle{font-weight:650;position:sticky;top:-10px;background:white;padding:8px 0;z-index:1}\n#events{display:grid;gap:4px}\n#events button{text-align:left;border-color:transparent;background:#f6f8f7;padding:9px 10px}\n#events button.chosen{border-color:#8dbdad;background:#eaf6f1}\n.event{display:grid;grid-template-columns:1fr auto;column-gap:6px;font-size:12px;margin-top:8px}\n.event span:first-child{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}\n.track{grid-column:1/-1;margin:4px 0 0;background:#dfeae5;height:5px;border-radius:5px;overflow:hidden}\n.track i{display:block;background:#008474;height:100%;border-radius:5px;min-width:2px}\n#issues{color:#ac421e;font-size:13px;white-space:pre-line}\n#preflight{margin-bottom:10px;padding:10px 14px;border-left:4px solid #c56a19;background:#ffefd9;color:#703104}\n#preflight summary{cursor:pointer;font-weight:600}\n#preflight button{display:block;margin:6px 0;text-align:left;white-space:normal}\n#performance{color:#375b53;font-size:13px}\n#performance summary{width:fit-content;cursor:pointer}\n#performance .row{padding:10px 0;flex-wrap:wrap}\n#performance input[type=file]{max-width:210px}\nnav{flex-wrap:wrap}label{white-space:nowrap}\n@media(max-width:930px){main{--side:0px!important;width:min(95vw,calc(max(180px,100svh - 225px)*var(--aspect,1.778)))}.workspace{display:block}aside{margin-top:12px;width:100%;height:215px}#status{display:none}button,select{font-size:13px;padding:.5em .65em}footer{padding:10px 0}nav{margin-left:auto}strong{font-size:18px}}\n@media(max-width:580px){main{width:96vw}header{padding-bottom:8px}.row,nav{gap:5px}button,select,label{font-size:12px}.rail{gap:7px}.row{flex-wrap:wrap}}\n</style>\n<main>\n<header>\n <div class=\"row\"><strong>kkbeamer</strong><span id=\"status\" aria-live=\"polite\">読み込み中</span></div>\n <div class=\"row\"><button id=\"return\" hidden>元のページへ</button><select id=\"page\" aria-label=\"ページ\"></select><button id=\"auto\" aria-pressed=\"false\">自動再生</button><button id=\"panel\" aria-expanded=\"false\" aria-controls=\"side\">タイムライン</button><button id=\"edit\">動きを編集</button><button id=\"full\">全画面</button></div>\n</header>\n<details id=\"preflight\" hidden><summary></summary></details>\n<div class=\"workspace\">\n <div class=\"stage\">\n  <canvas width=\"960\" height=\"540\" aria-label=\"スライド。クリックで次へ\"></canvas>\n  <div class=\"rail\"><button id=\"pause\">一時停止</button><input id=\"seek\" type=\"range\" aria-label=\"再生位置\" min=\"0\" step=\".001\" value=\"0\"><output id=\"time\"></output>\n    <select id=\"speed\" aria-label=\"再生速度\"><option value=\".25\">0.25×</option><option value=\".5\">0.5×</option><option value=\"1\" selected>1×</option><option value=\"1.5\">1.5×</option><option value=\"2\">2×</option></select>\n  </div>\n </div>\n <aside id=\"side\" hidden><div class=\"inside\"><div class=\"sideTitle\">アニメーション順</div><div id=\"events\"></div><p id=\"issues\"></p></div></aside>\n</div>\n<footer>\n <div class=\"row\"><button id=\"pen\" aria-pressed=\"false\">ペン</button>\n<div id=\"palette\" hidden><input id=\"pen-color\" type=\"color\" aria-label=\"ペンの色\" value=\"#ca4028\">\n<button id=\"undo-stroke\">一筆戻す</button><button id=\"erase\">全消去</button></div>\n<label><input type=\"checkbox\" id=\"reduce\"> 動きを減らす</label><div id=\"targets\" class=\"actions\"></div></div>\n <nav><button id=\"back\">← 戻る</button><button id=\"replay\">再生</button><button id=\"next\">次へ →</button></nav>\n</footer>\n<details id=\"performance\"><summary>発表の記録と再生</summary>\n<div class=\"row\"><label><input id=\"narrate\" type=\"checkbox\">マイク音声も記録</label><button id=\"record\">記録を開始</button><button id=\"perform\" disabled>記録を再生</button>\n<button id=\"save-log\" disabled>記録を保存</button><label>記録を開く <input id=\"open-log\" type=\"file\" accept=\".json\"></label>\n<button id=\"pdf-view\" hidden>元の PDF を開く</button>\n<a id=\"source-pdf\" hidden download=\"slides.pdf\">PDF を保存</a></div></details>\n<button id=\"unlock\" hidden>音声を有効にして再生</button>\n</main>\n<script type=\"module\">\nimport {preparePage,loadMedia,timeline,paint,offset,eventOrigin,createPlayer,performanceRecorder,replayPerformance,openMotionEditor} from \"/kkbeamer/animation.mjs\";\n// EDITOR_SOURCE\nconst extras=frameElement.kkbeamer.extras;\nconst deck = frameElement.kkbeamer.deck;\nconst el=id=>document.getElementById(id), canvas=document.querySelector('canvas');\nconst main=document.querySelector(\"main\");\nconst names={fade:\"フェード\",push:\"プッシュ\",wipe:\"ワイプ\",morph:\"モーフ\",cube:\"キューブ\",flip:\"フリップ\",dissolve:\"ディゾルブ\",cover:\"カバー\",zoom:\"ズーム\",circle:\"円\",blinds:\"ブラインド\"};\nconst pages=await Promise.all(deck.map(preparePage));\nawait loadMedia(pages,extras.assets||{},{files:extras.files});\nif(extras.sourcePDF){\n  el(\"pdf-view\").hidden=el(\"source-pdf\").hidden=false;\n  const file=new Blob([Uint8Array.from(atob(extras.sourcePDF),x=>x.charCodeAt(0))],{type:\"application/pdf\"});\n  el(\"source-pdf\").href=URL.createObjectURL(file);\n  el(\"pdf-view\").onclick=()=>window.open(el(\"source-pdf\").href+\"#page=\"+(player.state().index+1),\"_blank\",\"noopener\");\n}\nfunction preflight(){\n  const list=el(\"preflight\"),summary=list.querySelector(\"summary\");\n  list.replaceChildren(summary);\n  let count=0;\n  pages.forEach((page,i)=>{\n    const warnings=timeline(page,pages[i-1]).warnings;\n    if(!warnings.length)return;\n    count++;\n    const b=node(\"button\",(i+1)+\" ページ　\"+warnings.join(\" ／ \"));\n    b.onclick=()=>{stopAuto();player.show(i);};\n    list.append(b);\n  });\n  summary.textContent=\"発表前に確認　\"+count+\" ページに警告があります\";\n  list.hidden=!count;\n  list.open=!!count;\n}\npreflight();\npages.forEach((p,i)=>el(\"page\").add(new Option((i+1)+\" / \"+pages.length,i)));\nel(\"reduce\").checked=matchMedia(\"(prefers-reduced-motion: reduce)\").matches;\nlet player,auto=false,timer,previous=-1;\nfunction node(tag,label,cls){\n  const n=document.createElement(tag);n.textContent=label;\n  if(cls)n.className=cls;\n  return n;\n}\nfunction stopAuto(){\n  auto=false;clearTimeout(timer);el(\"auto\").setAttribute(\"aria-pressed\",\"false\");\n}\nfunction updateAuto(s){\n  clearTimeout(timer);\n  if(!auto||(s.playing&&!s.looping)||s.paused)return;\n  timer=setTimeout(()=>{\n    const id=s.pending[0];\n    if(id)player.trigger(id);\n    else if(!player.next())stopAuto();\n  },(s.wait??1.25)*1000/s.speed);\n}\nfunction refresh(s){\n  const f=s.transition;\n  const label=f&&s.index>0?(names[f.type]||f.type)+\"　\"+f.duration+\" 秒\":\"\";\n  el(\"status\").textContent=[label,s.groups>1?\"ステップ \"+(s.group+1)+\" / \"+s.groups:\"\"].filter(Boolean).join(\"　\");\n  el(\"page\").value=String(s.index);\n  el(\"return\").hidden=!s.canReturn;\n  el(\"back\").disabled=!s.index&&!s.group&&!s.canReturn;\n  el(\"next\").textContent=s.atEnd&&!s.playing?\"最初へ\":\"次へ →\";\n  el(\"pause\").textContent=s.paused?\"続きから\":s.playing?\"一時停止\":\"再生\";\n  el(\"pause\").disabled=!s.playing&&!s.paused&&!s.duration;\n  main.style.setProperty(\"--aspect\",canvas.width/canvas.height);\n  if(previous!==s.index){\n    previous=s.index;\n    el(\"targets\").replaceChildren();\n    for(const id of s.triggers){\n      const b=node(\"button\",\"▶ \"+id);\n      b.onclick=()=>{stopAuto();player.trigger(id)};\n      el(\"targets\").append(b);\n    }\n  }\n  s.triggers.forEach((id,i)=>el(\"targets\").children[i].setAttribute(\"aria-pressed\",String(s.activated.includes(id))));\n  if(!el(\"side\").hidden)renderPanel(s);\n  updateAuto(s);\n}\nfunction renderPanel(s){\n  const {groups,events,warnings}=player.inspect();\n  const panel=el(\"events\");panel.replaceChildren();\n  el(\"issues\").textContent=warnings.join(\"\\n\");\n  function add(label,selected,entries,duration,go){\n    const b=node(\"button\",label,selected?\"chosen\":\"\");\n    b.onclick=()=>{stopAuto();go()};\n    for(const e of entries){\n      const row=node(\"div\",\"\",\"event\");\n      const name=node(\"span\",(e.stage?e.stage+\"回目 \":\"\")+e.id+\" · \"+e.effect);name.title=name.textContent;\n      row.append(name,node(\"span\",+e.duration.toFixed(2)+\" s\",\"duration\"));\n      const rail=node(\"div\",\"\",\"track\"),bar=node(\"i\",\"\");\n      bar.style.marginLeft=100*e.at/(duration||1)+\"%\";bar.style.width=100*e.duration/(duration||1)+\"%\";\n      rail.append(bar);row.append(rail);b.append(row);\n    }\n    panel.append(b);\n  }\n  groups.forEach((d,g)=>{\n    const list=events.filter(e=>e.group===g);\n    const tr=g===0&&s.index?s.transition:null;\n    if(tr){\n      for(const e of list)e.at+=tr.duration;\n      list.unshift({id:\"画面\",at:0,duration:tr.duration,effect:tr.type});\n    }\n    add(g?\"クリック \"+g:\"ページ表示\",g===s.group,list,d+(tr?.duration||0),()=>{player.seek(s.index,g);player.replay()});\n  });\n  for(const id of s.triggers){\n    const list=events.filter(e=>e.trigger===id);\n    add(\"▶ \"+id,s.activated.includes(id),list,Math.max(0,...list.map(e=>e.at+e.duration)),()=>player.trigger(id));\n  }\n}\nplayer=performanceRecorder(createPlayer(canvas,pages,{onMediaBlocked(){el(\"unlock\").hidden=false},reducedMotion:el(\"reduce\").checked,onChange:refresh,onTime(t,d){\n  el(\"seek\").max=d||1;el(\"seek\").value=t;el(\"seek\").disabled=!d;\n  el(\"time\").textContent=t.toFixed(2)+\" / \"+d.toFixed(2)+\" s\";\n}}));\nel(\"unlock\").onclick=()=>{el(\"unlock\").hidden=true;player.replay()};\nlet recording=false, performanceLog=extras.recording,performanceRun,microphone,voiceClip,voicePlayback;\nasync function startVoice(){\n  if(!navigator.mediaDevices || !window.MediaRecorder)throw Error(\"この環境では録音できません\");\n  const stream=await navigator.mediaDevices.getUserMedia({audio:true});\n  try{\n    const recorder=new MediaRecorder(stream),chunks=[];\n    voiceClip=new Promise((resolve,reject)=>{\n      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};\n      recorder.onstop=()=>{\n        const reader=new FileReader();\n        reader.onload=()=>resolve(reader.result);\n        reader.onerror=reject;\n        reader.readAsDataURL(new Blob(chunks,{type:recorder.mimeType.split(\";\")[0]}));\n      };\n    });\n    recorder.start();microphone=recorder;\n  }catch(e){stream.getTracks().forEach(t=>t.stop());throw e}\n}\nfunction stopVoice(){\n  if(microphone){\n    if(microphone.state!==\"inactive\")microphone.stop();\n    microphone.stream.getTracks().forEach(t=>t.stop());microphone=null;\n  }\n}\nwindow.addEventListener(\"pagehide\",stopVoice);\nfunction recordButtons(){\n  el(\"record\").textContent=recording?\"記録を終了\":\"記録を開始\";\n  el(\"record\").disabled=!!performanceRun;\n  el(\"narrate\").disabled=recording||!!performanceRun;\n  el(\"perform\").textContent=performanceRun?\"再生を停止\":\"記録を再生\";\n  el(\"open-log\").disabled=recording||!!performanceRun;\n  el(\"perform\").disabled=el(\"save-log\").disabled=recording||!performanceLog;\n}\nrecordButtons();\nel(\"record\").onclick=async()=>{\n  el(\"record\").disabled=true;\n  try{\n    if(recording){\n      performanceLog=player.stopRecording();recording=false;\n      if(microphone){stopVoice();performanceLog.narration=await voiceClip}\n    }else{\n      if(el(\"narrate\").checked)await startVoice();\n      player.startRecording();recording=true;\n    }\n  }catch(err){stopVoice();el(\"status\").textContent=\"記録を確認してください　\"+err.message}\n  finally{recordButtons()}\n};\nel(\"save-log\").onclick=()=>{\n  const a=document.createElement(\"a\");\n  a.href=URL.createObjectURL(new Blob([JSON.stringify(performanceLog)],{type:\"application/json\"}));\n  a.download=\"show.json\";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);\n};\nel(\"open-log\").onchange=async e=>{\n  try{performanceLog=JSON.parse(await e.target.files[0].text());recordButtons()}\n  catch{el(\"status\").textContent=\"記録を開けません\"}\n};\nfunction stopPerformance(){\n  voicePlayback?.pause();voicePlayback=null;\n  performanceRun?.stop();performanceRun=null;recordButtons();\n}\nel(\"perform\").onclick=()=>{\n  if(performanceRun){stopPerformance();return}\n  stopAuto();\n  try{\n    const run=performanceRun=replayPerformance(player,performanceLog);\n    if(/^data:audio\\/(webm|ogg|mp4|wav);base64,/.test(performanceLog.narration)){\n      voicePlayback=new Audio(performanceLog.narration);\n      voicePlayback.play().catch(()=>{el(\"status\").textContent=\"録音を再生できません\"});\n    }\n    const start=performance.now();\n    recordButtons();\n    function frame(now){\n      if(performanceRun!==run)return;\n      if(run.sample(Math.max(0,(now-start)/1000)))requestAnimationFrame(frame);\n      else stopPerformance();\n    }\n    frame(start);\n  }catch(err){stopPerformance();player.setManual(false);el(\"status\").textContent=err.message}\n};\nfunction coords(e){\n  const r=canvas.getBoundingClientRect(),scale=Math.min(r.width/canvas.width,r.height/canvas.height);\n  return [(e.clientX-r.left-r.width/2)/scale+canvas.width/2,\n    (e.clientY-r.top-r.height/2)/scale+canvas.height/2];\n}\nconst target=e=>player.hitTest(...coords(e));\nlet dragging,moved=false,pen=false;\nel(\"pen\").onclick=()=>{\n  pen=!pen;el(\"palette\").hidden=!pen;\n  el(\"pen\").setAttribute(\"aria-pressed\",String(pen));\n};\nel(\"erase\").onclick=()=>player.ink(\"clear\");\nel(\"undo-stroke\").onclick=()=>player.ink(\"undo\");\nfunction writePoint(e,start){\n  const [x,y]=coords(e);\n  player.ink(start?\"start\":\"point\",x/canvas.width,y/canvas.width,\n    e.pointerType===\"pen\"?e.pressure||.5:1,el(\"pen-color\").value,3.5,performance.now()/1000);\n}\ncanvas.onpointerdown=e=>{\n  moved=false;\n  if(e.button!==0)return;\n  if(pen){\n    stopAuto();canvas.setPointerCapture(e.pointerId);moved=true;dragging={pen:true};\n    writePoint(e,true);return;\n  }\n  const id=target(e),offset=player.dragOffset(id),rotation=player.rotation(id);\n  if(!offset&&!rotation)return;\n  stopAuto();canvas.setPointerCapture(e.pointerId);\n  dragging={id,offset,rotation,start:coords(e)};\n};\ncanvas.onpointermove=e=>{\n  if(dragging){\n    if(dragging.pen){writePoint(e,false);return}\n    const {id,offset,rotation,start}=dragging,[x,y]=coords(e);\n    if(Math.hypot(x-start[0],y-start[1])>2)moved=true;\n    if(moved&&rotation)player.rotateModel(id,rotation[0]+(y-start[1])*480/canvas.width,rotation[1]+(x-start[0])*480/canvas.width);\n    else if(moved)player.drag(id,offset[0]+(x-start[0])/canvas.width,offset[1]+(y-start[1])/canvas.width);\n    return;\n  }\n  const id=target(e);\n  canvas.style.cursor=pen?\"crosshair\":player.dragOffset(id)||player.rotation(id)?\"grab\":id?\"pointer\":\"default\";\n};\ncanvas.onlostpointercapture=canvas.onpointercancel=canvas.onpointerup=()=>{dragging=null};\ncanvas.onclick=e=>{if(moved)return;stopAuto();const id=target(e);if(id)player.trigger(id);else el(\"next\").click()};\nel(\"return\").onclick=()=>{stopAuto();player.returnFromJump()};\nel(\"next\").onclick=()=>{stopAuto();if(!player.next())player.show(0)};\nel(\"back\").onclick=()=>{stopAuto();player.back()};\nel(\"replay\").onclick=()=>{stopAuto();player.replay()};\nel(\"page\").onchange=()=>{stopAuto();player.show(+el(\"page\").value);el(\"page\").blur()};\nel(\"speed\").onchange=()=>{player.setSpeed(+el(\"speed\").value);el(\"speed\").blur()};\nel(\"seek\").oninput=()=>{stopAuto();player.scrub(+el(\"seek\").value)};\nel(\"pause\").onclick=()=>{\n  stopAuto();const s=player.state();\n  if(s.paused)player.resume();else if(s.playing)player.pause();else player.replay();\n};\nel(\"auto\").onclick=()=>{\n  if(auto){stopAuto();player.pause();return;}\n  auto=true;el(\"auto\").setAttribute(\"aria-pressed\",\"true\");\n  const s=player.state();\n  if(s.paused)player.resume();\n  else if(s.atEnd&&!s.playing)player.show(0);\n  else updateAuto(s);\n};\nel(\"panel\").onclick=()=>{\n  const open=el(\"side\").hidden;\n  el(\"side\").hidden=!open;el(\"panel\").setAttribute(\"aria-expanded\",String(open));main.style.setProperty(\"--side\",open?\"304px\":\"0px\");\n  if(open)renderPanel(player.state());\n};\nel(\"edit\").onclick=()=>{\n  stopAuto();\n  player.pause();\n  const {index}=player.state();\n  openMotionEditor({animation:{timeline,paint,offset,eventOrigin},page:pages[index],previous:pages[index-1],\n    number:index+1,apply(edits){\n      pages[index].edits=edits;\n      preflight();\n      player.show(index);\n    }});\n};\nel(\"reduce\").onchange=()=>player.reduce(el(\"reduce\").checked);\nel(\"full\").onclick=()=>document.fullscreenElement?document.exitFullscreen():canvas.requestFullscreen();\ncanvas.oncontextmenu=e=>{e.preventDefault();el(\"back\").click()};\ndocument.addEventListener(\"keydown\",e=>{\n  if(e.ctrlKey||e.altKey||e.metaKey||e.target.tagName===\"SELECT\"||e.target===el(\"seek\"))return;\n  if(e.key===\" \"&&[\"BUTTON\",\"INPUT\"].includes(e.target.tagName))return;\n  switch(e.key){\n    case \" \":case \"ArrowRight\":case \"PageDown\":el(\"next\").click();break;\n    case \"ArrowLeft\":case \"PageUp\":el(\"back\").click();break;\n    case \"Home\":stopAuto();player.show(0);break;\n    case \"End\":stopAuto();player.show(pages.length-1,false,true);break;\n    case \"r\":el(\"replay\").click();break;\n    case \"p\":el(\"pause\").click();break;\n    case \"t\":el(\"panel\").click();break;\n    case \"f\":el(\"full\").click();break;\n    default:return;\n  }\n  e.preventDefault();\n});\n</script>\n</html>\n";