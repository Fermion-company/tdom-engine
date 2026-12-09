// The thread a PdfReader keeps its desk on (pdf-reader.js).
import { parentPort, workerData } from 'node:worker_threads';
import { PdfDesk } from './pdf-desk.js';

const desk = new PdfDesk(workerData);
// Whether this thread can import the pdf.js build at all is settled once,
// before any request is taken: where it cannot, the reader is told so and
// reads on its own thread instead of failing every request.
const usable = desk.load().then(() => true, () => false);

parentPort.on('message', async ({ id, op, args }) => {
  if (!(await usable)) {
    parentPort.postMessage({ id, unavailable: true });
    return;
  }
  try {
    parentPort.postMessage({ id, value: await desk.handle(op, args) });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error?.message ?? error) });
  }
});
