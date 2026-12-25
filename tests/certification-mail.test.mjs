import assert from 'node:assert/strict';
import { test } from 'node:test';

const people = ['REVIEWER', 'SIGNUP_1', 'SIGNUP_2', 'SIGNUP_3', 'SIGNUP_4', 'SIGNUP_5'];
const start = Date.UTC(2026, 0, 1, 0, 0, 3);
const address = role => role.toLowerCase() + '@example.test';

// Protocol fixture only: these checks do not claim live provider delivery.
function startProbe(t, { missing, arrival = index => (index < 4 ? 1_000 : 60_000) } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const env = {
    NEANDER_CERTIFICATION_ORIGIN: 'https://assent.example',
    NEANDER_CERTIFICATION_INBOX: 'inbox@example.test',
    NEANDER_CERTIFICATION_MAIL_TOKEN: 'inbox-reader',
  };
  for (const role of people.filter(role => role !== missing)) {
    env[`NEANDER_CERTIFICATION_${role}_INBOX`] = address(role);
    env[`NEANDER_CERTIFICATION_${role}_MAIL_TOKEN`] = role;
  }
  t.mock.property(process, 'env', env);
  const signups = [];
  const calls = [];
  const stopAfterOverflow = new Error('Stop once the overflow journey has passed');
  t.mock.method(globalThis, 'fetch', async (url, request = {}) => {
    calls.push(url.href);
    if (url.origin === 'https://assent.example') {
      if (url.pathname === '/ready') return new Response('');
      if (url.pathname === '/api/ready') return Response.json({ status: 'ready' });
      assert.equal(url.pathname, '/api/app/auth/signup');
      const { email } = JSON.parse(request.body);
      if (email === 'inbox@example.test') throw stopAfterOverflow;
      signups.push(email);
      return Response.json({ verified: false, queued: true });
    }
    assert.equal(url.origin, 'https://api.mail.tm');
    assert.equal(request.method ?? 'GET', 'GET', 'The probe only reads its inboxes');
    const role = request.headers.Authorization.slice('Bearer '.length);
    const index = people.indexOf(role) - 1;
    const message = {
      id: 'mail' + index, subject: 'Verify your Neander Purchase Approvals email address', to: [{ address: address(role) }],
      text: 'Verify: https://assent.example/auth/action?mode=verifyEmail&code=fictional',
      createdAt: new Date(start + arrival(index)).toISOString(),
    };
    return Response.json(url.pathname === '/messages' ? { 'hydra:member': [message] } : message);
  });
  return { finished: import(`../.neander/certify.mjs?${encodeURIComponent(t.name)}`), signups, calls, stopAfterOverflow };
}

test('five run-scoped people sign up and the fifth email proves the scheduled function', async t => {
  const probe = startProbe(t);
  await assert.rejects(probe.finished, probe.stopAfterOverflow);
  assert.deepEqual(probe.signups, people.slice(1).map(address));
});

test('five immediate emails do not prove the scheduled function', async t => {
  const probe = startProbe(t, { arrival: () => 1_000 });
  await assert.rejects(probe.finished, /fifth verification email waits/);
});

test('a missing inbox stops the probe before any request', async t => {
  const probe = startProbe(t, { missing: 'SIGNUP_5' });
  await assert.rejects(probe.finished, /every run-scoped staging inbox/);
  assert.deepEqual(probe.calls, []);
});
