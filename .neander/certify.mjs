import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const origin = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN);
const inbox = { address: process.env.NEANDER_CERTIFICATION_INBOX, token: process.env.NEANDER_CERTIFICATION_MAIL_TOKEN };
assert.equal(origin.protocol, 'https:');
assert.equal(origin.href, origin.origin + '/');
assert.ok(inbox.address && inbox.token, 'Require the disposable staging inbox');

async function app(path, { method = 'GET', body, status = 200, headers = {} } = {}) {
  const json = body !== undefined && typeof body !== 'string' && !(body instanceof FormData);
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(25_000),
    headers: { Origin: origin.origin, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(body) : body,
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

const mailboxRetryDelays = [5_000, 10_000, 20_000];
const maxMailboxRetryDelay = 60_000;

function mailboxRetryDelay(response, fallback) {
  const retryAfter = response.headers.get('Retry-After')?.trim() ?? '';
  if (/^\d+$/.test(retryAfter)) return Math.max(fallback, Number(retryAfter) * 1_000);
  const retryAt = /^[a-z]/i.test(retryAfter) ? Date.parse(retryAfter) : NaN;
  return Number.isFinite(retryAt) ? Math.max(fallback, retryAt - Date.now()) : fallback;
}

async function mail(path, token, { method = 'GET', body, status = 200 } = {}) {
  const url = new URL(path, 'https://api.mail.tm');
  const request = {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  };
  let response = await fetch(url, request);
  if (method === 'POST' && path === '/accounts') {
    for (const fallback of mailboxRetryDelays) {
      if (response.status !== 429) break;
      const delay = mailboxRetryDelay(response, fallback);
      if (delay > maxMailboxRetryDelay) break;
      await response.body?.cancel();
      await pause(delay);
      response = await fetch(url, { ...request, signal: AbortSignal.timeout(15_000) });
    }
  }
  assert.equal(response.status, status, `${method} ${path} at the staging inbox`);
  return status === 204 ? null : response.json();
}

async function waitForMail(box, subject, matches, timeout = 180_000) {
  const inspected = new Set();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const row of (await mail('/messages', box.token))['hydra:member']) {
      if (inspected.has(row.id) || !subject.test(row.subject)) continue;
      const message = await mail('/messages/' + encodeURIComponent(row.id), box.token);
      if (message.to.some(to => to.address === box.address) && matches(message.text ?? '')) return message;
      inspected.add(row.id);
    }
    await pause(3_000);
  }
  throw new Error('No matching message arrived from this deployment');
}

function findLink(text, path, predicate) {
  return (text.match(/https:\/\/[^\s<>]+/g) ?? []).map(raw => new URL(raw)).find(link =>
    link.origin === origin.origin && (path === undefined || link.pathname === path) && predicate(link));
}

function passed(reference) {
  return { status: 'passed', reference };
}

const ready = await app('/ready');
assert.equal(await ready.text(), '');
assert.equal(ready.headers.has('set-cookie'), false);
assert.deepEqual(await (await app('/api/ready')).json(), { status: 'ready' });

async function withInboxes(count, test) {
  const domains = await mail('/domains');
  const domain = domains['hydra:member'].find(row => row.isActive && !row.isPrivate)?.domain;
  assert.ok(domain, 'Require a staging mailbox domain');
  const boxes = [];
  try {
    for (let index = 0; index < count; index++) {
      const credentials = { address: 'cert-' + randomUUID() + '@' + domain, password: randomUUID() };
      const { id } = await mail('/accounts', null, { method: 'POST', body: credentials, status: 201 });
      assert.ok(id, 'Mailbox creation returns an ID');
      const { token } = await mail('/token', null, { method: 'POST', body: credentials });
      boxes.push({ id, address: credentials.address, token });
    }
    return await test(boxes);
  } finally {
    for (const box of boxes) await mail('/accounts/' + encodeURIComponent(box.id), box.token, { method: 'DELETE', status: 204 });
  }
}

const withSecondInbox = test => withInboxes(1, ([box]) => test(box));

const api = '/api/app';
const post = (path, body, headers, status) => app(api + path, { method: 'POST', body, headers, status });
const verificationPath = '/auth/action';
const verificationSubject = /^Verify your Assent email address$/;
const isVerification = url => url.searchParams.get('mode') === 'verifyEmail' && url.searchParams.has('code');
async function enroll(box) {
  const credentials = { email: box.address, password: 'Assent-cert-' + randomUUID() };
  await post('/auth/signup', { email: credentials.email });
  const message = await waitForMail(box, verificationSubject, text =>
    findLink(text, verificationPath, isVerification));
  const link = findLink(message.text, verificationPath, isVerification);
  await post('/auth/action', { mode: 'verifyEmail', code: link.searchParams.get('code'), password: credentials.password });
  const session = await post('/auth/signin', credentials);
  assert.equal((await session.json()).verified, true, 'Redeemed verification enables sign-in');
  const cookies = session.headers.getSetCookie().map(value => value.split(';', 1)[0]);
  assert.ok(cookies.length, 'Verified sign-in establishes a session');
  return { headers: { Cookie: cookies.join('; ') }, message: message.id };
}

