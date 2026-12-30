import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile, mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import pg from "pg";
import { assertStartupReadiness,freePort,waitReady } from "./test-server.mjs";
import { approvalJourney } from "./approval-journey.mjs";
import { verifyReviewerRoleMigration } from "./reviewer-role-evidence.mjs";
import { authFixture,authProject,newFixtureTenant,seedFixtureIdentities } from "./firebase-fixture.mjs";
import { captureMail,exerciseQueue } from "./mail-evidence.mjs";
import { storageFixture } from "./gcs-fixture.mjs";
import { verifyQuoteQuota } from "./quote-quota.mjs";
import { finishUI, inspectUI } from "./ui-evidence.mjs";
import { sesFixture } from "./ses-fixture.mjs";
import { handler as runAccountMailSchedule } from "../functions/account-mail/dispatch.mjs";

const fixture="assent-ci-"+randomUUID().slice(0,8);
const docker=(...args)=>execFileSync("docker",args,{stdio:["ignore","pipe","pipe"]}).toString().trim();
const local=process.env.ASSENT_TEST_LOCAL==="1";
const host=local || process.platform==="linux" ? "127.0.0.1" : "host.docker.internal";
const workspace=await mkdtemp(join(tmpdir(),"assent-verification-"));
const startingKeyFile=join(workspace,"starting-key");
const mountedStartingKeyFile="/run/secrets/assent-fixture-starting-key";
const containerNames=[];
const testPassword="assent_local_fixture";
const databaseUrl=(at,port)=>"postgresql://assent:"+testPassword+"@"+at+":"+port+"/assent";
const port=await freePort();
const origin="http://127.0.0.1:"+port;
const image=process.env.NEANDER_TEMPLATE_IMAGE || "assent:ci";
let app,appContainer,emulator,db,browser,ses,storage,identity;
let postgres,hostPg,authPort,gcsPort;

function startContainer(part,args) {
  const name=fixture+"-"+part;
  docker("run","--detach","--name",name,...args);
  if(!containerNames.includes(name))containerNames.push(name);
  return name;
}

