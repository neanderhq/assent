import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCredentials, credentialSource } from '../server/credential-limits.ts';

test('credential backoff leaves an independent client able to verify the same account', async () => {
  const attempts = new Map();
  const limit = async (kind, subject, max) => {
    const key = JSON.stringify([kind, subject]);
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);
    return count <= max;
  };
  const firstClient = new Headers({'x-forwarded-for':'192.0.2.10'});
  const secondClient = new Headers({'x-forwarded-for':'192.0.2.20'});
  const email = 'account@example.test';
  const invalid = new Error('Invalid credentials');
  const check = (client, verify) => checkCredentials(credentialSource(client, true), email, limit, verify);

  for (let count = 0; count < 12; count++) {
    await assert.rejects(check(firstClient, async () => { throw invalid; }), invalid);
  }
  const verified = Symbol('verified');
  const verify = async () => verified;
  assert.equal(await check(firstClient, verify), null);
  assert.equal(await check(secondClient, verify), verified);
});

test('credential source uses the ingress peer only on Cloud Run', () => {
  const headers = new Headers({'x-forwarded-for':'192.0.2.10, 192.0.2.20'});
  assert.equal(credentialSource(headers, true), '192.0.2.20');
  assert.equal(credentialSource(headers, false), 'unknown');
});
