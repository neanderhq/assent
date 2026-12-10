import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const email = "member@example.test";
const initialPassword = "pending-password";
const chosenPassword = "mailbox-owner-password";
const code = "fixture-verification-code";
const user = {uid:"member",email,emailVerified:false,password:initialPassword};
let revoked = false;
let legacySession = true;
let used = false;
let recoveryPromoted = false;

const identity = {
  getUserByEmail: async () => user,
  updateUser: async (uid, update) => {
    assert.equal(uid,user.uid);
    assert.equal(user.emailVerified,false);
    Object.assign(user,update);
  },
  revokeRefreshTokens: async (uid) => {
    assert.equal(uid,user.uid);
    revoked = true;
  },
  verifyIdToken: async () => ({
    uid:user.uid,email,email_verified:user.emailVerified,auth_time:Date.now()/1000,
  }),
};

export const getApps = () => [];
export const initializeApp = () => ({});
export const getApp = initializeApp;
export const getAuth = () => ({tenantManager:() => ({authForTenant:() => identity})});
export const publicAuthConfig = () => ({projectId:"fixture",tenantId:"fixture",apiKey:"fixture"});
export const appOrigin = () => "https://example.test";
export const accountActionCode = () => code;
export const queueMail = () => {};
export const transaction = (operation) => operation();
export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const database = () => ({
  query: async (sql, params) => {
    if (sql==="delete from sessions where user_id=$1") {
      assert.deepEqual(params,[user.uid]);
      legacySession = false;
      return;
    }
    if (sql.startsWith("insert into auth_limits")) return {rows:[{attempts:1}]};
    if (sql.startsWith("select dedupe_key,verified_recovery from outbox")) return {rows:[]};
    if (sql.startsWith("update outbox set verified_recovery=true")) {
      assert.deepEqual(params,[email]);
      assert.equal(user.emailVerified,true);
      recoveryPromoted = true;
      return;
    }
    assert.match(sql,/^insert into sessions /);
  },
});

export const enrollmentDatabase = () => ({
  connect: async () => ({
    query: async (sql, params) => {
      if (sql==="begin" || sql==="commit" || sql==="rollback") return;
      assert.match(sql,/^select pg_try_advisory_xact_lock/);
      assert.deepEqual(params,["enrollment:"+email]);
      return {rows:[{acquired:true}]};
    },
    release: () => {},
  }),
});

test("mailbox confirmation replaces a pending password before enabling sign-in", async (t) => {
  const authUrl = new URL("../server/auth.ts",import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== authUrl || specifier.startsWith("node:")) return nextResolve(specifier,context);
      if (specifier === "./mail-template") return nextResolve("./mail-template.ts",context);
      return {url:import.meta.url,shortCircuit:true};
    },
  });
  const {applyEmailAction,authenticate,requestEnrollment} = await import(authUrl).finally(() => hooks.deregister());
  let registered=false;
  t.mock.method(globalThis,"fetch",async (url, options) => {
    const method = new URL(url).pathname.split(":").at(-1);
    const input = JSON.parse(options.body);
    if (method === "signUp") {
      assert.equal(input.tenantId,"fixture");
      assert.equal(input.email,email);
      assert.match(input.password,/^[a-zA-Z0-9_-]{43}$/);
      assert.equal(options.headers.Authorization,undefined);
      if (registered) return Response.json({error:{message:"EMAIL_EXISTS"}},{status:400});
      registered=true;
      user.password=input.password;
      return Response.json({idToken:"fixture-unused-token"});
    }
    if (method === "signInWithPassword") {
      return input.email === email && input.password === user.password
        ? Response.json({idToken:"fixture"}) : Response.json({}, {status:400});
    }
    if (input.oobCode !== code || used) return Response.json({}, {status:400});
    if (method === "resetPassword") return Response.json({email,requestType:"VERIFY_EMAIL"});
    assert.equal(method,"update");
    assert.equal(revoked,true);
    assert.equal(legacySession,false);
    user.emailVerified = true;
    used = true;
    return Response.json({});
  });

  assert.ok(await requestEnrollment(email));
  const bootstrap=user.password;
  assert.notEqual(bootstrap,initialPassword);
  assert.ok(await requestEnrollment(email));
  assert.equal(user.password,bootstrap);
  assert.equal((await authenticate(email,bootstrap)).verified,false);
  await applyEmailAction("verifyEmail",code,chosenPassword);
  assert.equal(recoveryPromoted,true);
  assert.equal(await requestEnrollment(email),null);
  await assert.rejects(authenticate(email,bootstrap),{status:401});
  assert.equal((await authenticate(email,chosenPassword)).verified,true);
  await assert.rejects(applyEmailAction("verifyEmail",code,initialPassword),{status:422});
});
