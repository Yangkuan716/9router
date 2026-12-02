import { getAdapter } from "../driver.js";

const scope = "codexResetCredits";

function read(db, key) {
  const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [scope, key]);
  return row ? JSON.parse(row.value) : null;
}

export async function getPendingCodexReset(account) {
  return read(await getAdapter(), account);
}

export async function claimCodexReset(account, creditId) {
  const db = await getAdapter();
  const operation = db.transaction(() => {
    const creditKey = JSON.stringify([account, creditId]);
    const previous = read(db, creditKey);
    if (previous?.finished) return null;

    const operation = { creditId, requestId: previous?.requestId ?? crypto.randomUUID() };
    const result = db.run(
      "INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO NOTHING",
      [scope, account, JSON.stringify(operation)],
    );
    return result.changes === 1 ? operation : null;
  });
  if (operation) db.flush?.();
  return operation;
}

export async function finishCodexReset(account, operation, finished) {
  const db = await getAdapter();
  db.transaction(() => {
    const current = read(db, account);
    if (current?.requestId !== operation.requestId || current.creditId !== operation.creditId) return;
    const creditKey = JSON.stringify([account, operation.creditId]);
    db.run(
      `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)
       ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
      [scope, creditKey, JSON.stringify({ requestId: operation.requestId, finished })],
    );
    db.run("DELETE FROM kv WHERE scope = ? AND key = ?", [scope, account]);
  });
  db.flush?.();
}
