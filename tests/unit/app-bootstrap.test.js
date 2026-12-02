import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initializeApp: vi.fn(async () => {}),
  ensureOutboundProxyInitialized: vi.fn(async () => true),
  initConsoleLogCapture: vi.fn(),
  installCatalogSource: vi.fn(async () => {}),
  startModelCatalogSync: vi.fn(),
}));
vi.mock("@/shared/services/initializeApp.js", () => ({ default: mocks.initializeApp }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: mocks.ensureOutboundProxyInitialized }));
vi.mock("@/lib/consoleLogBuffer", () => ({ initConsoleLogCapture: mocks.initConsoleLogCapture }));
vi.mock("open-sse/providers/catalogOverride.js", () => ({ installCatalogSource: mocks.installCatalogSource }));
vi.mock("@/lib/modelCatalog/sync.js", () => ({ startModelCatalogSync: mocks.startModelCatalogSync }));

describe("server instrumentation startup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("__appBootstrapPromise", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts once for an API-only Node server, including its outbound proxy", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    const { register } = await import("../../src/instrumentation.js");
    await Promise.all([register(), register()]);
    expect(mocks.initializeApp).toHaveBeenCalledTimes(1);
    expect(mocks.ensureOutboundProxyInitialized).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["nodejs", "phase-production-build"],
    ["nodejs", "phase-export"],
    ["edge", "phase-production-server"],
  ])("does not start services for %s in %s", async (runtime, phase) => {
    vi.stubEnv("NEXT_RUNTIME", runtime);
    vi.stubEnv("NEXT_PHASE", phase);
    const { register } = await import("../../src/instrumentation.js");
    await register();
    expect(mocks.initializeApp).not.toHaveBeenCalled();
    expect(mocks.ensureOutboundProxyInitialized).not.toHaveBeenCalled();
    expect(mocks.startModelCatalogSync).not.toHaveBeenCalled();
  });

  it("logs a failed startup and permits a later attempt", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.initializeApp.mockRejectedValueOnce(new Error("init failure"));
    const { register } = await import("../../src/instrumentation.js");
    await expect(register()).rejects.toThrow("init failure");
    expect(console.error).toHaveBeenCalledWith("[Bootstrap] init failed:", expect.any(Error));
    await register();
    expect(mocks.initializeApp).toHaveBeenCalledTimes(2);
  });
});
