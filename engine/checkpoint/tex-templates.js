import { END_RUN_TEX, luaStr, labelDefBody, startsAddvspace, startsVertical } from './util/tex.js';
import { parseVec } from './util/galley.js';
import { wrapfigStartTex, wrapfigStateOfVec, wrapfigStateReportTex, wrapfigStateTex } from './wrapfig-state.js';

function appendColumnState(L, state) {
  const twoColumn = Number(state?.['tdom@twocolumn']);
  const columnWidth = Number(state?.['tdom@columnwidth']);
  if (!Number.isFinite(twoColumn) || !(columnWidth > 0)) return;
  L.push(twoColumn ? '\\global\\@twocolumntrue\\global\\@firstcolumntrue\\global\\col@number=2\\relax'
    : '\\global\\@twocolumnfalse\\global\\@firstcolumnfalse\\global\\col@number=1\\relax');
  L.push(
    `\\global\\columnwidth=${Math.round(columnWidth)}sp` +
      `\\global\\hsize=${Math.round(columnWidth)}sp` +
      `\\global\\linewidth=${Math.round(columnWidth)}sp\\@floatplacement`
  );
}

// imakeidx runs makeindex itself at \printindex when shell escape allows
// it, and the resident and shipping drivers run with --shell-escape (the
// fork shim needs it). Their own .idx is partial (checkpoint forks, pages
// that never ship), so that run would overwrite the index the engine copied
// from canonical's makeindex with a wrong one. Make \printindex just read
// \jobname.ind, as it does without shell escape.
export const IMAKEIDX_READ_ONLY =
  '\\makeatletter\\@ifpackageloaded{imakeidx}{\\chardef\\imki@shellescape=\\z@}{}\\makeatother';

/**
 * \label capture that keeps the document's own \label syntax. The old
 * `\renewcommand\label[1]` wrappers read beamer's \label<2>{key} as the key
 * `<` and typeset `2>{key}` on the slide, so ShippingChain's pages never
 * matched canonical (tex64-internal #76). Overlay (<...>) and cleveref
 * ([type]) forms now reach the saved original untouched.
 *
 * Where the kernel's \label runs the `label` hook (LaTeX 2023-06+), the
 * capture lives in that hook: it records exactly the labels the original
 * really defines (beamer defines \label<2> on slide 2 only, and \againframe
 * re-defines it). A \label that bypasses the hook still gets the wrapper's
 * capture, so older kernels and foreign \label implementations keep the
 * previous behaviour.
 *
 *   save    name for the saved original (no @: callers differ in catcodes)
 *   capture (param) => TeX recording key `param` with \@currentlabel
 *   after   (param) => TeX run after every call (cleveref companion)
 *   ltx     name for amsmath's saved \ltx@label, or null
 */
export function labelCaptureShim({ save, capture, after = () => '', ltx = null }) {
  const hit = `${save}hit`;
  const seen = `${save}hookseen`;
  const L = [];
  L.push(`\\let\\${save}\\label`);
  L.push(`\\newif\\if${hit}\\newif\\if${seen}`);
  L.push(
    `\\ifdefined\\AddToHookWithArguments\\AddToHookWithArguments{label}` +
      `{\\global\\${hit}true\\global\\${seen}true${capture('#1')}}\\fi`
  );
  L.push(`\\def\\label{\\@ifnextchar<{\\${save}Overlay}{\\@ifnextchar[{\\${save}Typed}{\\${save}One}}}`);
  L.push(`\\long\\def\\${save}One#1{\\global\\${hit}false\\${save}{#1}\\if${hit}\\else${capture('#1')}\\fi${after('#1')}}`);
  L.push(`\\long\\def\\${save}Typed[#1]#2{\\global\\${hit}false\\${save}[#1]{#2}\\if${hit}\\else${capture('#2')}\\fi${after('#2')}}`);
  // An overlay label that did not define anything this slide is silent;
  // only a kernel whose \label never ran the hook falls back to capturing.
  L.push(
    `\\long\\def\\${save}Overlay<#1>#2{\\global\\${hit}false\\${save}<#1>{#2}` +
      `\\if${hit}\\else\\if${seen}\\else${capture('#2')}\\fi\\fi${after('#2')}}`
  );
  if (ltx) {
    // amsmath routes display-math labels through \ltx@label, saved at
    // package load before this shim; it calls the kernel \label, whose
    // hook already captured the key.
    L.push(`\\ifdefined\\ltx@label\\let\\${ltx}\\ltx@label`);
    L.push(
      `\\def\\ltx@label#1{\\global\\${hit}false\\${ltx}{#1}\\if${hit}\\else${capture('#1')}\\fi${after('#1')}}\\fi`
    );
  }
  return L;
}

// Page-style events (tdom_event): the resident driver and a cold isolated
// run both install these, so a rescued block reports the same events
// whichever runner compiled it (the disk cache does not tell them apart).
const PAGE_STYLE_EVENT_SHIMS_BASE = [
  '\\let\\TDOMpagestyle\\pagestyle',
  "\\renewcommand\\pagestyle[1]{\\TDOMpagestyle{#1}\\directlua{tdom_event('style','\\luaescapestring{#1}','')}}",
  '\\let\\TDOMthispagestyle\\thispagestyle',
  "\\renewcommand\\thispagestyle[1]{\\TDOMthispagestyle{#1}\\directlua{tdom_event('thisstyle','\\luaescapestring{#1}','')}}",
  '\\let\\TDOMpagenumbering\\pagenumbering',
  "\\renewcommand\\pagenumbering[1]{\\TDOMpagenumbering{#1}\\directlua{tdom_event('pagenum','\\luaescapestring{#1}','')}}",
];
// fancyhdr's \fancyhead/\fancyfoot/\fancyhf in the body (a running head
// set per chapter) change the header the next pages print; the header job
// runs from the preamble's state, so it replays them in page order
// (page-metadata.js). The originals are reached through their \newcommand
// internals (\\fancyhead): a plain \let of the outer macro would call the
// shim again (tdom-engine #17).
const FANCY_EVENT_SHIMS = ['head', 'foot', 'hf'].map((kind) => {
  const name = kind === 'hf' ? 'fancyhf' : `fancy${kind}`;
  return `\\ifdefined\\${name}\\expandafter\\let\\expandafter\\TDOM@${name}\\csname\\string\\${name}\\endcsname` +
    `\\renewcommand\\${name}[2][]{\\TDOM@${name}[#1]{#2}` +
    `\\directlua{tdom_event('fancy','${kind}','\\luaescapestring{\\detokenize{[#1]{#2}}}')}}\\fi`;
});
// A body \floatpagestyle (floatpag: the style of the float pages after it)
// is replayed by the runs job like \fancyhead: the job starts from the
// preamble's (audit/scratch r9 float-fixture/body.tex, docs/10 §10.7a F5).
const FLOAT_PAGE_STYLE_SHIM = '\\ifdefined\\floatpagestyle\\let\\TDOM@floatpagestyle\\floatpagestyle' +
  "\\def\\floatpagestyle#1{\\TDOM@floatpagestyle{#1}\\directlua{tdom_event('fpstyle','\\luaescapestring{#1}','')}}\\fi";
// The register alias lets the real number scanner report reads without
// replacing the numeric value it consumes. The original counter commands
// still execute the assignments and evaluate their operands once.
const PAGE_COUNTER_SHIM = '\\newif\\ifTDOM@outpage' +
  '\\let\\TDOM@outputpage\\@outputpage\\def\\@outputpage{\\global\\TDOM@outpagetrue\\TDOM@outputpage\\global\\TDOM@outpagefalse}' +
  '\\let\\TDOM@realpage\\c@page\\def\\c@page{\\directlua{tdom_page_read()}\\TDOM@realpage}' +
  '\\AddToHook{cmd/pageref/before}{\\directlua{tdom_page_read()}}' +
  '\\def\\TDOM@pagename{page}\\def\\TDOM@pagectr#1{\\ifTDOM@outpage\\else\\edef\\TDOM@ctr{#1}\\ifx\\TDOM@ctr\\TDOM@pagename' +
  '\\directlua{tdom_pagectr_begin(\\number\\TDOM@realpage,2)}\\fi\\fi}' +
  "\\def\\TDOM@ctrresult#1#2#3{\\ifTDOM@outpage\\else\\edef\\TDOM@ctr{#1}\\ifx\\TDOM@ctr\\TDOM@pagename" +
  "\\directlua{tdom_pagectr('#2',\\number\\TDOM@realpage,'\\luaescapestring{\\detokenize{#3}}')}\\fi\\fi}" +
  '\\let\\TDOM@setcounter\\setcounter\\def\\setcounter#1#2{\\TDOM@pagectr{#1}\\TDOM@setcounter{#1}{#2}\\TDOM@ctrresult{#1}{set}{#2}}' +
  '\\let\\TDOM@addtocounter\\addtocounter\\def\\addtocounter#1#2{\\TDOM@pagectr{#1}\\TDOM@addtocounter{#1}{#2}\\TDOM@ctrresult{#1}{add}{#2}}' +
  "\\def\\pagenumbering#1{\\directlua{tdom_pagectr_begin(\\number\\TDOM@realpage)}" +
  "\\TDOMpagenumbering{#1}\\directlua{tdom_pagenum('\\luaescapestring{#1}')}}";
const PAGE_STYLE_EVENT_SHIMS = [...PAGE_STYLE_EVENT_SHIMS_BASE, ...FANCY_EVENT_SHIMS, FLOAT_PAGE_STYLE_SHIM];

// \markboth/\markright report their marks as page-style events too
const MARK_EVENT_SHIMS = [
  '\\let\\TDOMmarkboth\\markboth',
  '\\renewcommand\\markboth[2]{\\TDOMmarkboth{#1}{#2}' +
    '{\\protected@edef\\TDOM@mka{#1}\\protected@edef\\TDOM@mkb{#2}' +
    "\\directlua{tdom_event('mark','\\luaescapestring{\\detokenize\\expandafter{\\TDOM@mka}}'," +
    "'\\luaescapestring{\\detokenize\\expandafter{\\TDOM@mkb}}')}}}",
  '\\let\\TDOMmarkright\\markright',
  '\\renewcommand\\markright[1]{\\TDOMmarkright{#1}' +
    '{\\protected@edef\\TDOM@mka{#1}' +
    "\\directlua{tdom_event('markr','\\luaescapestring{\\detokenize\\expandafter{\\TDOM@mka}}','')}}}",
];

// The file a driver boots from, beside it in the work directory.
export const DRIVER_BOOT_FILE = 'tdom-boot.lua';

/** A Lua string literal for any text. Paths are the user's (a home folder
 * with a space, a quote, `%`, `#`, a Japanese name): they go to Lua in a
 * Lua file, never through TeX source, where each of those characters means
 * something else. On Windows a path is written with forward slashes: the
 * daemon hands it on to TeX in file names. */