async function until(operation,message) {
  for(let count=0;count<100;count++) {
    try { const result=await operation(); if(result) return result; } catch {}
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  throw new Error(message);
}

async function stopProcess(child) {
  if(!child || child.exitCode!==null || child.signalCode) return;
  const finished=once(child,"exit");
  child.kill();
  await Promise.race([finished,new Promise(resolve=>setTimeout(resolve,1500).unref())]);
}

function launchApp(name, environment) {
  if(local) {
    return {child:spawn(process.execPath,[".next/standalone/server.js"],{env:{...process.env,...environment},stdio:"inherit"})};
  }
  const linux=process.platform==="linux";
  const network=linux?["--network","host"]:["--publish","127.0.0.1:"+environment.PORT+":8080"];
  const env=linux?environment:{...environment,PORT:"8080",HOSTNAME:"0.0.0.0"};
  return {container:startContainer(name,[
    ...network,"--volume",startingKeyFile+":"+mountedStartingKeyFile+":ro",
    ...Object.entries(env).flatMap(([key,value])=>["--env",key+"="+value]),image,
  ])};
}

async function startApp(environment) {
  ({child:app,container:appContainer}=launchApp("app",environment));
  try {
    await waitReady(origin,()=>Boolean(app && app.exitCode!==null));
  } catch(error) {
    if(appContainer) console.error("Fixture app container state:",docker("inspect","--format","{{.State.Status}} {{.State.ExitCode}}",appContainer));
    throw error;
  }
}

async function withSecondApp(environment, verify) {
  const port=await freePort();
  const origin="http://127.0.0.1:"+port;
  const {child,container}=launchApp("quota-peer",{...environment,PORT:String(port),APP_ORIGIN:origin});
  try {
    await waitReady(origin,()=>Boolean(child && child.exitCode!==null));
    await verify(origin);
  } finally {
    if(container) docker("rm","--force",container);
    await stopProcess(child);
  }
}
async function stopApp() {
  if(app) await stopProcess(app);
  app=undefined;
  if(appContainer) docker("rm","--force",appContainer);
  appContainer=undefined;
}

async function assertReadiness(status) {
  const response=await fetch(origin+"/api/ready");
  assert.equal(response.status,status);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.deepEqual(await response.json(),{status:status===200?"ready":"unavailable"});
}

async function invokeMailSchedule() {
  const publicOrigin = "https://assent-fixture.example.test";
  const previousOrigin = process.env.ASSENT_ACCOUNT_MAIL_ORIGIN;
  const fetchApp = globalThis.fetch;
  process.env.ASSENT_ACCOUNT_MAIL_ORIGIN = publicOrigin;
  globalThis.fetch = (url, options) => {
    assert.equal(url.href, publicOrigin + "/api/jobs/account-mail");
    return fetchApp(origin + "/api/jobs/account-mail", options);
  };
  try {
    await runAccountMailSchedule(JSON.parse(ses.accountSchedule.Target.Input));
  } finally {
    globalThis.fetch = fetchApp;
    if (previousOrigin === undefined) delete process.env.ASSENT_ACCOUNT_MAIL_ORIGIN;
    else process.env.ASSENT_ACCOUNT_MAIL_ORIGIN = previousOrigin;
  }
}

function accountPost(action,body) {
  return fetch(origin+"/api/app/auth/"+action,{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(body),
  });
}

function fixtureMailLink(message) {
  return new URL(message.Content.Simple.Body.Text.Data.split(/\s+/).find(part=>part.startsWith(origin)));
}

async function verifyCredentialRecovery() {
  const email="assent-credential-recovery@example.test";
  const password="Fictional credential recovery ABC1!";
  const accountRequest=(action)=>fetch(origin+"/api/app/auth/"+action,{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({email}),
  });
  const outbox=()=>db.query("select kind,status from outbox where recipient=$1",[email]);
  const requestsBefore=identity.accountLinkRequests;
  identity.setAccountLinksUnavailable(true);
  try {
    const unavailable=await accountRequest("signup");
    assert.equal(unavailable.status,503);
    assert.deepEqual(await unavailable.json(),{
      error:"The account email could not be prepared. Try again shortly.",
    });
    assert.equal(identity.accountLinkRequests,requestsBefore+1);
    assert.deepEqual((await outbox()).rows,[]);
    assert.deepEqual(ses.received,[]);
  } finally {
    identity.setAccountLinksUnavailable(false);
  }
  const acknowledgement=ses.holdAcknowledgement(email);
  const response=accountRequest("resend");
  try {
    const reached=await Promise.race([
      acknowledgement.received.then(()=>"SES request"),
      response.then(()=>"app response"),
      delay(8_000,"timeout",{ref:false}),
    ]);
    assert.equal(reached,"SES request","The resend returned before the native SES submission started.");
    assert.deepEqual((await outbox()).rows,[{kind:"verify",status:"sending"}]);
    const outcome=await Promise.race([
      response.then(()=>"app response"),
      delay(100,"still waiting"),
    ]);
    assert.equal(outcome,"still waiting","The resend returned before SES acknowledgement.");
  } finally {
    acknowledgement.release();
    await response;
  }
  const resend=await response;
  assert.equal(resend.status,200);
  assert.deepEqual(await resend.json(),{verified:false,queued:true});
  const verificationMail=await ses.mail(email,/Verify your Neander Purchase Approvals email address/);
  assert.deepEqual((await outbox()).rows,[{kind:"verify",status:"accepted"}]);
  assert.equal(identity.accountLinkRequests,requestsBefore+2);
  assert.equal(ses.received.length,1);
  const {rows:mailWindows}=await db.query(`select key,window_start::text,
    window_start=date_trunc('minute',window_start) as aligned
    from auth_limits where key in ('mail-dispatch:total','mail-dispatch:verify') order by key`);
  assert.equal(mailWindows.length,2);
  assert.ok(mailWindows.every(window=>window.aligned));
  assert.equal(mailWindows[0].window_start,mailWindows[1].window_start);
  const verificationLink=verificationMail.Content.Simple.Body.Text.Data.split(/\s+/).find(part=>part.startsWith(origin));
  const verificationCode=new URL(verificationLink).searchParams.get("code");
  assert.equal((await fetch(origin+"/api/app/auth/action",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({mode:"verifyEmail",code:verificationCode,password}),
  })).status,200);
  const verifiedSignIn=await fetch(origin+"/api/app/auth/signin",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({email,password}),
  });
  assert.equal(verifiedSignIn.status,200);
  assert.equal((await verifiedSignIn.json()).verified,true);

  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=30 where key='mail-dispatch:total'");
  const firstReset = await accountRequest("forgot");
  assert.equal(firstReset.status,200);
  assert.deepEqual(await firstReset.json(),{requested:true});
  const resetJobs = () => db.query("select id,status,attempts from outbox where recipient=$1 and kind='reset'",[email]);
  const {rows:[deferred]} = await resetJobs();
  assert.equal(deferred.status,"queued");
  assert.equal(deferred.attempts,0);
  assert.equal(identity.accountLinkRequests,requestsBefore+3);
  assert.equal(ses.messages(email,/Reset/).length,0);

  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=24 where key='mail-dispatch:total'");
  const schedule = ses.accountSchedule;
  assert.equal(schedule?.State,"ENABLED");
  assert.equal(schedule?.ScheduleExpression,"rate(1 minute)");
  assert.equal((await fetch(origin + "/api/jobs/account-mail",{method:"POST"})).status,404);
  assert.equal((await resetJobs()).rows[0].status,"queued");
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=6 where key='mail-dispatch:verify'");
  await invokeMailSchedule();
  await invokeMailSchedule();
  assert.deepEqual((await resetJobs()).rows,[{id:deferred.id,status:"accepted",attempts:1}]);
  assert.equal(identity.accountLinkRequests,requestsBefore+3);
  assert.equal(ses.messages(email,/Reset/).length,1);
  assert.equal((await db.query("select attempts from auth_limits where key='mail-dispatch:total'")).rows[0].attempts,25);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=30 where key='mail-dispatch:total'");
  const verificationRecipient="verification-under-reset-cap@example.test";
  assert.equal((await fetch(origin+"/api/app/auth/signup",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({email:verificationRecipient}),
  })).status,200);
  assert.equal((await accountRequest("forgot")).status,200);
  const secondReset=async()=>(await resetJobs()).rows.find(row=>row.id!==deferred.id);
  assert.equal((await secondReset()).status,"queued");
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=6 where key='mail-dispatch:reset'");
  await db.query(`insert into auth_limits(key,window_start,attempts)
    values ('mail-dispatch:workspace',date_trunc('minute',now()),18)
    on conflict (key) do update set window_start=excluded.window_start,attempts=excluded.attempts`);
  await db.query("update auth_limits set window_start=now()-interval '61 seconds' where key in ('mail-dispatch:total','mail-dispatch:verify')");
  await invokeMailSchedule();
  assert.equal((await secondReset()).status,"queued");
  const registeredMail=await ses.mail(verificationRecipient,/Verify your Neander Purchase Approvals email address/);
  await db.query("update auth_limits set attempts=0 where key='mail-dispatch:reset'");
  const competingReset=()=>fetch(origin+"/api/app/auth/forgot",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({email:verificationRecipient}),
  });
  assert.equal((await competingReset()).status,200);
  assert.equal((await secondReset()).status,"accepted");
  assert.equal(ses.messages(verificationRecipient,/Reset/).length,0);
  const {rows:[pendingRecovery]}=await db.query("select id,verified_recovery from outbox where kind='reset' and recipient=$1",[verificationRecipient]);
  assert.equal(pendingRecovery.verified_recovery,false);
  await db.query(`insert into auth_limits(key,window_start,attempts)
    values ('mail-dispatch:pending-reset',date_trunc('minute',now()),1)
    on conflict (key) do update set window_start=excluded.window_start,attempts=excluded.attempts`);
  assert.equal((await competingReset()).status,200);
  assert.equal(ses.messages(verificationRecipient,/Reset/).length,0);
  const pendingVerifyLink=registeredMail.Content.Simple.Body.Text.Data.split(/\s+/).find(part=>part.startsWith(origin));
  const pendingVerifyCode=new URL(pendingVerifyLink).searchParams.get("code");
  const resetPriorityKey="reset-priority:"+createHash("sha256").update(verificationRecipient).digest("hex");
  await db.query(`insert into auth_limits(key,window_start,attempts) values ($1,now(),3)
    on conflict (key) do update set window_start=excluded.window_start,attempts=excluded.attempts`,[resetPriorityKey]);
  const verifyCode=code=>fetch(origin+"/api/app/auth/action",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({mode:"verifyEmail",code,password}),
  });
  const pendingStatus=async()=>(await db.query("select verified_recovery,status from outbox where id=$1",[pendingRecovery.id])).rows[0];
  await db.query("update auth_limits set attempts=0 where key='mail-dispatch:pending-reset'");
  ses.setMode(verificationRecipient,"throttle");
  const sendingRecovery=ses.holdAcknowledgement(verificationRecipient);
  const heldRecovery=competingReset();
  try {
    const reached=await Promise.race([sendingRecovery.received.then(()=>true),heldRecovery.then(()=>false),delay(8_000,false,{ref:false})]);
    assert.equal(reached,true);
    assert.deepEqual(await pendingStatus(),{verified_recovery:false,status:"sending"});
    assert.equal((await verifyCode(pendingVerifyCode)).status,200);
    assert.deepEqual(await pendingStatus(),{verified_recovery:true,status:"sending"});
  } finally {
    sendingRecovery.release();
    assert.equal((await heldRecovery).status,200);
  }
  assert.deepEqual(await pendingStatus(),{verified_recovery:true,status:"retry"});
  ses.setMode(verificationRecipient,"success");
  await db.query("update auth_limits set attempts=2 where key='mail-dispatch:pending-reset'");
  await db.query("update auth_limits set attempts=0 where key='mail-dispatch:reset'");
  await db.query("update outbox set next_at=now() where id=$1",[pendingRecovery.id]);
  await invokeMailSchedule();
  assert.deepEqual((await db.query("select id,verified_recovery,status from outbox where kind='reset' and recipient=$1",[verificationRecipient])).rows,
    [{id:pendingRecovery.id,verified_recovery:true,status:"accepted"}]);
  assert.equal(ses.messages(verificationRecipient,/Reset/).length,2);
  await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:workspace','mail-dispatch:reset','mail-dispatch:pending-reset','mail-dispatch:verify')");
  const deferredPromotion="verification-with-outbox-failure@assent.example";
  const fixtureAction=kind=>fetch(origin+"/api/app/auth/"+kind,{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},
    body:JSON.stringify({email:deferredPromotion}),
  });
  assert.equal((await fixtureAction("signup")).status,200);
  const promotionMessage=await ses.mail(deferredPromotion,/Verify your Neander Purchase Approvals email address/);
  const promotionLink=promotionMessage.Content.Simple.Body.Text.Data.split(/\s+/).find(part=>part.startsWith(origin));
  await db.query("insert into auth_limits(key,window_start,attempts) values ('mail-dispatch:pending-reset',date_trunc('minute',now()),2)");
  assert.equal((await fixtureAction("forgot")).status,200);
  const checkPromotion=async()=>(await db.query("select verified_recovery,status from outbox where kind='reset' and recipient=$1",[deferredPromotion])).rows[0];
  assert.deepEqual(await checkPromotion(),{verified_recovery:false,status:"queued"});
  await db.query(`create function fixture_fail_promotion() returns trigger language plpgsql as $$
    begin raise exception 'fixture promotion unavailable'; end $$;
    create trigger fixture_fail_promotion before update of verified_recovery on outbox for each row
      when (new.recipient='verification-with-outbox-failure@assent.example' and new.verified_recovery)
      execute function fixture_fail_promotion();`);
  try {
    assert.equal((await verifyCode(new URL(promotionLink).searchParams.get("code"))).status,200);
    assert.deepEqual(await checkPromotion(),{verified_recovery:false,status:"queued"});
  } finally {
    await db.query("drop trigger fixture_fail_promotion on outbox; drop function fixture_fail_promotion()");
  }
  await invokeMailSchedule();
  assert.deepEqual(await checkPromotion(),{verified_recovery:true,status:"accepted"});
  await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:workspace','mail-dispatch:reset','mail-dispatch:pending-reset','mail-dispatch:verify')");
}

