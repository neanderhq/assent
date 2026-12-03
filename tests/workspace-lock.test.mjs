import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import pg from "pg";

const server = new URL("../server/", import.meta.url).href;
const tsImports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(server) && /^\.\/[\w-]+$/.test(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(server) && url.endsWith(".ts")) {
      const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" });
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { issueOrder, purchaseDetails, quoteFor, revisePurchase } = await import("../server/purchases.ts");
tsImports.deregister();

const workspace = "workspace";
const request = "request";
const actor = (uid) => ({ uid, email: uid + "@example.test", verified: true });
const finance = actor("finance");
const requester = actor("requester");
const quote = { key: "quote", name: "Quote.pdf", type: "application/pdf" };

function workspaceFixture(t) {
  const space = { id: workspace, name: "Test workspace", po_authority: "assent", next_po: 1 };
  const current = { requester_id: requester.uid, revision: 2, status: "approved", po_number: null };
  const orders = [];
  let lock = Promise.resolve();

  async function acquire() {
    const previous = lock;
    const next = Promise.withResolvers();
    lock = next.promise;
    await previous;
    return next.resolve;
  }

  function membershipRows([id, uid, email]) {
    const member = [finance, requester].find((candidate) => candidate.uid === uid && candidate.email === email);
    return { rows: id === workspace && member ? [{ id: uid, role: uid === finance.uid ? "finance" : "employee" }] : [] };
  }

  process.env.DATABASE_URL = "postgresql:///fixture";
  t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => {
    assert.match(sql, /from members/);
    return membershipRows(parameters);
  });
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    let unlock;
    return {
      release() {
        unlock?.();
      },
      async query(sql, parameters) {
        if (sql.startsWith("select id,email,name,role,active from members")) return membershipRows(parameters);
        if (sql.endsWith(" for update")) {
          unlock = await acquire();
          return { rows: [{ ...space }] };
        }
        if (sql.includes("from requests r")) return { rows: [{ ...current }] };
        if (sql.startsWith("select quote_key")) return { rows: [quote] };
        if (sql.startsWith("insert into purchase_orders")) {
          const [, revision, , number] = parameters;
          orders.push({ revision, number });
          current.po_number = number;
          return {};
        }
        if (sql.startsWith("update workspaces set next_po")) {
          space.next_po++;
          return {};
        }
        assert.match(sql, /^(begin|commit|rollback|set transaction isolation level repeatable read read only)$/);
        return {};
      },
    };
  });
  return { acquire, orders, space };
}

test("membership denial and authorized reads complete while a workspace lock is held", async (t) => {
  const { acquire } = workspaceFixture(t);
  const unlock = await acquire();
  const checks = [
    assert.rejects(issueOrder(workspace, request, actor("visitor"), 2), { status: 404 }),
    purchaseDetails(workspace, request, requester).then(({ current, history }) => {
      assert.equal(current.revision, 2);
      assert.deepEqual(history, [current]);
    }),
    quoteFor(workspace, request, 2, requester).then((result) => assert.deepEqual(result, quote)),
  ];
  try {
    assert.equal(await Promise.race([Promise.all(checks).then(() => true), setImmediate(false)]), true);
  } finally {
    unlock();
    await Promise.allSettled(checks);
  }
});

test("concurrent issuance and revision preserve the approved revision and one order number", async (t) => {
  const { orders, space } = workspaceFixture(t);
  const first = issueOrder(workspace, request, finance, 2);
  const repeat = issueOrder(workspace, request, finance, 2);
  const revision = revisePurchase(workspace, request, requester, 2, {});
  const [issued, issuedAgain] = await Promise.all([
    first,
    repeat,
    assert.rejects(revision, { status: 409, message: /issued purchase order/ }),
  ]);
  assert.deepEqual(issued, { number: 1 });
  assert.deepEqual(issuedAgain, issued);
  assert.deepEqual(orders, [{ revision: 2, number: 1 }]);
  assert.equal(space.next_po, 2);
});