export function luaLiteral(text, { slashes = process.platform === 'win32' } = {}) {
  const value = slashes ? String(text).replace(/\\/g, '/') : String(text);
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n')}'`;
}

/** What DRIVER_BOOT_FILE holds: the daemon, and the boot call with the
 * paths and the endpoint (a port, or on Windows the pipe's name, already a
 * Lua literal). The driver reads it by its bare name: TeX starts in the work
 * directory. */
export function buildDriverBoot({ daemonPath, port, workDir, counters, watch = [], maybe = [] }) {
  const names = (list) => `{${list.map((c) => luaLiteral(c, { slashes: false })).join(',')}}`;
  return [
    '-- Written by the engine next to driver.tex; read once at boot.',
    `dofile(${luaLiteral(daemonPath)})`,
    // (watch: the names of def-watch.js, reported with every galley; maybe:
    // its work names, watched when they are defined at \begin{document})
    `function tdom_boot_here() tdom_boot(${port}, ${luaLiteral(workDir)}, ${names(counters)}, ${names(watch)}, ${names(maybe)}) end`,
    '',
  ].join('\n');
}

export function buildDriverSource({
  preamble,
  daemonPath,
  port,
  workDir,
  counters,
  labelTable,
  hrefTable,
  geometry,
  realRoot = false,
}) {
  const L = [];
  // Log every callback registration from the first line on, before any
  // package can keep its own reference to add_to_callback: canonical-anchor
  // needs every paint filter the document adds, even one it removes again
  // (daemon.lua, scan_paint_callbacks).
  L.push('\\directlua{if luatexbase and luatexbase.add_to_callback then ' +
    'local add = luatexbase.add_to_callback TDOM_CALLBACK_LOG = {} ' +
    'luatexbase.add_to_callback = function(name, func, description, ...) ' +
    'table.insert(TDOM_CALLBACK_LOG, { name, description }) return add(name, func, description, ...) end end}');
  // The page style the preamble leaves in effect, as TeX sets it: a class or
  // package can set it where the source does not show it (scrlayer-scrpage
  // ends with \pagestyle{scrheadings}). Read at \begin{document} below,
  // while \pagestyle is still this wrapper (or KOMA's \currentpagestyle).
  L.push('\\let\\TDOMprepagestyle\\pagestyle\\def\\pagestyle#1{\\gdef\\TDOMpreamblestyle{#1}\\TDOMprepagestyle{#1}}' +
    '\\let\\TDOMpswrapper\\pagestyle');
  L.push(preamble.trimEnd());
  // (hyperref is not put in draft mode: its begin-document objects open
  // driver.pdf in checkpoint 0, and tdom_boot gives every fork a private
  // copy of that descriptor (daemon.lua prepare_pdf, docs/10 §10.10), so
  // forks still ship their own renders; links keep their colour, which the
  // colour stack hands the runs like any other.)
  L.push(IMAKEIDX_READ_ONLY);
  L.push('\\begin{document}');
  // (the daemon's path and the work directory are in DRIVER_BOOT_FILE, not
  // here: buildDriverBoot)
  L.push(`\\directlua{dofile('${DRIVER_BOOT_FILE}')}`);
  L.push('\\makeatletter');
  L.push('\\directlua{tdom_boot_here()}');
  L.push('\\ifdefined\\currentpagestyle\\ifx\\currentpagestyle\\empty\\else' +
    "\\directlua{tdom_geo_text('pagestyle','\\luaescapestring{\\currentpagestyle}')}\\fi" +
    '\\else\\ifx\\pagestyle\\TDOMpswrapper\\ifdefined\\TDOMpreamblestyle' +
    "\\directlua{tdom_geo_text('pagestyle','\\luaescapestring{\\TDOMpreamblestyle}')}\\fi\\fi\\fi");
  // label / ref recording shims (typesetting behavior unchanged).
  // cleveref resolves \cref through a SECOND aux macro (r@<key>@cref,
  // written next to every \newlabel) — capture its value at \label time
  // exactly like the plain one, or a resident run prints ?? forever.
  const crefCapture =
    '\\ifcsname cref@currentlabel\\endcsname' +
    "\\directlua{tdom_label_cref('\\luaescapestring{#1}'," +
    "'\\luaescapestring{\\detokenize\\expandafter{\\cref@currentlabel}}')}\\fi";
  // The measurement driver's \vsize=\maxdimen is intentionally dormant.
  // Calling LaTeX's real enlargement there raises "Page height already too
  // large" and loses the entire block. Record the requested amount only;
  // forked isolated output restores the saved original below.
  L.push('\\let\\TDOMenlarge\\enlargethispage');
  L.push('\\renewcommand\\enlargethispage{\\@ifstar\\TDOMenlargeS\\TDOMenlargeN}');
  for (const [suffix, star] of [['S', 1], ['N', 0]]) {
    L.push(
      `\\newcommand\\TDOMenlarge${suffix}[1]{\\@bsphack\\begingroup\\@tempskipa#1\\relax` +
        '\\ifdim\\@tempskipa>.5\\maxdimen' +
        '\\@latex@error{Suggested extra height (\\the\\@tempskipa) dangerously large}\\@eha' +
        `\\else\\dimen@=\\@tempskipa\\directlua{tdom_enlarge(\\number\\dimen@,${star})}\\fi` +
        '\\endgroup\\@esphack}'
    );
  }
  L.push(...labelCaptureShim({
    save: 'TDOMlabel',
    ltx: 'TDOMltxlabel',
    capture: (key) => `\\directlua{tdom_label('\\luaescapestring{${key}}','\\luaescapestring{\\@currentlabel}')}`,
    after: (key) => crefCapture.replaceAll('#1', key),
  }));
  // (the starred forms too: hyperref's \ref* and \pageref*, which
  // subcaption's \subref uses; a one-argument wrapper took the star for the
  // key and printed "??" and the key. A robust \ref is copied whole: \let
  // would keep a pointer to the inner macro the redefinition replaces.
  // The star is looked for with a token of their own, not \@ifstar, and the
  // wrappers are \protected, not declared with \DeclareRobustCommand: both
  // of those leave LaTeX's scratch macros (\reserved@a, \reserved@b) set to
  // what the wrapper is, and a running head that reads them (fancyhdr with
  // TikZ, LaTeX 2025) saw a value the canonical compile, which has none of
  // this, does not have: canonical-arrival.js canonicalAgrees hid its band.)
  L.push('\\let\\TDOM@reserveda\\reserved@a\\let\\TDOM@reservedb\\reserved@b');
  L.push('\\ifdefined\\NewCommandCopy\\NewCommandCopy\\TDOMref\\ref\\NewCommandCopy\\TDOMpageref\\pageref' +
    '\\else\\let\\TDOMref\\ref\\let\\TDOMpageref\\pageref\\fi');
  L.push('\\let\\reserved@a\\TDOM@reserveda\\let\\reserved@b\\TDOM@reservedb');
  for (const name of ['ref', 'pageref']) {
    L.push(`\\protected\\def\\${name}{\\futurelet\\TDOM@startok\\TDOM@${name}star}`);
    L.push(`\\def\\TDOM@${name}star{\\ifx*\\TDOM@startok\\expandafter\\TDOM@${name}S\\else\\expandafter\\TDOM${name}With\\expandafter{\\expandafter}\\fi}`);
    L.push(`\\def\\TDOM@${name}S*{\\TDOM${name}With*}`);
    L.push(`\\def\\TDOM${name}With#1#2{\\directlua{tdom_ref('\\luaescapestring{#2}')}\\TDOM${name}#1{#2}}`);
  }
  L.push('\\ifdefined\\eqref\\let\\TDOMeqref\\eqref');
  L.push("\\renewcommand\\eqref[1]{\\directlua{tdom_ref('\\luaescapestring{#1}')}\\TDOMeqref{#1}}\\fi");
  // \cref/\Cref read r@<key>@cref — record the dependency under that key
  // so label movements retypeset the referencing block (comma lists split
  // Lua-side); resolution itself stays cleveref's
  L.push('\\ifdefined\\cref\\let\\TDOMcref\\cref');
  L.push("\\renewcommand\\cref[1]{\\directlua{tdom_ref_cref('\\luaescapestring{#1}')}\\TDOMcref{#1}}\\fi");
  L.push('\\ifdefined\\Cref\\let\\TDOMCref\\Cref');
  L.push("\\renewcommand\\Cref[1]{\\directlua{tdom_ref_cref('\\luaescapestring{#1}')}\\TDOMCref{#1}}\\fi");
  // toc/lof/lot entries are TeX's own: capture what \addcontentsline
  // would write, expanded exactly like \protected@write expands it (the
  // class's real \numberline{\thechapter.\thesection} formatting) — the
  // orchestrator later substitutes only the page argument it owns
  L.push('\\let\\TDOMaddcontentsline\\addcontentsline');
  L.push(
    '\\renewcommand\\addcontentsline[3]{' +
      // modern kernels route \addcontentsline through \addtocontents —
      // flag the window so the @raw capture skips the duplicate
      '\\directlua{tdom_in_acl=true}\\TDOMaddcontentsline{#1}{#2}{#3}\\directlua{tdom_in_acl=false}' +
      '{\\let\\label\\@gobble\\let\\index\\@gobble\\let\\glossary\\@gobble' +
      '\\protected@edef\\TDOM@tocentry{#3}' +
      "\\directlua{tdom_tocline('\\luaescapestring{#1}','\\luaescapestring{#2}'," +
      "'\\luaescapestring{\\detokenize\\expandafter{\\TDOM@tocentry}}'," +
      // the entry's destination, as hyperref writes it into the .toc
      // (\contentsline's 4th argument): without it the entry is no link
      "'\\luaescapestring{\\ifdefined\\@currentHref\\@currentHref\\fi}')}}}"
  );
  // \addtocontents carries the NON-entry contents material (\chapter's
  // \addvspace{10pt} between groups in lof/lot/toc, tocloft adjustments…)
  // — captured verbatim and replayed in document order between the
  // \contentsline entries, or the contents pages come out compressed
  L.push('\\let\\TDOMaddtocontents\\addtocontents');
  L.push(
    '\\renewcommand\\addtocontents[2]{\\TDOMaddtocontents{#1}{#2}' +
      '{\\let\\label\\@gobble\\let\\index\\@gobble\\let\\glossary\\@gobble' +
      '\\protected@edef\\TDOM@tocentry{#2}' +
      "\\directlua{tdom_tocline('\\luaescapestring{#1}','@raw'," +
      "'\\luaescapestring{\\detokenize\\expandafter{\\TDOM@tocentry}}')}}}"
  );
  // page-style layer events: the orchestrator reconstructs each page's
  // exact header/footer state from these (the boxes themselves are later
  // typeset by TeX in a header job — nothing is invented)
  L.push(...PAGE_STYLE_EVENT_SHIMS, ...MARK_EVENT_SHIMS);
  // Opening jobs use the original TeX counters. A witnessed continuation
  // installs the probes in its own state only after opening has settled.
  L.push(`\\def\\TDOMinstallPageCounterProbes{${PAGE_COUNTER_SHIM.replaceAll('#', '##')}}`);
  // \cleardoublepage decides on a blank verso via \ifodd\c@page — but the
  // dormant run never ships pages, so \c@page is meaningless here. Emit a
  // marker instead: the page builder OWNS folios and inserts the blank
  // (with \thispagestyle{empty}, as the classes do) exactly when the
  // assigned folio demands it.
  L.push(
    "\\renewcommand\\cleardoublepage{\\clearpage\\directlua{tdom_clear_to('odd',\\if@twoside true\\else false\\fi)}}"
  );
  // jsclasses (ltjsbook & co) have a whole clear-to-parity family that
  // \frontmatter/\mainmatter/\chapter use directly — shim each with its
  // parity target (right/left mapping assumes yoko direction; tate docs
  // flip these — TODO when vertical typesetting lands)
  for (const [name, parity] of [
    ['pltx@cleartooddpage', 'odd'],
    ['pltx@cleartoevenpage', 'even'],
    ['pltx@cleartorightpage', 'odd'],
    ['pltx@cleartoleftpage', 'even'],
  ]) {
    L.push(
      `\\ifdefined\\${name}\\def\\${name}{\\clearpage\\directlua{tdom_clear_to('${parity}',\\if@twoside true\\else false\\fi)}}\\fi`
    );
  }
  // \cite: record dependencies on bibliography keys
  L.push('\\let\\TDOMcite\\cite');
  L.push("\\renewcommand\\cite[2][]{\\directlua{tdom_cites('\\luaescapestring{#2}')}" +
    '\\ifx\\relax#1\\relax\\TDOMcite{#2}\\else\\TDOMcite[#1]{#2}\\fi}');
  // float capture: the body of every float LaTeX's \@xfloat starts is
  // typeset into a box with EXACTLY the setup of LaTeX's \@xfloat
  // (\hsize\columnwidth \@parboxrestore \@floatboxreset — and no injected
  // \centering), so the captured box is byte-identical to what the real
  // output routine would have placed. An anchor \special marks the
  // declaration point for the page builder. Taken at \@xfloat and \end@float,
  // not per environment: figure and table, their starred forms in one column
  // (\@dblfloat is \@float there), float.sty's \newfloat (algorithm),
  // newfloat's \DeclareFloatingEnvironment, tcolorbox's and listings' float
  // option all come through there; a float the resident did not capture
  // went to LaTeX's own queue, which the dormant page never empties, and
  // vanished (tex64-internal #126). float.sty's \float@end closes the box
  // with \@endfloatbox and styles it in \@currbox before \end@float: both
  // are ours inside the capture.
  L.push('\\newbox\\TDOMfloatbox');
  L.push('\\directlua{TDOM_FLOATBOX=\\number\\TDOMfloatbox}');
  L.push('\\newcount\\TDOMfloatn');
  L.push('\\def\\TDOMHplacement{H}');
  // float.sty's [H] is NOT a float: \float@endH typesets the box inline
  // (\vskip\intextsep \box \vskip\intextsep) so it participates in page
  // breaking like any paragraph. [H] goes to the \@xfloat the preamble left
  // (float.sty's dispatcher), whose \@float@HH re-\lets \end<env>.
  L.push('\\let\\TDOM@xfloat\\@xfloat\\let\\TDOM@endfloat\\end@float\\let\\TDOM@infloat\\@secondoftwo');
  L.push('\\def\\@xfloat#1[#2]{\\gdef\\TDOMfp{#2}\\ifx\\TDOMfp\\TDOMHplacement' +
    '\\expandafter\\TDOM@xfloat\\else\\expandafter\\TDOM@capfloat\\fi{#1}[#2]}');
  // \@xfloat leaves the float's placement bits and type in \@tempcnta
  // (bits + 32 × \ftype@<type>) and \@fps set when the body starts, and
  // classes read them there: amsart's \@makecaption puts \abovecaptionskip
  // above a figure's caption (\@tempcnta < 64) and \belowcaptionskip under a
  // table's. Without them a figure's caption came 12pt too high
  // (tex64-internal #147). The same computation as LaTeX's \@xfloat, minus
  // its warning, error and \count\@currbox (the box here is not an insert).
  L.push('\\def\\TDOM@fpscount#1{\\def\\@fps{#1}\\@onelevel@sanitize\\@fps\\def\\reserved@b{!}' +
    '\\ifx\\reserved@b\\@fps\\edef\\@fps{\\@fps\\csname fps@\\@captype\\endcsname}\\else' +
    '\\ifx\\@fps\\@empty\\edef\\@fps{\\@fps\\csname fps@\\@captype\\endcsname}\\fi\\fi' +
    '\\@tempcnta\\sixt@@n\\expandafter\\@tfor\\expandafter\\reserved@a\\expandafter:\\expandafter=\\@fps\\do{' +
    '\\if\\reserved@a h\\ifodd\\@tempcnta\\else\\advance\\@tempcnta\\@ne\\fi' +
    '\\else\\if\\reserved@a t\\@setfpsbit\\tw@\\else\\if\\reserved@a b\\@setfpsbit4' +
    '\\else\\if\\reserved@a p\\@setfpsbit8\\else\\if\\reserved@a !' +
    '\\ifnum\\@tempcnta>15 \\advance\\@tempcnta-\\sixt@@n\\relax\\fi' +
    '\\else\\@setfpsbit8\\fi\\fi\\fi\\fi\\fi}' +
    '\\ifcsname ftype@\\@captype\\endcsname\\@tempcntb\\csname ftype@\\@captype\\endcsname' +
    '\\multiply\\@tempcntb\\@xxxii\\advance\\@tempcnta\\@tempcntb\\fi}');
  L.push('\\def\\TDOM@capfloat#1[#2]{\\def\\@captype{#1}\\TDOM@fpscount{#2}\\gdef\\TDOM@fwait{}\\ifhmode\\@bsphack\\fi' +
    '\\let\\@currbox\\TDOMfloatbox\\let\\TDOM@infloat\\@firstoftwo' +
    '\\global\\setbox\\TDOMfloatbox\\vbox\\bgroup\\let\\@endfloatbox\\TDOM@endfloatbox' +
    '\\hsize\\columnwidth\\@parboxrestore\\@floatboxreset}');
  L.push('\\def\\TDOM@endfloatbox{\\par\\vskip\\z@skip\\egroup}');
  L.push('\\def\\end@float{\\TDOM@infloat\\TDOM@endcapture\\TDOM@endfloat}');
  L.push('\\def\\TDOM@endcapture{\\@endfloatbox\\global\\advance\\TDOMfloatn\\@ne' +
    '\\special{tdomfloat:\\number\\TDOMfloatn}' +
    "\\directlua{tdom_float(\\number\\TDOMfloatn,'\\luaescapestring{\\TDOMfp}','\\luaescapestring{\\@captype}','\\TDOM@fwait')}" +
    '\\ifhmode\\@Esphack\\fi}');
  // rotating's sidewaysfigure and sidewaystable turn their box by the parity
  // of the page the last run's aux gave them (\rot@pageref) when the document
  // is twoside: the resident has no such page, so the float waits for the
  // exact paper there (stream.js makeFloat). One-sided, the turn is fixed,
  // and the float is marked `s`: its picture stands at \oddsidemargin
  // (display-list.js waits for the exact paper on an even page of a twoside
  // document, figuresright & co).
  L.push('\\gdef\\TDOM@fwait{}\\def\\TDOM@rotwait{\\if@rot@twoside\\gdef\\TDOM@fwait{1}\\else\\gdef\\TDOM@fwait{s}\\fi}');
  L.push('\\ifdefined\\rot@pageref\\let\\TDOM@rotpageref\\rot@pageref' +
    '\\def\\rot@pageref{\\TDOM@rotwait\\TDOM@rotpageref}\\fi');
  // (a two-column page's starred float keeps LaTeX's own \@xfloat: that
  // document is drawn from the canonical, canonical-anchor.js)
  L.push('\\let\\TDOM@xdblfloat\\@xdblfloat\\def\\@xdblfloat{\\let\\@xfloat\\TDOM@xfloat\\TDOM@xdblfloat}');
  // \suppressfloats and placeins' \FloatBarrier act on the float queue,
  // which the page builder keeps (pagebuilder.js): a marker in the stream
  // (daemon.lua tdom_float_mark). In vertical mode the marker is a node of
  // the list; \lastskip is put back after it (the \lastskip primer, dropped
  // by the harvest) so a following \addvspace or \addpenalty merges as in
  // print. In a paragraph it rides \vadjust out of it, marked `par:`: LaTeX
  // applies it to the page that is current when the macro is read, the one
  // the material before the paragraph is on, and the harvest moves it to
  // before the paragraph's \parskip (daemon.lua extract_items). Below its
  // line, a paragraph that crossed a page applied it to the next page, which
  // then took no top float (tex64-internal #130, audit).
  L.push('\\def\\TDOM@floatmark#1{\\ifvmode{\\skip@\\lastskip\\special{tdom:#1}\\ifdim\\skip@=\\z@\\else' +
    '\\directlua{tdom_prime_lastskip(\\number\\skip@,\\number\\gluestretch\\skip@,\\number\\glueshrink\\skip@,' +
    '\\number\\gluestretchorder\\skip@,\\number\\glueshrinkorder\\skip@)}\\fi}' +
    '\\else\\ifhmode\\vadjust{\\special{tdom:par:#1}}\\fi\\fi}');
  L.push('\\let\\TDOM@suppressfloats\\suppressfloats');
  L.push('\\def\\suppressfloats{\\@ifnextchar[\\TDOM@sfopt{\\TDOM@floatmark{sf:}\\TDOM@suppressfloats}}');
  L.push('\\def\\TDOM@sfopt[#1]{\\TDOM@floatmark{sf:#1}\\TDOM@suppressfloats[#1]}');
  // (placeins: [below] empties \@fb@botlist, [above] \@fb@topbarrier)
  L.push('\\ifdefined\\@fb@topbarrier\\def\\FloatBarrier{\\par' +
    '\\TDOM@floatmark{fb:\\ifx\\@fb@botlist\\@empty1\\else0\\fi:\\ifx\\@fb@topbarrier\\@empty1\\else0\\fi}}\\fi');
  // \tableofcontents reads the toc the orchestrator maintains; never write
  L.push('\\renewcommand\\@starttoc[1]{{\\makeatletter\\@input{\\jobname.#1}}}');
  // live bibliography: define \b@<key> as \bibitem runs so \cite resolves
  L.push('\\ifdefined\\@bibitem\\let\\TDOMbibitem\\@bibitem');
  L.push("\\def\\@bibitem#1{\\TDOMbibitem{#1}\\directlua{tdom_bib('\\luaescapestring{#1}','\\luaescapestring{\\the\\value{enumiv}}')}}\\fi");
  L.push('\\ifdefined\\@lbibitem\\let\\TDOMlbibitem\\@lbibitem');
  L.push("\\def\\@lbibitem[#1]#2{\\TDOMlbibitem[#1]{#2}\\directlua{tdom_bib('\\luaescapestring{#2}','\\luaescapestring{#1}')}}\\fi");
  // page-builder geometry: every parameter the output routine uses is read
  // from the live TeX run — glue parameters travel with their full
  // stretch/shrink specification (\gluestretch etc. are LuaTeX primitives)
  const glueParam = (name, expr) =>
    `\\directlua{tdom_glue('${name}',\\number\\dimexpr${expr}\\relax,` +
    `\\number\\gluestretch${expr},\\number\\glueshrink${expr},` +
    `\\number\\gluestretchorder${expr},\\number\\glueshrinkorder${expr})}`;
  L.push(glueParam('footinsskip', '\\skip\\footins'));
  L.push(glueParam('topskip', '\\topskip'));
  L.push(glueParam('floatsep', '\\floatsep'));
  L.push(glueParam('textfloatsep', '\\textfloatsep'));
  L.push(glueParam('intextsep', '\\intextsep'));
  L.push(glueParam('fptop', '\\@fptop'));
  L.push(glueParam('fpsep', '\\@fpsep'));
  L.push(glueParam('fpbot', '\\@fpbot'));
  L.push('\\directlua{tdom_num(\'topfraction\',\\topfraction)}');
  L.push('\\directlua{tdom_num(\'bottomfraction\',\\bottomfraction)}');
  L.push('\\directlua{tdom_num(\'textfraction\',\\textfraction)}');
  L.push('\\directlua{tdom_num(\'floatpagefraction\',\\floatpagefraction)}');
  L.push('\\directlua{tdom_num(\'topnumber\',\\number\\value{topnumber})}');
  L.push('\\directlua{tdom_num(\'bottomnumber\',\\number\\value{bottomnumber})}');
  L.push('\\directlua{tdom_num(\'totalnumber\',\\number\\value{totalnumber})}');
  L.push('\\directlua{tdom_num(\'interlinepenalty\',\\number\\interlinepenalty)}');
  L.push('\\directlua{tdom_num(\'footinsfactor\',\\number\\count\\footins)}');
  L.push('\\directlua{tdom_dim(\'atmaxdepth\',\\number\\dimexpr\\@maxdepth\\relax)}');
  L.push('\\directlua{tdom_newpage_geometry()}');
  // \raggedbottom uses .0001fil; \flushbottom can leave finite stretch
  // (ltjsarticle) or no glue at all. Measure the skip the plug moves.
  L.push('\\ifx\\@textbottom\\relax\\directlua{tdom_num(\'raggedbottom\',0)}' +
    '\\else\\directlua{tdom_num(\'raggedbottom\',1)}\\fi');
  L.push('\\begingroup\\def\\TDOMmeasurebottom{\\setbox0=\\vbox{\\@textbottom\\relax' +
    glueParam('textbottom', '\\lastskip') + '}}');
  // Older LuaTeX-ja patches \@makecol directly. Keep an undefined
  // \iffnfixbottom local to the probe on classes without the switch.
  L.push("\\expandafter\\ifx\\csname iffnfixbottom\\endcsname\\iftrue" +
    "\\directlua{tdom_column_geometry(1)}\\else\\directlua{tdom_column_geometry(0)}\\fi\\endgroup");
  L.push("\\if@twoside\\directlua{tdom_num('twoside',1)}\\else\\directlua{tdom_num('twoside',0)}\\fi");
  L.push("\\if@twocolumn\\directlua{tdom_num('twocolumn',1)}\\else\\directlua{tdom_num('twocolumn',0)}\\fi");
  // hyperref changes the \r@… label format to five groups — the injection
  // sites must know which world they write for
  L.push("\\ifcsname Hy@Warning\\endcsname\\directlua{tdom_num('hyperref',1)}\\else\\directlua{tdom_num('hyperref',0)}\\fi");
  // the class's real \footnoterule, measured (kerns+rule items, verbatim)
  L.push('\\setbox0=\\vbox{\\hsize=\\textwidth\\footnoterule}');
  L.push('\\directlua{tdom_footrule(0)}');
  L.push('\\directlua{tdom_geo()}');
  // pre-known labels so forward references resolve in one pass after reboots
  for (const [key, val] of labelTable) {
    if (key.startsWith('cite:')) {
      L.push(`\\global\\@namedef{b@${key.slice(5)}}{${val}}`);
    } else {
      L.push(`\\global\\@namedef{r@${key}}${labelDefBody(key, val, geometry?.hyperref === 1, hrefTable?.get(key))}`);
    }
  }
  // font warmup: load the common face set into checkpoint 0
  L.push('\\setbox0=\\vbox{\\hsize=\\textwidth The quick brown fox 0123456789');
  L.push('\\textbf{bold} \\textit{italic} \\texttt{mono} \\textsc{Caps}');
  L.push('$a^2+b_i \\alpha\\beta\\gamma \\int_0^\\infty \\sum \\frac{1}{2} \\sqrt{x} \\left(\\frac{A}{B}\\right)$');
  L.push('\\scriptsize tiny \\normalsize}');
  // measure the unicode math twin so OMX substitutions align exactly
  L.push('\\font\\TDOMtwinmath={file:latinmodern-math.otf} at 10pt\\relax');
  L.push("\\directlua{pcall(function() tdom_twin_metrics(font.id('TDOMtwinmath')) end)}");
  L.push('\\makeatother');
  L.push('\\pagestyle{empty}');
  // cancel TeX's 1in shipout origin so render children produce tight pages
  L.push('\\hoffset=-1in');
  L.push('\\voffset=-1in');
  // Dormant page builder: blocks are typeset on the REAL main vertical
  // list (full state continuity — \prevdepth, \everypar, penalties), the
  // page never fills (\vsize=\maxdimen), inserts stay in the stream
  // (\holdinginserts), and a dummy box keeps the page "started" so TeX
  // never discards inter-block glue. tdom_report() harvests the nodes.
  // The output routine only ever fires on force-ejects (\newpage & co);
  // tdom_absorb_output puts the material back and plants a break marker.
  // Real-output root (daemon.lua tdom_real_root): a sibling of checkpoint 0
  // forked HERE, before anything below touches the page builder, so its
  // ISO children run splitting environments under LaTeX's real \output
  // and \vsize exactly like a cold lualatex — with the preamble already
  // loaded and COW-shared. Gated (TDOM_ISO_REAL_FORK) until the
  // differential suite and the RSS measurement make it the default.
  if (realRoot) L.push('\\directlua{tdom_real_root()}');
  L.push('\\vsize=\\maxdimen');
  L.push('\\holdinginserts=1');
  L.push('\\maxdeadcycles=200');
  // the REAL LaTeX output routine, saved before the dormant absorb takes
  // over: iso fork children restore it for splitting environments
  // (mdframed / breakable tcolorbox / longtable / multicols only break
  // pages inside \output — see #isoCompile splitMode)
  L.push('\\newtoks\\TDOMrealoutput');
  L.push('\\TDOMrealoutput=\\output');
  // Lua assignment to tex.box[255] does not satisfy TeX's output-routine
  // invariant ("Output routine didn't use all of \\box255"). Move the
  // page through the real TeX \\box primitive first; the Lua side can then
  // detach and re-seed that ordinary box register without recovery errors.
  L.push('\\newbox\\TDOMabsorbbox');
  L.push('\\directlua{TDOM_ABSORBBOX=\\number\\TDOMabsorbbox}');
  L.push('\\output={\\global\\setbox\\TDOMabsorbbox=\\box255\\relax\\directlua{tdom_absorb_output(TDOM_ABSORBBOX)}}');
  // tabularray's long tables are broken for the room the page builder gave
  // them, not for the dormant page (daemon.lua tdom_table_open)
  L.push('\\ifnum\\directlua{tdom_table_ready()}=1');
  L.push('\\global\\let\\TDOMpagegoal\\pagegoal\\global\\let\\TDOMpageshrink\\pageshrink');
  L.push('\\gdef\\TDOMtablegoal{\\dimexpr\\directlua{tdom_table_goal(\\number\\pagetotal)}\\relax}');
  L.push('\\gdef\\TDOMtableshrink{\\dimexpr\\directlua{tdom_table_shrink(\\number\\TDOMpageshrink)}\\relax}');
  L.push('\\global\\expandafter\\let\\expandafter\\TDOMlongtable\\csname __tblr_build_long_table:n\\endcsname');
  L.push('\\protected\\long\\expandafter\\gdef\\csname __tblr_build_long_table:n\\endcsname#1{\\par');
  L.push('\\ifnum\\directlua{tdom_table_open(\\number\\pagetotal,\\number\\pagedepth,\\number\\pageshrink)}=1 ');
  L.push('\\let\\pagegoal\\TDOMtablegoal\\let\\pageshrink\\TDOMtableshrink\\TDOMlongtable{#1}\\directlua{tdom_table_close()}');
  L.push('\\let\\pagegoal\\TDOMpagegoal\\let\\pageshrink\\TDOMpageshrink');
  // (a table in a cell of another one is not on the page, nor asks the outer one's room)
  L.push('\\else\\let\\pagegoal\\TDOMpagegoal\\let\\pageshrink\\TDOMpageshrink\\TDOMlongtable{#1}\\fi}');
  L.push('\\fi');
  // a real box first: flips the page builder's internal page_contents
  // flag to box_there (unreachable from Lua); tdom_seed then swaps the
  // list for the marker dummy
  L.push('\\hbox to0pt{}');
  L.push('\\prevdepth=-1000pt');
  L.push('\\directlua{tdom_seed()}');
  L.push('\\def\\TDOMloop{\\directlua{tdom_wait()}\\TDOMloop}');
  L.push('\\TDOMloop');
  L.push('\\end{document}');
  L.push('');
  return L.join('\n');
}

