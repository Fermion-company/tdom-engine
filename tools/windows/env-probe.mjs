// How does TeX Live's LuaTeX on this platform see what Node hands it outside
// TeX source: an environment variable with non-ASCII text, a search path
// (TEXINPUTS) that names a non-ASCII folder, and the current directory?
// The engine passes paths all three ways. Prints one line per question and
// exits non-zero when LuaTeX does not get the bytes Node meant (UTF-8).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(os.tmpdir(), 'tdom-env-probe-'));
const folder = path.join(root, '日本語 フォルダ #1 &2');
mkdirSync(folder, { recursive: true });
writeFileSync(path.join(folder, 'probe-child.tex'), 'child\n');
const value = '日本語 フォルダ/値';
writeFileSync(path.join(root, 'probe.lua'), `
local function hex(s) return s and (s:gsub('.', function(c) return string.format('%02x', c:byte()) end)) or 'nil' end
print('ENV ' .. hex(os.getenv('TDOM_PROBE_VALUE')))
print('DIR ' .. hex(os.getenv('TDOM_PROBE_DIR')))
local f = io.open((os.getenv('TDOM_PROBE_DIR') or '?') .. '/probe-child.tex', 'rb')
print('OPEN_BY_ENV ' .. tostring(f ~= nil)); if f then f:close() end
kpse.set_program_name('lualatex')
print('KPSE ' .. tostring(kpse.find_file('probe-child.tex', 'tex')))
print('CWD ' .. hex(lfs.currentdir()))
local g = io.open('probe-child.tex', 'rb')
print('OPEN_RELATIVE ' .. tostring(g ~= nil)); if g then g:close() end
`);
const hex = (s) => Buffer.from(s, 'utf8').toString('hex');
const slash = (p) => p.replace(/\\/g, '/');
const run = spawnSync('lualatex', ['--luaonly', path.join(root, 'probe.lua')], {
  cwd: folder, encoding: 'utf8',
  env: { ...process.env, TDOM_PROBE_VALUE: value, TDOM_PROBE_DIR: slash(folder), TEXINPUTS: `${folder}${path.delimiter}` },
});
const out = Object.fromEntries(String(run.stdout).split(/\r?\n/).filter(Boolean).map((line) => {
  const at = line.indexOf(' ');
  return [line.slice(0, at), line.slice(at + 1)];
}));
const results = [
  ['an environment variable arrives as UTF-8', out.ENV === hex(value), out.ENV],
  ['a path in an environment variable opens the file', out.OPEN_BY_ENV === 'true', out.OPEN_BY_ENV],
  ['kpathsea finds a file through a non-ASCII TEXINPUTS folder', /probe-child\.tex$/.test(out.KPSE ?? ''), out.KPSE],
  ['the current directory is reported as UTF-8', out.CWD?.toLowerCase() === hex(slash(folder)).toLowerCase() || out.CWD?.toLowerCase() === hex(folder).toLowerCase(), out.CWD?.slice(0, 80)],
  ['a relative name opens in a non-ASCII current directory', out.OPEN_RELATIVE === 'true', out.OPEN_RELATIVE],
];
console.log(`platform ${process.platform}; folder ${folder}`);
for (const [what, ok, got] of results) console.log(`${ok ? 'yes' : 'NO '}  ${what}${ok ? '' : `  (got ${got})`}`);
if (run.status !== 0) console.log(String(run.stderr).slice(-600));
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
