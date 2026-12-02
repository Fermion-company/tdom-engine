// Child processes and the daemon endpoint, per platform.
//
// On macOS and Linux this module is node:child_process itself and a loopback
// TCP port. On Windows it differs in four ways:
//  - a child gets no console window (the engine runs under a GUI host);
//  - `nice -n N cmd …` runs `cmd` below normal priority;
//  - no child is detached: libuv keeps an attached child in a job that
//    Windows ends with this process, and a resident root puts itself and
//    every clone made from it in a job that ends with the root
//    (tdomfork-win.c), so the whole resident tree goes with the engine;
//  - the daemon reaches the engine over a named pipe (Winsock does not work
//    in a cloned process, tdomfork-win.c);
//  - pdftotext and pdfinfo are taken from the directory pdftocairo is in:
//    TeX Live for Windows puts the xpdf tools of the same names on PATH, and
//    they are not Poppler's (other options, other output).
//  - Poppler's tools get paths relative to their working directory when a
//    path has characters outside ASCII (popplerPaths).
import * as cp from 'node:child_process';
import { closeSync, existsSync, openSync, realpathSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

export const WINDOWS = process.platform === 'win32';

function lower(child) {
  if (!child?.pid) return;
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already gone */ }
}

const POPPLER_SIBLINGS = new Set(['pdftotext', 'pdfinfo']);
const popplerDirs = new Map(); // PATH -> the directory of pdftocairo.exe, or null

function popplerDir(env) {
  const search = (env ?? process.env).PATH ?? (env ?? process.env).Path ?? '';
  if (!popplerDirs.has(search)) {
    const dirs = search.split(path.delimiter).map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
    popplerDirs.set(search, dirs.find((dir) => existsSync(path.join(dir, 'pdftocairo.exe'))) ?? null);
  }
  return popplerDirs.get(search);
}

// Poppler's tools open the output file (and some inputs) through the ANSI
// code page: a path with characters outside it, a user folder with a
// Japanese name on a system whose code page is not Japanese, cannot be
// opened. The work directory's own files have ASCII names, so the tools run
// in the first file's directory and get every path relative to it.
const POPPLER_TOOLS = new Set(['pdftocairo', 'pdftotext', 'pdfinfo']);

function popplerPaths(args, options) {
  const absolute = (arg) => typeof arg === 'string' && path.isAbsolute(arg);
  if (options?.cwd || !args.some((arg) => absolute(arg) && /[^\x20-\x7e]/.test(arg))) return [args, options];
  const base = path.dirname(args.find(absolute));
  const relative = args.map((arg) => (absolute(arg) ? path.relative(base, arg) || '.' : arg));
  if (relative.some((arg) => typeof arg === 'string' && /[^\x20-\x7e]/.test(arg))) return [args, options];
  return [relative, { ...options, cwd: base }];
}

// [file, args, options, lowered] as Windows runs them.
function adapt(file, args, options) {
  let lowered = false;
  if (file === 'nice' && args[0] === '-n') {
    [file, args, lowered] = [args[2], args.slice(3), true];
  }
  if (POPPLER_TOOLS.has(file)) [args, options] = popplerPaths(args, options);
  if (POPPLER_SIBLINGS.has(file)) {
    const dir = popplerDir(options?.env);
    const sibling = dir && path.join(dir, `${file}.exe`);
    if (sibling && existsSync(sibling)) file = sibling;
  }
  return [file, args, { ...options, windowsHide: true, detached: false }, lowered];
}

function shape(args, options, callback) {
  if (typeof args === 'function') return [[], {}, args];
  if (!Array.isArray(args)) return [[], args ?? {}, typeof options === 'function' ? options : callback];
  if (typeof options === 'function') return [args, {}, options];
  return [args, options ?? {}, callback];
}

function winSpawn(file, args, options) {
  const [a, o] = shape(args, options);
  const [f, aa, oo, lowered] = adapt(file, a, o);
  const child = cp.spawn(f, aa, oo);
  if (lowered) lower(child);
  return child;
}