export function buildStateJobBody({ iso, counters, hyperref }) {
  const L = ['\\makeatletter'];
  for (const name of counters) {
    const v = iso.state[name];
    if (v !== undefined) L.push(`\\ifcsname c@${name}\\endcsname\\setcounter{${name}}{${v}}\\fi`);
  }
  for (const l of iso.labels ?? []) {
    // stale-first passes real galley labels through here, which can
    // include \bibitem captures (cite: keys) — those live under b@
    if (l.k.startsWith('cite:')) {
      L.push(`\\global\\@namedef{b@${l.k.slice(5)}}{${l.v}}`);
    } else {
      L.push(`\\global\\@namedef{r@${l.k}}${labelDefBody(l.k, l.v, hyperref, l.h)}`);
    }
  }
  L.push(iso.state['tdom@nobreak'] === 1 ? '\\global\\@nobreaktrue' : '\\global\\@nobreakfalse');
  appendColumnState(L, iso.state);
  L.push(wrapfigStateTex(iso.state));
  L.push('\\makeatother');
  L.push(`\\directlua{tex.nest[0].prevdepth=${Math.round(iso.state['tdom@pd'] ?? -65536000)}}`);
  return L.join('\n');
}

export function buildVolatilePrelude({ stateVecJson, counters, hyperref }) {
  const prevVec = parseVec(stateVecJson);
  if (!prevVec.length) return '';
  const state = {};
  counters.forEach((c, i) => {
    state[c] = prevVec[i] ?? 0;
  });
  if (prevVec.length >= counters.length + 5) {
    state['tdom@twocolumn'] = prevVec[counters.length] ?? 0;
    state['tdom@columnwidth'] = prevVec[counters.length + 1] ?? 0;
  }
  Object.assign(state, wrapfigStateOfVec(prevVec, counters));
  state['tdom@pd'] = prevVec[prevVec.length - 3] ?? -65536000;
  state['tdom@nobreak'] = prevVec[prevVec.length - 2] ?? 0;
  return buildStateJobBody({ iso: { state, labels: [] }, counters, hyperref }) + '\n';
}

