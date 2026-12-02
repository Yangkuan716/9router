import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const secret = "sample-secret-not-a-real-credential";
let tempDir, db, adapter;
const oldDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-privacy-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1, observabilityMaxRecords: 2 });
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (oldDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = oldDataDir;
});

describe("usage metadata privacy and unknown cost", () => {
  it("retains unknown and estimated metadata without storing the API key or query", async () => {
    await db.saveRequestUsage({ provider: "codex", model: "unpublished-model", apiKey: secret, endpoint: `/v1/chat?token=${secret}`,
      tokens: { prompt_tokens: 100, completion_tokens: 20, estimated: true }, latency: { total: 71 } });
    const history = await db.getUsageHistory({ model: "unpublished-model" });
    expect(history[0]).toMatchObject({ cost: null, endpoint: "/v1/chat", meta: { tokenBasis: "estimated", costBasis: "api_equivalent", latency: { total: 71 } } });
    const persisted = adapter.get("SELECT * FROM usageHistory WHERE model = ?", ["unpublished-model"]);
    const daily = adapter.get("SELECT data FROM usageDaily ORDER BY dateKey DESC LIMIT 1");
    expect(JSON.stringify([persisted, daily])).not.toContain(secret);
    for (const period of ["24h", "7d"]) {
      const stats = await db.getUsageStats(period);
      expect(stats.totalUnknownCostRequests).toBe(1);
      expect(stats.totalEstimatedTokenRequests).toBe(1);
      expect(stats.byModel["unpublished-model (codex)"].unknownCostRequests).toBe(1);
      expect(JSON.stringify(stats)).not.toContain(secret);
    }
  });

  it("keeps each execution record and its real status without separate retry statistics", async () => {
    for (const status of ["ok", "failed_503", "cancelled"]) {
      await db.saveRequestUsage({
        provider: "codex", model: "gpt-6.2-sol", tokens: { prompt_tokens: 10, completion_tokens: 5 },
        attemptId: crypto.randomUUID(), status, latency: { total: 7 },
      });
    }
    const records = await db.getUsageHistory({ model: "gpt-6.2-sol" });
    expect(records.map(entry => entry.status)).toEqual(["ok", "failed_503", "cancelled"]);
    expect(records.every(entry => entry.meta.latency.total === 7)).toBe(true);
    for (const period of ["24h", "7d"]) {
      const stats = await db.getUsageStats(period);
      expect(stats.failedAttempts).toBe(1);
      expect(stats.cancelledAttempts).toBe(1);
    }
  });

  it("persists only bounded details and protects historical records on read", async () => {
    const detail = { id: "privacy-test", provider: "codex", model: "gpt-6.2-sol", status: "success", latency: { total: 5 }, tokens: { prompt_tokens: 9 },
      request: { headers: { Authorization: secret }, messages: [{ content: secret }] }, providerRequest: { api_key: secret },
      providerResponse: { text: secret }, response: { content: secret }, pxpipe: { detail: secret, applied: false } };
    await db.saveRequestDetail(detail);
    await vi.waitFor(() => expect(adapter.get("SELECT data FROM requestDetails WHERE id = ?", [detail.id])).toBeTruthy());
    const row = adapter.get("SELECT data FROM requestDetails WHERE id = ?", [detail.id]);
    expect(row.data).not.toContain(secret);
    expect(await db.getRequestDetailById(detail.id)).toMatchObject({ latency: { total: 5 }, tokens: { prompt_tokens: 9 }, request: { redacted: true } });
    const legacyTimestamp = "2000-01-01T00:00:00.000Z";
    adapter.run("INSERT INTO requestDetails(id, timestamp, provider, model, status, data) VALUES (?, ?, ?, ?, ?, ?)", ["legacy-private", legacyTimestamp, "codex", "test", "success", JSON.stringify({ ...detail, id: "legacy-private", timestamp: legacyTimestamp })]);
    const legacy = await db.getRequestDetailById("legacy-private");
    expect(legacy).toMatchObject({ id: "legacy-private", request: { redacted: true } });
    expect(JSON.stringify(legacy)).not.toContain(secret);
    const listed = await db.getRequestDetails();
    expect(listed.details.map(entry => entry.id)).toContain("legacy-private");
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(adapter.get("SELECT data FROM requestDetails WHERE id = ?", ["legacy-private"])).toBeTruthy();
    await db.saveRequestDetail({ ...detail, id: "latest-private" });
    await vi.waitFor(() => {
      expect(adapter.get("SELECT data FROM requestDetails WHERE id = ?", ["latest-private"])).toBeTruthy();
      expect(adapter.get("SELECT COUNT(*) AS n FROM requestDetails").n).toBe(2);
      expect(adapter.get("SELECT data FROM requestDetails WHERE id = ?", ["legacy-private"])).toBeFalsy();
    });
  });

  it("never creates automatic diagnostic files, even when the legacy flag is set", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "9router-diagnostics-"));
    try {
      const logs = path.join(cwd, "logs");
      fs.mkdirSync(logs);
      const existing = path.join(logs, "request-1000000000000-old");
      fs.mkdirSync(existing);
      fs.writeFileSync(path.join(existing, "sentinel"), "preserve");
      const moduleUrl = new URL("../../open-sse/utils/requestLogger.js", import.meta.url).href;
      const script = `const {createRequestLogger}=await import(${JSON.stringify(moduleUrl)}); const l=await createRequestLogger(); if(l.sessionPath!==null)throw new Error("unexpected session"); l.logTargetRequest("https://example.invalid/?key=${secret}", {Authorization:"${secret}"}, {message:"${secret}"}); l.logProviderResponse(500,"${secret}",{cookie:"${secret}"},{text:"${secret}"}); l.appendProviderChunk("${secret}"); l.logError(new Error("${secret}"));`;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env: { ...process.env, ENABLE_REQUEST_LOGS: "true" }, encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(fs.readdirSync(logs)).toEqual(["request-1000000000000-old"]);
      expect(fs.readdirSync(existing)).toEqual(["sentinel"]);
      expect(fs.readFileSync(path.join(existing, "sentinel"), "utf8")).toBe("preserve");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
