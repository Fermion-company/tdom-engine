// The words of a PDF and where they stand, as `pdftotext -bbox` prints them.

// Some Poppler versions abort while they print the metadata over those words,
// when a field of it is there and empty: hyperref writes every field that way.
// The table has the same words without it.
let aborts = false;

/** The XHTML of the words of `pdf`, `run(args)` being pdftotext's stdout.
 * `layout`: with their lines and blocks (not from the table). */
export async function boxesOf(run, pdf, { range = [], layout = false } = {}) {
  const table = async () => boxesOfTable(await run([...range, '-tsv', pdf, '-']));
  if (aborts) return table();
  try {
    return await run([...range, layout ? '-bbox-layout' : '-bbox', pdf, '-']);
  } catch (error) {
    // (given up, or it took too long: no more of it)
    if (error?.killed || error?.name === 'AbortError' || error?.code === 'ENOENT') throw error;
    const boxes = await table();
    aborts = true;
    return boxes;
  }
}

/** The same XHTML of the output of `pdftotext -tsv`. */
export function boxesOfTable(table) {
  const out = [];
  for (const line of String(table).split(/\r?\n/)) {
    const [level, , , , , , left, top, width, height, , ...text] = line.split('\t');
    if (level === '1') out.push(`${out.length ? '</page>\n' : ''}<page width="${width}" height="${height}">`);
    else if (level === '5' && out.length) {
      const at = (value) => Number(value).toFixed(2);
      out.push(`<word xMin="${at(left)}" yMin="${at(top)}" xMax="${at(+left + +width)}" yMax="${at(+top + +height)}">${escaped(text.join('\t'))}</word>`);
    }
  }
  return out.length ? `${out.join('\n')}\n</page>` : '';
}

const SIGNS = { '&': '&amp;', "'": '&apos;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
const escaped = (text) => text.replace(/[&'"<>]/g, (sign) => SIGNS[sign]);