async function verifyEnrollment(auth) {
  const email="assent-enrollment@example.test";
  const signupPassword="Fictional signup input A1!";
  const pendingPassword="Fictional pending fixture B2!";
  const ownerPassword="Fictional mailbox owner C3!";
  // Each request is independent. The owner receives the link and submits
  // their password without carrying a cookie from the signup client.
  const signIn=password=>accountPost("signin",{email,password});
  const signup=await accountPost("signup",{email,password:signupPassword});
  assert.equal(signup.status,200);
  assert.equal(signup.headers.has("set-cookie"),false);
  const rejected=await signIn(signupPassword);
  assert.equal(rejected.status,401,"A password sent to signup cannot authenticate");
  assert.equal(rejected.headers.has("set-cookie"),false);

  const {uid}=await auth.getUserByEmail(email);
  await auth.updateUser(uid,{emailVerified:true,password:pendingPassword});
  const pending=await signIn(pendingPassword);
  assert.equal(pending.status,200);
  assert.equal((await pending.json()).verified,false,"Provider verification leaves Assent enrollment pending");
  assert.equal(pending.headers.has("set-cookie"),false);

  const oldCookie=randomBytes(32).toString("base64url");
  const tokenHash=createHash("sha256").update(oldCookie).digest("hex");
  await db.query(`insert into sessions (token_hash,user_id,email,auth_time,expires_at)
    values ($1,$2,$3,floor(extract(epoch from clock_timestamp())),now()+interval '1 hour')`,
    [tokenHash,uid,email]);
  const session=async cookie=>(await fetch(origin+"/api/app/session",{headers:{Cookie:cookie}})).json();
  assert.equal((await session("assent_session="+oldCookie)).email,null,"Pending identities cannot use an existing app session");

  await ses.mail(email,/Verify your Neander Purchase Approvals email address/);
  const resend=await accountPost("resend",{email});
  assert.equal(resend.status,200);
  assert.deepEqual(await resend.json(),{verified:false,queued:true});
  const nextMail=await ses.mail(email,/Verify your Neander Purchase Approvals email address/,1);
  const code=fixtureMailLink(nextMail).searchParams.get("code");
  const complete=()=>accountPost("action",{mode:"verifyEmail",code,password:ownerPassword});
  assert.equal((await complete()).status,200);
  assert.equal((await db.query("select 1 from sessions where token_hash=$1",[tokenHash])).rowCount,0,
    "Completion deletes the seeded pending session");
  assert.equal((await complete()).status,422,"Enrollment links are single-use");
  assert.equal((await signIn(signupPassword)).status,401);
  assert.equal((await signIn(pendingPassword)).status,401);
  assert.equal((await session("assent_session="+oldCookie)).email,null,"Completion invalidates prior app sessions");
  const owner=await signIn(ownerPassword);
  assert.equal(owner.status,200);
  assert.equal((await owner.json()).verified,true);
  const cookie=owner.headers.getSetCookie()[0].split(";",1)[0];
  assert.equal((await session(cookie)).email,email);
  await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:verify')");
}