function winExecFile(file, args, options, callback) {
  const [a, o, cb] = shape(args, options, callback);
  const [f, aa, oo, lowered] = adapt(file, a, o);
  const child = cp.execFile(f, aa, oo, cb);
  if (lowered) lower(child);
  return child;
}
const execFileOriginalP = promisify(cp.execFile);
winExecFile[promisify.custom] = (file, args, options) => {
  const [a, o] = shape(args, options);
  const [f, aa, oo, lowered] = adapt(file, a, o);
  const promise = execFileOriginalP(f, aa, oo);
  if (lowered) lower(promise.child);
  return promise;
};

function winExecFileSync(file, args, options) {
  const [a, o] = shape(args, options);
  const [f, aa, oo] = adapt(file, a, o);
  return cp.execFileSync(f, aa, oo);
}

export const spawn = WINDOWS ? winSpawn : cp.spawn;
export const execFile = WINDOWS ? winExecFile : cp.execFile;
export const execFileSync = WINDOWS ? winExecFileSync : cp.execFileSync;

/** A path TeX reported (the recorder's file list, SyncTeX inputs), resolved
 * the way Node spells paths. TeX Live for Windows writes the drive letter in
 * lower case (`d:/work/main.tex`) while every path Node hands out has it in
 * upper case: without this the engine does not recognise its own files. */
export function resolveTexPath(base, reported) {
  const resolved = reported === undefined ? path.resolve(base) : path.resolve(base, reported);
  return WINDOWS ? resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : resolved;
}

/** Windows: resolves once no process has `file` open any more (bounded).
 * A TeX process that was just ended keeps its files, and its working
 * directory, for a few more milliseconds, and nothing that has them open
 * lets them be removed or renamed. Every process of a resident tree holds
 * the root's log, so the log tells when the whole tree has let go: the probe
 * renames it and renames it back, which only works once nobody has it open.
 * Elsewhere, and when the file is not there, this resolves at once. */
export async function releasedByProcesses(file, limitMs = 3000, library = null) {
  if (!WINDOWS) return;
  const probe = `${file}.released`;
  for (const until = Date.now() + limitMs; ;) {
    try {
      if (existsSync(file)) {
        renameSync(file, probe);
        renameSync(probe, file);
      }
      // (a library a process still has loaded can be renamed but not opened
      // for writing: the fork library is the last thing an ending process holds)
      if (library && existsSync(library)) closeSync(openSync(library, 'r+'));
      return;
    } catch {
      if (Date.now() >= until) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

/** A TeX main file as a command-line argument, for a run with
 * -output-directory `outputDir`. The first line of a run is tokenized like
 * any TeX text, and the engine's work directory is under the user's folder,
 * which can hold anything: a `~` there is an active character (a Windows
 * short name), a `%` a comment, a brace a group, two spaces one. So a main
 * file that lies in the output directory is named by its bare name: LuaTeX
 * looks for an input file in the output directory first, and the directory
 * reaches it as an option, which TeX never tokenizes. The name TeX reports
 * (log, recorder, SyncTeX) is the same full path as before.
 * A file elsewhere goes in as given (web2c quotes an existing file's name);
 * on Windows by its long name with forward slashes, quoted when it has a
 * space. */
export function texMainFile(file, outputDir = null) {
  if (outputDir && path.resolve(path.dirname(file)) === path.resolve(outputDir)) return path.basename(file);
  if (!WINDOWS) return file;
  let long = file;
  try { long = realpathSync.native(file); } catch { /* not there yet: as given */ }
  const name = long.replace(/\\/g, '/');
  return /\s/.test(name) ? `"${name}"` : name;
}

/** Where a net.Server for resident daemons listens. */
export function daemonListenArgs() {
  if (!WINDOWS) return [0, '127.0.0.1'];
  return [`\\\\.\\pipe\\tdom-${process.pid}-${randomBytes(8).toString('hex')}`];
}

/** The Lua expression a driver hands to the daemon's boot for that server:
 * a port number, or on Windows the pipe's name (with forward slashes: the
 * driver is TeX source). */
export function daemonEndpointLua(server) {
  const address = server.address();
  if (typeof address === 'string') return `'${address.replace(/\\/g, '/')}'`;
  return String(address.port);
}
