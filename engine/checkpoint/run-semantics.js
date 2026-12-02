// Resident run semantics shared by the canonical paint proof and the
// provisional renderer.  A rule paints what LuaTeX's backend paints: an
// empty_rule nothing, and a normal or math rule (over, under, fraction,
// radical) the rectangle of its resolved size, only when its width and its
// height plus depth are both positive (tex.web §624 and §633, "we don't
// output empty rules"; checked against LuaTeX 1.18's PDF: a rule of no
// height, of no or negative width, writes no operator at all, and a thin
// one is a stroked line as wide as the rule is thick, the same rectangle).
// Running dimensions are resolved by the daemon against the box around the
// rule, as hlist_out and vlist_out resolve them (`w`, `h` = height + depth).
// Every other subtype (a box, image, user or outline rule) draws something
// the run does not describe and is rejected.

export const RESIDENT_RUN_SCHEMA_VERSION = 2;
export const RUN_SEMANTICS_VERSION = 1;

const EMPTY_RULE_SUBTYPE = 3;
// normal, over, under, fraction, radical (node.subtypes('rule'))
const RECTANGLE_RULE_SUBTYPES = new Set([0, 5, 6, 7, 8]);
const MIN_EMPTY_RULE_LUATEX_VERSION = 85;
const CERTIFIED_PDF_ENGINES = new Set(['luatex', 'luahbtex']);

export function residentBackendProfileKey(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const schema = Number(profile.schema);
  const version = Number(profile.version);
  const revision = Number(profile.revision ?? 0);
  const outputMode = Number(profile.outputMode);
  const emptyRuleSubtype = Number(profile.emptyRuleSubtype);
  const engine = String(profile.engine ?? '');
  const capture = String(profile.capture ?? '');
  if (![schema, version, revision, outputMode, emptyRuleSubtype].every(Number.isFinite) ||
      !engine || !capture) return null;
  return [
    `runs-v${schema}`,
    engine,
    `${version}.${revision}`,
    `output-${outputMode}`,
    capture,
    `empty-${emptyRuleSubtype}`,
    String(profile.format ?? ''),
  ].join(':');
}

export function isCertifiedLuaTeXPdfProfile(profile) {
  return Number(profile?.schema) === RESIDENT_RUN_SCHEMA_VERSION &&
    CERTIFIED_PDF_ENGINES.has(profile?.engine) &&
    Number.isInteger(Number(profile?.version)) &&
    Number(profile.version) >= MIN_EMPTY_RULE_LUATEX_VERSION &&
    Number(profile?.outputMode) === 1 &&
    profile?.capture === 'resident-post-linebreak' &&
    Number(profile?.emptyRuleSubtype) === EMPTY_RULE_SUBTYPE &&
    residentBackendProfileKey(profile) !== null;
}

// The verdict for the profile asked about last. Every empty rule of a line
// asks with the same profile (LuaTeX-ja puts one between every two
// characters), and each one used to build the profile key twice: 0.3 ms of
// a keystroke on a page of Japanese text. The fields are compared again on
// every call, so a profile object that changes is judged anew.
const PROFILE_FIELDS = ['schema', 'engine', 'version', 'revision', 'outputMode', 'capture', 'emptyRuleSubtype', 'format'];
let judged = null;
function certifiedProfile(profile) {
  if (judged && judged.profile === profile && PROFILE_FIELDS.every((field) => judged.fields[field] === profile[field])) {
    return judged;
  }
  if (!profile || typeof profile !== 'object') return null;
  const certified = isCertifiedLuaTeXPdfProfile(profile);
  const fields = {};
  for (const field of PROFILE_FIELDS) fields[field] = profile[field];
  judged = {
    profile,
    fields,
    certified,
    layoutOnly: certified
      ? Object.freeze({ tag: 'LayoutOnly', proof: 'CertifiedEmptyRule', profileKey: residentBackendProfileKey(profile) })
      : null,
    noArea: certified
      ? Object.freeze({ tag: 'LayoutOnly', proof: 'RuleWithoutArea', profileKey: residentBackendProfileKey(profile) })
      : null,
  };
  return judged;
}

/**
 * Pure fail-closed projection from one normalized resident run to its paint
 * semantics.  LayoutOnly still participates in stableRunLayoutRecord(); it
 * is omitted only from the PDF paint witness.
 */
export function classifyResidentRun(run, profile) {
  if (!run || typeof run !== 'object') return reject('UNKNOWN_RUN');
  if (!run.rule) {
    return typeof run.t === 'string'
      ? { tag: 'GlyphPaint' }
      : reject('UNKNOWN_RUN');
  }
  if (Number(run.rv) !== RESIDENT_RUN_SCHEMA_VERSION) return reject('RULE_SCHEMA_UNKNOWN');

  const numeric = ['x', 'dy', 'w', 'h', 'rw', 'rh', 'rd', 'rl', 'rr', 'ri'];
  if (numeric.some((key) => !Number.isFinite(Number(run[key])))) return reject('NONFINITE_GEOMETRY');
  if (!['rw', 'rh', 'rd', 'rl', 'rr', 'ri'].every((key) => Number.isInteger(Number(run[key])))) {
    return reject('NONINTEGER_RULE_GEOMETRY');
  }
  if (typeof run.rdir !== 'string' || typeof run.ra !== 'string') return reject('RULE_SCHEMA_INCOMPLETE');
  const verdict = certifiedProfile(profile);
  if (!verdict?.certified) return reject('PROFILE_MISMATCH');

  const subtype = Number(run.rs);
  if (!Number.isInteger(subtype)) return reject('RULE_SUBTYPE_MISSING');
  if (subtype === Number(profile.emptyRuleSubtype)) return verdict.layoutOnly;
  if (!RECTANGLE_RULE_SUBTYPES.has(subtype)) return reject('RULE_PAINT_UNSUPPORTED');
  if (!(Number(run.w) > 0 && Number(run.h) > 0)) return verdict.noArea;
  return { tag: 'OtherPaint', reason: 'RECTANGLE' };
}

/** Every field that can affect layout or provisional paint stays ordered in
 * the layout witness, including backend-no-paint empty rules. */
export function stableRunLayoutRecord(run) {
  if (run?.rule) {
    return [
      'rule', run.rv ?? null, run.rs ?? null,
      run.rw ?? null, run.rh ?? null, run.rd ?? null,
      run.ri ?? null, run.rl ?? null, run.rr ?? null,
      run.rdir ?? null, run.ra ?? null,
      run.x ?? null, run.dy ?? 0, run.w ?? null, run.h ?? null, run.c ?? null,
    ];
  }
  return [
    'glyph', run?.t ?? null, run?.x ?? null, run?.w ?? null,
    run?.f ?? null, run?.s ?? null, run?.dy ?? 0, run?.c ?? null,
    run?.m ?? null, run?.gh ?? null, run?.gd ?? null,
  ];
}

function reject(reason) {
  return { tag: 'Reject', reason };
}
