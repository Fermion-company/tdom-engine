// The checkpoint and shipping trees share one verified LuaTeX fork shim.
import { execFile } from '../proc.js';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const CLT_SDKS = '/Library/Developer/CommandLineTools/SDKs';
const pendingBoots = new Map();
// the libraries this process has loaded in LuaTeX, as they lay on the disk
const CHECKED = new Map();

export class ShimUnavailableError extends Error {
  constructor(ctx) {
    // A Windows user has no compiler: that gcc, clang and cc are not there
    // says nothing about why the packaged library could not be used.
    const failures = ctx.attempts.filter(({ error }) => error);
    const told = ctx.platform === 'win32'
      ? failures.findLast(({ kind }) => kind !== 'compile') ?? failures.at(-1) : failures.at(-1);
    super(ctx.luatexBits === 32
      ? 'The real-time preview needs the 64-bit LuaTeX of TeX Live 2023 or later; this TeX has the 32-bit one.'
      : told?.error || 'tdomfork.so unavailable');
    this.name = 'ShimUnavailableError';
    this.code = 'TDOM_SHIM_UNAVAILABLE';
    this.platform = ctx.platform;
    this.arch = ctx.arch;
    this.sourceHash = ctx.sourceHash;
    this.attempts = ctx.attempts;
    // why, for a host that tells it in the user's language
    this.reason = ctx.luatexBits === 32 ? 'luatex-32bit' : null;
  }
}

function context(options) {
  const ctx = {
    fs, exec: execFileP, env: process.env, platform: process.platform, arch: process.arch,
    sourceDir: DIR, log: (line) => console.error(`[tdom-shim] ${line}`), now: Date.now,
    ...options, attempts: [],
  };
  // Windows clones the process with ntdll instead of fork(): another source,
  // the same Lua API. The library keeps the name tdomfork.so there as well
  // (LoadLibrary takes a full path with any extension), so the daemons and
  // the file lists that name it are the same on every platform.
  ctx.src = path.join(ctx.sourceDir, ctx.platform === 'win32' ? 'tdomfork-win.c' : 'tdomfork.c');
  ctx.sourceHash = createHash('sha256').update(ctx.fs.readFileSync(ctx.src)).digest('hex');
  ctx.deadline = ctx.now() + 60_000;
  return ctx;
}

async function attempt(ctx, kind, target, fn) {
  const record = { kind, target, ok: false };
  ctx.log(`${kind}: ${target}`);
  try {
    const result = await fn();
    record.ok = true;
    ctx.log(`${kind}: ${target}: ok`);
    return result;
  } catch (error) {
    record.error = String(error.stderr || error.stdout || error.message || error).trim().slice(-8192);
    ctx.log(`${kind}: ${target}: ${record.error}`);
    throw error;
  } finally {
    ctx.attempts.push(record);
  }
}

function timeout(ctx, limit) {
  const remaining = ctx.deadline - ctx.now();
  if (remaining <= 0) throw new Error('tdomfork.so build timed out');
  return Math.min(remaining, limit);
}