export function buildIsoCompileSource({
  ck0,
  preamble,
  labelTable,
  hrefTable = null,
  entry,
  counters,
  geometry,
  blockText,
  prevPd,
  prevNobreak,
  prevLastskip,
  realOutput,
  strut,
  pageTop = false,
  rooms = [],
  short = null,
  runner = ck0 ? 'fork-absorb' : 'cold',
  defsPrelude = '',
  unbroken = false,
}) {
  const L = [];
  if (runner === 'cold') {
    L.push(preamble.trimEnd());
    L.push('\\begin{document}');
  } else if (runner === 'fork-absorb') {
    // the fork inherits the root's DORMANT regime (ckpt:0 is frozen right
    // after the dormant setup — \pagegoal=\maxdimen, seed material on the
    // page). Reset to the REAL height with TeX's own machinery: fire ONE
    // discarding output routine so the page truly EMPTIES (page_contents
    // flag included — unreachable from Lua), then the next contribution
    // re-derives \pagegoal from the restored \vsize. Without this, a
    // real-output child never fills a page and dies on "Output routine
    // didn't use all of \box255".
    L.push(`\\vsize=${Math.max(1, geometry?.textheight ?? 550).toFixed(4)}bp`);
  }
  // fork-real: the real-output root was forked BEFORE the dormant setup —
  // real \output, real \vsize, empty page — so nothing needs resetting;
  // the program below is exactly the cold one minus the preamble.
  // Real pages (an output-hijack env's own \\shipout) go out at the print
  // origin, exactly where the full document puts them: under \\hoffset=-1in
  // a left margin narrower than 1in (\\oddsidemargin < 0) put the text
  // block's left edge outside the PDF page, and pdftocairo dropped it
  // (tex64-internal #102). The remainder galley sets its own origin below.
  // (\\evensidemargin as the odd one: the preview lays every page out with
  // \\oddsidemargin, display-list.js, and an isolated run's page counter
  // starts afresh, so its even pages would shift by the difference)
  L.push('\\makeatletter\\pagestyle{empty}\\hoffset=0pt\\voffset=0pt\\evensidemargin=\\oddsidemargin');
  // a forked root holds the declarations it booted with (preamble-patch.js;
  // the cold program's preamble already has them, re-running is harmless)
  // (it may end in \makeatother: the lines below need `@` to be a letter)
  if (defsPrelude) L.push(defsPrelude.trimEnd(), '\\makeatletter');
  if (runner !== 'cold') {
    // A real-height isolated child must use LaTeX's real output semantics,
    // not the marker-only enlargement inherited from the dormant driver.
    L.push('\\let\\enlargethispage\\TDOMenlarge');
    if (runner === 'fork-absorb') {
      L.push('\\output={\\global\\setbox\\voidb@x\\box255}');
      L.push('\\hbox to0pt{}\\penalty-10000');
    } else {
      // the driver's float capture (\@xfloat and \end@float → \TDOMfloatbox
      // + tdom_float) belongs to the resident's own float protocol; an
      // isolated real-output run must place floats like the cold compile
      // does, through LaTeX's own \@xfloat, \end@float and \@xdblfloat.
      // (Since the capture moved there, the per-environment originals the
      // lines here put back no longer existed: \figure became \relax in
      // these runs. tex64-internal #126, audit.)
      L.push('\\let\\@xfloat\\TDOM@xfloat\\let\\end@float\\TDOM@endfloat\\let\\@xdblfloat\\TDOM@xdblfloat');
    }
    // re-assert the job cwd right before the ship: package code in the
    // block body can wander the process cwd, and the PDF output file
    // opens wherever the FIRST \shipout finds it (observed: child PDFs
    // landing in the root's workDir instead of the jobdir)
    // (the directory is the one the daemon entered for this job, TDOM_JOBDIR
    // in iso_fork: a path written here would pass through TeX, where a `%`,
    // a `#` or a brace in it means something else)
    L.push('\\AddToHook{shipout/before}{\\directlua{pcall(function() lfs.chdir(TDOM_JOBDIR) end)}}');
  }
  // Under hyperref the five-group form, as checkpoint 0 writes them: with
  // two groups a \cref in the rescued block stopped the compile
  // (\@firstoffive), and the block stayed empty (tex64-internal #148).
  for (const [key, val] of labelTable) {
    if (key.startsWith('cite:')) L.push(`\\global\\@namedef{b@${key.slice(5)}}{${val}}`);
    else L.push(`\\global\\@namedef{r@${key}}${labelDefBody(key, val, geometry?.hyperref === 1, hrefTable?.get(key))}`);
  }
  for (const [name, val] of Object.entries(entry)) {
    L.push(`\\ifcsname c@${name}\\endcsname\\setcounter{${name}}{${val}}\\fi`);
  }
  appendColumnState(L, entry);
  // capture labels the block defines (value = \@currentlabel at \label);
  // cleveref's r@<key>@cref companion is captured alongside, like the
  // resident driver does
  const isoCrefCapture =
    '\\ifcsname cref@currentlabel\\endcsname' +
    "\\directlua{tdom_iso_label_cref('\\luaescapestring{#1}'," +
    "'\\luaescapestring{\\detokenize\\expandafter{\\cref@currentlabel}}')}\\fi";
  const isoHref = "'\\luaescapestring{\\ifcsname @currentHref\\endcsname\\@currentHref\\fi}'";
  // save-macro names must NOT collide with the resident daemon's own
  // shims (\TDOMlabel & co, boot driver): a fork-mode iso inherits those
  // wrappers, and \let\TDOMlabel\label would overwrite the root's saved
  // original with the wrapper itself — infinite recursion on first \label
  L.push(...labelCaptureShim({
    save: 'TDOMisolabel',
    ltx: 'TDOMisoltxlabel',
    capture: (key) => `\\directlua{tdom_iso_label('\\luaescapestring{${key}}','\\luaescapestring{\\@currentlabel}',${isoHref})}`,
    after: (key) => isoCrefCapture.replaceAll('#1', key),
  }));
  // ref-use recording: a rescued block that references a label must be
  // re-rescued when that label's value changes (the cache key carries the
  // referenced values — see #rescueBlock)
  L.push('\\let\\TDOMisoref\\ref');
  L.push("\\renewcommand\\ref[1]{\\directlua{tdom_iso_ref('\\luaescapestring{#1}')}\\TDOMisoref{#1}}");
  L.push('\\let\\TDOMisopageref\\pageref');
  L.push("\\renewcommand\\pageref[1]{\\directlua{tdom_iso_ref('\\luaescapestring{#1}')}\\TDOMisopageref{#1}}");
  L.push('\\ifdefined\\eqref\\let\\TDOMisoeqref\\eqref');
  L.push("\\renewcommand\\eqref[1]{\\directlua{tdom_iso_ref('\\luaescapestring{#1}')}\\TDOMisoeqref{#1}}\\fi");
  L.push('\\ifdefined\\cref\\let\\TDOMisocref\\cref');
  L.push("\\renewcommand\\cref[1]{\\directlua{tdom_iso_ref_cref('\\luaescapestring{#1}')}\\TDOMisocref{#1}}\\fi");
  L.push('\\ifdefined\\Cref\\let\\TDOMisoCref\\Cref');
  L.push("\\renewcommand\\Cref[1]{\\directlua{tdom_iso_ref_cref('\\luaescapestring{#1}')}\\TDOMisoCref{#1}}\\fi");
  // toc/lof/lot entries born inside the rescued block (longtable captions,
  // sectioning inside output-hijack envs …) — captured exactly like the
  // resident driver captures them, or the contents pages miss the entry
  L.push('\\let\\TDOMisoacl\\addcontentsline');
  L.push(
    '\\renewcommand\\addcontentsline[3]{' +
      '\\directlua{tdom_iso_in_acl=true}\\TDOMisoacl{#1}{#2}{#3}\\directlua{tdom_iso_in_acl=false}' +
      '{\\let\\label\\@gobble\\let\\index\\@gobble\\let\\glossary\\@gobble' +
      '\\protected@edef\\TDOM@tocentry{#3}' +
      "\\directlua{tdom_iso_tocline('\\luaescapestring{#1}','\\luaescapestring{#2}'," +
      "'\\luaescapestring{\\detokenize\\expandafter{\\TDOM@tocentry}}'," +
      "'\\luaescapestring{\\ifdefined\\@currentHref\\@currentHref\\fi}')}}}"
  );
  L.push('\\let\\TDOMisoatc\\addtocontents');
  L.push(
    '\\renewcommand\\addtocontents[2]{\\TDOMisoatc{#1}{#2}' +
      '{\\let\\label\\@gobble\\let\\index\\@gobble\\let\\glossary\\@gobble' +
      '\\protected@edef\\TDOM@tocentry{#2}' +
      "\\directlua{tdom_iso_tocline('\\luaescapestring{#1}','@raw'," +
      "'\\luaescapestring{\\detokenize\\expandafter{\\TDOM@tocentry}}')}}}"
  );
  L.push('\\makeatother');
  // dormant page over the REAL \vsize: material stays on one galley (the
  // absorb hands it back), while \pagegoal/\vsize read true page geometry
  // so multicols & co. balance exactly as in print
  // NB: inline \directlua bodies are read with LaTeX catcodes — no '%'
  // (comment) and no '#' (macro parameter) may appear in the Lua source.
  L.push(
    '\\directlua{' +
      'tdom_iso = { labels = {}, counters = {}, toclines = {}, refs = {}, ntl = 0, fires = 0, ships = 0, ' +
      'events = {}, nev = 0, shipitems = {}, goals = {}, errors = 0, roomerrors = 0 } ' +
      'tdom_iso_in_acl = false tdom_iso_in_room = false ' +
      // the TeX errors of the run (those raised while a room of the rooms
      // block below is read, apart), and the goal each shipped page was
      // broken for (pre_output_filter): the harvest trusts a split only when
      // every room was read and the pages agree with them (iso-result.js).
      // An error in the block's own text is LaTeX's too and says nothing
      // about the split.
      'if luatexbase and luatexbase.add_to_callback then ' +
      'pcall(luatexbase.add_to_callback, "show_error_hook", function() tdom_iso.errors = tdom_iso.errors + 1 ' +
      'if tdom_iso_in_room then tdom_iso.roomerrors = tdom_iso.roomerrors + 1 end end, "tdom-iso-errors") end ' +
      'function tdom_iso_goal(h) local k = tdom_iso.ships + 1 ' +
      'tdom_iso.goals[k] = math.max(tdom_iso.goals[k] or 0, tonumber(h) or 0) end ' +
      // a longtable's \\vsize and \\@colroom as it ends (the longtable block
      // below): how far short of the column's room they leave the page it
      // ends on. The reference is the room \\@startcolumn gives a page the
      // table broke onto, or the \\vsize the table started with on the page
      // it began on.
      'function tdom_iso_lt_begin(v) tdom_iso.lt0 = { v = v, ships = tdom_iso.ships } end ' +
      // (the place in the list where it happened: an attribute on the last
      // node of the list being built, 8125 the table's end and 8126 the
      // routine's, read by the harvest below. A node of its own would end
      // the \\lastskip an \\addvspace after it merges with.)
      'function tdom_iso_mark(attr, v) local t = tex.nest[tex.nest.ptr] local n = t and t.tail ' +
      'if n and n.id == node.id("temp") then n = nil end ' +
      'if not n and tex.nest.ptr == 0 and tex.lists.page_head then n = node.tail(tex.lists.page_head) end ' +
      'if n then node.set_attribute(n, attr, v) end return n ~= nil end ' +
      'tdom_iso.ltseq = 0 ' +
      'function tdom_iso_lt_end(v, c, ht, room) local s = tdom_iso.lt0 tdom_iso.lt0 = nil ' +
      'if not s then tdom_iso.ltend = nil return end ' +
      'local ref = ht - room local refv = (tdom_iso.ships > s.ships) and ref or s.v ' +
      'tdom_iso.ltseq = tdom_iso.ltseq + 1 ' +
      'tdom_iso.ltend = { dc = ref - c, dv = refv - v, ships = tdom_iso.ships, v = v, c = c, ' +
      'n = tdom_iso_mark(8125, tdom_iso.ltseq) and tdom_iso.ltseq or 0 } end ' +
      // LaTeX's \\@specialoutput for a \\marginpar after the table's end, on
      // the same page: its routine gives \\vsize \\@colroom again
      // (and whether one gave the first page room back before it shipped:
      // \\vsize was not \\@colroom when the -10004 hold before the routine
      // came; p1float, that a routine there changed \\@colroom too, a float
      // put at the top or the foot: iso-compile.js)
      'function tdom_iso_sout(pen) local e = tdom_iso.ltend ' +
      'if pen <= -10004 then tdom_iso.vhold = { tex.vsize, tex.dimen["@colroom"] } return end ' +
      'if pen <= -10002 and pen >= -10003 then local h = tdom_iso.vhold or { tex.vsize, tex.dimen["@colroom"] } ' +
      'tdom_iso.vhold = nil local c = tex.dimen["@colroom"] ' +
      'if tdom_iso.ships == 0 and h[1] ~= h[2] then tdom_iso.p1restore = true end ' +
      'if tdom_iso.ships == 0 and c ~= h[2] then tdom_iso.p1float = true end end ' +
      'if e and e.ships == tdom_iso.ships and pen <= -10002 and pen >= -10003 then e.sout = true ' +
      'if not tdom_iso_mark(8126, e.n) then e.n = 0 end end end ' +
      // amsmath hands \ltx@label the key WITH braces — strip one pair
      'function tdom_iso_unbrace(s) ' +
      'if s and s:sub(1, 1) == "{" and s:sub(-1) == "}" then return s:sub(2, -2) end ' +
      'return s end ' +
      'function tdom_iso_label(k, v, h) table.insert(tdom_iso.labels, { tdom_iso_unbrace(k), v, h }) end ' +
      'function tdom_iso_label_cref(k, v) table.insert(tdom_iso.labels, { tdom_iso_unbrace(k) .. "@cref", v }) end ' +
      'function tdom_iso_counter(k, v) tdom_iso.counters[k] = tonumber(v) or 0 end ' +
      'function tdom_iso_ref(k) table.insert(tdom_iso.refs, k) end ' +
      // comma-list split for \cref keys (inline Lua forbids a literal '%',
      // so the character class is assembled via string.char)
      'function tdom_iso_ref_cref(keys) ' +
      'local P = string.char(37) ' +
      'for k in string.gmatch(keys or "", "[^," .. P .. "s]+") do ' +
      'table.insert(tdom_iso.refs, k .. "@cref") end ' +
      'end ' +
      // tocline capture mirrors the resident daemon: record the expanded
      // entry AND drop a stream marker so multi-page rescues anchor each
      // entry to its true page (inline Lua: no '#'/'%', hence ntl counter)
      'function tdom_iso_tocline(e, l, t, a) ' +
      'if l == "@raw" and tdom_iso_in_acl then return end ' +
      'table.insert(tdom_iso.toclines, { e, l, t, (a ~= nil and a ~= "") and a or nil }) ' +
      'tdom_iso.ntl = tdom_iso.ntl + 1 ' +
      'pcall(function() ' +
      'local m = node.new("whatsit", node.subtype("special")) ' +
      'm.data = "tdom:tl:" .. (tdom_iso.ntl - 1) ' +
      'node.write(m) end) ' +
      'end ' +
      // page-style events (marks from \\section, \\pagestyle & co.): the
      // driver's shims call tdom_event; in the isolated run they are
      // recorded here with a stream marker, like the resident daemon does,
      // so the header of each page a rescued block fills carries its marks
      // (tex64-internal #102: a rescued multicols \\section left the
      // previous section's running head on its pages)
      // Only the block's own events (after tdom:isostart): the program's
      // machinery (its \\pagestyle{empty}) is not the document's. Own tag:
      // the daemon's tdom:ev specials of the forked root carry its indices.
      'function tdom_event(k, a, b) ' +
      'if not tdom_iso.started then return end ' +
      'table.insert(tdom_iso.events, { k, a or "", b or "" }) ' +
      'tdom_iso.nev = tdom_iso.nev + 1 ' +
      'pcall(function() ' +
      'local m = node.new("whatsit", node.subtype("special")) ' +
      'm.data = "tdom:iev:" .. (tdom_iso.nev - 1) ' +
      'node.write(m) end) ' +
      'end ' +
      // a real shipped page takes its markers with it: read them off the
      // page box so the harvest can anchor them to that page
      // the block's event markers anywhere in a node list (a \\section's
      // mark sits inside a multicols column box), in order
      'function tdom_iso_events_in(n, found) ' +
      'local WHi = node.id("whatsit") local SPi = node.subtype("special") ' +
      'local HLi = node.id("hlist") local VLi = node.id("vlist") ' +
      'while n do ' +
      'if n.id == WHi and n.subtype == SPi and n.data then ' +
      'if n.data:sub(1, 9) == "tdom:iev:" then ' +
      'table.insert(found, \'{"k":"ev","n":\' .. (tonumber(n.data:sub(10)) or 0) .. \'}\') end ' +
      'elseif (n.id == HLi or n.id == VLi) and n.list then tdom_iso_events_in(n.list, found) end ' +
      'n = n.next end ' +
      'return found end ' +
      // The block's material on the first page the real routine ships, when
      // it is only glue and kerns (a splitting box that does not start on
      // the entry page leaves its before-skip there, then breaks): read off
      // the page as the routine takes it (pre_output_filter, below). On that
      // page in print it stands between the text above and the page's
      // bottom floats; the harvest keeps it before the page's break
      // (iso-result.js). The \\lastskip primer (attr 8124) is the previous
      // block's, and any box or rule means the page shows the block itself.
      'function tdom_iso_lead(head) ' +
      'local WHl = node.id("whatsit") local SPl = node.subtype("special") ' +
      'local GLl = node.id("glue") local KEl = node.id("kern") local PEl = node.id("penalty") ' +
      'local MAl = node.id("mark") local INl = node.id("ins") ' +
      'local n = head ' +
      'while n and not (n.id == WHl and n.subtype == SPl and n.data == "tdom:isostart") do n = n.next end ' +
      'if not n then return nil end ' +
      'local function bpl(v) return math.floor(((v or 0) / 65781.76) * 1000000 + 0.5) / 1000000 end ' +
      'local out = {} n = n.next ' +
      'while n do ' +
      'if n.id == GLl then ' +
      'if not node.has_attribute(n, 8124) then table.insert(out, \'{"k":"glue","a":\' .. bpl(n.width) .. ' +
      '\',"st":\' .. bpl(n.stretch) .. \',"sto":\' .. (n.stretch_order or 0) .. ' +
      '\',"sh":\' .. bpl(n.shrink) .. \',"sho":\' .. (n.shrink_order or 0) .. \'}\') end ' +
      'elseif n.id == KEl then table.insert(out, \'{"k":"kern","a":\' .. bpl(n.kern) .. \'}\') ' +
      'elseif not (n.id == WHl or n.id == PEl or n.id == MAl or n.id == INl) then return nil end ' +
      'n = n.next end ' +
      'return out end ' +
      // Where TeX itself chose the first page's break: its penalty, how far
      // short of the goal the page was, the stretch the block gave it and
      // the shrink. In print the text above may hold a better break
      // (pagebuilder.js #lostBreak). A forced break (\\newpage, a breakable
      // tcolorbox's own) is none of these.
      'function tdom_iso_nat(head, size, maxd) ' +
      'local pen = tex.outputpenalty if pen <= -10000 then return nil end if pen >= 10000 then pen = 0 end ' +
      'local HLn = node.id("hlist") local VLn = node.id("vlist") local RUn = node.id("rule") ' +
      'local GLn = node.id("glue") local KEn = node.id("kern") ' +
      'local t, d, sh, st, n = 0, 0, 0, { [0] = 0, 0, 0, 0, 0 }, head ' +
      'while n do ' +
      'if n.id == HLn or n.id == VLn or n.id == RUn then t = t + d + n.height d = n.depth ' +
      'elseif n.id == GLn then t = t + d + n.width d = 0 ' +
      'st[n.stretch_order] = st[n.stretch_order] + n.stretch if n.shrink_order == 0 then sh = sh + n.shrink end ' +
      'elseif n.id == KEn then t = t + d + n.kern d = 0 end ' +
      'if d > maxd then t = t + d - maxd d = maxd end ' +
      'n = n.next end ' +
      'local function bpn(v) return math.floor((v / 65781.76) * 1000000 + 0.5) / 1000000 end ' +
      'local inf = (st[1] ~= 0 or st[2] ~= 0 or st[3] ~= 0 or st[4] ~= 0) and 1 or 0 ' +
      'return \'{"pen":\' .. pen .. \',"left":\' .. bpn(size - t) .. \',"st":\' .. bpn(st[0]) .. ' +
      '\',"inf":\' .. inf .. \',"sh":\' .. bpn(sh) .. \'}\' end ' +
      // The floats LaTeX's lists still hold when the block ends: on
      // \\@deferlist (multicol's \\end@dblfloat puts a figure* straight
      // there; the next page's \\@startcolumn places it), and on \\@toplist,
      // \\@botlist (the remainder's page took them: multicol's
      // \\process@deferreds after the last page it shipped). In print they
      // come out after the run is over. Each is kept (placement from its
      // \\count: bits + 32 × type) and shipped as a page of its own after the
      // remainder (iso-result.js).
      'function tdom_iso_keepfloat(bn, cnt, kind, figt, tabt) ' +
      'local b = tex.box[bn] if not b then return end ' +
      'cnt = tonumber(cnt) or 0 local ft = math.floor(cnt / 32) local bits = cnt - ft * 32 ' +
      'local function on(k) return math.fmod(math.floor(bits / k), 2) == 1 end ' +
      'local pl = "" ' +
      'if on(1) then pl = pl .. "h" end if on(2) then pl = pl .. "t" end ' +
      'if on(4) then pl = pl .. "b" end if on(8) then pl = pl .. "p" end ' +
      'if not on(16) then pl = pl .. "!" end ' +
      'local ty = (ft == tonumber(figt)) and "figure" or (ft == tonumber(tabt)) and "table" or ("float" .. ft) ' +
      'tdom_iso.nfl = (tdom_iso.nfl or 0) + 1 tdom_iso.fl = tdom_iso.fl or {} ' +
      'tdom_iso.fl[tdom_iso.nfl] = { box = node.copy_list(b), pl = pl, ty = ty, kind = kind } end ' +
      'function tdom_iso_load_float(i) local f = tdom_iso.fl and tdom_iso.fl[i] if not f or not f.box then return end ' +
      'local b = f.box f.box = nil local IN = tex.sp("1in") ' +
      'tex.box[255] = b tex.hoffset = (f.padl or 0) - IN tex.voffset = -IN ' +
      'tex.pagewidth = math.max((b.width or 0) + (f.padl or 0) + (f.padr or 0), 65536) ' +
      'tex.pageheight = math.max((b.height or 0) + (b.depth or 0), 65536) end ' +
      'function tdom_iso_ship(bn) ' +
      'tdom_iso.ships = tdom_iso.ships + 1 ' +
      'local b = bn and tex.box[bn] ' +
      'tdom_iso.shipitems[tdom_iso.ships] = b and tdom_iso_events_in(b.list, {}) or {} ' +
      'end ' +
      'function tdom_iso_absorb(boxnum) ' +
      'tdom_iso.fires = tdom_iso.fires + 1 ' +
      // runaway page builder (splitting env making no progress — usually a
      // bogus page context): material is DISCARDED, so the harvest must
      // not be trusted — count it and let the node side fail the compile
      'if tdom_iso.fires > 50 then tdom_iso.discarded = (tdom_iso.discarded or 0) + 1 tex.box[boxnum] = nil return end ' +
      // LuaTeX ignores a tex.deadcycles assignment: hand the reset to TeX
      // (runs inside \output, right after this call)
      'tex.sprint(string.char(92) .. "deadcycles=0" .. string.char(92) .. "relax") ' +
      'if tdom_iso.ships == 0 then tdom_iso.preabsorbs = (tdom_iso.preabsorbs or 0) + 1 end ' +
      'local b = tex.box[boxnum] ' +
      'local list = nil ' +
      'if b then list = b.list b.list = nil tex.box[boxnum] = nil end ' +
      'if list then ' +
      // Preserve the output protocol: -10001 discards clearpage's empty
      // marker box and flushes floats; it must not become a printed page.
      // Lower penalties signal floats, not page breaks (as in the daemon).
      'local pen = tex.outputpenalty or -10000 ' +
      'local t0 = node.tail(list) ' +
      'if pen > -10002 then ' +
      'local mk = node.new("whatsit", node.subtype("special")) ' +
      'mk.data = "tdom:eject:" .. pen ' +
      't0.next = mk mk.prev = t0 t0 = mk ' +
      // a \\marginpar's \\@specialoutput: \\vsize is \\@colroom from here
      // (as daemon.lua tdom_absorb_output)
      'elseif pen >= -10003 then ' +
      'local mk = node.new("whatsit", node.subtype("special")) ' +
      'mk.data = "tdom:sout:" .. pen ' +
      't0.next = mk mk.prev = t0 t0 = mk end ' +
      'local oldc = tex.lists.contrib_head ' +
      'if oldc then t0.next = oldc oldc.prev = t0 end ' +
      'tex.lists.contrib_head = list ' +
      'end ' +
      'pcall(function() tex.pagetotal = 0 end) ' +
      'end}'
  );
  L.push('\\holdinginserts=1');
  L.push('\\maxdeadcycles=200');
  // The room the provisional pages give a splitting block on each page it
  // continues on (pagebuilder.js continuationRooms): the floats placed at
  // the top or bottom of those pages take that much of \textheight. Each
  // shipped page sets the next one's \@colroom (the \vsize of the output
  // routine's end, the standard one and longtable's) short by its amount;
  // \@startcolumn, which the standard routine runs after it, starts again
  // from \@colht and is shortened the same. (Split for full pages, the part
  // below a float that came to the top of its page ran past the foot of
  // the paper: tex64-internal #129.)
  // The list is comma-separated: a delimited argument that is one braced
  // group loses its braces, so a list of groups read `{a}{b}` as `a` and then
  // `b`'s digits one by one (`Illegal unit` on the third page, its part cut
  // for a room it was never split for: tex64-internal #129, audit).
  // longtable's \LT@start puts \@colroom back to \@colht on the page the table
  // starts on; the room of that page is taken off again after it, or the next
  // page's \@colroom (the \vsize its own routine sets) came out that much
  // too tall.
  // Each shipped page's goal (the height TeX packs \box255 to as it fires
  // the output routine: pre_output_filter's size) is reported, so the
  // harvest can check the pages were split for the rooms it cuts them to
  // (iso-result.js). (Not \box255 itself: a longtable's routine repacks it
  // to its material, which may be a little taller than the goal where the
  // page builder used the glue's shrink.)
  if (realOutput && rooms.length) {
    L.push('\\makeatletter\\newdimen\\TDOM@room\\TDOM@room\\z@');
    L.push(`\\def\\TDOM@rooms{${rooms.map((r) => `${Number(r).toFixed(2)}bp,`).join('')}}`);
    L.push('\\def\\TDOM@nextroom{\\global\\advance\\@colroom\\TDOM@room' +
      '\\ifx\\TDOM@rooms\\@empty\\global\\TDOM@room\\z@\\else\\expandafter\\TDOM@takeroom\\TDOM@rooms\\@nil\\fi' +
      '\\global\\advance\\@colroom-\\TDOM@room}');
    L.push('\\def\\TDOM@takeroom#1,#2\\@nil{\\gdef\\TDOM@rooms{#2}' +
      '\\directlua{tdom_iso_in_room = true}\\global\\TDOM@room#1\\relax\\directlua{tdom_iso_in_room = false}}');
    // (names of their own: the page counter probes wrap \\@outputpage as \\TDOM@outputpage)
    L.push('\\let\\TDOM@roomoutputpage\\@outputpage\\def\\@outputpage{\\TDOM@roomoutputpage\\TDOM@nextroom}');
    L.push('\\let\\TDOM@roomstartcolumn\\@startcolumn' +
      '\\def\\@startcolumn{\\TDOM@roomstartcolumn\\global\\advance\\@colroom-\\TDOM@room}');
    L.push('\\ifdefined\\LT@start\\let\\TDOM@roomLTstart\\LT@start' +
      '\\def\\LT@start{\\TDOM@roomLTstart\\global\\advance\\@colroom-\\TDOM@room}\\fi');
    L.push('\\directlua{if luatexbase and luatexbase.add_to_callback then ' +
      'pcall(luatexbase.add_to_callback, "pre_output_filter", function(head, group, size) tdom_iso_goal(size) return true end, "tdom-iso-goals") end}');
    L.push('\\makeatother');
  }
  // longtable leaves the page it ends on short: \LT@start sets \@colroom to
  // \@colht less the height of the table's foot (\endfoot), and \vsize with
  // it, and at the table's end gives them back only when the foot box is
  // still there (with \endfoot alone the routine has used it up). The rest
  // of that page is broken for that shorter \vsize, and a float placed on it
  // starts from that \@colroom, until the next page's \@startcolumn. The
  // provisional builder reads both off the table's end (iso-result.js,
  // pagebuilder.js 'vsize'); without them the text after the table had one
  // line more on that page than in print (tex64-internal #147).
  if (realOutput) {
    L.push('\\makeatletter\\ifdefined\\endlongtable' +
      '\\let\\TDOM@ltbegin\\longtable\\def\\longtable{\\directlua{tdom_iso_lt_begin(\\number\\vsize)}\\TDOM@ltbegin}' +
      '\\let\\TDOM@ltend\\endlongtable\\def\\endlongtable{\\TDOM@ltend' +
      '\\directlua{tdom_iso_lt_end(\\number\\vsize, \\number\\@colroom, \\number\\@colht, ' +
      '\\ifdefined\\TDOM@room\\number\\TDOM@room\\else 0\\fi)}}' +
      // (the penalty as the routine found it: \\@addtocurcol zeroes
      // \\outputpenalty for a float it puts here, [h])
      '\\let\\TDOM@specialoutput\\@specialoutput' +
      '\\def\\@specialoutput{\\expandafter\\TDOM@sout\\expandafter{\\number\\outputpenalty}}' +
      '\\def\\TDOM@sout#1{\\TDOM@specialoutput\\directlua{tdom_iso_sout(#1)}}\\fi\\makeatother');
  }
  if (realOutput) {
    L.push('\\directlua{if luatexbase and luatexbase.add_to_callback then ' +
      'pcall(luatexbase.add_to_callback, "pre_output_filter", function(head, group, size, pack, maxd) ' +
      'if tdom_iso.ships == 0 and tdom_iso.started then tdom_iso.lead = tdom_iso_lead(head) ' +
      'tdom_iso.nat = tdom_iso_nat(head, size, maxd) end ' +
      'return true end, "tdom-iso-lead") end}');
  }
  if (!realOutput) {
    // TeX must consume its output box before Lua takes ownership of the
    // nodes; assigning tex.box[255] bypasses that output-routine invariant.
    L.push('\\newbox\\TDOMisoabsorbbox');
    L.push('\\output={\\global\\setbox\\TDOMisoabsorbbox=\\box255\\relax' +
      '\\directlua{tdom_iso_absorb(\\number\\TDOMisoabsorbbox)}}');
    // The absorb regime is the dormant page: nothing may break a page on
    // its own. The cold program runs with the class's real \\vsize, and a
    // fork child was given it above to empty the page it inherited, so a block
    // taller than the page (a long paragraph followed by a list) fired the
    // routine at the same place until the runaway cap discarded it. A first
    // rescue that fails leaves a block with no layout, and the engine then
    // holds every provisional page of the document.
    L.push('\\vsize=\\maxdimen');
  }
  // material taller than the page inside an output-hijack env (multicols'
  // own routine) ships REAL pages — count them so the harvest knows the
  // pre-body machinery (and the isostart marker) left with page 1
  // the cold program has the preamble only, not the driver's shims
  if (runner === 'cold') L.push('\\makeatletter', ...PAGE_STYLE_EVENT_SHIMS, ...MARK_EVENT_SHIMS, '\\makeatother');
  L.push('\\AddToHook{shipout/before}{\\directlua{tdom_iso_ship(\\ifdefined\\ShipoutBox\\number\\ShipoutBox\\else nil\\fi)}}');
  // a block wanted in one piece (engine-v3.js setApart), its boxes that may
  // break as well: no page of the run is full
  if (unbroken && realOutput) L.push('\\makeatletter\\global\\@colht=12000pt\\global\\@colroom=\\@colht\\global\\vsize=\\@colht\\makeatother');
  // the \\@colroom and \\vsize of a page a longtable left short
  // (iso-context.js short): before the page's first box, which sets
  // \\pagegoal from \\vsize
  if (short) {
    L.push(`\\makeatletter\\global\\@colroom=\\dimexpr\\@colht-${Number(short[0]).toFixed(4)}bp\\relax` +
      `\\global\\vsize=\\dimexpr\\@colroom+${Number(short[1]).toFixed(4)}bp\\relax\\makeatother`);
  }
  // The empty box holds the entry strut on the page. A splitting block that
  // opens its page (no strut) is set without it, so TeX discards the glue it
  // starts with (a heading's or a box's before-skip) at the top of the page,
  // as it does in print: behind the box, a \\section that opened a page after
  // \\clearpage began 35pt low on its first shipped page, and every page the
  // block filled broke that much early (tex64-internal #148).
  if (!pageTop) L.push('\\hbox to0pt{}');
  const prime = prevLastskip?.widthSp > 0 && startsAddvspace(blockText);
  // The entry offset already includes the previous skip. Its marked
  // replacement below counts towards TeX's page total while a box splits,
  // even though the harvest discards it (tex64-internal #154).
  if (strut > 0.01) {
    const height = strut.toFixed(4) + 'bp';
    L.push(prime ? `\\vskip\\dimexpr${height}-${prevLastskip.widthSp}sp\\relax` : `\\vskip ${height}`);
  }
  L.push('\\special{tdom:isostart}\\directlua{tdom_iso.started = true}');
  L.push(`\\directlua{tex.nest[0].prevdepth=${Math.round(prevPd)}}`);
  // \lastskip primer: a rescued block opening an \addvspace-emitting env
  // (tcolorbox/mdframed before-skip) must MERGE against the previous block's
  // trailing skip, but the isostart whatsit above resets \lastskip to 0.
  // Re-establish it here (after isostart, marked with LASTSKIP_ATTR so the
  // harvest drops the primer — it is already in the previous block's galley).
  if (prime) {
    L.push(
      `\\directlua{local g=node.new('glue') g.width=${prevLastskip.widthSp} ` +
        `g.stretch=${prevLastskip.stretchSp} g.shrink=${prevLastskip.shrinkSp} ` +
        `g.stretch_order=${prevLastskip.stretchOrder} g.shrink_order=${prevLastskip.shrinkOrder} ` +
        `node.set_attribute(g, 8124, 1) node.write(g)}`
    );
  }
  // \noindent only for blocks that CONTINUE a paragraph (start with text).
  // A block opening a vertical environment (\begin{tcolorbox|mdframed|…})
  // must NOT be forced into horizontal mode — that suppresses the env's own
  // \vskip before-skip (tcolorbox breakable) and drops leading glue. Carry
  // the real \if@nobreak flag instead so the env clears it exactly as print.
  // a block typeset on its own beside a figure an earlier block wrapped
  // (wrapfig-state.js): this run starts with no wrapping in progress
  const wrapping = wrapfigStartTex(entry);
  if (wrapping) L.push(`\\makeatletter${wrapping}\\makeatother`);
  if (prevNobreak) L.push(startsVertical(blockText) ? '\\makeatletter\\@nobreaktrue\\makeatother' : '\\noindent');
  L.push(blockText.trimEnd());
  L.push('\\par');
  for (const name of counters) {
    L.push(
      `\\ifcsname c@${name}\\endcsname\\directlua{tdom_iso_counter('${name}',\\number\\value{${name}})}\\fi`
    );
  }
  L.push(
    '\\makeatletter\\csname if@nobreak\\endcsname' +
      "\\directlua{tdom_iso_counter('tdom@nobreak',1)}\\else" +
      "\\directlua{tdom_iso_counter('tdom@nobreak',0)}\\fi\\makeatother"
  );
  L.push(
    '\\makeatletter\\csname if@twocolumn\\endcsname' +
      "\\directlua{tdom_iso_counter('tdom@twocolumn',1)}\\else" +
      "\\directlua{tdom_iso_counter('tdom@twocolumn',0)}\\fi\\makeatother"
  );
  L.push("\\directlua{tdom_iso_counter('tdom@columnwidth',\\number\\dimexpr\\columnwidth\\relax)}");
  L.push(wrapfigStateReportTex('tdom_iso_counter'));
  if (realOutput) {
    L.push('\\makeatletter');
    L.push('\\edef\\TDOM@isoft{\\ifcsname ftype@figure\\endcsname\\csname ftype@figure\\endcsname\\else 0\\fi,' +
      '\\ifcsname ftype@table\\endcsname\\csname ftype@table\\endcsname\\else 0\\fi}');
    for (const [list, kind] of [['@deferlist', 'd'], ['@toplist', 't'], ['@botlist', 'b']]) {
      L.push(`{\\def\\@elt#1{\\directlua{tdom_iso_keepfloat(\\number#1,\\number\\count#1,"${kind}",\\TDOM@isoft)}}\\${list}}`);
    }
    L.push('\\makeatother');
  }
  // harvest: strip pre-body machinery + inserts, record per-item dims
  // (real break opportunities for the page builder), vpack and ship.
  // Same inline-Lua constraint: no '%'/'#' characters (LaTeX catcodes).
  L.push(
    '\\directlua{' +
      "tdom_iso_counter('tdom@pd', math.floor(tex.nest[0].prevdepth or 0)) " +
      'tex.triggerbuildpage() ' +
      'local head = tex.lists.page_head local contrib = tex.lists.contrib_head ' +
      'tex.lists.page_head = nil tex.lists.contrib_head = nil ' +
      // A forced break returns its box to contributions; TeX need not have
      // moved that list back to the page before this harvest runs.
      'if head and contrib then local tail = node.tail(head) tail.next = contrib contrib.prev = tail end ' +
      'head = head or contrib ' +
      'local INS = node.id("ins") local WH = node.id("whatsit") ' +
      'local HL = node.id("hlist") local VL = node.id("vlist") ' +
      'local GL = node.id("glue") local KE = node.id("kern") local PE = node.id("penalty") ' +
      'local SP = node.subtype("special") ' +
      // pre-body machinery precedes the marker ONLY when no page shipped;
      // otherwise it (and the marker) left with page 1 already
      'if tdom_iso.ships == 0 then ' +
      'while head do ' +
      'local ismark = head.id == WH and head.subtype == SP and head.data == "tdom:isostart" ' +
      'local nxt = head.next head.next = nil if nxt then nxt.prev = nil end node.free(head) head = nxt ' +
      'if ismark then break end end ' +
      'end ' +
      // (with no empty box first, the \\topskip glue TeX put above the
      // block's first box is the page's, not the block's: the box above
      // carried it and was dropped with the machinery)
      (pageTop
        ? 'if tdom_iso.ships == 0 then ' +
          'local TS = nil for k, v in pairs(node.subtypes("glue")) do if v == "topskip" then TS = k end end ' +
          'local n = head ' +
          'while n and n.id ~= HL and n.id ~= VL and n.id ~= node.id("rule") do ' +
          'if n.id == GL and n.subtype == TS then ' +
          'local p, q = n.prev, n.next ' +
          'if p then p.next = q else head = q end if q then q.prev = p end ' +
          'n.next = nil n.prev = nil node.free(n) break end ' +
          'n = n.next end ' +
          'end '
        : '') +
      'local out, tail = nil, nil local n = head ' +
      'while n do local nxt = n.next n.next = nil n.prev = nil ' +
      // drop footnote inserts AND the \lastskip primer (attr 8124): the
      // primer only set \lastskip for the leading \addvspace merge
      'if n.id == INS or node.has_attribute(n, 8124) then node.free(n) else if tail then tail.next = n n.prev = tail else out = n end tail = n end n = nxt end ' +
      'local SP2BP = 65781.76 ' +
      'local function bp(sp) return math.floor(((sp or 0) / SP2BP) * 1000000 + 0.5) / 1000000 end ' +
      // no literal backslash may appear in inline Lua (TeX would tokenize
      // and expand it as a control sequence) — build it via string.char
      'local BS = string.char(92) local DQ = string.char(34) ' +
      'local function jq(s) ' +
      's = tostring(s) ' +
      's = s:gsub(BS, BS .. BS) ' +
      's = s:gsub(DQ, BS .. DQ) ' +
      'return DQ .. s .. DQ end ' +
      'local items = {} ' +
      'local m = out ' +
      'while m do ' +
      'if m.id == HL or m.id == VL then ' +
      'if m.list then for _, ev in ipairs(tdom_iso_events_in(m.list, {})) do table.insert(items, ev) end end ' +
      'table.insert(items, \'{"k":"box","h":\' .. bp(m.height) .. \',"d":\' .. bp(m.depth) .. \'}\') ' +
      'elseif m.id == GL then local a = m.width or 0 ' +
      'local st = m.stretch or 0 local sh = m.shrink or 0 ' +
      'table.insert(items, \'{"k":"glue","a":\' .. bp(a) .. ' +
      '\',"st":\' .. bp(st) .. \' ,"sto":\' .. (m.stretch_order or 0) .. ' +
      '\',"sh":\' .. bp(sh) .. \' ,"sho":\' .. (m.shrink_order or 0) .. \'}\') ' +
      'elseif m.id == KE then table.insert(items, \'{"k":"kern","a":\' .. bp(m.kern or 0) .. \'}\') ' +
      // (what a page break here costs, or that none is allowed; a forced one
      // has its marker, below)
      'elseif m.id == PE then if m.penalty > -10000 then table.insert(items, \'{"k":"pen","v":\' .. m.penalty .. \'}\') end ' +
      'elseif m.id == WH and m.subtype == SP and m.data and m.data:sub(1, 8) == "tdom:tl:" then ' +
      'table.insert(items, \'{"k":"tl","n":\' .. (tonumber(m.data:sub(9)) or 0) .. \'}\') ' +
      'elseif m.id == WH and m.subtype == SP and m.data and m.data:sub(1, 9) == "tdom:iev:" then ' +
      'table.insert(items, \'{"k":"ev","n":\' .. (tonumber(m.data:sub(10)) or 0) .. \'}\') ' +
      'elseif m.id == WH and m.subtype == SP and m.data and m.data:sub(1, 11) == "tdom:eject:" then ' +
      'table.insert(items, \'{"k":"eject","v":\' .. (tonumber(m.data:sub(12)) or -10000) .. \'}\') ' +
      'elseif m.id == WH and m.subtype == SP and m.data and m.data:sub(1, 10) == "tdom:sout:" then ' +
      'table.insert(items, \'{"k":"sout"}\') end ' +
      'local lt = node.has_attribute(m, 8125) if lt then table.insert(items, \'{"k":"ltpos","n":\' .. lt .. \'}\') end ' +
      'local so = node.has_attribute(m, 8126) if so then table.insert(items, \'{"k":"soutpos","n":\' .. so .. \'}\') end ' +
      'm = m.next end ' +
      // empty remainder (env ended exactly at a page break): ship a
      // zero box so the last PDF page always exists for the node side
      'local b = out and node.vpack(out) or node.new("hlist") ' +
      // the remainder ships at the text block's left edge plus the paper's
      // side margins, so material overhanging the measure (a hanging
      // section number, a margin rule) stays in the chunk (#102)
      'local IN = tex.sp("1in") ' +
      'local ml = IN + (tex.dimen.oddsidemargin or 0) ' +
      // the PDF's own width (the viewer's paper is \\pagewidth, daemon.lua)
      'local pw = (tex.pagewidth and tex.pagewidth > 0) and tex.pagewidth or (tex.dimen.paperwidth or 0) ' +
      'local padl = math.max(0, ml) ' +
      'local padr = math.max(0, pw - padl - (b.width or 0)) ' +
      // and a paper's height below it: ink that hangs from the block's lines
      // stays in the picture (a wrapfigure's photo, set in the first line
      // with no depth: iso-result.js belowBp). None farther down can be on
      // the paper.
      'local padb = math.max(0, (tex.pageheight and tex.pageheight > 0) and tex.pageheight or (tex.dimen.paperheight or 0)) ' +
      'local fls = {} ' +
      'for i = 1, (tdom_iso.nfl or 0) do local fk = tdom_iso.fl[i] local fb = fk.box ' +
      'fk.padl = padl fk.padr = math.max(0, pw - padl - (fb.width or 0)) ' +
      'table.insert(fls, \'{"n":\' .. i .. \',"w":\' .. bp(fb.width) .. \',"h":\' .. bp(fb.height) .. \',"d":\' .. bp(fb.depth) .. ' +
      '\',"pl":\' .. jq(fk.pl) .. \',"ty":\' .. jq(fk.ty) .. \',"kind":\' .. jq(fk.kind) .. ' +
      '\',"padl":\' .. bp(fk.padl) .. \',"padr":\' .. bp(fk.padr) .. \'}\') end ' +
      'local f = io.open("state.json", "w") ' +
      'local labs = {} ' +
      'for _, kv in ipairs(tdom_iso.labels) do ' +
      'table.insert(labs, "[" .. jq(kv[1]) .. "," .. jq(kv[2]) .. ((kv[3] and kv[3] ~= "") and ("," .. jq(kv[3])) or "") .. "]") end ' +
      'local tls = {} ' +
      'for _, kv in ipairs(tdom_iso.toclines) do table.insert(tls, "[" .. jq(kv[1]) .. "," .. jq(kv[2]) .. "," .. jq(kv[3]) .. "]") end ' +
      'local evs = {} ' +
      'for _, kv in ipairs(tdom_iso.events) do table.insert(evs, "[" .. jq(kv[1]) .. "," .. jq(kv[2]) .. "," .. jq(kv[3]) .. "]") end ' +
      'local sis = {} ' +
      'for i = 1, tdom_iso.ships do table.insert(sis, "[" .. table.concat(tdom_iso.shipitems[i] or {}, ",") .. "]") end ' +
      'local rfs = {} ' +
      'for _, k in ipairs(tdom_iso.refs) do table.insert(rfs, jq(k)) end ' +
      'local cnts = {} ' +
      'for k, v in pairs(tdom_iso.counters) do table.insert(cnts, jq(k) .. ":" .. v) end ' +
      'local gls = {} ' +
      'for i = 1, tdom_iso.ships do table.insert(gls, bp(tdom_iso.goals[i] or 0)) end ' +
      // (only while no page has shipped since: the routine of that one gave
      // the next page its full room)
      'local lte = "" ' +
      'if tdom_iso.ltend and tdom_iso.ltend.ships == tdom_iso.ships then ' +
      // the text after the table in this block can have run LaTeX's
      // \\@specialoutput (a \\marginpar): it leaves \\vsize at \\@colroom,
      // which is what the rest of the page is broken for (third value 1,
      // iso-result.js). A \\vsize changed in any other way is not known
      // here (third value -1: no layout from this run; Astra 17).
      'local e = tdom_iso.ltend local v1 = tex.vsize local c1 = tex.dimen["@colroom"] ' +
      'local how = e.sout and ((v1 == c1 and c1 == e.c) and ",1" or ",-1") or ((v1 == e.v) and "" or ",-1") ' +
      'lte = \',"ltend":[\' .. bp(e.dc) .. "," .. bp(e.dv) .. how .. \'],"ltpos":\' .. (e.n or 0) end ' +
      'f:write(\'{"w":\' .. bp(b.width) .. \',"h":\' .. bp(b.height) .. \',"d":\' .. bp(b.depth) .. ' +
      '\',"ships":\' .. tdom_iso.ships .. ' +
      '\',"errors":\' .. tdom_iso.errors .. \',"roomerrors":\' .. tdom_iso.roomerrors .. ' +
      '\',"goals":[\' .. table.concat(gls, ",") .. \']\' .. ' +
      '\',"padl":\' .. bp(padl) .. \',"padr":\' .. bp(padr) .. \',"padb":\' .. bp(padb) .. \',"pw":\' .. bp(pw) .. \',"ml":\' .. bp(ml) .. ' +
      '\',"discarded":\' .. (tdom_iso.discarded or 0) .. ' +
      '\',"preabsorbs":\' .. (tdom_iso.preabsorbs or 0) .. lte .. (tdom_iso.p1restore and \',"p1restore":1\' or "") .. ' +
      '(tdom_iso.p1float and \',"p1float":1\' or "") .. ' +
      '\',"floats":[\' .. table.concat(fls, ",") .. \']\' .. ' +
      '\',"lead":[\' .. table.concat(tdom_iso.lead or {}, ",") .. \']\' .. ' +
      '(tdom_iso.nat and (\',"nat":\' .. tdom_iso.nat) or "") .. ' +
      '\',"labels":[\' .. table.concat(labs, ",") .. \'],"toclines":[\' .. table.concat(tls, ",") .. ' +
      '\'],"events":[\' .. table.concat(evs, ",") .. \'],"shipitems":[\' .. table.concat(sis, ",") .. ' +
      '\'],"refs":[\' .. table.concat(rfs, ",") .. ' +
      '\'],"state":{\' .. table.concat(cnts, ",") .. ' +
      '\'},"items":[\' .. table.concat(items, ",") .. \']}\') ' +
      'f:close() ' +
      'tex.box[255] = b ' +
      'tex.hoffset = padl - IN tex.voffset = -IN ' +
      'tex.pagewidth = math.max((b.width or 0) + padl + padr, 65536) ' +
      'tex.pageheight = math.max((b.height or 0) + (b.depth or 0) + padb, 65536)}'
  );
  L.push('\\shipout\\box255');
  if (realOutput) {
    L.push('\\newcount\\TDOMisofl\\loop\\ifnum\\TDOMisofl<\\directlua{tex.write(tostring(tdom_iso.nfl or 0))}\\relax' +
      '\\advance\\TDOMisofl 1 \\directlua{tdom_iso_load_float(\\the\\TDOMisofl)}\\shipout\\box255 \\repeat');
  }
  L.push(END_RUN_TEX);
  return L.join('\n') + '\n';
}
