// \subfile{dir/chapter} (subfiles.sty) reads a chapter that is also a
// document of its own. In the main document only the text between the
// chapter's \begin{document} and \end{document} is typeset, inside a group,
// with the chapter's folder first on the input and graphics paths (the
// package does this with \subimport). The engine expands the chapter into
// ordinary blocks; the first and last block carry the group and the paths.

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPathInside } from '../project-inputs.js';

/** Offsets of the chapter body: after the first \begin{document}, before the
 * last \end{document}. A commented-out line never counts; a complete
 * document printed inside the chapter as an example lies between the two. */
export function documentBodyRange(text) {
  const begin = /^[^%\n]*?\\begin\s*\{document\}/m.exec(text);
  if (!begin) return null;
  const start = begin.index + begin[0].length;
  let end = -1;
  for (const match of text.matchAll(/^([^%\n]*?)\\end\s*\{document\}/gm)) {
    const at = match.index + match[1].length;
    if (at >= start) end = at;
  }
  return end >= start ? { start, end } : { start, end: text.length };
}

/** A folder as TeX reads it on \input@path, or null. \detokenize makes
 * every character of the name a plain one, the ~ of iCloud Drive's
 * com~apple~CloudDocs too, and a space stays a space. A name the line itself
 * would not carry (a comment sign, a brace, two spaces in a row) goes
 * without the path entry: the group still opens and closes, and files are
 * found through the project root. */
export function folderTeX(dir, sep = path.sep) {
  if (typeof dir !== 'string' || dir === '') return null;
  const name = sep === '\\' ? dir.replaceAll(sep, '/') : dir;
  return /[\\%#{}"\t\r\n]|\^\^| {2}|^ /.test(name) ? null : `\\detokenize{${name}}`;
}

// \documentclass drops the spaces of its option and reads it as TeX does.
const optionSafe = (name) => name !== '' && !/[\\%#{}~^&$,=\[\]\s]/.test(name);

/** The paths \subimport sets for the body of a chapter in `dir`. */
export function importPathTeX(dir) {
  const folder = folderTeX(dir);
  if (!folder) return '';
  return '\\makeatletter' +
    `\\protected@xdef\\import@path{${folder}}` +
    '\\protected@edef\\input@path{{\\import@path}\\@ifundefined{input@path}{}{\\input@path}}' +
    '\\protected@edef\\Ginput@path{{\\import@path}\\@ifundefined{Ginput@path}{}{\\Ginput@path}}' +
    '\\makeatother ';
}

/** \subfile's \begingroup and the paths of a chapter in `dir`. */
export function subfileGroupOpen(dir) {
  return '\\begingroup\\makeatletter\\ifdefined\\import@path\\let\\tdom@sf@old\\import@path' +
    '\\else\\let\\tdom@sf@old\\@empty\\let\\import@path\\@empty\\fi\\makeatother ' +
    importPathTeX(dir);
}

/** Restore the global path and close the chapter's group. */
export function subfileGroupClose() {
  return '\\makeatletter\\global\\let\\import@path\\tdom@sf@old\\makeatother\\endgroup ';
}

/** Before the chapter's first block (block-flag form). */
export function subfileOpenTeX(block) {
  return block?.subfileStart ? subfileGroupOpen(block.importDir) : '';
}

/** After the chapter's last block: restore the global path, close the group. */
export function subfileCloseTeX(block) {
  return block?.subfileEnd ? '\n' + subfileGroupClose() : '';
}

const isFile = (file) => { try { return statSync(file).isFile(); } catch { return false; } };
const OWN_NAME = /\\(?:documentclass|LoadClass|usepackage|RequirePackage|input|include|subfile|subfileinclude|InputIfFileExists|includegraphics)\s*(?:\[[^\]]*\])?\s*\{\s*(\.\.?\/[^{}]*?)\s*\}/g;
const CHAPTER_CLASS = /^([^%\n]*?\\documentclass\s*\[\s*)([^\]\s]+)(\s*\]\s*\{subfiles\})/m;

/** The file a chapter opened as the document names as its book
 * (\documentclass[../book]{subfiles}), as a path in the project, or null. */
export function bookOfChapter(preamble, { docDir, sourceDir = docDir } = {}) {
  const named = docDir && CHAPTER_CLASS.exec(preamble)?.[2];
  if (!named) return null;
  for (const folder of /^\.\.?\//.test(named) ? [sourceDir] : [sourceDir, docDir]) {
    const base = path.resolve(folder, named);
    const file = [`${base}.tex`, base].find(isFile);
    if (file && isPathInside(docDir, file)) return file;
  }
  return null;
}

/**
 * `preamble` as TeX has to read it when the document sits in a subfolder of
 * the project. TeX looks for ../name from the folder it runs in, never along
 * TEXINPUTS, and the engine's TeX runs in its own work folder. So the book of
 * a chapter is named from the project, and the document's folder goes on
 * LaTeX's \input@path when `source` names a file of its own that way. The
 * line numbers stay.
 */
export function preambleFromFolder(preamble, source, { docDir, sourceDir = docDir } = {}) {
  if (!docDir || path.resolve(sourceDir) === path.resolve(docDir) || !isPathInside(docDir, sourceDir)) return preamble;
  const folder = path.relative(docDir, sourceDir).split(path.sep).join('/');
  const searched = folderTeX(`${folder}/`);
  if (!searched) return preamble;
  // (\graphicspath in the preamble sets a list of its own)
  const search = (rest) => `\\makeatletter\\edef\\input@path{{${searched}}${rest}}` +
    `\\AtBeginDocument{\\@ifundefined{Ginput@path}{}{\\edef\\Ginput@path{{${searched}}\\Ginput@path}}}\\makeatother `;
  const book = bookOfChapter(preamble, { docDir, sourceDir });
  if (book) {
    const name = path.relative(docDir, book).split(path.sep).join('/').replace(/\.tex$/, '');
    // (a file of that name beside the chapter would be found first)
    const own = existsSync(path.join(sourceDir, `${name}.tex`));
    if (!optionSafe(own ? folder : name)) return preamble;
    return preamble.replace(CHAPTER_CLASS, (_all, head, named, tail) => {
      return `${head}${own ? `${folder}/${named}` : name}${tail}${search('\\input@path')}`;
    });
  }
  const own = [...source.matchAll(OWN_NAME)].some(([, name]) => {
    const there = (base) => [name, `${name}.tex`, `${name}.sty`, `${name}.cls`, `${name}.pdf`, `${name}.png`, `${name}.jpg`]
      .some((file) => isFile(path.resolve(base, file)));
    return there(sourceDir) && !there(docDir);
  });
  return own ? search('') + preamble : preamble;
}
