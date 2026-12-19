import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

function startProbe(t, responses) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1, 0, 0, 56) });
  t.mock.property(process.env, 'NEANDER_CERTIFICATION_ORIGIN', 'https://assent.example');
  t.mock.property(process.env, 'NEANDER_CERTIFICATION_INBOX', 'publisher@example.test');
  t.mock.property(process.env, 'NEANDER_CERTIFICATION_MAIL_TOKEN', 'publisher-reader');

  const requests = [];
  const deleted = [];
  const signups = [];
  const throttled = Promise.withResolvers();
  const stopAtSignup = new Error('Stop after reaching the timed signup journey');

  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.origin === 'https://assent.example') {
      if (url.pathname === '/ready') return new Response('');
      if (url.pathname === '/api/ready') return Response.json({ status: 'ready' });
      assert.equal(url.pathname, '/api/app/auth/signup');
      signups.push(JSON.parse(request.body).email);
      throw stopAtSignup;
    }

    assert.equal(url.origin, 'https://api.mail.tm');
    if (url.pathname === '/domains') return Response.json({ 'hydra:member': [{ domain: 'example.test', isActive: true }] });
    if (url.pathname === '/token') return Response.json({ token: 'mailbox-reader' });
    if (request.method === 'DELETE') {
      deleted.push(url.pathname);
      return new Response(null, { status: 204 });
    }

    assert.equal(request.method, 'POST');
    assert.equal(url.pathname, '/accounts');
    requests.push(JSON.parse(request.body));
    assert.ok(responses.length, 'Unexpected mailbox creation attempt');
    const { status = 201, retryAfter } = responses.shift();
    if (status === 201) return Response.json({ id: String(requests.length) }, { status });
    throttled.resolve();
    return new Response('Mail provider error', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
  });

  return {
    finished: import(`../.neander/certify.mjs?${encodeURIComponent(t.name)}`),
    throttled: throttled.promise,
    requests, deleted, signups, stopAtSignup,
  };
}

test('the staging probe honors Retry-After and provisions all five inboxes before signing up', async t => {
  const probe = startProbe(t, [{}, { status: 429, retryAfter: '7' }, {}, {}, {}, {}]);
  const finished = assert.rejects(probe.finished, probe.stopAtSignup);
  await probe.throttled;
  await flush();

  t.mock.timers.tick(6_999);
  await flush();
  assert.equal(probe.requests.length, 2);
  assert.deepEqual(probe.signups, []);

  t.mock.timers.tick(1);
  await finished;
  assert.equal(probe.requests.length, 6);
  assert.deepEqual(probe.requests[2], probe.requests[1], 'Retry the same mailbox credentials');
  assert.equal(new Set(probe.requests.map(request => request.address)).size, 5);
  assert.deepEqual(probe.signups, [probe.requests[0].address]);
  assert.deepEqual(probe.deleted, [1, 3, 4, 5, 6].map(id => '/accounts/' + id));
});

test('persistent throttling stops after three retries and cleans up provisioned inboxes', async t => {
  const rateLimited = { status: 429 };
  const probe = startProbe(t, [{}, rateLimited, rateLimited, rateLimited, rateLimited]);
  const finished = assert.rejects(probe.finished, { code: 'ERR_ASSERTION', actual: 429, expected: 201 });
  await probe.throttled;
  await flush();

  for (const [index, delay] of [5_000, 10_000, 20_000].entries()) {
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(probe.requests.length, index + 2);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(probe.requests.length, index + 3);
  }

  await finished;
  assert.deepEqual(probe.signups, []);
  assert.deepEqual(probe.deleted, ['/accounts/1']);
});

test('the staging probe fails without retrying when Retry-After exceeds its wait limit', async t => {
  const probe = startProbe(t, [{ status: 429, retryAfter: 'Thu, 01 Jan 2026 00:02:00 GMT' }]);
  await assert.rejects(probe.finished, { code: 'ERR_ASSERTION', actual: 429, expected: 201 });
  assert.equal(probe.requests.length, 1);
  assert.deepEqual(probe.signups, []);
});

test('an unexpected mailbox response still fails immediately', async t => {
  const probe = startProbe(t, [{ status: 422 }]);
  await assert.rejects(probe.finished, { code: 'ERR_ASSERTION', actual: 422, expected: 201 });
  assert.equal(probe.requests.length, 1);
  assert.deepEqual(probe.signups, []);
});
