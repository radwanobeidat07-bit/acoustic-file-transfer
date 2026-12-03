// Runs one built decoder.worker bundle inside a Node worker thread with a minimal `self`.
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
globalThis.self = { postMessage: (m, t) => parentPort.postMessage(m, t), onmessage: null };
await import(pathToFileURL(workerData.bundle).href);
parentPort.on('message', (m) => self.onmessage({ data: m }));
parentPort.postMessage({ type: 'ready' });
