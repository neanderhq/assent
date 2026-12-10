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
    if (context.parentURL === server + "purchases.ts" && specifier === "./config") {
      return nextResolve("data:text/javascript," + encodeURIComponent(
        'export const appOrigin = () => "https://app.example.test"',
      ), context);
    }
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
const { dispatchMail, queueMail } = await import("../server/mail.ts");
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
const outboxSecret = "x".repeat(32);

function mockEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function mockMailEnvironment(t) {
  mockEnvironment(t, {
    DATABASE_URL: "postgresql:///fixture",
    NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "fixture",
    AWS_REGION: "us-east-1",
  });
}

function workspaceFixture(t, { afterReadMembership, onLockWait, reviewJobs = [] } = {}) {
  const space = {
    id: workspace, name: "Test workspace", po_authority: "assent", next_po: 1,
    finance_categories: [], finance_thresholds: {}, department_reviewers: { operations: reviewer.uid },
  };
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
          if (sql === "commit") {
            if (transaction.revision) revisions = [transaction.revision, ...revisions];
            if (transaction.reviewJobs) reviewJobs.splice(0, reviewJobs.length, ...transaction.reviewJobs);
          }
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
        if (sql.startsWith("select id,email,name,role from members")) {
          const [id, workspaceId, role] = parameters;
          const assigned = members.get(id);
          return { rows: workspaceId === workspace && assigned?.active && assigned.role === role ? [assigned] : [] };
        }
        if (sql.startsWith("insert into request_revisions")) {
          assert.equal(parameters[0], request);
          transaction.insertedRevision = { ...revised, revision: parameters[1], reviewer_id: parameters[12] };
          return {};
        }
        if (sql.startsWith("update requests set current_revision")) {
          assert.deepEqual(parameters, [request, transaction.insertedRevision.revision]);
          transaction.revision = transaction.insertedRevision;
          return {};
        }
        if (sql.startsWith("insert into outbox")) {
          const [, workspaceId, kind, key, recipient, payload, , relatedId, revision] = parameters;
          transaction.reviewJobs ??= reviewJobs.map((job) => ({ ...job }));
          transaction.reviewJobs.push({ workspaceId, kind, key, recipient, payload, relatedId, revision, status: "queued" });
          return {};
        }
        if (sql.startsWith("update outbox set status='obsolete'")) {
          assert.match(sql, /set status='obsolete', payload=null where workspace_id=\$1 and kind=\$2 and related_id=\$3 and status in \('queued','retry'\) and \(\$4::integer is null or related_revision<=\$4\)/);
          const [workspaceId, kind, relatedId, revision] = parameters;
          transaction.reviewJobs ??= reviewJobs.map((job) => ({ ...job }));
          for (const job of transaction.reviewJobs) {
            if (job.workspaceId === workspaceId && job.kind === kind && job.relatedId === relatedId &&
                ["queued", "retry"].includes(job.status) && (revision === null || job.revision <= revision)) {
              Object.assign(job, { status: "obsolete", payload: null });
            }
          }
          return {};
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

test("a successful revision clears older review payloads and keeps the new notification queued", async (t) => {
  mockEnvironment(t, { ASSENT_OUTBOX_SECRET: outboxSecret });
  const related = { workspaceId: workspace, kind: "review", relatedId: request };
  const reviewJobs = [
    { ...related, revision: 1, status: "queued", payload: {} },
    { ...related, revision: 2, status: "retry", payload: {} },
  ];
  workspaceFixture(t, { reviewJobs });

  assert.deepEqual(await revisePurchase(workspace, request, requester, 2, {
    title: "Revised purchase", vendor: "Vendor", amount: "10.00", currency: "USD",
    department: "Operations", category: "Supplies", reason: "Updated quote",
  }), { id: request, revision: 3 });

  assert.equal((await purchaseDetails(workspace, request, requester)).current.revision, 3);
  assert.equal(reviewJobs.length, 3);
  assert.deepEqual(reviewJobs.slice(0, 2), [
    { ...related, revision: 1, status: "obsolete", payload: null },
    { ...related, revision: 2, status: "obsolete", payload: null },
  ]);
  const { payload, ...notification } = reviewJobs[2];
  assert.deepEqual(notification, {
    ...related, revision: 3, status: "queued", key: `review:${request}:3`, recipient: reviewer.email,
  });
  assert.ok(payload?.body, "the new review notification retains its encrypted payload");
});

test("a revocation after mail cleanup makes the pending job obsolete before claim", async (t) => {
  const admin = actor("admin");
  const invite = "invitation";
  const member = { id: admin.uid, role: "admin" };
  const job = { status: "retry", payload: {} };
  let pendingJob;
  let cleanedUp = false;
  let claimChecked = false;

  mockMailEnvironment(t);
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
      if (sql.startsWith("select id, kind, recipient, workspace_id,")) {
        assert.equal(cleanedUp, true);
        assert.deepEqual(await revokeInvite(workspace, admin, invite), { revoked: true });
        assert.match(sql, /from outbox job[\s\S]*status in \('queued','retry'\)/);
        assert.match(sql, /from invites i where i.id=job.related_id and i.accepted_at is null and i.revoked_at is null/);
        assert.match(sql, /for update skip locked/);
        assert.deepEqual(job, { status: "obsolete", payload: null });
        claimChecked = true;
        return { rows: [] };
      }
      assert.match(sql, /update outbox set status='obsolete', payload=null where workspace_id=\$1 and kind=\$2 and related_id=\$3 and status in \('queued','retry'\)/);
      assert.deepEqual(parameters, [workspace, "invite", invite, null]);
      pendingJob = { status: "obsolete", payload: null };
      return {};
    },
  }));
  t.mock.method(pg.Pool.prototype, "query", async (sql) => {
    if (sql.startsWith("select id,email,name,role,active")) return { rows: [member] };
    if (sql.startsWith("update outbox set status='unknown'")) return { rows: [] };
    if (sql.startsWith("update outbox job set status='obsolete'")) {
      assert.equal(job.status, "retry");
      cleanedUp = true;
      return {};
    }
    assert.fail("Unexpected mail query: " + sql);
  });

  await dispatchMail(undefined, undefined, 12, true);
  assert.equal(claimChecked, true);
  assert.equal(send.mock.callCount(), 0);
});

