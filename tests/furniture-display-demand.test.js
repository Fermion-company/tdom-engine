// tex64-internal #139: the viewer asks the engine for the exact page of the
// revision it shows (canonical display demand) and releases the request once
// its paper is complete. A sheet in sight whose resident list does not
// describe its head or foot (display-list.js hfUnknown) is not complete: its
// body is, the furniture still comes from the exact page. Released with the
// body, the next compile fell back to the authority's cadence and the
// booklet's head and foot came about a minute later than in v0.1.32. An
// opening nobody has edited asks as v0.1.32 did. The viewer's own commit
// code runs here; only the DOM is faked (tests/helpers/provisional-viewer.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provisionalViewer, pageList } from './helpers/provisional-viewer.js';

function commitWith({ hfUnknown, edited, exactShown = false }) {
  const pages = [pageList(1), pageList(2)];
  const viewer = provisionalViewer(pages, 2);
  let fulfilled = 0;
  viewer.fulfillCanonicalDisplay = () => { fulfilled++; };
  // (the helper commits a canonical of revision 1 and applies revision 2)
  viewer.documentStartSrcRev = edited ? viewer.appliedSrcRev - 1 : viewer.appliedSrcRev;
  for (const dl of pages) {
    const next = { ...dl, commands: dl.commands.map((c) => ({ ...c })), hfUnknown: dl.page === 2 ? hfUnknown : '' };
    viewer.provisionalDisplayLists.set(dl.page, next);
    viewer.renderPage(next);
  }
  if (exactShown) for (const div of viewer.pageDivs.values()) div.dataset.canonPresentedRev = String(viewer.appliedSrcRev);
  viewer.tryCommitProvisionalStages();
  return { fulfilled, committed: [...viewer.pageDivs.values()].filter((div) => div.provisionalDl).length };
}

test('an edited sheet in sight that owes its head keeps the display demand', () => {
  const { fulfilled, committed } = commitWith({ hfUnknown: 'h', edited: true });
  assert.equal(committed, 2, 'the body is committed all the same');
  assert.equal(fulfilled, 0, 'the exact page is still wanted for the head');
});

test('the demand is released once no sheet in sight owes its furniture', () => {
  assert.equal(commitWith({ hfUnknown: '', edited: true }).fulfilled, 1);
  assert.equal(commitWith({ hfUnknown: 'hf', edited: true, exactShown: true }).fulfilled, 1,
    'an exact page of this revision already on the sheet');
});

test('an opening nobody edited releases the demand as v0.1.32 did', () => {
  assert.equal(commitWith({ hfUnknown: 'f', edited: false }).fulfilled, 1);
});
