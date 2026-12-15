import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { accountActionCode } from "./account-links";
import { appOrigin, publicAuthConfig } from "./config";
import { database, transaction } from "./db";
import { AppError } from "./errors";
import { queueMail } from "./mail";
import { renderMail } from "./mail-template";
import type { Actor } from "./workspaces";

export const sessionName = "assent_session";
export const sessionSeconds = 7 * 86400;
const purpose = "assent-managed-identity";

function tenant() {
  const {projectId,tenantId} = publicAuthConfig();
  const firebase = getApps().find((app) => app.name === purpose)
    ? getApp(purpose) : initializeApp({projectId},purpose);
  return getAuth(firebase).tenantManager().authForTenant(tenantId);
}

type TokenResponse = {idToken?:string;email?:string;emailVerified?:boolean};
async function provider(method: string, input: Record<string, unknown>) {
  const {apiKey,tenantId} = publicAuthConfig();
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const host = emulator ? "http://" + emulator + "/identitytoolkit.googleapis.com" : "https://identitytoolkit.googleapis.com";
  let response: Response;
  try {
    response = await fetch(host + "/v1/accounts:" + method + "?key=" + encodeURIComponent(apiKey), {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...input,tenantId}), signal:AbortSignal.timeout(10_000), cache:"no-store",
    });
  } catch {
    throw new AppError(503, "Managed sign-in is temporarily unavailable.");
  }
  if (!response.ok) {
    if (response.status === 429) throw new AppError(429, "Too many attempts. Try again later.");
    if (response.status >= 500) throw new AppError(503, "Managed sign-in is temporarily unavailable.");
    if (method === "update" || method === "resetPassword") throw new AppError(422, "This link has expired, has already been used, or belongs to another environment.");
    if (method === "signUp") throw new AppError(422, "Could not create the account. Try signing in if you already have one.");
    throw new AppError(401, "Email or password is incorrect.");
  }
  return await response.json() as TokenResponse;
}

export function safeReturn(value?: string) {
  if (typeof value !== "string") return "/";
  if (/^\/invite\/[a-zA-Z0-9_-]{43}$/.test(value)) return value;
  if (/^\/workspaces\/[0-9a-f-]{36}(?:\/requests\/[0-9a-f-]{36})?$/.test(value)) return value;
  return "/";
}

function accountDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function limit(kind: string, email: string, max: number, db: PoolClient | ReturnType<typeof database> = database()) {
  const key = kind + ":" + accountDigest(email);
  const {rows:[count]} = await db.query<{attempts:number}>(
    "insert into auth_limits (key,attempts) values ($1,1) on conflict(key) do update set attempts=case when auth_limits.window_start<now()-interval '15 minutes' then 1 else auth_limits.attempts+1 end,window_start=case when auth_limits.window_start<now()-interval '15 minutes' then now() else auth_limits.window_start end returning attempts",
    [key],
  );
  return count.attempts <= max;
}

async function pendingResetMail(email: string) {
  const { rows: [pending] } = await database().query<{dedupe_key:string;verified_recovery:boolean}>(
    "select dedupe_key,verified_recovery from outbox where workspace_id is null and kind='reset' and recipient=$1 " +
    "and status in ('queued','retry') and expires_at>now() order by created_at desc,id limit 1",
    [email],
  );
  return pending;
}

export async function resetEmail(email: string, returnTo?: string) {
  const pending = await pendingResetMail(email);
  if(pending && (pending.verified_recovery || !await limit("reset-priority",email,3)))return pending.dedupe_key;
  if(!pending && !await limit("reset",email,3))return null;
  const identity = await findIdentity(email);
  if (!identity || identity.disabled) return null;
  const verifiedRecovery = identity.emailVerified;
  if(pending){
    if(verifiedRecovery)await database().query(`update outbox set verified_recovery=true
      where dedupe_key=$1 and status in ('queued','retry')`,[pending.dedupe_key]);
    return pending.dedupe_key;
  }
  const code = await accountActionCode("reset",email);
  if (code === null) return null;
  return transaction(db => enqueueAccountMail(db,"reset",email,safeReturn(returnTo),code,accountMailExpiry(),verifiedRecovery));
}

const accountMailExpiry = () => new Date(Date.now()+45*60_000);

