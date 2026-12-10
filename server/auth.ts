import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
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

type TokenResponse = {idToken?:string};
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

const limiterCutoff = "now() - interval '15 minutes'";
const incrementLimit = `on conflict(key) do update set
  attempts=case when auth_limits.window_start<${limiterCutoff} then 1 else auth_limits.attempts+1 end,
  window_start=case when auth_limits.window_start<${limiterCutoff} then now() else auth_limits.window_start end`;

async function limit(kind: string, email: string, max: number) {
  const key = kind + ":" + accountDigest(email);
  const {rows:[count]} = await database().query<{attempts:number}>(
    `insert into auth_limits (key,attempts) values ($1,1) ${incrementLimit} returning attempts`,
    [key],
  );
  return count.attempts <= max;
}

function recoverySource(headers: Headers) {
  // Cloud Run supplies the final forwarding hop. Other deployments share a fallback bucket.
  const ip = process.env.K_SERVICE ? headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
  if (!ip || ip.includes("%")) return "unknown";
  const version = isIP(ip);
  if (version === 6) return new URL(`http://[${ip}]/`).hostname;
  return version === 4 ? ip : "unknown";
}

async function reserveRecoveryWork(source: string) {
  const sharedKey = "reset-budget:shared";
  const sourceKey = "reset-budget:source:" + accountDigest(source);
  const keys = [sharedKey, sourceKey];
  return transaction(async (db) => {
    // Admit both budget claims together across all app instances.
    await db.query("select pg_advisory_xact_lock(hashtext('assent:recovery-budget'))");
    const {rows} = await db.query<{key:string; attempts:number}>(
      `select key,attempts from auth_limits where key=any($1::text[]) and window_start>=${limiterCutoff}`,
      [keys],
    );
    const shared = rows.find(({key}) => key === sharedKey);
    if ((shared?.attempts ?? 0) >= 100 || rows.some(({key,attempts}) => key === sourceKey && attempts >= 10)) return false;
    if (!shared) await db.query(`delete from auth_limits where window_start<${limiterCutoff}`);
    await db.query(`insert into auth_limits (key,attempts) values ($1,1),($2,1) ${incrementLimit}`, keys);
    return true;
  });
}

async function accountMail(kind: "verify"|"reset", email: string, returnTo: string) {
  if (!await limit(kind,email,3)) return null;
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
    kind, recipient:email, key, content:renderMail(kind,action.toString()), expires:new Date(Date.now()+45*60_000),
  }));
  return key;
}

export async function authenticate(mode: "signin"|"signup"|"resend", email: string, password: string, returnTo?: string) {
  if (!await limit("credentials",email,12)) throw new AppError(429,"Too many attempts. Try again in 15 minutes.");
  const {idToken} = await provider(mode === "signup" ? "signUp" : "signInWithPassword",{email,password,returnSecureToken:true});
  if (!idToken) throw new AppError(503,"Managed sign-in returned no session.");
  const client = tenant();
  const token = await client.verifyIdToken(idToken);
  if (!token.email || token.email.toLowerCase() !== email) throw new AppError(401,"Managed sign-in could not verify this email address.");
  if (!token.email_verified) {
    const key = mode !== "signin" ? await accountMail("verify",email,safeReturn(returnTo)) : null;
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

export async function resetEmail(email: string, headers: Headers, returnTo?: string) {
  if (!await reserveRecoveryWork(recoverySource(headers))) return null;
  return accountMail("reset",email,safeReturn(returnTo));
}

export async function applyEmailAction(mode: "verifyEmail"|"resetPassword", code: string, password?: string) {
  if (mode === "verifyEmail") {
    await provider("update",{oobCode:code});
  } else {
    await provider("resetPassword",{oobCode:code,newPassword:password});
  }
}
