// eventBacklog — when a viewer's event stream is cut off.
// The server dropped a viewer whenever more than the mark was waiting for
// it. Opening a long document writes its pages faster than the server's
// thread hands them to the socket, so a viewer that was keeping up was
// dropped too, and showed no key for the three seconds EventSource takes to
// connect again. Past the mark a viewer now has that long to take what was
// waiting; only one that has not is cut.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventBacklog, EVENT_BUFFER_MARK, EVENT_RETRY_MS } from '../engine/event-backlog.js';

const MB = 1024 * 1024;

/** One viewer: events of `size` written at `times`, its socket taking
 * `rate` bytes per ms from `takesFrom` on. Returns when it was cut (or null). */
function session({ times, size, rate, takesFrom = 0 }) {
  let behind = null;
  let written = 0;
  let taken = 0;
  let last = times[0];
  for (const now of times) {
    taken = Math.min(written, taken + Math.max(0, now - Math.max(last, takesFrom)) * rate);
    last = now;
    const state = eventBacklog(behind, { waiting: written - taken, written, now });
    if (state.cut) return now;
    behind = state.behind;
    written += size;
  }
  return null;
}

test('under the mark nothing is kept and nothing is cut', () => {
  assert.deepEqual(eventBacklog(null, { waiting: EVENT_BUFFER_MARK, written: 50 * MB, now: 0 }), { cut: false, behind: null });
  assert.deepEqual(eventBacklog({ at: 0, owed: 1 }, { waiting: 0, written: 50 * MB, now: 9e9 }), { cut: false, behind: null });
});

test('a viewer that is keeping up is not cut when a long document is written at once', () => {
  // 130 pages of 0.7 MB within two seconds, the socket draining only now
  // and then (the server's thread is busy writing): the backlog passes the
  // mark, and is gone as soon as the thread yields.
  const times = Array.from({ length: 130 }, (_, index) => index * 15);
  assert.equal(session({ times, size: 0.7 * MB, rate: 0.03 * MB }), null);
  // the same pages and a socket that takes nothing while they are written,
  // then everything within a second
  const burst = [...times, 2500, 2600, 6000, 9000];
  assert.equal(session({ times: burst, size: 0.7 * MB, rate: 100 * MB, takesFrom: 2000 }), null);
});

test('a viewer that takes nothing is cut once a reconnect would have served it sooner', () => {
  // a key every 100 ms, 200 KiB each, nobody reading
  const key = 200 * 1024;
  const times = Array.from({ length: 400 }, (_, index) => index * 100);
  const cut = session({ times, size: key, rate: 0 });
  const pastMark = times.find((now) => (now / 100) * key > EVENT_BUFFER_MARK);
  assert.ok(cut !== null, 'it is cut');
  assert.ok(cut >= pastMark + EVENT_RETRY_MS, 'not before it had the time of a reconnect');
  assert.ok(cut <= pastMark + EVENT_RETRY_MS + 100, 'and at the first event after that');
});

test('a viewer that reads slower than the events come is cut; one that catches up is looked at anew', () => {
  const times = Array.from({ length: 600 }, (_, index) => index * 100);
  // 2 MB/s written, 0.5 MB/s taken: what waited a reconnect ago is still waiting
  assert.ok(session({ times, size: 0.2 * MB, rate: 0.0005 * MB }) !== null);
  // behind for a while, then faster than the events: never a reconnect behind
  let behind = null;
  let state = eventBacklog(behind, { waiting: 9 * MB, written: 20 * MB, now: 0 });
  assert.deepEqual(state, { cut: false, behind: { at: 0, owed: 20 * MB } });
  behind = state.behind;
  state = eventBacklog(behind, { waiting: 9 * MB, written: 24 * MB, now: 1000 });
  assert.deepEqual(state, { cut: false, behind }, 'taken 15 of the 20 MB owed: still within its time');
  state = eventBacklog(behind, { waiting: 8.5 * MB, written: 30 * MB, now: 2900 });
  assert.deepEqual(state, { cut: false, behind: { at: 2900, owed: 30 * MB } }, 'took what was owed: a new reckoning');
  state = eventBacklog(state.behind, { waiting: 9 * MB, written: 31 * MB, now: 2900 + EVENT_RETRY_MS });
  assert.equal(state.cut, true, 'and cut where it then takes no more of it');
});