async function queueFixtureMail(jobs, kind, relatedId, { status = "queued", revision } = {}) {
  await queueMail({
    async query(_sql, [id, , kind, , recipient, payload, , relatedId, revision]) {
      jobs.push({ id, kind, recipient, payload, relatedId, revision, status, attempts: 0 });
    },
  }, {
    kind, key: `${kind}:${relatedId}`, recipient: `${relatedId}@example.test`, workspace, relatedId, revision,
    expires: new Date(Date.now() + 60_000),
    content: { subject: "Notification", html: "<p>Notification</p>", text: "Notification" },
  });
}

function mockMailClaims(t, jobs, eligible) {
  const locked = new Set();
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    let selected;
    return {
      release() { if (selected) locked.delete(selected.id); },
      async query(sql, parameters) {
        if (sql === "begin" || sql === "commit" || sql === "rollback") return {};
        if (sql.startsWith("select id, kind, recipient, workspace_id,")) {
          assert.match(sql, /for update skip locked/);
          const allowed = eligible(sql);
          selected = jobs.find((job) => !locked.has(job.id) && ["queued", "retry"].includes(job.status) && allowed(job));
          if (!selected) return { rows: [] };
          locked.add(selected.id);
          return { rows: [{...selected,workspace_id:workspace,budget:"workspace"}] };
        }
        if (sql === "savepoint dispatch_budget") return {};
        if (sql.includes("insert into auth_limits")) {
          assert.ok(selected, "Only a selected delivery consumes dispatch budget");
          if (selected.kind === "invite" && parameters[0].startsWith("invite-delivery:")) {
            assert.deepEqual(parameters.slice(1),[900,1]);
            return { rowCount: 1 };
          }
          if (parameters[0].startsWith("mail-dispatch:workspace:")) {
            assert.deepEqual(parameters,["mail-dispatch:workspace:"+workspace,60,selected.kind === "invite" ? 12 : 8]);
            return { rowCount: 1 };
          }
          if (parameters[0] === "mail-dispatch:workspace") {
            assert.deepEqual(parameters,["mail-dispatch:workspace",60,selected.kind === "invite" ? 18 : 12]);
            return { rowCount: 1 };
          }
          assert.deepEqual(parameters, ["mail-dispatch:total", 60, 30]);
          return { rowCount: 1 };
        }
        assert.match(sql, /^update outbox set status='sending'/);
        assert.equal(parameters[0], selected.id);
        selected.status = "sending";
        selected.attempts++;
        return { rows: [{ ...selected }] };
      },
    };
  });
}