async function verifyDeferredEnrollment() {
  const email="assent-deferred-enrollment@example.test";
  const password="Fictional deferred enrollment A1!";
  assert.equal((await accountPost("signup",{email})).status,200);
  const original=await ses.mail(email,/Verify your Neander Purchase Approvals email address/);
  const code=fixtureMailLink(original).searchParams.get("code");
  // Keep the verification lane full even when the check crosses a minute boundary.
  await db.query(`update auth_limits set attempts=4,window_start=date_trunc('minute',now())+interval '1 minute'
    where key='mail-dispatch:verify'`);
  try {
    const resent=await accountPost("resend",{email});
    assert.equal(resent.status,200);
    assert.deepEqual(await resent.json(),{verified:false,queued:true});
    const mailStates=async()=>(await db.query(
      "select status from outbox where recipient=$1 and kind='verify' order by created_at",[email],
    )).rows.map(row=>row.status);
    assert.deepEqual(await mailStates(),["accepted","queued"]);
    assert.equal((await accountPost("action",{mode:"verifyEmail",code,password})).status,200,
      "The original link completes enrollment while replacement mail is deferred");
    assert.deepEqual(await mailStates(),["accepted","obsolete"]);
    const owner=await accountPost("signin",{email,password});
    assert.equal(owner.status,200);
    assert.deepEqual(await owner.json(),{verified:true});
  } finally {
    await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:verify')");
  }
}

