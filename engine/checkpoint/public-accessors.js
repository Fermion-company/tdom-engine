import { collectionFaceFile } from './font-collection.js';
import { existsSync, readFileSync } from 'node:fs';
import { glyphIndexFont } from './glyph-fonts.js';
import { programFontFile } from './font-outlines.js';

export function source(store, file) {
  return store.get(file);
}

export function displayLists(pages) {
  return pages.map((p) => p.dl);
}

export function geometry(geo) {
  return geo;
}

export function fontFile(fontFiles, key) {
  if (!fontFiles.has(key)) return programFontFile(key);
  const p = fontFiles.get(key);
  if (p && typeof p === 'object') {
    const face = collectionFaceFile(p.collection, p.face);
    return face && glyphIndexFont(face);
  }
  if (!p || !existsSync(p)) return null;
  return glyphIndexFont(readFileSync(p));
}

export function fontManifest(fontFiles) {
  return [...fontFiles.keys()];
}

export function chunkSvg(chunks, id) {
  return chunks.get(id)?.svg ?? null;
}