test("concurrent drains skip newly accepted invitations and a later drain clears their payloads", async (t) => {
  mockMailEnvironment(t);
  mockEnvironment(t, { ASSENT_OUTBOX_SECRET: outboxSecret });
  const jobs = [];
  await queueFixtureMail(jobs, "invite", "queued-invite");
  await queueFixtureMail(jobs, "invite", "retry-invite", { status: "retry" });
  await queueFixtureMail(jobs, "invite", "open-invite");
  const [queued, retry, open] = jobs;
  const acceptedInvites = new Set();
  const inviteEligibility = /job\.kind<>'invite' or exists\s*\(\s*select 1 from invites i where i\.id=job\.related_id and i\.accepted_at is null and i\.revoked_at is null/;
  const cleanup = Promise.withResolvers();
  let cleanups = 0;
  let claims = 0;
  const send = t.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "fixture-message" }));
  mockMailClaims(t, jobs, (sql) => {
    assert.equal(acceptedInvites.size, 2);
    claims++;
    assert.match(sql, inviteEligibility);
    return (job) => !acceptedInvites.has(job.relatedId);
  });
  t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => {
    if (sql.startsWith("update outbox set status='unknown'")) return { rows: [] };
    if (sql.startsWith("update outbox job set status='obsolete'")) {
      assert.match(sql, /set status='obsolete', payload=null where status in \('queued','retry'\)/);
      assert.match(sql, /expires_at<=now\(\) or not \(/);
      assert.match(sql, inviteEligibility);
      if (cleanups < 2) assert.equal(acceptedInvites.size, 0);
      for (const job of jobs) {
        if (["queued", "retry"].includes(job.status) && acceptedInvites.has(job.relatedId)) {
          Object.assign(job, { status: "obsolete", payload: null });
        }
      }
      if (++cleanups === 2) {
        acceptedInvites.add(queued.relatedId);
        acceptedInvites.add(retry.relatedId);
        cleanup.resolve();
      }
      await cleanup.promise;
      return {};
    }
    assert.match(sql, /update outbox set status=\$2, message_id=\$3, payload=null/);
    const [id, status] = parameters;
    const job = jobs.find((candidate) => candidate.id === id);
    assert.equal(job.status, "sending");
    Object.assign(job, { status, payload: null });
    return {};
  });

  await Promise.all([dispatchMail(undefined, undefined, 1, true), dispatchMail(undefined, undefined, 1, true)]);

  assert.equal(claims, 2);
  assert.deepEqual(jobs.map(({ status, attempts }) => [status, attempts]), [["queued", 0], ["retry", 0], ["accepted", 1]]);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments[0].input.Destination.ToAddresses, [open.recipient]);
  assert.ok(queued.payload?.body);
  assert.ok(retry.payload?.body);

  await dispatchMail(undefined, undefined, 1, true);

  assert.equal(cleanups, 3);
  assert.deepEqual([queued, retry].map(({ status, attempts, payload }) => [status, attempts, payload]), [
    ["obsolete", 0, null], ["obsolete", 0, null],
  ]);
  assert.equal(send.mock.callCount(), 1);
});