async function enqueueAccountMail(db: PoolClient, kind: "verify"|"reset", email: string, returnTo: string,
  code: string, expires: Date, verifiedRecovery = false) {
  const mode = kind === "verify" ? "verifyEmail" : "resetPassword";
  const action = new URL("/auth/action",appOrigin());
  action.searchParams.set("mode",mode);
  action.searchParams.set("code",code);
  if (returnTo !== "/") action.searchParams.set("returnTo",returnTo);
  const key = kind + ":" + accountDigest(code);
  await queueMail(db,{kind, recipient:email, key, content:renderMail(kind,action.toString()), expires,verifiedRecovery});
  return key;
}

async function findIdentity(email: string) {
  try {
    return await tenant().getUserByEmail(email);
  } catch (error) {
    if ((error as {code?:string}).code === "auth/user-not-found") return null;
    throw new AppError(503,"Managed sign-in is temporarily unavailable.");
  }
}

async function recordPendingEnrollment(uid: string, email: string) {
  await database().query(`insert into account_enrollments (user_id,email) values ($1,$2)
    on conflict (user_id) do nothing`,[uid,email]);
}

export async function requestEnrollment(email: string, returnTo?: string) {
  if (!await limit("credentials",email,12)) throw new AppError(429,"Too many attempts. Try again in 15 minutes.");
  let user = await findIdentity(email);
  if (!user) {
    // Identity Platform requires a password at creation. This value stays on the server.
    try {
      const password = "Aa1!" + randomBytes(32).toString("base64url");
      await provider("signUp",{email,password,returnSecureToken:true});
    } catch (error) {
      user = await findIdentity(email);
      if (!user) throw error;
    }
    user ??= await findIdentity(email);
  }
  if (!user || user.disabled) return null;

  const {uid, emailVerified} = user;
  if (!emailVerified) await recordPendingEnrollment(uid,email);
  return transaction(async db => {
    const {rows:[pending]} = await db.query<{code_hash:string|null;proof_kind:string|null}>(`
      select code_hash,proof_kind from account_enrollments
      where user_id=$1 and email=$2 and completed_at is null for update`,[uid,email]);
    if (!pending) return null;

    // An earlier attempt or native verification can leave the provider verified.
    // A fresh managed reset code still proves access to this mailbox.
    const proof = emailVerified ? "reset" : "verify";
    if (pending.code_hash && pending.proof_kind === proof) {
      const key = "verify:" + pending.code_hash;
      const {rowCount} = await db.query(`select 1 from outbox where dedupe_key=$1
        and status in ('queued','retry','sending') and expires_at>now()`,[key]);
      if (rowCount) return key;
    }
    if (!await limit("verify",email,3,db)) return null;
    const code = await accountActionCode(proof,email);
    if (!code) return null;
    const expires = accountMailExpiry();
    await db.query(`update account_enrollments set code_hash=$2, proof_kind=$3, code_expires_at=$4
      where user_id=$1`,[uid,accountDigest(code),proof,expires]);
    return enqueueAccountMail(db,"verify",email,safeReturn(returnTo),code,expires);
  });
}

const pendingEnrollment = {verified:false as const};

export async function authenticate(email: string, password: string) {
  if (!await limit("credentials",email,12)) throw new AppError(429,"Too many attempts. Try again in 15 minutes.");
  const {rows: pending} = await database().query<{user_id:string}>(
    "select user_id from account_enrollments where email=$1 and completed_at is null",[email],
  );
  const {idToken} = await provider("signInWithPassword",{email,password,returnSecureToken:true});
  if (!idToken) throw new AppError(503,"Managed sign-in returned no session.");
  const client = tenant();
  const token = await client.verifyIdToken(idToken);
  if (!token.email || token.email.toLowerCase() !== email) throw new AppError(401,"Managed sign-in could not verify this email address.");
  if (!token.email_verified) {
    await recordPendingEnrollment(token.uid,email);
    return pendingEnrollment;
  }
  if (pending.some(row=>row.user_id === token.uid)) return pendingEnrollment;
  if (Date.now()/1000 - token.auth_time > 300) throw new AppError(401,"Sign in again to continue.");
  const cookie = randomBytes(32).toString("base64url");
  const {rowCount: issued} = await database().query(
    `insert into sessions (token_hash,user_id,email,auth_time,expires_at)
     select $1,$2,$3,$4,now()+make_interval(secs => $5)
     where not exists (select 1 from account_enrollments where user_id=$2 and completed_at is null)`,
    [accountDigest(cookie),token.uid,email,token.auth_time,sessionSeconds],
  );
  return issued ? {verified:true as const,cookie} : pendingEnrollment;
}

