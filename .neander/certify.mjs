import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import timers from 'node:timers/promises';

const origin = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN);
const env = process.env;
const inbox = { address: env.NEANDER_CERTIFICATION_INBOX, token: env.NEANDER_CERTIFICATION_MAIL_TOKEN };
// The runner looks for these names in this file and makes one inbox for each person in the run.
const reviewerBox = { address: env.NEANDER_CERTIFICATION_REVIEWER_INBOX, token: env.NEANDER_CERTIFICATION_REVIEWER_MAIL_TOKEN };
const signupBoxes = [
  { address: env.NEANDER_CERTIFICATION_SIGNUP_1_INBOX, token: env.NEANDER_CERTIFICATION_SIGNUP_1_MAIL_TOKEN },
  { address: env.NEANDER_CERTIFICATION_SIGNUP_2_INBOX, token: env.NEANDER_CERTIFICATION_SIGNUP_2_MAIL_TOKEN },
  { address: env.NEANDER_CERTIFICATION_SIGNUP_3_INBOX, token: env.NEANDER_CERTIFICATION_SIGNUP_3_MAIL_TOKEN },
  { address: env.NEANDER_CERTIFICATION_SIGNUP_4_INBOX, token: env.NEANDER_CERTIFICATION_SIGNUP_4_MAIL_TOKEN },
  { address: env.NEANDER_CERTIFICATION_SIGNUP_5_INBOX, token: env.NEANDER_CERTIFICATION_SIGNUP_5_MAIL_TOKEN },
];
assert.equal(origin.protocol, 'https:');
assert.equal(origin.href, origin.origin + '/');
for (const box of [inbox, reviewerBox, ...signupBoxes]) assert.ok(box.address && box.token, 'Require every run-scoped staging inbox');

async function app(path, { method = 'GET', body, status = 200, headers = {} } = {}) {
  const json = body !== undefined && typeof body !== 'string' && !(body instanceof FormData);
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: { Origin: origin.origin, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(body) : body,
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

async function mail(path, token) {
  const response = await fetch(new URL(path, 'https://api.mail.tm'), {
    redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(response.status, 200, `GET ${path} at the staging inbox`);
  return response.json();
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
    await timers.setTimeout(3_000);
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

const api = '/api/app';
const post = (path, body, headers, status) => app(api + path, { method: 'POST', body, headers, status });
const verificationPath = '/auth/action';
const verificationSubject = /^Verify your Neander Purchase Approvals email address$/;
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
// Start just after a minute boundary, with a margin for clock skew, so every sign-up falls
// in the same budget minute.
const second = new Date().getUTCSeconds();
if (second < 2 || second > 5) await timers.setTimeout(((62 - second) % 60) * 1_000);
const minute = Math.floor(Date.now() / 60_000);
for (const box of signupBoxes) {
  const signup = await (await post('/auth/signup', { email: box.address })).json();
  assert.deepEqual(signup, { verified: false, queued: true }, 'Each new person is asked to verify');
}
assert.equal(Math.floor((Date.now() + 3_000) / 60_000), minute, 'The five sign-ups share one budget minute');
const delivered = [];
for (const box of signupBoxes) {
  delivered.push(await waitForMail(box, verificationSubject, text => findLink(text, verificationPath, isVerification)));
}
// Four go out as people sign up; the last waits for the scheduled function in a later minute.
const arrivals = delivered.map(message => ({ id: message.id, at: Date.parse(message.createdAt) }))
  .sort((first, second) => first.at - second.at);
const nextMinute = (minute + 1) * 60_000;
assert.ok(arrivals.slice(0, 4).every(arrival => arrival.at < nextMinute), 'Four verification emails go out immediately');
assert.ok(arrivals[4].at >= nextMinute, 'The fifth verification email waits for the scheduled function');
const overflow = arrivals[4].id;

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

const receipt = { auth: passed('verified-finance-member:' + finance.id), database: passed('purchase:' + request.id),
  storage: passed('reviewer-quote:' + request.id), email: passed('verification:' + owner.message),
  scheduling: passed('scheduled-verification:' + overflow), functions: passed('account-mail-delivery:' + overflow) };
await writeFile(process.argv[2], JSON.stringify(receipt));
