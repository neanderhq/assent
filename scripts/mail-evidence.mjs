import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";

async function waitStatus(db,recipient,status) {
  for(let index=0;index<80;index++) {
    const {rows:[row]}=await db.query("select status,attempts,message_id,payload from outbox where recipient=$1 order by created_at desc limit 1",[recipient]);
    if(row?.status===status) return row;
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  assert.fail(recipient+" did not reach "+status);
}

export async function exerciseQueue({db,workspace,admin,foreign,outsider,ses,origin,invokeMailSchedule}) {
  const send=(actor,space,action,data)=>actor.request.post("/api/app"+space+action,{headers:{Origin:origin},data});
  const request=(action,data)=>send(admin,workspace,action,data);
  const other=(action,data)=>send(outsider,foreign,action,data);
  await db.query("delete from auth_limits where key='mail-dispatch:total' or key like 'mail-dispatch:%'");
  const testSubjects=/You’re invited to/;
  const throttle="throttle@assent.example";
  const uncertain="uncertain@assent.example";
  const refused="refused@assent.example";
  const operatorOutcomes=[];
  for(const [recipient,mode,expected] of [[throttle,"throttle","retry"],[uncertain,"drop","unknown"],[refused,"reject","failed"]]){
    ses.setMode(recipient,mode);
    const created=await request("/invites",{email:recipient,role:"employee"});
    assert.equal(created.status(),201);
    const {id}=await created.json();
    if(expected!=="retry")operatorOutcomes.push({id,status:expected,recipient});
    await invokeMailSchedule();
    const job=await waitStatus(db,recipient,expected);
    assert.equal(job.attempts,1);
    assert.equal(!!job.payload,expected==="retry");
    assert.equal(job.message_id,null);
  }
  const first=await ses.mail(throttle,testSubjects);
  ses.setMode(throttle,"success");
  const originalRetry=async()=>{
    const {rows:[job]}=await db.query("select status,attempts from outbox where workspace_id=$1 and recipient=$2",[workspace.split("/").at(-1),throttle]);
    return job;
  };
  const throttleBudget="invite-delivery:"+createHash("sha256").update(throttle).digest("hex");
  const expireThrottleBudget=()=>db.query("update auth_limits set window_start=now()-interval '16 minutes' where key=$1",[throttleBudget]);
  await expireThrottleBudget();
  await db.query("update outbox set next_at=now()+interval '1 hour' where recipient=$1 and status='retry'",[throttle]);
  assert.equal((await other("/invites",{email:throttle,role:"employee"})).status(),201);
  await invokeMailSchedule();
  assert.equal(ses.messages(throttle,testSubjects).length,2);
  await db.query("update outbox set next_at=now() where recipient=$1 and status='retry'",[throttle]);
  const responses=await Promise.all([request("/mail",{}),request("/mail",{}),request("/mail",{})]);
  assert.deepEqual(responses.map(r=>r.status()),[202,202,202]);
  assert.equal(ses.messages(throttle,testSubjects).length,2);
  await invokeMailSchedule();
  assert.deepEqual(await originalRetry(),{status:"retry",attempts:1});
  assert.equal(ses.messages(throttle,testSubjects).length,2);
  await expireThrottleBudget();
  await db.query("update outbox set next_at=now() where recipient=$1 and status='retry'",[throttle]);
  await invokeMailSchedule();
  assert.deepEqual(await originalRetry(),{status:"accepted",attempts:2});
  const second=await ses.mail(throttle,testSubjects,2);
  assert.deepEqual(first,second);
  assert.equal(ses.messages(uncertain,testSubjects).length,1);
  assert.equal(ses.messages(refused,testSubjects).length,1);
  assert.equal(ses.messages(throttle,testSubjects).length,3);
  const stale="stale@assent.example";
  await db.query("insert into outbox (id,workspace_id,kind,dedupe_key,recipient,expires_at,status,attempts,touched_at) values(gen_random_uuid(),$1,'invite','test-stale',$2,now()+interval '2 hours','sending',1,now()-interval '5 minutes')",[workspace.split("/").at(-1),stale]);
  await invokeMailSchedule();
  assert.equal((await waitStatus(db,stale,"unknown")).attempts,1);
  assert.equal(ses.messages(stale,testSubjects).length,0);

  const shared="same-recipient@assent.example";
  const sameAddress=await Promise.all([
    request("/invites",{email:shared.toUpperCase(),role:"employee"}),
    other("/invites",{email:shared,role:"employee"}),
  ]);
  assert.deepEqual(sameAddress.map(r=>r.status()),[201,201]);
  assert.equal((await db.query("select count(*)::int as count from invites where email=$1",[shared])).rows[0].count,2);
  const sharedJobs=async()=>(await db.query(
    "select status,attempts from outbox where recipient=$1 order by status",[shared],
  )).rows;
  await Promise.all([request("/mail",{}),other("/mail",{})]);
  assert.deepEqual(await sharedJobs(),[{status:"queued",attempts:0},{status:"queued",attempts:0}]);
  assert.equal(ses.messages(shared,testSubjects).length,0);
  await invokeMailSchedule();
  assert.deepEqual(await sharedJobs(),[{status:"accepted",attempts:1},{status:"queued",attempts:0}]);
  assert.equal(ses.messages(shared,testSubjects).length,1);
  async function visibleInvitation(actor,space,recipient) {
    const response=await actor.request.get("/api/app"+space+"/settings");
    assert.equal(response.status(),200);
    const settings=await response.json();
    assert.ok(settings.mail.every(job=>job.recipient!==recipient));
    const invites=settings.invites.filter(invite=>invite.email===recipient);
    assert.equal(invites.length,1);
    const {id,expires_at,...status}=invites[0];
    assert.ok(id);
    assert.ok(Date.parse(expires_at)>Date.now());
    return status;
  }
  const independentInvite="independent-visibility@assent.example";
  const lifecycle={email:shared,role:"employee",accepted_at:null,revoked_at:null};
  assert.equal((await other("/invites",{email:independentInvite,role:"employee"})).status(),201);
  assert.deepEqual(await visibleInvitation(admin,workspace,shared),lifecycle);
  assert.deepEqual(await visibleInvitation(outsider,foreign,shared),lifecycle);
  assert.deepEqual(await visibleInvitation(outsider,foreign,independentInvite),{...lifecycle,email:independentInvite});
  const recipientBudget="invite-delivery:"+createHash("sha256").update(shared).digest("hex");
  await db.query("update auth_limits set window_start=now()-interval '16 minutes' where key=$1",[recipientBudget]);
  await db.query("update outbox set next_at=now() where recipient=$1 and status='queued'",[shared]);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=6 where key='mail-dispatch:verify'");
  await invokeMailSchedule();
  assert.deepEqual(await sharedJobs(),[{status:"accepted",attempts:1},{status:"accepted",attempts:1}]);
  assert.equal(ses.messages(shared,testSubjects).length,2);

  const distinct=["budget-primary@assent.example","budget-secondary@assent.example"];
  const rows=async()=>(await db.query("select status,attempts from outbox where recipient=any($1::text[]) order by status",[distinct])).rows;
  const sent=()=>distinct.reduce((count,address)=>count+ses.messages(address,testSubjects).length,0);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=30 where key='mail-dispatch:total'");
  const queued=await Promise.all([
    request("/invites",{email:distinct[0],role:"employee"}),
    other("/invites",{email:distinct[1],role:"employee"}),
  ]);
  assert.deepEqual(queued.map(r=>r.status()),[201,201]);
  assert.deepEqual(await rows(),[{status:"queued",attempts:0},{status:"queued",attempts:0}]);
  assert.equal(sent(),0);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=29 where key='mail-dispatch:total'");
  await invokeMailSchedule();
  assert.deepEqual(await rows(),[{status:"accepted",attempts:1},{status:"queued",attempts:0}]);
  assert.equal(sent(),1);
  await db.query("update auth_limits set window_start=now()-interval '61 seconds' where key='mail-dispatch:total'");
  await invokeMailSchedule();
  assert.deepEqual(await rows(),[{status:"accepted",attempts:1},{status:"accepted",attempts:1}]);
  assert.equal(sent(),2);
  const thirdWorkspace=await admin.request.post("/api/app/workspaces",{
    headers:{Origin:origin},data:{intent:randomUUID(),name:"Scheduled mail fixture",displayName:"Fixture administrator"},
  });
  assert.equal(thirdWorkspace.status(),201);
  const third="/workspaces/"+(await thirdWorkspace.json()).id;
  const isolated=["workspace-cap@assent.example","second-workspace-cap@assent.example","workspace-progress@assent.example"];
  const queuedInvites=[request,other,(action,data)=>send(admin,third,action,data)];
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=30 where key='mail-dispatch:total'");
  for(const [index,address] of isolated.entries()){
    assert.equal((await queuedInvites[index]("/invites",{email:address,role:"employee"})).status(),201);
  }
  const saturatedWorkspaces=[workspace,foreign].map(space=>"mail-dispatch:workspace:"+space.split("/").at(-1));
  await db.query(`insert into auth_limits(key,window_start,attempts)
    select key,now(),12 from unnest($1::text[]) as key
    on conflict (key) do update set window_start=excluded.window_start,attempts=excluded.attempts`,[saturatedWorkspaces]);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()),attempts=12 where key in ('mail-dispatch:total','mail-dispatch:workspace')");
  await send(admin,third,"/mail",{});
  assert.equal(ses.messages(isolated[2],testSubjects).length,0);
  await invokeMailSchedule();
  assert.equal((await waitStatus(db,isolated[0],"queued")).attempts,0);
  assert.equal((await waitStatus(db,isolated[1],"queued")).attempts,0);
  assert.equal((await waitStatus(db,isolated[2],"accepted")).attempts,1);
  assert.equal(ses.messages(isolated[0],testSubjects).length,0);
  assert.equal(ses.messages(isolated[1],testSubjects).length,0);
  assert.equal(ses.messages(isolated[2],testSubjects).length,1);

  const rollover="workspace-mail-rollover@assent.example";
  const workspaceUsage=async()=>(await db.query("select attempts from auth_limits where key='mail-dispatch:workspace'")).rows[0].attempts;
  const beforeRollover=await workspaceUsage();
  await db.query("update auth_limits set attempts=0 where key=$1",["mail-dispatch:workspace:"+foreign.split("/").at(-1)]);
  // Model a worker finding that another worker already advanced the total counter.
  await db.query("update auth_limits set window_start=date_trunc('minute',now())+interval '1 minute',attempts=0 where key='mail-dispatch:total'");
  assert.equal((await other("/invites",{email:rollover,role:"employee"})).status(),201);
  await invokeMailSchedule();
  assert.equal((await waitStatus(db,rollover,"queued")).attempts,0);
  assert.equal(await workspaceUsage(),beforeRollover);
  await db.query("update auth_limits set window_start=date_trunc('minute',now()) where key='mail-dispatch:total'");
  await invokeMailSchedule();
  assert.equal((await waitStatus(db,rollover,"accepted")).attempts,1);

  await db.query("delete from auth_limits where key like 'mail-dispatch:%' or key like 'invite-sender:%'");
  const cooling=Array.from({length:12},(_,index)=>`cooling-${index}@assent.example`);
  for(const [index,email] of cooling.entries()) {
    assert.equal((await (index%2===0?request:other)("/invites",{email,role:"employee"})).status(),201);
  }
  await db.query("update outbox set next_at=now()-interval '5 minutes' where recipient=any($1::text[])",[cooling]);
  await db.query(`insert into auth_limits(key,window_start,attempts)
    select key,now(),1 from unnest($1::text[]) as key`,[cooling.map(email=>"invite-delivery:"+createHash("sha256").update(email).digest("hex"))]);
  const unrelated="unrelated-with-cooling-backlog@assent.example";
  assert.equal((await other("/invites",{email:unrelated,role:"employee"})).status(),201);
  await invokeMailSchedule();
  assert.equal((await waitStatus(db,unrelated,"accepted")).attempts,1);
  assert.equal(cooling.reduce((count,email)=>count+ses.messages(email,testSubjects).length,0),0);

  await writeFile("test-results/outbox-assertions.json",JSON.stringify({
    definiteThrottle:"queued retry waits for the shared recipient cooldown, then submits the original payload",
    uncertain:"dropped socket and stale sending lease become unknown without replay",
    definiteReject:"provider error preserved and terminal",
    cooldownBacklog:"the scheduler skips a full batch of cooling recipients and delivers unrelated mail in the same run",
    fixture:"SES v2 protocol fixture. No live delivery measured.",
  },null,2));
  return operatorOutcomes;
}

