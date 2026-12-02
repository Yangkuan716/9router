// Optional diagnostics contain stage/status metadata only. Request and response
// content can contain credentials even when no field is named "authorization".
const enabled = typeof process !== "undefined" && process.env?.ENABLE_REQUEST_LOGS === "true";
const isNode = typeof process !== "undefined" && process.versions?.node && typeof window === "undefined";
const MAX_SESSIONS = 200;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let fs;
let path;
let logsDir;

async function ensureNodeModules() {
  if (!isNode || !enabled || fs) return;
  const [fsModule, pathModule] = await Promise.all([import("node:fs"), import("node:path")]);
  fs = fsModule;
  path = pathModule;
  logsDir = path.join(process.cwd(), "logs");
}

function pruneSessions() {
  const now = Date.now();
  const sessions = fs.readdirSync(logsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^request-\d{13}-[a-z0-9]+$/.test(entry.name))
    .map((entry) => ({ name: entry.name, time: Number(entry.name.slice(8, 21)) }))
    .sort((a, b) => b.time - a.time);
  sessions.forEach((session, index) => {
    if (index >= MAX_SESSIONS - 1 || now - session.time > MAX_AGE_MS) {
      fs.rmSync(path.join(logsDir, session.name), { recursive: true, force: true });
    }
  });
}

function noOpLogger() {
  return { sessionPath: null, logClientRawRequest() {}, logRawRequest() {}, logOpenAIRequest() {},
    logTargetRequest() {}, logProviderResponse() {}, appendProviderChunk() {}, appendOpenAIChunk() {},
    logConvertedResponse() {}, appendConvertedChunk() {}, logError() {} };
}

export async function createRequestLogger() {
  if (!enabled || !isNode) return noOpLogger();
  let sessionPath;
  try {
    await ensureNodeModules();
    fs.mkdirSync(logsDir, { recursive: true });
    pruneSessions();
    sessionPath = path.join(logsDir, `request-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    fs.mkdirSync(sessionPath);
  } catch (error) {
    console.error("[LOG] Failed to initialize request diagnostics:", error.message);
    return noOpLogger();
  }

  function write(filename, extra = {}) {
    try {
      fs.writeFileSync(path.join(sessionPath, filename), JSON.stringify({ timestamp: new Date().toISOString(), ...extra, content: "[not recorded]" }));
    } catch (error) {
      console.error("[LOG] Failed to write request diagnostics:", error.message);
    }
  }
  return {
    sessionPath,
    logClientRawRequest() { write("1_req_client.json"); },
    logRawRequest() { write("2_req_source.json"); },
    logOpenAIRequest() { write("3_req_openai.json"); },
    logTargetRequest() { write("4_req_target.json"); },
    logProviderResponse(status) { write("5_res_provider.json", { status: Number.isInteger(status) ? status : null }); },
    appendProviderChunk() {},
    appendOpenAIChunk() {},
    logConvertedResponse() { write("7_res_client.json"); },
    appendConvertedChunk() {},
    logError() { write("6_error.json"); },
  };
}

export function logRequest() {}
export function logResponse() {}
export function logError() {}
