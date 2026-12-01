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
//    in a cloned process, tdomfork-win.c).
import * as cp from 'node:child_process';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

export const WINDOWS = process.platform === 'win32';

function lower(child) {
  if (!child?.pid) return;
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already gone */ }
}

// [file, args, options, lowered] as Windows runs them.
function adapt(file, args, options) {
  let lowered = false;
  if (file === 'nice' && args[0] === '-n') {
    [file, args, lowered] = [args[2], args.slice(3), true];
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
