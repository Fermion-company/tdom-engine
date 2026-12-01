// Which files of a conda-forge Poppler install the engine's three tools
// need on Windows, and which pinned packages own them: the DLLs reachable
// from pdftocairo/pdftotext/pdfinfo through PE import tables. Prints JSON in
// the shape of the TeX64 app's poppler-runtime-manifest target.
//   node tools/windows/poppler-closure.mjs C:\tdom-poppler [out.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXECUTABLES = ['pdftocairo.exe', 'pdftotext.exe', 'pdfinfo.exe'];

/** Names of the DLLs a PE file imports (normal and delay-load tables). */
export function peImports(file) {
  const b = fs.readFileSync(file);
  const pe = b.readUInt32LE(0x3c);
  if (b.readUInt32LE(pe) !== 0x4550) throw new Error(`not a PE file: ${file}`);
  const machine = b.readUInt16LE(pe + 4);
  const sections = b.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const magic = b.readUInt16LE(optional);
  const dirs = optional + (magic === 0x20b ? 112 : 96);
  const table = optional + b.readUInt16LE(pe + 20);
  const map = [];
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    map.push({ va: b.readUInt32LE(s + 12), size: Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), raw: b.readUInt32LE(s + 20) });
  }
  const at = (rva) => {
    const s = map.find((m) => rva >= m.va && rva < m.va + m.size);
    return s ? rva - s.va + s.raw : -1;
  };
  const text = (rva) => {
    const o = at(rva);
    if (o < 0) return null;
    let end = o;
    while (b[end]) end++;
    return b.toString('latin1', o, end);
  };
  const names = new Set();
  const importRva = b.readUInt32LE(dirs + 8);
  if (importRva) {
    for (let o = at(importRva); o >= 0 && b.readUInt32LE(o + 12); o += 20) names.add(text(b.readUInt32LE(o + 12)));
  }
  const delayRva = b.readUInt32LE(dirs + 13 * 8);
  if (delayRva) {
    for (let o = at(delayRva); o >= 0 && b.readUInt32LE(o + 4); o += 32) names.add(text(b.readUInt32LE(o + 4)));
  }
  names.delete(null);
  return { machine, imports: [...names] };
}

const isSystem = (name) => /^(api-ms-|ext-ms-)/i.test(name) ||
  fs.existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name));

function main() {
  const prefix = path.resolve(process.argv[2]);
  const outFile = process.argv[3] ? path.resolve(process.argv[3]) : null;
  const bin = path.join(prefix, 'Library', 'bin');
  const owners = new Map();
  const packages = new Map();
  for (const meta of fs.readdirSync(path.join(prefix, 'conda-meta')).filter((f) => f.endsWith('.json'))) {
    const info = JSON.parse(fs.readFileSync(path.join(prefix, 'conda-meta', meta), 'utf8'));
    const item = { name: info.name, version: info.version, build: info.build, sha256: info.sha256, license: info.license,
      file: path.basename(info.url || info.fn || ''), subdir: info.subdir };
    packages.set(info.name, item);
    for (const f of info.files ?? []) owners.set(f.toLowerCase().replace(/\\/g, '/'), item);
  }
  const needed = new Map();
  const system = new Set();
  const queue = [...EXECUTABLES];
  while (queue.length) {
    const name = queue.shift();
    const key = name.toLowerCase();
    if (needed.has(key)) continue;
    const file = path.join(bin, name);
    if (!fs.existsSync(file)) {
      if (isSystem(name)) { system.add(key); continue; }
      throw new Error(`unresolved import ${name}`);
    }
    const { machine, imports } = peImports(file);
    if (machine !== 0x8664) throw new Error(`${name} is not x64`);
    const owner = owners.get(`library/bin/${key}`);
    if (!owner) throw new Error(`no package owns ${name}`);
    needed.set(key, { name, bytes: fs.statSync(file).size, owner: owner.name });
    queue.push(...imports);
  }
  const used = [...new Set([...needed.values()].map((f) => f.owner))].sort().map((name) => packages.get(name));
  const result = {
    subdir: 'win-64',
    popplerVersion: packages.get('poppler')?.version,
    packages: used.map(({ name, version, build, sha256, license }) => ({ name, version, build, sha256, license })),
    packageFiles: used.map((item) => item.file),
    files: [...needed.values()].sort((a, b) => a.name.localeCompare(b.name)),
    totalBytes: [...needed.values()].reduce((sum, f) => sum + f.bytes, 0),
    systemImports: [...system].sort(),
    fontsConf: fs.existsSync(path.join(prefix, 'Library', 'etc', 'fonts', 'fonts.conf')),
    popplerData: fs.existsSync(path.join(prefix, 'Library', 'share', 'poppler')),
  };
  const json = JSON.stringify(result, null, 2);
  if (outFile) fs.writeFileSync(outFile, json + '\n');
  console.log(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