export async function sessionActor(cookie?: string): Promise<Actor | null> {
  if (!cookie || !/^[a-zA-Z0-9_-]{43}$/.test(cookie)) return null;
  const {rows:[session]} = await database().query<{user_id:string;email:string;auth_time:number}>(
    `select user_id,email,auth_time from sessions where token_hash=$1 and expires_at>now()
     and not exists (select 1 from account_enrollments where user_id=sessions.user_id and completed_at is null)`,
    [accountDigest(cookie)],
  );
  if (!session) return null;
  try {
    const user = await tenant().getUser(session.user_id);
    const validAfter = user.tokensValidAfterTime ? new Date(user.tokensValidAfterTime).getTime()/1000 : 0;
    if (user.disabled || !user.emailVerified || session.auth_time < validAfter || user.email?.toLowerCase() !== session.email) return null;
    return {uid:user.uid,email:session.email,verified:true};
  } catch (error) {
    if ((error as {code?:string})?.code === "auth/user-not-found") return null;
    throw new AppError(503,"Managed sign-in is temporarily unavailable.");
  }
}

export async function endSession(cookie?:string) {
  if (cookie) await database().query("delete from sessions where token_hash=$1",[accountDigest(cookie)]);
}

export async function reconcileRecoveryPriority() {
  const db = database();
  const { rows } = await db.query<{id:string;recipient:string}>(`select id,recipient from outbox
    where workspace_id is null and kind='reset' and not verified_recovery
      and status in ('queued','retry') and expires_at>now()
    order by touched_at,id limit 12`);
  if (!rows.length) return;
  const addresses = [...new Set(rows.map(row=>row.recipient))];
  const result = await Promise.race([
    tenant().getUsers(addresses.map(email=>({email}))),
    delay(2_500, undefined, {ref:false}),
  ]);
  if (!result) return;
  const verified = result.users.filter(user=>user.emailVerified&&!user.disabled).map(user=>user.email?.toLowerCase()).filter(Boolean);
  await db.query(`update outbox set verified_recovery=verified_recovery or recipient=any($2::text[]),
    touched_at=case when status in ('queued','retry') then clock_timestamp() else touched_at end
    where id=any($1::uuid[]) and expires_at>now() and status in ('queued','retry','sending')`,
    [rows.map(row=>row.id),verified]);
}

export async function applyEmailAction(mode: "verifyEmail"|"resetPassword", code: string, password: string) {
  if (mode === "resetPassword") {
    await provider("resetPassword",{oobCode:code,newPassword:password});
    return;
  }
  const invalidLink = () => new AppError(422,"This link has expired, has already been used, or belongs to another environment.");
  const email = await transaction(async db => {
    const {rows:[pending]} = await db.query<{user_id:string;email:string;proof_kind:"verify"|"reset"}>(`
      select user_id,email,proof_kind from account_enrollments
      where code_hash=$1 and code_expires_at>clock_timestamp() and completed_at is null for update`,[accountDigest(code)]);
    if (!pending) throw invalidLink();
    const user = await findIdentity(pending.email);
    if (!user || user.uid !== pending.user_id || user.disabled) throw invalidLink();

    if (pending.proof_kind === "verify") {
      const verified = await provider("update",{oobCode:code});
      if (!verified.emailVerified || verified.email?.toLowerCase() !== pending.email) throw invalidLink();
    } else {
      if (!user.emailVerified) throw invalidLink();
      await provider("resetPassword",{oobCode:code,newPassword:password});
    }
    try {
      const client = tenant();
      if (pending.proof_kind === "verify") await client.updateUser(user.uid,{password});
      await client.revokeRefreshTokens(user.uid);
    } catch {
      throw new AppError(503,"Enrollment could not be completed. Request a new link and try again.");
    }
    await db.query("delete from sessions where user_id=$1",[user.uid]);
    await db.query(`update account_enrollments
      set completed_at=clock_timestamp(), code_hash=null, proof_kind=null, code_expires_at=null
      where user_id=$1`,[user.uid]);
    return pending.email;
  });
  try {
    await database().query(`update outbox set verified_recovery=true
      where workspace_id is null and kind='reset' and recipient=$1
        and status in ('queued','retry','sending') and expires_at>now()`,[email]);
  } catch {
    console.warn("Assent queued recovery mail will be reconciled by the scheduler.");
  }
}