async function verify(ctx, so) {
  let probe = path.join(ctx.sourceDir, 'forkshim-probe.lua');
  // Windows: like the library, the probe is read from the work directory. In
  // a Store package it lies under WindowsApps, which a TeX that is no part of
  // the package may not be let into.
  const copied = ctx.platform === 'win32' ? `${so}.probe.lua` : null;
  if (copied) {
    ctx.fs.copyFileSync(probe, copied);
    probe = copied;
  }
  let result;
  try {
    result = await ctx.exec('lualatex', ['--luaonly', probe, so], {
      // (the first LuaTeX after a start of Windows waits for the virus scan)
      env: ctx.env, timeout: timeout(ctx, copied ? 20_000 : 5000), killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
  } catch (error) {
    // TeX Live for Windows was 32-bit up to 2022, and no 64-bit library loads there.
    if (/^TDOM_SHIM_LUATEX_BITS 32\r?$/m.test(String(error.stdout ?? ''))) ctx.luatexBits = 32;
    throw error;
  } finally {
    if (copied) ctx.fs.rmSync(copied, { force: true });
  }
  if (!String(result.stdout).split(/\r?\n/).includes('TDOM_SHIM_OK')) {
    throw new Error(`tdomfork.so load verification failed: ${result.stdout || result.stderr || so}`);
  }
}

async function stamped(ctx, so, kind) {
  if (!ctx.fs.existsSync(so)) return false;
  try {
    await attempt(ctx, kind, so, async () => {
      if (ctx.fs.readFileSync(`${so}.sha256`, 'utf8').trim() !== ctx.sourceHash) {
        throw new Error('tdomfork.c hash mismatch');
      }
      await verify(ctx, so);
    });
    return true;
  } catch { return false; }
}

// The stamp alone: the library was built from the current source.
async function stampMatches(ctx, so, kind) {
  if (!ctx.fs.existsSync(so)) return false;
  try {
    await attempt(ctx, kind, so, async () => {
      if (ctx.fs.readFileSync(`${so}.sha256`, 'utf8').trim() !== ctx.sourceHash) {
        throw new Error('tdomfork source hash mismatch');
      }
    });
    return true;
  } catch { return false; }
}

async function* sdkCandidates(ctx) {
  // SDKROOT is an explicit toolchain choice. Never silently replace it.
  yield ctx.env.SDKROOT || null;
  if (ctx.platform !== 'darwin' || ctx.env.SDKROOT) return;
  const seen = new Set();
  for (const [command, args] of [
    ['xcrun', ['--sdk', 'macosx', '--show-sdk-path']],
    ['xcode-select', ['-p']],
  ]) {
    try {
      const result = await attempt(ctx, 'sdk-discovery', command, () => ctx.exec(command, args, {
        env: ctx.env, timeout: timeout(ctx, 2000), killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      }));
      const root = String(result.stdout).trim();
      const sdk = command === 'xcrun' ? root : path.join(root, 'Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk');
      if (root && !seen.has(sdk) && ctx.fs.existsSync(sdk)) {
        seen.add(sdk);
        yield sdk;
      }
    } catch { /* try the next SDK source */ }
  }
  let versions = [];
  try { versions = ctx.fs.readdirSync(CLT_SDKS).filter(name => /^MacOSX\d+(?:\.\d+)*\.sdk$/.test(name)); }
  catch { /* Command Line Tools need not be installed */ }
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const name of versions) {
    const sdk = path.join(CLT_SDKS, name);
    if (!seen.has(sdk)) yield sdk;
  }
}

// A Windows user has no C compiler: the packaged library is the normal case
// there, and this build serves packaging and development machines (MinGW).
async function compileWindows(ctx, pending, validate) {
  // (whatever a compiler here makes is for this machine, not for a 32-bit TeX)
  if (ctx.luatexBits === 32) throw new ShimUnavailableError(ctx);
  for (const compiler of ['gcc', 'clang', 'cc']) {
    try {
      await attempt(ctx, 'compile', compiler, async () => {
        await ctx.exec(compiler, ['-O2', '-shared', '-static-libgcc', '-o', pending, ctx.src], {
          env: ctx.env, timeout: timeout(ctx, 30_000), killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
        });
        if (validate) await verify(ctx, pending);
      });
      return;
    } catch {
      ctx.fs.rmSync(pending, { force: true });
      if (ctx.now() >= ctx.deadline) break;
    }
  }
  throw new ShimUnavailableError(ctx);
}

async function compile(ctx, pending, validate) {
  if (ctx.platform === 'win32') return compileWindows(ctx, pending, validate);
  for await (const sdk of sdkCandidates(ctx)) {
    try {
      await attempt(ctx, 'compile', sdk || 'default', async () => {
        const args = ctx.platform === 'darwin'
          ? ['-O2', '-shared', '-undefined', 'dynamic_lookup', '-arch', ctx.arch === 'x64' ? 'x86_64' : ctx.arch, '-o', pending, ctx.src]
          : ['-O2', '-shared', '-fPIC', '-o', pending, ctx.src];
        await ctx.exec('cc', args, {
          env: sdk ? { ...ctx.env, SDKROOT: sdk } : ctx.env,
          timeout: timeout(ctx, 15_000), killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
        });
        if (validate) await verify(ctx, pending);
      });
      return;
    } catch {
      ctx.fs.rmSync(pending, { force: true });
      if (ctx.now() >= ctx.deadline) break;
    }
  }
  throw new ShimUnavailableError(ctx);
}

function publish(ctx, pending, so) {
  // A persistent cache survives app updates. Publish only complete, checked
  // bytes, and publish the source stamp last so interrupted writes miss cache.
  ctx.fs.rmSync(`${so}.sha256`, { force: true });
  ctx.fs.renameSync(pending, so);
  ctx.fs.writeFileSync(`${so}.sha256`, ctx.sourceHash + '\n');
}

// What says that a library is still the one that was checked.
function identity(ctx, so) {
  try {
    const { ino, size, mtimeMs } = ctx.fs.statSync(so);
    return [ctx.sourceHash, ctx.env.PATH, ino, size, mtimeMs].join(' ');
  } catch { return null; }
}

async function obtainShim(workDir, options) {
  const ctx = context(options);
  const so = path.join(workDir, 'tdomfork.so');
  // A root boots at every open and every move between chapters, and each used
  // to wait for the same library to be loaded once more in a LuaTeX of its
  // own (0.2 s, twice that on a busy machine).
  const checked = options.checked ?? CHECKED;
  const known = checked.get(so);
  if (known && known === identity(ctx, so)) return so;
  checked.delete(so);
  await obtain(ctx, so);
  const now = identity(ctx, so);
  if (now) checked.set(so, now);
  return so;
}

async function obtain(ctx, so) {
  const prebuilt = path.join(ctx.sourceDir, 'prebuilt', `tdomfork-${ctx.platform}-${ctx.arch}.so`);
  const pending = `${so}.tmp-${process.pid}-${randomUUID()}`;
  try {
    // Windows cannot replace a library a running process has loaded (the
    // tree a reboot is about to end still holds it): a checked cache of the
    // current source is used as it is.
    if (ctx.platform === 'win32' && await stamped(ctx, so, 'cache')) return so;
    // The packaged library is loaded where it lies only off Windows. In a
    // Store package it lies under WindowsApps, and LuaTeX (TeX Live's, not a
    // file of the package) may read there but not load a library: "Access is
    // denied", and a user has no compiler to fall back on. On Windows its
    // stamp is checked there and the copy in the work directory is loaded.
    if (ctx.platform === 'win32' ? await stampMatches(ctx, prebuilt, 'prebuilt') : await stamped(ctx, prebuilt, 'prebuilt')) {
      try {
        await attempt(ctx, 'install', prebuilt, async () => {
          ctx.fs.copyFileSync(prebuilt, pending);
          await verify(ctx, pending);
          publish(ctx, pending, so);
        });
        return so;
      } catch { /* a verified cache may still be usable */ }
    }
    if (await stamped(ctx, so, 'cache')) return so;
    ctx.fs.rmSync(so, { force: true });
    ctx.fs.rmSync(`${so}.sha256`, { force: true });
    await compile(ctx, pending, true);
    publish(ctx, pending, so);
    return so;
  } catch (error) {
    if (error instanceof ShimUnavailableError) throw error;
    ctx.attempts.push({ kind: 'install', target: so, ok: false, error: error.message });
    throw new ShimUnavailableError(ctx);
  } finally {
    ctx.fs.rmSync(pending, { force: true });
  }
}

export async function ensureShim(workDir, options = {}) {
  const key = path.resolve(workDir);
  if (pendingBoots.has(key)) return pendingBoots.get(key);
  const pending = obtainShim(key, options);
  pendingBoots.set(key, pending);
  try { return await pending; }
  finally { pendingBoots.delete(key); }
}

// Packaging runners need a C toolchain, but need not install TeX. Each
// shipped library is still probed in the user's actual LuaTeX before use.
export async function buildPrebuiltShim(options = {}) {
  const ctx = context(options);
  // The runner's OS must not become the minimum OS for the shipped shim.
  // macOS 11 is the first arm64 release; these APIs are available there.
  if (ctx.platform === 'darwin') ctx.env = {
    ...ctx.env, MACOSX_DEPLOYMENT_TARGET: ctx.env.MACOSX_DEPLOYMENT_TARGET || '11.0',
  };
  const dir = path.join(ctx.sourceDir, 'prebuilt');
  const so = path.join(dir, `tdomfork-${ctx.platform}-${ctx.arch}.so`);
  ctx.fs.mkdirSync(dir, { recursive: true });
  const pending = `${so}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await compile(ctx, pending, false);
    publish(ctx, pending, so);
    return so;
  } finally { ctx.fs.rmSync(pending, { force: true }); }
}