async function verifySignInOverlappingEnrollment() {
  const email="assent-enrollment-overlap@example.test";
  const password="Fictional mailbox owner overlap A1!";
  const hold=identity.holdNextProviderRequest("signInWithPassword");
  const signIn=()=>accountPost("signin",{email,password});
  const earlier=signIn();
  const finished=Promise.allSettled([earlier]);
  try {
    const waiting=await Promise.race([hold.received.then(()=>true),delay(5_000,false,{ref:false})]);
    assert.ok(waiting,"Sign-in reached the provider before enrollment");
    assert.equal((await accountPost("signup",{email})).status,200);
    const code=fixtureMailLink(await ses.mail(email,/Verify your Neander Purchase Approvals email address/)).searchParams.get("code");
    assert.equal((await accountPost("action",{mode:"verifyEmail",code,password})).status,200);
  } finally {
    hold.release();
    await finished;
  }
  const overlapping=await earlier;
  assert.equal(overlapping.status,200);
  assert.equal((await overlapping.json()).verified,false);
  assert.equal(overlapping.headers.has("set-cookie"),false,"Sign-in begun before enrollment issues no cookie");
  const fresh=await signIn();
  assert.equal(fresh.status,200);
  assert.deepEqual(await fresh.json(),{verified:true});
  assert.ok(fresh.headers.has("set-cookie"),"A fresh sign-in with the mailbox owner's password succeeds");
  await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:verify')");
}

async function verifyWorkspaceDuringLinkGeneration(admin,space) {
  const emails=Array.from({length:8},(_,index)=>`assent-delayed-${index}@example.test`);
  const hold=identity.holdAccountLinks(emails);
  const enrollments=emails.map(email=>accountPost("signup",{email}));
  const finished=Promise.allSettled(enrollments);
  try {
    const waiting=await Promise.race([hold.received.then(()=>true),delay(8_000,false,{ref:false})]);
    assert.ok(waiting,"The fixture received all delayed link requests");
    const result=await admin.request.get("/api/app"+space,{timeout:4_000});
    assert.equal(result.status(),200,"Workspace access remains available during managed link generation");
  } finally {
    hold.release();
    await finished;
  }
  for (const response of await Promise.all(enrollments)) assert.equal(response.status,200);
}

async function verifyWorkspaceDuringEnrollmentCompletion(admin,space) {
  const email="assent-delayed-confirmation@example.test";
  assert.equal((await accountPost("signup",{email})).status,200);
  const code=fixtureMailLink(await ses.mail(email,/Verify your Neander Purchase Approvals email address/)).searchParams.get("code");
  const complete=()=>accountPost("action",{mode:"verifyEmail",code,password:"Fictional confirmation A1!"});
  const hold=identity.holdNextProviderRequest("update");
  const confirmations=Array.from({length:8},complete);
  const finished=Promise.allSettled(confirmations);
  try {
    const waiting=await Promise.race([hold.received.then(()=>true),delay(5_000,false,{ref:false})]);
    assert.ok(waiting,"Enrollment is waiting on mailbox verification at the provider");
    const transactions=await until(async()=>{
      const {rows}=await db.query(`
        select application_name from pg_stat_activity
        where pid<>pg_backend_pid() and query like '%for update of enrollment%'
          and state in ('active','idle in transaction')
      `);
      return rows.length>=2 && rows;
    },"A duplicate confirmation did not reach the enrollment lock.");
    assert.deepEqual(transactions.map(row=>row.application_name),["assent-enrollment","assent-enrollment"],
      "Confirmation and its lock waiter use only the bounded enrollment pool");
    const result=await admin.request.get("/api/app"+space,{timeout:4_000});
    assert.equal(result.status(),200,"Workspace access remains available during mailbox confirmation");
  } finally {
    hold.release();
    await finished;
  }
  const statuses=(await Promise.all(confirmations)).map(response=>response.status).sort((a,b)=>a-b);
  assert.deepEqual(statuses,[200,422,422,422,422,422,422,422],"Only one confirmation consumes the link");
}