// Assent sends at most four account emails of a kind in each clock minute as people act; the
// rest wait in its outbox for the account-mail function, which EventBridge Scheduler invokes
// every minute. Five people signing up within one minute on this fresh deployment therefore
// all receive their verification email only if scheduling, the function and email work.
const overflow = await withInboxes(5, async boxes => {
  // Start just after a minute boundary, with a margin for clock skew, so every sign-up falls
  // in the same budget minute.
  const second = new Date().getUTCSeconds();
  if (second < 2 || second > 5) await pause(((62 - second) % 60) * 1_000);
  const minute = Math.floor(Date.now() / 60_000);
  for (const box of boxes) {
    const signup = await (await post('/auth/signup', { email: box.address })).json();
    assert.deepEqual(signup, { verified: false, queued: true }, 'Each new person is asked to verify');
  }
  assert.equal(Math.floor((Date.now() + 3_000) / 60_000), minute, 'The five sign-ups share one budget minute');
  const delivered = [];
  for (const box of boxes) {
    delivered.push(await waitForMail(box, verificationSubject, text => findLink(text, verificationPath, isVerification)));
  }
  // Four go out as people sign up; the last waits for the scheduled function in a later minute.
  const arrivals = delivered.map(message => ({ id: message.id, at: Date.parse(message.createdAt) }))
    .sort((first, second) => first.at - second.at);
  const nextMinute = (minute + 1) * 60_000;
  assert.ok(arrivals.slice(0, 4).every(arrival => arrival.at < nextMinute), 'Four verification emails go out immediately');
  assert.ok(arrivals[4].at >= nextMinute, 'The fifth verification email waits for the scheduled function');
  return arrivals[4].id;
});

const receipt = await withSecondInbox(async reviewerBox => {
  const owner = await enroll(inbox);
  const name = 'Fictional Assent team ' + randomUUID();
  const { id } = await (await post('/workspaces', { name, displayName: 'Fictional administrator', intent: randomUUID() },
    owner.headers, 201)).json();
  const workspace = '/workspaces/' + id;
  await post(workspace + '/invites', { email: reviewerBox.address, role: 'finance' }, owner.headers, 201);
  const inviteLink = text => findLink(text, undefined, link => /^\/invite\/[\w-]{43}$/.test(link.pathname));
  const invitation = await waitForMail(reviewerBox, /invited/i, inviteLink);
  const invitePath = inviteLink(invitation.text).pathname;
  const reviewer = await enroll(reviewerBox);
  await post(invitePath, { displayName: 'Fictional reviewer' }, reviewer.headers);
  const settings = await (await app(api + workspace + '/settings', { headers: owner.headers })).json();
  const finance = settings.members.find(member => member.role === 'finance');
  assert.ok(finance?.id, 'Invited finance reviewer appears in the workspace');
  await post(workspace + '/policy', { poAuthority: 'assent', financeReviewer: finance.id, financeCategories: ['Software'],
    financeThresholds: [], departmentReviewers: [] }, owner.headers);

  const quote = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSfkAAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  for (const [key, value] of Object.entries({ intent: randomUUID(), title: 'Fictional software purchase',
    vendor: 'Fieldnote Studio', amount: '42.00', currency: 'USD', department: 'Design', category: 'Software',
    reason: 'Disposable staging certification' })) form.set(key, value);
  form.set('quote', new Blob([quote], { type: 'image/png' }), 'fictional-quote.png');
  const request = await (await post(workspace + '/requests', form, owner.headers, 201)).json();
  const purchase = workspace + '/requests/' + request.id;
  const read = await (await app(api + purchase, { headers: owner.headers })).json();
  assert.equal(read.current.id, request.id);
  await app(api + purchase + '/quote/1', { status: 401 });
  const attachment = await app(api + purchase + '/quote/1', { headers: reviewer.headers });
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), quote);
  await post(purchase + '/decision', { revision: 1, outcome: 'approved' }, reviewer.headers);
  await post('/auth/signout', {}, owner.headers);
  await post('/auth/signout', {}, reviewer.headers);

  return { auth: passed('verified-finance-member:' + finance.id), database: passed('purchase:' + request.id),
    storage: passed('reviewer-quote:' + request.id), email: passed('verification:' + owner.message),
    scheduling: passed('scheduled-verification:' + overflow), functions: passed('account-mail-delivery:' + overflow) };
});

await writeFile(process.argv[2], JSON.stringify(receipt));
