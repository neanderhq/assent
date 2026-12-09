import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SESv2Client } from "@aws-sdk/client-sesv2";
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
const { dispatchMail } = await import("../server/mail.ts");
const { revokeInvite } = await import("../server/workspaces.ts");
tsImports.deregister();

const workspace = "workspace";
const request = "request";
const actor = (uid) => ({ uid, email: uid + "@example.test", verified: true });
const finance = actor("finance");
const requester = actor("requester");
const reviewer = actor("reviewer");
const quote = { key: "quote", name: "Quote.pdf", type: "application/pdf" };
const revisedQuote = { ...quote, key: "revised-quote", name: "Revised quote.pdf" };

function workspaceFixture(t, { afterReadMembership, onLockWait } = {}) {
  const space = { id: workspace, name: "Test workspace", po_authority: "assent", next_po: 1 };
  const approved = {
    requester_id: requester.uid, reviewer_id: finance.uid, revision: 2, status: "approved", po_number: null,
  };
  const revised = { ...approved, reviewer_id: reviewer.uid, revision: 3, status: "pending" };
  let revisions = [approved];
  const members = new Map([
    [finance.uid, { id: finance.uid, email: finance.email, role: "finance", active: true }],
    [requester.uid, { id: requester.uid, email: requester.email, role: "employee", active: true }],
    [reviewer.uid, { id: reviewer.uid, email: reviewer.email, role: "manager", active: true }],
  ]);
  const reads = { history: 0, quote: 0 };
  const orders = [];
  let lock = Promise.resolve();

  async function acquire() {
    const previous = lock;
    const next = Promise.withResolvers();
    lock = next.promise;
    await previous;
    return next.resolve;
  }

  function membershipRows(sql, [id, uid, email], activeMembers) {
    assert.match(sql, /from members where workspace_id=\$1 and user_id=\$2 and email=\$3 and active$/);
    const member = activeMembers.get(uid);
    return { rows: id === workspace && member?.active && member.email === email ? [member] : [] };
  }

  process.env.DATABASE_URL = "postgresql:///fixture";
  t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => membershipRows(sql, parameters, members));
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    let unlock;
    let transaction;
    return {
      release() {
        unlock?.();
        assert.equal(transaction, undefined, "finish the transaction before releasing the client");
      },
      async query(sql, parameters) {
        if (sql === "begin") {
          assert.equal(transaction, undefined, "the client already has an active transaction");
          transaction = { readOnly: false, snapshot: undefined, visible: false };
          return {};
        }
        assert.ok(transaction, "client queries require an active transaction");
        if (sql === "commit" || sql === "rollback") {
          transaction = undefined;
          unlock?.();
          unlock = undefined;
          return {};
        }
        if (sql === "set transaction isolation level repeatable read read only") {
          assert.equal(transaction.snapshot, undefined, "isolation must be set before the first read");
          transaction.readOnly = true;
          return {};
        }
        if (sql.endsWith(" for update")) {
          const waiting = acquire();
          onLockWait?.();
          unlock = await waiting;
          return { rows: parameters[0] === workspace ? [{ ...space }] : [] };
        }
        const checksMembership = sql.startsWith("select id,email,name,role,active from members");
        if (!unlock) {
          assert.ok(transaction.readOnly, "set repeatable-read isolation before the first read");
          if (checksMembership) {
            transaction.snapshot ??= { members: new Map(members), revisions: revisions.map((row) => ({ ...row })) };
          }
          assert.ok(transaction.snapshot, "check membership in this transaction before reading purchase data");
        }
        const { snapshot } = transaction;
        const purchaseRevisions = snapshot?.revisions ?? revisions;
        const [current] = purchaseRevisions;
        if (checksMembership) {
          const result = membershipRows(sql, parameters, snapshot?.members ?? members);
          if (snapshot) afterReadMembership?.();
          return result;
        }
        if (sql.includes("from requests r")) {
          if (sql.endsWith("order by v.revision desc")) {
            assert.ok(transaction.visible, "authorize the purchase in this transaction before reading history");
            reads.history++;
            assert.match(sql, /where r\.workspace_id=\$1 and r\.id=\$2 order by v\.revision desc$/);
            const [id, purchase] = parameters;
            return { rows: id === workspace && purchase === request ? purchaseRevisions.map((row) => ({ ...row })) : [] };
          }
          assert.match(sql, /where r\.workspace_id=\$1 and v\.revision=r\.current_revision and .* and r\.id=\$4$/);
          assert.ok(sql.includes("($2='admin' or r.requester_id=$3 or v.reviewer_id=$3 or ($2='finance' and d.outcome='approved'))"));
          const [id, role, member, purchase] = parameters;
          const visible = role === "admin" || member === current.requester_id || member === current.reviewer_id ||
            (role === "finance" && current.status === "approved");
          transaction.visible = id === workspace && purchase === request && visible;
          return { rows: transaction.visible ? [{ ...current }] : [] };
        }
        if (sql.startsWith("select quote_key")) {
          assert.ok(transaction.visible, "authorize the purchase in this transaction before reading a quote");
          reads.quote++;
          const [purchase, revision] = parameters;
          if (purchase !== request || !purchaseRevisions.some((row) => row.revision === revision)) return { rows: [] };
          return { rows: [revision === 2 ? quote : revisedQuote] };
        }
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
        assert.fail("Unexpected fixture query: " + sql);
      },
    };
  });
  return {
    acquire, orders, reads, space,
    publishRevision() {
      revisions = [revised, approved];
    },
    revoke(actor) {
      members.set(actor.uid, { ...members.get(actor.uid), active: false });
    },
  };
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

