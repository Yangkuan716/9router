// Automatic filesystem tracing is retired in this maintenance fork.
// Keep the upstream call surface; safe usage and request details live in SQLite.
export async function createRequestLogger() {
  return { sessionPath: null, logClientRawRequest() {}, logRawRequest() {}, logOpenAIRequest() {},
    logTargetRequest() {}, logProviderResponse() {}, appendProviderChunk() {}, appendOpenAIChunk() {},
    logConvertedResponse() {}, appendConvertedChunk() {}, logError() {} };
}

export function logRequest() {}
export function logResponse() {}
export function logError() {}
