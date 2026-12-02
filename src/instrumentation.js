export async function register() {
  const phase = process.env.NEXT_PHASE;
  if (process.env.NEXT_RUNTIME === "nodejs" && !["phase-production-build", "phase-export", "phase-static"].includes(phase)) {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    const { bootstrapApp } = await import("@/shared/services/bootstrap.js");
    await bootstrapApp();
  }
}
