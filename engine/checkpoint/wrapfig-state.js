/**
 * wrapfig's wrapping as part of a block's exit state.
 *
 * A `wrapfigure` (or `wraptable`) narrows the lines beside it: those of its
 * own paragraph and of the paragraphs after it, until the figure's height is
 * used up. What carries that from one paragraph to the next is state the
 * package keeps: the count of lines still to narrow (\c@WF@wrappedlines), by
 * how much (\WF@adjlw, \WF@adjtlm, \WF@wrapil), and hooks it puts on \par,
 * \everypar and \parshape without \global (\WF@startfloating,
 * \WF@startwrapping).
 *
 * The block that holds the environment is typeset on its own
 * (rescue-classifier.js OUTPUT_HIJACK_RE), and the chain goes on from an
 * @state job that never ran it: the paragraphs after it were set at the full
 * measure, where LuaLaTeX narrows them, and everything after them stood
 * higher on the page than in print. So the wrapping is part of the exit
 * state, like the column mode: every job reports it (daemon.lua, and
 * tex-templates.js for a block typeset on its own), it stands in the state
 * vector (galley-adoption.js exitStateVec), and whatever seeds its state from
 * a vector puts it back with the package's own macros (wrapfigStateTex).
 *
 * Reported: three numbers while \parshape is wrapfig's (the package's own
 * test for "wrapping now"), zeros otherwise.
 *
 * Not carried: a figure the package holds back for a later paragraph (an
 * upper-case placement that did not fit): it is a box of the run that typeset
 * the block, and no number stands for it.
 */

export const WRAPFIG_STATE = ['tdom@wflines', 'tdom@wfadjlw', 'tdom@wfadjtlm'];

/** The wrapping a state vector holds, by name ({} from a vector without it). */
export function wrapfigStateOfVec(vec, counters) {
  // [...counters, tdom@twocolumn, tdom@columnwidth, <these three>, tdom@pd, tdom@nobreak, tdom@ls]
  const at = counters.length + 2;
  if (!Array.isArray(vec) || vec.length < at + WRAPFIG_STATE.length + 3) return {};
  return Object.fromEntries(WRAPFIG_STATE.map((name, i) => [name, vec[at + i] ?? 0]));
}

/**
 * TeX that starts the wrapping `state` holds in a run that has none in
 * progress ('' when the state holds none). Read under \makeatletter, in
 * vertical mode at the level the next paragraph starts at. The start is the
 * package's own, with the line count handed over as the environment's
 * optional argument would (\WF@wli, which \WF@startwrapping counts one line
 * up from).
 */
export function wrapfigStartTex(state) {
  const sp = (name) => Math.round(Number(state?.[name]) || 0);
  const lines = sp('tdom@wflines');
  const adjlw = sp('tdom@wfadjlw');
  const adjtlm = sp('tdom@wfadjtlm');
  if (!(lines > 1)) return '';
  return '\\ifcsname WF@startwrapping\\endcsname' +
    `\\gdef\\WF@wli{${lines - 1}}\\gdef\\WF@adjlw{${adjlw}sp}\\gdef\\WF@adjtlm{${adjtlm}sp}` +
    // (the indentation and length of a narrowed line, as \WF@putfigmaybe writes them)
    `\\xdef\\WF@wrapil{\\the\\dimexpr${adjtlm}sp\\relax\\the\\dimexpr\\hsize-${adjlw}sp\\relax}` +
    // wrapfig's \par counts the lines of the paragraph it ends off the
    // wrapping and leaves \prevgraf at 0 (\WF@mypar); so must the start, or
    // the next \par, in vertical mode, counts the lines of whatever paragraph
    // the run last ended (the one before the figure's block) a second time
    '\\WF@startfloating\\WF@startwrapping\\prevgraf\\z@\\fi';
}

/**
 * TeX that leaves wrapfig's wrapping as `state` holds it, whatever the run
 * held before (a checkpoint of another lineage, a job that never ran the
 * block): \WF@finale ends a wrapping in progress and does nothing without
 * one. Read as wrapfigStartTex is.
 */
export function wrapfigStateTex(state) {
  return '\\ifcsname WF@finale\\endcsname\\global\\c@WF@wrappedlines\\z@\\WF@finale\\fi' + wrapfigStartTex(state);
}

/**
 * TeX that reports the wrapping at the end of a block to the Lua function
 * `fn(name, value)`. Read under any category codes (no `@` name is written
 * as a control word); nothing is reported without the package or outside a
 * wrapping, and the vector reads that as zeros.
 */
export function wrapfigStateReportTex(fn) {
  return '\\ifcsname WF@fudgeparshape\\endcsname' +
    '\\expandafter\\ifx\\csname WF@fudgeparshape\\endcsname\\parshape' +
    `\\directlua{${fn}('tdom@wflines',\\number\\csname c@WF@wrappedlines\\endcsname) ` +
    `${fn}('tdom@wfadjlw',\\number\\dimexpr\\csname WF@adjlw\\endcsname\\relax) ` +
    `${fn}('tdom@wfadjtlm',\\number\\dimexpr\\csname WF@adjtlm\\endcsname\\relax)}` +
    '\\fi\\fi';
}
