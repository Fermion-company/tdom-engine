// The event stream of one viewer: when a viewer is cut off.
//
// A stalled viewer (suspended tab, slept laptop) must not have every patch
// kept for it in this process forever, so past a mark of waiting bytes its
// connection is dropped; EventSource connects again and takes the document
// anew. The mark alone does not tell a viewer that takes nothing from one
// that is keeping up, though: the pages of a long document being opened are
// written faster than the server's thread gets to hand them to the socket
// (130 pages: 8.6 MB waiting for a viewer that drained 2 MB in 19 ms
// whenever it was given the chance). A viewer cut off there showed no key
// for the three seconds until EventSource connected again, the first keys
// after opening a book among them.
//
// So past the mark a viewer is given the time a reconnect would cost it to
// take what was waiting. It is cut only where it has not: there, and only
// there, connecting again serves it better than what is queued for it.

export const EVENT_BUFFER_MARK = 8 * 1024 * 1024;
// How long EventSource waits before it connects again. The server says so
// itself (`retry:`), so that this is the wait and not a browser's default.
export const EVENT_RETRY_MS = 3000;

/**
 * Whether a viewer is cut off instead of being written to.
 * `behind`: what was kept for it by the call before (null: nothing).
 * `waiting`: bytes written for it and not yet taken by its socket;
 * `written`: every byte written for it so far.
 * Returns `{ cut, behind }`, `behind` to be kept for the next call.
 */
export function eventBacklog(behind, { waiting, written, now }) {
  if (waiting <= EVENT_BUFFER_MARK) return { cut: false, behind: null };
  // (it has taken all that was written when it was last looked at: looked at anew)
  if (!behind || written - waiting >= behind.owed) return { cut: false, behind: { at: now, owed: written } };
  return { cut: now - behind.at >= EVENT_RETRY_MS, behind };
}