test("review mail that becomes ineligible after cleanup is skipped at claim and cleared on the next drain", async (t) => {
  mockMailEnvironment(t);
  mockEnvironment(t, { ASSENT_OUTBOX_SECRET: outboxSecret });
  const jobs = [];
  await queueFixtureMail(jobs, "review", "decided-request", { revision: 2 });
  await queueFixtureMail(jobs, "review", "superseded-request", { status: "retry", revision: 2 });
  await queueFixtureMail(jobs, "review", "inactive-reviewer-request", { revision: 1 });
  await queueFixtureMail(jobs, "review", "changed-recipient-request", { status: "retry", revision: 1 });
  await queueFixtureMail(jobs, "review", "pending-request", { revision: 1 });
  const [decided, superseded, inactive, changedRecipient, pending] = jobs;
  const staleJobs = [decided, superseded, inactive, changedRecipient];
  const reviews = new Map(jobs.map(({ relatedId, revision, recipient }) => [relatedId, {
    currentRevision: revision, reviewerActive: true, reviewerEmail: recipient, decided: false,
  }]));
  const reviewEligibility = "(job.kind<>'review' or exists ( select 1 from requests r " +
    "join request_revisions v on v.request_id=r.id and v.revision=r.current_revision " +
    "join members m on m.id=v.reviewer_id " +
    "where r.id=job.related_id and r.current_revision=job.related_revision " +
    "and m.active and m.email=job.recipient " +
    "and not exists (select 1 from decisions d where d.request_id=r.id and d.revision=r.current_revision) ))";
  const awaitingClaim = (job) => ["queued", "retry"].includes(job.status);
  function eligible(job) {
    const review = reviews.get(job.relatedId);
    return review?.currentRevision === job.revision && review.reviewerActive &&
      review.reviewerEmail === job.recipient && !review.decided;
  }
  let cleanups = 0;
  let claims = 0;
  const send = t.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "fixture-message" }));
  mockMailClaims(t, jobs, (sql) => {
    assert.equal(++claims, cleanups);
    assert.ok(sql.replace(/\s+/g, " ").includes(`and ${reviewEligibility} and `),
      "claim must enforce the complete review eligibility predicate");
    return eligible;
  });
  t.mock.method(pg.Pool.prototype, "query", async (sql, parameters) => {
    if (sql.startsWith("update outbox set status='unknown'")) return { rows: [] };
    const statement = sql.replace(/\s+/g, " ");
    if (sql.startsWith("update outbox job set status='obsolete'")) {
      assert.match(statement, /set status='obsolete', payload=null where status in \('queued','retry'\)/);
      assert.ok(statement.includes(`expires_at<=now() or not ( ${reviewEligibility} and `),
        "cleanup must negate the complete review eligibility predicate");
      for (const job of jobs) {
        if (awaitingClaim(job) && !eligible(job)) Object.assign(job, { status: "obsolete", payload: null });
      }
      if (++cleanups === 1) {
        // These changes become visible after the first cleanup and before the first claim.
        reviews.get(decided.relatedId).decided = true;
        reviews.get(superseded.relatedId).currentRevision++;
        reviews.get(inactive.relatedId).reviewerActive = false;
        reviews.get(changedRecipient.relatedId).reviewerEmail = "updated-reviewer@example.test";
      }
      return {};
    }
    assert.match(sql, /update outbox set status=\$2, message_id=\$3, payload=null/);
    const [id, status] = parameters;
    const job = jobs.find((candidate) => candidate.id === id);
    assert.equal(job.status, "sending");
    Object.assign(job, { status, payload: null });
    return {};
  });

  await dispatchMail(workspace, undefined, 1);

  assert.deepEqual(staleJobs.map(({ status, attempts }) => [status, attempts]), [
    ["queued", 0], ["retry", 0], ["queued", 0], ["retry", 0],
  ]);
  for (const job of staleJobs) assert.ok(job.payload?.body);
  assert.deepEqual([pending.status, pending.attempts], ["accepted", 1]);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments[0].input.Destination.ToAddresses, [pending.recipient]);

  await dispatchMail(workspace, undefined, 1);

  assert.equal(cleanups, 2);
  assert.equal(claims, 2);
  assert.deepEqual(staleJobs.map(({ status, attempts, payload }) => [status, attempts, payload]), [
    ["obsolete", 0, null], ["obsolete", 0, null], ["obsolete", 0, null], ["obsolete", 0, null],
  ]);
  assert.deepEqual([pending.status, pending.attempts], ["accepted", 1]);
  assert.equal(send.mock.callCount(), 1);
});
