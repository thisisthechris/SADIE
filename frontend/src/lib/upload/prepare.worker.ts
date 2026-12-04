/// <reference lib="webworker" />
/**
 * Parses and hashes a CSV off the main thread so big exports don't freeze the
 * page. Receives the file's text (and options), posts progress messages, then the result.
 */
import { prepareCsv, type PrepareOptions } from "./prepare";

self.onmessage = async (e: MessageEvent<{ text: string; opts?: PrepareOptions }>) => {
  const { text, opts } = e.data;
  const result = await prepareCsv(text, (done, total) => self.postMessage({ type: "progress", done, total }), opts);
  self.postMessage({ type: "done", result });
};
