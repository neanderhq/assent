import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { accountActionCode } from "./account-links";
import { appOrigin, publicAuthConfig } from "./config";
import { checkCredentials, credentialSource } from "./credential-limits";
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
    if (method === "signUp") throw new AppError(422, "Could not create the account. Try signing in if you already have one, or choose a stronger password.");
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

function accountDigest(email: string) {
  return createHash("sha256").update(email).digest("hex");
}

async function limit(kind: string, subject: string, max: number) {
  const key = kind + ":" + accountDigest(subject);
  const {rows:[count]} = await database().query<{attempts:number}>(
    "insert into auth_limits (key,attempts) values ($1,1) on conflict(key) do update set attempts=case when auth_limits.window_start<now()-interval '15 minutes' then 1 else auth_limits.attempts+1 end,window_start=case when auth_limits.window_start<now()-interval '15 minutes' then now() else auth_limits.window_start end returning attempts",
    [key],
  );
  return count.attempts <= max;
}

async function pendingAccountMail(kind: "verify"|"reset", email: string) {
  const { rows: [pending] } = await database().query<{dedupe_key:string;verified_recovery:boolean}>(
    "select dedupe_key,verified_recovery from outbox where workspace_id is null and kind=$1 and recipient=$2 " +
    "and status in ('queued','retry') and expires_at>now() order by created_at desc,id limit 1",
    [kind,email],
  );
  return pending;
}

async function accountMail(kind: "verify"|"reset", email: string, returnTo: string) {
  const pending = await pendingAccountMail(kind,email);
  if(pending && (kind==="verify" || pending.verified_recovery || !await limit("reset-priority",email,3)))return pending.dedupe_key;
  if(!pending && !await limit(kind,email,3))return null;
  let verifiedRecovery=false;
  if(kind==="reset"){
    try{
      const identity=await tenant().getUserByEmail(email);
      if(identity.disabled)return null;
      verifiedRecovery=identity.emailVerified;
    }catch(error){
      if((error as {code?:string}).code==="auth/user-not-found")return null;
      throw error;
    }
  }
  if(pending){
    if(verifiedRecovery)await database().query(`update outbox set verified_recovery=true
      where dedupe_key=$1 and status in ('queued','retry')`,[pending.dedupe_key]);
    return pending.dedupe_key;
  }
  const origin = appOrigin();
  const mode = kind === "verify" ? "verifyEmail" : "resetPassword";
  const code = await accountActionCode(kind,email);
  if (code === null) return null;
  const action = new URL("/auth/action",origin);
  action.searchParams.set("mode",mode);
  action.searchParams.set("code",code);
  if (returnTo !== "/") action.searchParams.set("returnTo",returnTo);
  const key = kind + ":" + createHash("sha256").update(code).digest("hex");
  await transaction((db) => queueMail(db,{
    kind, recipient:email, key, content:renderMail(kind,action.toString()), expires:new Date(Date.now()+45*60_000),verifiedRecovery,
  }));
  return key;
}

export async function authenticate(mode: "signin"|"signup"|"resend", email: string, password: string, headers: Headers, returnTo?: string) {
  const credentials = await checkCredentials(credentialSource(headers),email,limit,() =>
    provider(mode === "signup" ? "signUp" : "signInWithPassword",{email,password,returnSecureToken:true}),
  );
  if (!credentials) throw new AppError(429,"Too many attempts. Try again in 15 minutes.");
  const {idToken} = credentials;
  if (!idToken) throw new AppError(503,"Managed sign-in returned no session.");
  const client = tenant();
  const token = await client.verifyIdToken(idToken);
  if (!token.email || token.email.toLowerCase() !== email) throw new AppError(401,"Managed sign-in could not verify this email address.");
  if (!token.email_verified) {
    const key = mode !== "signin" ? await accountMail("verify",email,safeReturn(returnTo)) : (await pendingAccountMail("verify",email))?.dedupe_key;
    return {verified:false as const, queued:!!key, key};
  }
  if (mode === "resend") return {verified:false as const, queued:false, key:null};
  if (Date.now()/1000 - token.auth_time > 300) throw new AppError(401,"Sign in again to continue.");
  const cookie = randomBytes(32).toString("base64url");
  await database().query(
    "insert into sessions (token_hash,user_id,email,auth_time,expires_at) values($1,$2,$3,$4,now()+make_interval(secs => $5))",
    [accountDigest(cookie),token.uid,email,token.auth_time,sessionSeconds],
  );
  return {verified:true as const,cookie};
}

export async function sessionActor(cookie?: string): Promise<Actor | null> {
  if (!cookie || !/^[a-zA-Z0-9_-]{43}$/.test(cookie)) return null;
  const {rows:[session]} = await database().query<{user_id:string;email:string;auth_time:number}>(
    "select user_id,email,auth_time from sessions where token_hash=$1 and expires_at>now()",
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

export async function resetEmail(email: string, returnTo?: string) {
  return accountMail("reset",email,safeReturn(returnTo));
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

export async function applyEmailAction(mode: "verifyEmail"|"resetPassword", code: string, password?: string) {
  if (mode === "verifyEmail") {
    const identity = await provider("update",{oobCode:code});
    if (identity.emailVerified && identity.email) {
      try {
        await database().query(`update outbox set verified_recovery=true
          where workspace_id is null and kind='reset' and recipient=$1
            and status in ('queued','retry','sending') and expires_at>now()`,[identity.email.toLowerCase()]);
      } catch {
        console.warn("Assent queued recovery mail will be reconciled by the scheduler.");
      }
    }
  } else {
    await provider("resetPassword",{oobCode:code,newPassword:password});
  }
}
