import { appendFileSync } from 'node:fs';

// TDOM_TRACE_REOPEN=<file>: where an opening preview's time goes, one JSON
// line per step (tex64-internal #152).
const file = process.env.TDOM_TRACE_REOPEN;
export const trace = file ? (what, fields = {}) => {
  try { appendFileSync(file, JSON.stringify({ t: Date.now(), what, ...fields }) + '\n'); } catch { /* a trace changes nothing */ }
} : null;
