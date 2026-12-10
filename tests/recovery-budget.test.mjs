import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";

const query = mock.fn();
export const database = () => ({ query });
export const transaction = (operation) => operation(database());
export const accountActionCode = mock.fn(async (_kind, email) => email);
export const queueMail = mock.fn(async () => {});

test("recovery budgets stop limiter writes, broker calls, and mail queueing", async (t) => {
  const server = new URL("../server/", import.meta.url);
  const auth = new URL("auth.ts", server).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === auth && ["./db", "./account-links", "./mail"].includes(specifier)) {
        return nextResolve(import.meta.url, context);
      }
      if (context.parentURL?.startsWith(server.href) && /^\.\/[\w-]+$/.test(specifier)) {
        return nextResolve(specifier + ".ts", context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { resetEmail } = await import(auth);
  for (const [key, value] of Object.entries({ K_SERVICE: "fixture", APP_ORIGIN: "https://example.test" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const records = new Map([["expired", { attempts: 3, expired: true }]]);
  query.mock.mockImplementation(async (sql, keys) => {
    if (sql.startsWith("select pg_advisory_xact_lock")) return {};
    if (sql.startsWith("select key,attempts")) {
      return { rows: keys.filter((key) => records.has(key) && !records.get(key).expired)
        .map((key) => ({ key, attempts: records.get(key).attempts })) };
    }
    if (sql.startsWith("delete from auth_limits")) {
      for (const [key, record] of records) {
        if (record.expired) records.delete(key);
      }
      return {};
    }
    assert.match(sql, /^insert into auth_limits/);
    const rows = keys.map((key) => {
      const attempts = (records.get(key)?.attempts ?? 0) + 1;
      records.set(key, { attempts });
      return { attempts };
    });
    return { rows };
  });

  const recover = (recipient, source) => resetEmail(
    `recipient-${recipient}@example.test`, new Headers({ "x-forwarded-for": `198.51.100.1, 192.0.2.${source}` }),
  );
  async function assertSuppressed(recipient, source, admitted) {
    const before = [...records];
    assert.equal(await recover(recipient, source), null);
    assert.deepEqual([...records], before);
    assert.equal(accountActionCode.mock.callCount(), admitted);
    assert.equal(queueMail.mock.callCount(), admitted);
  }

  for (let i = 1; i <= 10; i++) assert.ok(await recover(i, 1));
  assert.equal(records.has("expired"), false);
  await assertSuppressed("source-denied", 1, 10);

  for (let i = 11; i <= 100; i++) assert.ok(await recover(i, i));
  await assertSuppressed("shared-denied", 101, 100);
});
