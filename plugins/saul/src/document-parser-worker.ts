import { parentPort, workerData } from 'node:worker_threads';
import { parseDocumentBufferInProcess, type ParseDocumentOptions } from './document-parser.js';

async function main(): Promise<void> {
  if (!parentPort) return;
  const input = workerData as ParseDocumentOptions;
  const result = await parseDocumentBufferInProcess(input);
  parentPort.postMessage(result);
}

main().catch((err) => {
  if (parentPort) {
    parentPort.postMessage({
      __workerError: err instanceof Error ? err.message : String(err),
    });
  }
  process.exitCode = 1;
});