async function verifyLegacyEnrollment(auth,admin,space) {
  const email="assent-legacy-enrollment@example.test";
  const oldPassword="Fictional pre-upgrade enrollment A1!";
  const password="Fictional upgraded enrollment B2!";
  const invitation=await admin.request.post("/api/app"+space+"/invites",{headers:{Origin:origin},data:{email,role:"employee"}});
  assert.equal(invitation.status(),201);
  await invokeMailSchedule();
  const destination=fixtureMailLink(await ses.mail(email,/You’re invited to/)).pathname;
  assert.match(destination,/^\/invite\/[a-zA-Z0-9_-]{43}$/);

  // A pre-upgrade verification message carries a provider code issued before
  // Assent recorded enrollment proofs.
  await auth.createUser({email,password:oldPassword});
  const providerLink=new URL(await auth.generateEmailVerificationLink(email));
  const legacy=new URL("/auth/action",origin);
  legacy.search=new URLSearchParams({mode:"verifyEmail",code:providerLink.searchParams.get("oobCode"),returnTo:destination});
  const context=await browser.newContext();
  try {
    const page=await context.newPage();
    await page.goto(legacy.href);
    await page.getByLabel("New password").fill(password);
    await page.getByRole("button",{name:"Verify email",exact:true}).click();
    const enrollmentForm=page.locator("form").filter({has:page.getByLabel("New password")});
    await expect(enrollmentForm.getByRole("alert")).toContainText("This link has expired");
    await page.getByRole("button",{name:"Request a new verification link"}).click();
    await page.getByLabel("Work email").fill(email);
    await page.getByRole("button",{name:"Send verification email"}).click();
    await expect(page.getByRole("heading",{name:"Check your email"})).toBeVisible();
    const fresh=fixtureMailLink(await ses.mail(email,/Verify your Neander Purchase Approvals email address/));
    assert.equal(fresh.searchParams.get("returnTo"),destination);
    await page.goto(fresh.href);
    await page.getByLabel("New password").fill(password);
    await page.getByRole("button",{name:"Verify email",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Email verified"})).toBeVisible();
    await page.getByRole("link",{name:"Continue to sign in"}).click();
    await expect(page).toHaveURL(origin+destination);
    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Password",{exact:true}).fill(password);
    await page.getByRole("button",{name:"Sign in",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Accept workspace invitation"})).toBeVisible();
    await page.getByLabel("Your name").fill("Legacy enrollment fixture");
    await page.getByRole("button",{name:"Join workspace"}).click();
    await expect(page).toHaveURL(origin+space);
  } finally {
    await context.close();
  }
}

try {
  await mkdir("test-results",{recursive:true});
  hostPg=await freePort();
  postgres=startContainer("db",["--publish","127.0.0.1:"+hostPg+":5432","--env","POSTGRES_USER=assent","--env","POSTGRES_PASSWORD="+testPassword,
    "--env","POSTGRES_DB=assent","postgres:16-alpine"]);
  db=new pg.Pool({connectionString:databaseUrl("127.0.0.1",hostPg),connectionTimeoutMillis:1000});
  await until(()=>db.query("select 1"),"Postgres failed to start.");
  await verifyReviewerRoleMigration(db);
  assert.equal((await db.query("select to_regclass('public.workspaces') as name")).rows[0].name,null);
  const gcs=startContainer("storage",["--publish","127.0.0.1::4443","fsouza/fake-gcs-server:1.54.0","-scheme","http","-backend","memory"]);
  gcsPort=docker("port",gcs,"4443/tcp").split(":").at(-1);
  await until(async()=>{
    const response=await fetch("http://127.0.0.1:"+gcsPort+"/storage/v1/b?project="+authProject,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"assent-fixture-bucket"})});
    return response.ok;
  },"Private GCS protocol fixture failed to start.");
  storage=await storageFixture(gcsPort);
  authPort=await freePort();
  const config=join(workspace,"firebase.json");
  await writeFile(config,JSON.stringify({emulators:{auth:{host:"0.0.0.0",port:authPort},hub:{port:await freePort()},logging:{port:await freePort()},singleProjectMode:true,ui:{enabled:false}}}));
  const firebase=process.env.ASSENT_FIREBASE_COMMAND || "firebase";
  emulator=spawn(firebase,["emulators:start","--only","auth","--project",authProject,"--config",config],{cwd:workspace,stdio:"ignore"});
  let authError;
  emulator.on("error",error=>{authError=error;});
  const tenant=await newFixtureTenant("127.0.0.1:"+authPort).catch(error=>{throw authError ?? error;});
  const startingKey=randomBytes(32).toString("base64url");
  // The unprivileged app container reads this disposable key through a read-only mount.
  await writeFile(startingKeyFile,startingKey,{mode:0o644});
  identity=await authFixture(authPort,tenant,startingKey);
  ses=await sesFixture(0,{scheduleFailures:100});
  const runtimeOrigin="http://"+host+":"+identity.port;
  const environment={
    NODE_ENV:"production",HOSTNAME:local?"127.0.0.1":"0.0.0.0",PORT:String(port),
    APP_ORIGIN:origin,DATABASE_URL:databaseUrl(host,hostPg),ASSENT_OUTBOX_SECRET:"only for this disposable automated verification",
    FIREBASE_AUTH_EMULATOR_HOST:host+":"+identity.port,NEANDER_AUTH_PROJECT_ID:authProject,NEANDER_AUTH_TENANT_ID:tenant,
    NEANDER_AUTH_API_KEY:authProject,NEANDER_AUTH_DOMAIN:authProject+".firebaseapp.com",
    GOOGLE_APPLICATION_CREDENTIALS:"",
    NEANDER_AUTH_ACCOUNT_LINK_URL:runtimeOrigin+"/cloud/auth/account-link",
    NEANDER_AUTH_CREDENTIAL_MODE:"app-pass",NEANDER_PUBLISHED_RUNTIME_URL:runtimeOrigin,
    NEANDER_STARTING_KEY_FILE:local?startingKeyFile:mountedStartingKeyFile,
    GOOGLE_CLOUD_PROJECT:authProject,NEANDER_STORAGE_BUCKET:"assent-fixture-bucket",
    STORAGE_EMULATOR_HOST:"http://"+host+":"+storage.port,AWS_ENDPOINT_URL:ses.endpoint.replace("127.0.0.1",host),
    AWS_REGION:"us-east-1",AWS_ACCESS_KEY_ID:"assent-fixture",AWS_SECRET_ACCESS_KEY:"assent-fixture",
    AWS_SCHEDULER_GROUP:"assent-fixture",AWS_SCHEDULER_EXECUTION_ROLE_ARN:"arn:aws:iam::111111111111:role/assent-fixture",
    ASSENT_ACCOUNT_MAIL_ARN:"arn:aws:lambda:us-east-1:111111111111:function:assent-account-mail",
    NEANDER_EMAIL_FROM:"assent@sender.example",AWS_SES_CONFIGURATION_SET:"assent-test",
  };
  await startApp(environment);
  assert.ok(ses.failedScheduleRequests>=3);
  assert.equal(ses.accountSchedule,undefined);
  assert.deepEqual(await (await fetch(origin+"/api/health")).json(),{status:"ok"});
  await assertReadiness(503);
  await assertStartupReadiness(origin, 503);
  execFileSync(process.execPath,[".neander/migrate.mjs"],{env:{...process.env,DATABASE_URL:databaseUrl("127.0.0.1",hostPg)},stdio:"inherit"});
  await assertReadiness(503);
  ses.allowSchedule();
  await until(async()=>(await fetch(origin+"/api/ready")).status===200,"The app never confirmed its mail schedule.");
  assert.equal(ses.accountSchedule?.State,"ENABLED","the scheduler recovers before account traffic");
  await assertReadiness(200);
  await assertStartupReadiness(origin, 200);
  console.log("PASS: built app startup probe returned HTTP 503 before migration and HTTP 200 afterward.");
  assert.equal((await fetch(origin+"/api/missing")).status,404);
  await verifyCredentialRecovery();
  process.env.FIREBASE_AUTH_EMULATOR_HOST="127.0.0.1:"+authPort;
  const {initializeApp}=await import("firebase-admin/app");
  const {getAuth}=await import("firebase-admin/auth");
  const enrollmentAuth=getAuth(initializeApp({projectId:authProject},"assent-enrollment-fixture")).tenantManager().authForTenant(tenant);
  await verifyEnrollment(enrollmentAuth);
  await verifySignInOverlappingEnrollment();
  await verifyDeferredEnrollment();
  browser=await chromium.launch({headless:true});
  const {payloads,workspace:space,admin,foreign,outsider,recordings}=await approvalJourney({browser,origin,ses,db,invokeMailSchedule,record:process.env.ASSENT_RECORD==="1",restart:async()=>{
    await stopApp();
    await db.end();
    docker("stop","--time","5",postgres);
    await startApp(environment);
    await assertReadiness(503);
    docker("start",postgres);
    db=new pg.Pool({connectionString:databaseUrl("127.0.0.1",hostPg),connectionTimeoutMillis:1000});
    await until(()=>db.query("select 1"),"Postgres did not restart.");
    await assertReadiness(200);
  }});
  assert.deepEqual(identity.generatedActions,new Set(["VERIFY_EMAIL","PASSWORD_RESET"]));
  // The journey receives the original pool and completes its query assertions before restart.
  const operatorOutcomes=await exerciseQueue({db,workspace:space,admin,foreign,outsider,ses,origin,invokeMailSchedule});
  await verifyQuoteQuota({
    db,storage,origin,space,admin,foreign,outsider,until,bucket:environment.NEANDER_STORAGE_BUCKET,
    withSecondApp:(verify)=>withSecondApp(environment,verify),
  });
  if(appContainer){
    const events=docker("logs",appContainer).split("\n").filter(line=>line.startsWith("Assent SES outcome: "));
    for(const {id,status,recipient} of operatorOutcomes){
      const match=events.filter(line=>line.includes(`"invitationId":"${id}"`)&&line.includes(`"status":"${status}"`));
      assert.equal(match.length,1,`Operator logs must include one ${status} outcome for the invitation`);
      assert.ok(events.every(event=>!event.includes(recipient)));
    }
  }
  await db.query("delete from auth_limits where key like 'mail-dispatch:%'");
  await verifyLegacyEnrollment(enrollmentAuth,admin,space);
  await verifyWorkspaceDuringLinkGeneration(admin,space);
  await db.query("delete from auth_limits where key in ('mail-dispatch:total','mail-dispatch:verify')");
  await verifyWorkspaceDuringEnrollmentCompletion(admin,space);
  console.log("PASS: enrollment rejects overlapping sign-in, clears old sessions, preserves deferred links, recovers invitations, and keeps workspace access available during link generation and confirmation.");
  await captureMail(browser,payloads,origin);
  for(const {label,context} of recordings){
    const video=context.pages()[0]?.video();
    await context.close();
    if(video) await video.saveAs("test-results/recordings/"+label+".webm");
  }
  const databaseForSeed=databaseUrl("127.0.0.1",hostPg);
  const seed=()=>execFileSync(process.execPath,["scripts/seed.mjs"],{env:{...process.env,DATABASE_URL:databaseForSeed},stdio:"inherit"});
  seed();
  await seedFixtureIdentities(tenant);
  const rateLimitedEmail="assent-rate-limited@example.test";
  const fallbackKey="credentials:"+createHash("sha256").update(rateLimitedEmail).digest("hex");
  await db.query("insert into auth_limits(key,attempts) values ($1,12)",[fallbackKey]);
  const loginPost=email=>fetch(origin+"/api/app/auth/signin",{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json","X-Forwarded-For":"192.0.2.10"},
    body:JSON.stringify({email,password:"Assent seeded fixture only!"}),
  });
  try {
    assert.equal((await loginPost(rateLimitedEmail)).status,429);
    const independent=await loginPost("avery@juniper.example");
    assert.equal(independent.status,200);
    assert.deepEqual(await independent.json(),{verified:true});
    assert.ok(independent.headers.has("set-cookie"));
  } finally {
    await db.query("delete from auth_limits where key=$1",[fallbackKey]);
  }
  const gallerySession=await browser.newContext({viewport:{width:1440,height:900}});
  const gallery=await gallerySession.newPage();
  await gallery.goto(origin);
  await gallery.getByLabel("Work email").fill("avery@juniper.example");
  await gallery.getByLabel("Password",{exact:true}).fill("Assent seeded fixture only!");
  await gallery.getByRole("button",{name:"Sign in",exact:true}).click();
  await gallery.getByRole("link",{name:/Juniper Signal/}).click();
  await expect(gallery.getByText("Design collaboration licenses",{exact:true})).toBeVisible();
  await gallery.screenshot({path:"test-results/seeded-requests.png",animations:"disabled"});
  await gallery.setViewportSize({width:375,height:812});
  await gallery.reload();
  await expect(gallery.getByText("Design collaboration licenses",{exact:true})).toBeVisible();
  const navToggle=gallery.getByRole("button",{name:"Open navigation"});
  await gallery.keyboard.press("Tab");
  await expect(navToggle).toBeFocused();
  await gallery.keyboard.press("Enter");
  await expect(gallery.getByRole("button",{name:"Close workspace navigation"})).toBeVisible();
  await gallery.keyboard.press("Escape");
  await expect(navToggle).toBeFocused();
  const phoneHitArea=async (target)=>{
    await target.scrollIntoViewIfNeeded();
    assert.equal(await target.evaluate(element=>{
      const {x,y,width,height}=element.getBoundingClientRect();
      if(width<44 || height<44)return false;
      return [-21,0,21].every(dx=>[-21,0,21].every(dy=>
        element.contains(document.elementFromPoint(x+width/2+dx,y+height/2+dy)),
      ));
    }),true,await target.getAttribute("aria-label") ?? "The control needs a reachable 44px touch area.");
  };
  for(const target of [
    navToggle,
    gallery.getByRole("button",{name:"View settings",exact:true}),
    gallery.getByRole("button",{name:/Sorted by/}),
    gallery.getByRole("checkbox",{name:/^Select ac080000/}).first(),
  ]) await phoneHitArea(target);
  const requestLink=gallery.getByRole("button",{name:"Design collaboration licenses",exact:true});
  await requestLink.press("Enter");
  await expect(gallery.getByRole("button",{name:"Open request",exact:true})).toBeFocused();
  await gallery.keyboard.press("Shift+Tab");
  const nextRecord=gallery.getByRole("button",{name:"Next record",exact:true});
  await expect(nextRecord).toBeFocused();
  await phoneHitArea(nextRecord);
  await phoneHitArea(gallery.getByRole("button",{name:"Close record",exact:true}));
  assert.equal(await nextRecord.evaluate(element=>getComputedStyle(element).outlineStyle),"solid");
  await gallery.keyboard.press("Tab");
  await expect(gallery.getByRole("button",{name:"Open request",exact:true})).toBeFocused();
  await gallery.keyboard.press("Tab");
  await expect(gallery.getByRole("button",{name:"Close record",exact:true})).toBeFocused();
  await gallery.keyboard.press("Escape");
  await expect(requestLink).toBeFocused();
  assert.equal(await requestLink.evaluate(element=>getComputedStyle(element).outlineStyle),"solid");
  await gallery.setViewportSize({width:1440,height:900});
  await inspectUI(gallery,"seeded-requests","employee");
  await requestLink.press("Enter");
  await expect(gallery.getByRole("button",{name:"Open request",exact:true})).toBeFocused();
  await inspectUI(gallery,"record-drawer","employee");
  await gallery.getByRole("button",{name:"Open request",exact:true}).click();
  await expect(gallery.getByRole("heading",{name:"Design collaboration licenses"})).toBeVisible();
  await gallery.getByRole("link",{name:"Revise request",exact:true}).click();
  await gallery.getByLabel("Purchase title").fill("Design collaboration licenses · revised");
  await gallery.getByRole("button",{name:"Submit new revision"}).click();
  await expect(gallery.getByRole("heading",{name:"Design collaboration licenses · revised"})).toBeVisible();
  seed();
  await gallery.reload();
  await expect(gallery.getByRole("heading",{name:"Design collaboration licenses · revised"})).toBeVisible();
  await gallerySession.close();
  await finishUI();
  if(process.env.ASSENT_REVIEW_DIR){
    const output=process.env.ASSENT_REVIEW_DIR;
    await mkdir(output,{recursive:true});
    await writeFile(join(output,"launch.json"),JSON.stringify({
      origin,firstUseWorkspace:space,seededWorkspace:"/workspaces/ac080000-0000-4000-a000-000000000001",
      seedAccounts:["admin","avery","jordan","morgan"].map(name=>name+"@juniper.example"),
      seedPassword:"Assent seeded fixture only!", run:"Local isolated fixtures only",
    }));
    console.log("The local review fixture is ready.");
    for(let count=0;count<1200;count++){
      try { await access(join(output,"release")); break; } catch {}
      await new Promise(resolve=>setTimeout(resolve,500));
    }
  }
  console.log("PASS: built app, managed provider protocol fixtures, isolated PostgreSQL restart, native auth codes, multi-actor approval, private attachments, email, export and purchase order.");
} catch(error) {
  if(appContainer) console.error(docker("logs",appContainer));
  throw error;
} finally {
  await browser?.close();
  await db?.end();
  ses?.close();
  storage?.close();
  identity?.close();
  await stopProcess(app);
  await stopProcess(emulator);
  for(const name of containerNames.reverse()) {
    try { docker("rm","--force",name); } catch {}
  }
  await rm(workspace,{recursive:true,force:true});
}