export async function captureMail(browser,payloads,origin) {
  await mkdir("test-results/email",{recursive:true});
  const page = await browser.newPage();
  const summary={};
  try {
    for(const [kind,payload] of Object.entries(payloads)) {
      const {Html,Text}=payload.Content.Simple.Body;
      const subject=payload.Content.Simple.Subject.Data;
      assert.deepEqual(payload.Destination.ToAddresses.length,1);
      assert.equal(payload.FromEmailAddress,"assent@sender.example");
      assert.equal(payload.ConfigurationSetName,"assent-test");
      assert.equal(Html.Charset,"UTF-8");
      assert.equal(Text.Charset,"UTF-8");
      assert.match(Text.Data,/Neander Purchase Approvals/);
      const url=Text.Data.split("\n").find(x=>x.startsWith("http"));
      assert.equal(new URL(url).origin,origin);
      await writeFile("test-results/email/"+kind+".json",JSON.stringify(payload,null,2));
      await writeFile("test-results/email/"+kind+".txt",Text.Data);
      await writeFile("test-results/email/"+kind+".html",Html.Data);
      for(const width of [640,375]) {
        await page.setViewportSize({width,height:720});
        await page.setContent(Html.Data);
        const layout=await page.evaluate(()=>{
          const link=document.querySelector("a"),heading=document.querySelector("h1");
          return {href:link.href,label:link.textContent,heading:heading.textContent,width:innerWidth,
            scrollWidth:document.documentElement.scrollWidth,height:link.getBoundingClientRect().height,
            images:document.images.length,contrast:getComputedStyle(link).color,
          };
        });
        assert.equal(layout.href,url);
        assert.equal(layout.heading,subject);
        assert.ok(Text.Data.includes(layout.label));
        assert.ok(layout.scrollWidth<=layout.width);
        assert.ok(layout.height>=44);
        assert.equal(layout.images,0);
        await page.keyboard.press("Tab");
        assert.equal(await page.evaluate(()=>document.activeElement?.tagName),"A");
        await page.screenshot({path:"test-results/email/"+kind+"-"+width+".png",animations:"disabled",fullPage:true});
      }
      summary[kind]={subject,viewportWidths:[640,375],via:"Actual AWS SESv2 JSON protocol request to disposable receiver"};
    }
    const invitation=payloads.invitation.Content.Simple.Body;
    assert.match(invitation.Text.Data,/Ångström.*見積チーム & <Research>/);
    assert.match(invitation.Html.Data,/Ångström.*見積チーム &amp; &lt;Research&gt;/);
    assert.doesNotMatch(invitation.Html.Data,/<Research>/);
    await writeFile("test-results/email/matrix.json",JSON.stringify(summary,null,2));
  } finally { await page.close(); }
}
