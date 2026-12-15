import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { mock, test } from 'node:test';

const reservations = new Map();
const save = mock.fn(async () => {});
const getFiles = mock.fn(async () => [[]]);
const bucket = mock.fn(() => ({
  getFiles,
  file(key) {
    assert.ok(reservations.has('quote:' + key), 'reserve quota before opening the object for upload');
    return { save };
  },
}));
const requests = new Map();
const revisions = new Map();
const member = { id: 'requester' };

export class Storage {
  bucket = bucket;
}

export function database(scope) {
  assert.equal(scope, 'quoteQuota');
}

export async function transaction(operation) {
  let locked = false;
  return operation({
    async query(sql, parameters) {
      if (sql === 'set transaction isolation level read committed') return {};
      if (sql.startsWith('select pg_advisory_xact_lock')) {
        locked = true;
        return {};
      }
      assert.ok(locked);
      assert.match(sql, /insert into auth_limits\(key,attempts\)/);
      const [keys, sizes, key, bytes, deploymentCount, deploymentBytes, workspace, workspaceCount, workspaceBytes] = parameters;
      assert.equal(keys.length,sizes.length);
      const all = [...reservations.values()];
      const local = all.filter((object) => object.workspace === workspace);
      const fits = (objects, count, limit) =>
        objects.length < count && objects.reduce((sum, object) => sum + object.bytes, bytes) <= limit;
      if (!fits(all, deploymentCount, deploymentBytes) || !fits(local, workspaceCount, workspaceBytes)) {
        return { rowCount: 0 };
      }
      reservations.set(key, { workspace, bytes });
      return { rowCount: 1 };
    },
  });
}

export async function inWorkspace(id, actor, operation) {
  assert.equal(actor.uid, member.id);
  const space = { id, finance_categories: [], finance_thresholds: {}, department_reviewers: {}, finance_reviewer: 'finance' };
  return operation({
    async query(sql, parameters) {
      if (sql.startsWith('select id from requests')) return { rows: [] };
      if (sql.startsWith('insert into requests')) {
        requests.set(parameters[0], 1);
        return {};
      }
      if (sql.startsWith('select id,email,name,role from members')) return { rows: [{ id: 'finance' }] };
      if (sql.startsWith('select r.id')) {
        const request = parameters[3];
        const revision = requests.get(request);
        const quote = revisions.get(request + ':' + revision);
        return { rows: [{ requester_id: member.id, revision, quote_name: quote.name }] };
      }
      if (sql.startsWith('select quote_key')) return { rows: [revisions.get(parameters.join(':'))] };
      if (sql.startsWith('insert into request_revisions')) {
        const [request, revision, , , , , , , , key, name, type] = parameters;
        revisions.set(request + ':' + revision, { key, name, type });
        return {};
      }
      if (sql.startsWith('update requests set current_revision')) {
        requests.set(...parameters);
        return {};
      }
      assert.fail('Unexpected purchase query');
    },
  }, space, member);
}

export const membership = () => member;
export const requireRole = () => {};
export const queueMail = async () => {};
export const obsoleteMail = async () => {};

async function storageFixture(t) {
  const server = new URL('../server/', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(server)) {
        if (['@google-cloud/storage', './db', './workspaces', './mail'].includes(specifier)) {
          return nextResolve(import.meta.url, context);
        }
        if (/^\.\/[\w-]+$/.test(specifier)) return nextResolve(specifier + '.ts', context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(server) && url.endsWith('.ts')) {
        const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' });
        return { format: 'module', source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => hooks.deregister());
  reservations.clear();
  requests.clear();
  revisions.clear();
  bucket.mock.resetCalls();
  save.mock.resetCalls();
  getFiles.mock.resetCalls();
  for (const [key, value] of Object.entries({
    NEANDER_STORAGE_BUCKET: 'test', GOOGLE_CLOUD_PROJECT: 'test', APP_ORIGIN: 'https://example.test',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return {
    ...await import('../server/storage.ts'),
    ...await import('../server/purchases.ts'),
  };
}

test('quote storage requires a permitted type and a matching signature', async (t) => {
  const { saveQuote } = await storageFixture(t);
  for (const [type, bytes] of [
    ['text/plain', '%PDF-'],
    ['constructor', '%PDF-'],
    ['application/pdf', 'plain text'],
  ]) {
    await assert.rejects(saveQuote('workspace', new File([bytes], 'quote', { type })), {
      status: 422,
      message: 'Choose a valid PDF, PNG, or JPEG quote.',
    });
    assert.equal(bucket.mock.callCount(), 0);
    assert.equal(save.mock.callCount(), 0);
  }

  for (const [type, bytes] of [
    ['application/pdf', '%PDF-'],
    ['image/jpeg', Uint8Array.of(255, 216, 255)],
    ['image/png', Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)],
  ]) {
    const quote = await saveQuote('workspace', new File([bytes], 'quote', { type }));
    assert.equal(quote.type, type);
    assert.equal(save.mock.calls.at(-1).arguments[1].contentType, type);
  }
  assert.equal(save.mock.callCount(), 3);
});

test('quote admission requires a complete bucket inventory', async (t) => {
  const { saveQuote } = await storageFixture(t);
  getFiles.mock.mockImplementationOnce(async () => [
    [{ name: 'quotes/workspace/legacy', metadata: { size: '5' } }],
    { pageToken: 'page-two' },
  ]);
  getFiles.mock.mockImplementationOnce(async () => {
    throw new Error('Could not list the remaining objects');
  }, 1);
  const quote = new File(['%PDF-'], 'quote.pdf', { type: 'application/pdf' });
  await assert.rejects(saveQuote('workspace', quote), { status: 503 });
  assert.equal(getFiles.mock.callCount(), 2);
  assert.equal(getFiles.mock.calls[1].arguments[0].pageToken, 'page-two');
  assert.equal(reservations.size, 0);
  assert.equal(save.mock.callCount(), 0);
});

test('submissions and revisions share a cumulative quote quota and can reuse a stored quote', async (t) => {
  const { submitPurchase, revisePurchase } = await storageFixture(t);
  const actor = { uid: 'requester', email: 'requester@example.test', verified: true };
  const input = {
    title: 'Office supplies', vendor: 'Supply shop', amount: '20', currency: 'USD',
    department: 'Operations', category: 'Operations', reason: 'Restock supplies',
  };
  const file = new File(['%PDF-'], 'quote.pdf', { type: 'application/pdf' });
  const submit = () => submitPurchase('workspace', actor, randomUUID(), input, file);
  // One slot stays charged after the uncertain save. The successful submit and revision fill the others.
  for (let index = 0; index < 97; index++) {
    reservations.set('quote:quotes/workspace/fixture-' + index, { workspace: 'workspace', bytes: file.size });
  }
  save.mock.mockImplementationOnce(async () => { throw new Error('Upload failed'); });
  await assert.rejects(submit(), { status: 503 });
  const { id } = await submit();
  await revisePurchase('workspace', id, actor, 1, input, file);

  const full = { status: 422, message: 'Quote storage is full. Submit without a new quote.' };
  await assert.rejects(submit(), full);
  await assert.rejects(revisePurchase('workspace', id, actor, 2, input, file), full);
  assert.deepEqual(await revisePurchase('workspace', id, actor, 2, input), { id, revision: 3 });
  assert.deepEqual(revisions.get(id + ':3'), revisions.get(id + ':2'));
  assert.notEqual(revisions.get(id + ':1').key, revisions.get(id + ':2').key);
  assert.equal(reservations.size, 100);
  assert.equal(save.mock.callCount(), 3);
});