test("purchase details keep authorization and history on one snapshot during a revision", async (t) => {
  const fixture = workspaceFixture(t, { afterReadMembership: () => fixture.publishRevision() });
  const { current, history } = await purchaseDetails(workspace, request, finance);
  assert.equal(current.revision, 2);
  assert.equal(current.status, "approved");
  assert.deepEqual(history, [current]);
  await assert.rejects(purchaseDetails(workspace, request, finance), { status: 404 });
});

test("quote lookup keeps authorization and revision visibility on one snapshot", async (t) => {
  const fixture = workspaceFixture(t, { afterReadMembership: () => fixture.publishRevision() });
  await assert.rejects(quoteFor(workspace, request, 3, finance), { status: 404 });
  assert.equal(fixture.reads.quote, 1, "the snapshot must authorize finance before looking up the quote");
  assert.deepEqual(await quoteFor(workspace, request, 3, requester), revisedQuote);
});

test("active membership alone does not expose purchase history or quotes", async (t) => {
  const { reads } = workspaceFixture(t);
  await assert.rejects(purchaseDetails(workspace, request, reviewer), { status: 404 });
  await assert.rejects(quoteFor(workspace, request, 2, reviewer), { status: 404 });
  assert.deepEqual(reads, { history: 0, quote: 0 });
});

test("issuance rechecks membership after waiting for the workspace lock", async (t) => {
  const waiting = Promise.withResolvers();
  const { acquire, orders, revoke, space } = workspaceFixture(t, { onLockWait: () => waiting.resolve(true) });
  const unlock = await acquire();
  const issuing = issueOrder(workspace, request, finance, 2);
  try {
    assert.equal(await Promise.race([waiting.promise, issuing]), true);
    revoke(finance);
  } finally {
    unlock();
  }
  await assert.rejects(issuing, { status: 404 });
  assert.deepEqual(orders, []);
  assert.equal(space.next_po, 1);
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

test("a revocation after mail cleanup makes the pending job obsolete before claim", async (t) => {
  const admin = actor("admin");
  const invite = "invitation";
  const member = { id: admin.uid, role: "admin" };
  const job = { status: "retry", payload: {} };
  let pendingJob;
  let cleanedUp = false;
  let claimChecked = false;

  for (const [name, value] of Object.entries({
    DATABASE_URL: "postgresql:///fixture",
    NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "fixture",
    AWS_REGION: "us-east-1",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const send = t.mock.method(SESv2Client.prototype, "send", async () => assert.fail("Unexpected mail submission"));
  t.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, parameters) {
      if (sql === "begin") return {};
      if (sql === "commit") {
        Object.assign(job, pendingJob);
        return {};
      }
      if (sql.startsWith("select * from workspaces")) return { rows: [{ id: workspace }] };
      if (sql.startsWith("select id,email,name,role,active")) return { rows: [member] };
      if (sql.startsWith("update invites set revoked_at")) return { rowCount: 1 };
      assert.match(sql, /update outbox set status='obsolete', payload=null where workspace_id=\$1 and kind=\$2 and related_id=\$3 and status in \('queued','retry'\)/);
      assert.deepEqual(parameters, [workspace, "invite", invite, null]);
      pendingJob = { status: "obsolete", payload: null };
      return {};
    },
  }));
  t.mock.method(pg.Pool.prototype, "query", async (sql) => {
    if (sql.startsWith("select id,email,name,role,active")) return { rows: [member] };
    if (sql.startsWith("update outbox set status='unknown'")) return {};
    if (sql.startsWith("update outbox job set status='obsolete'")) {
      assert.equal(job.status, "retry");
      cleanedUp = true;
      return {};
    }
    assert.match(sql, /update outbox set status='sending'/);
    assert.equal(cleanedUp, true);
    assert.deepEqual(await revokeInvite(workspace, admin, invite), { revoked: true });
    assert.match(sql, /from outbox job.*status in \('queued','retry'\)/);
    assert.match(sql, /from invites i where i.id=job.related_id and i.accepted_at is null and i.revoked_at is null/);
    assert.match(sql, /for update skip locked/);
    assert.deepEqual(job, { status: "obsolete", payload: null });
    claimChecked = true;
    return { rows: [] };
  });

  await dispatchMail(workspace);
  assert.equal(claimChecked, true);
  assert.equal(send.mock.callCount(), 0);
});
