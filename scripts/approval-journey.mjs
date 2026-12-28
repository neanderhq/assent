import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import PDFDocument from "pdfkit";
import { inspectUI } from "./ui-evidence.mjs";
import { verifyReviewerRoles } from "./reviewer-role-evidence.mjs";

const people={
  admin:{email:"mina@assent.example",name:"Mina Sol",role:"Admin"},
  employee:{email:"avery@assent.example",name:"Avery Chen",role:"Employee"},
  manager:{email:"jordan@assent.example",name:"Jordan Vale",role:"Manager"},
  finance:{email:"morgan@assent.example",name:"Morgan Reyes",role:"Finance"},
  outsider:{email:"casey@assent.example",name:"Casey Lin",role:"Admin"},
};
const workspaceName="Juniper Signal · Atelier d’Ångström — 見積チーム & <Research>";
const pauseRecording=()=>process.env.ASSENT_RECORD==="1" ? new Promise(resolve=>setTimeout(resolve,900)) : Promise.resolve();
const password="Assent fixture only 2026!";
const mobileViewport={width:375,height:812};
const keyboardOnly=process.env.ASSENT_KEYBOARD==="1";
async function activate(control) {
  if (keyboardOnly) await control.press("Enter");
  else await control.click();
}
const work="Team design licenses";
const quoteName="Fieldnote Studio quote.pdf";
const review=/purchase request needs your review/;
const verify=/Verify your Neander Purchase Approvals email address/;
const invite=/You’re invited to/;
const reset=/Reset your Neander Purchase Approvals password/;
const endpoint=(value)=>"/api/app"+value;
const sha=(bytes)=>createHash("sha256").update(bytes).digest("hex");

function action(mail) {
  return mail.Content.Simple.Body.Text.Data.split("\n").find((line)=>line.startsWith("http"));
}

async function openFromMail(page,mail,origin) {
  const url=new URL(action(mail));
  assert.equal(url.origin,origin);
  await page.goto(url.href);
}

function pathOf(page) {
  return new URL(page.url()).pathname;
}

async function screenshot(page,name) {
  await page.screenshot({path:"test-results/"+name+".png",animations:"disabled"});
}

async function roleChoice(page,name,value) {
  const trigger=page.getByRole("combobox",{name,exact:true});
  await activate(trigger);
  const option=page.getByRole("option",{name:value,exact:true});
  if (keyboardOnly) {
    const label=await option.textContent();
    // Radix Select supports typeahead and arrow-key focus in its popup.
    await trigger.page().keyboard.type(label.trim()[0]);
    if (!(await option.evaluate((element)=>document.activeElement===element))) await option.focus();
    await trigger.page().keyboard.press("Enter");
  } else await option.click();
}

async function filledQuote() {
  const document=new PDFDocument({info:{Title:"Fictional Fieldnote Studio quote"}});
  const chunks=[];
  const result=new Promise((resolve,reject)=>{
    document.on("data",chunk=>chunks.push(chunk));
    document.on("end",()=>resolve(Buffer.concat(chunks)));
    document.on("error",reject);
  });
  document.text("Fictional quote for Juniper Signal").moveDown().text("Team design licenses · USD 1,250.00");
  document.end();
  return result;
}

async function post(page,route,origin,data) {
  return page.request.post(endpoint(route),{data,headers:{Origin:origin}});
}
async function signIn(page,person,secret=password) {
  await page.getByLabel("Work email").fill(person.email);
  await page.getByLabel("Password",{exact:true}).fill(secret);
  await activate(page.getByRole("button",{name:"Sign in",exact:true}));
}

async function signUp(page,person,origin,ses,activation,onStage) {
  await page.goto(activation ?? origin);
  await activate(page.getByRole("button",{name:"Create account",exact:true}));
  if(onStage) await onStage("account-create");
  await page.getByLabel("Work email").fill(person.email);
  await activate(page.getByRole("button",{name:"Create account",exact:true}));
  await expect(page.getByRole("heading",{name:"Check your email"})).toBeVisible();
  await pauseRecording();
  if(onStage) await onStage("verification-pending");
  const message=await ses.mail(person.email,verify);
  await openFromMail(page,message,origin);
  if(onStage) await onStage("verify-email");
  await page.getByLabel("New password").fill(password);
  await activate(page.getByRole("button",{name:"Verify email",exact:true}));
  await expect(page.getByRole("heading",{name:"Email verified"})).toBeVisible();
  await pauseRecording();
  await activate(page.getByRole("link",{name:"Continue to sign in"}));
  await signIn(page,person);
  return message;
}

async function newWorkspace(page,name,person) {
  await expect(page.getByRole("heading",{name:"Create a workspace"})).toBeVisible();
  await page.getByLabel("Workspace name").fill(name);
  await page.getByLabel("Your name").fill(person.name);
  await activate(page.getByRole("button",{name:"Create workspace"}));
  await expect(page.getByRole("heading",{name:"Workspace settings"})).toBeVisible();
  await expect(page.getByRole("heading",{name:"People and invitations"})).toBeVisible();
  await pauseRecording();
  return pathOf(page).replace(/\/settings$/,"");
}

async function sendInvite(admin,person,ses,invokeMailSchedule) {
  await admin.getByLabel("Invitee work email").fill(person.email);
  await roleChoice(admin,"Role",person.role);
  await activate(admin.getByRole("button",{name:"Send invitation"}));
  await expect(admin.getByText("Invitation queued.",{exact:true})).toBeVisible();
  await invokeMailSchedule();
  return ses.mail(person.email,invite);
}

async function accept(page,person,workspace) {
  await expect(page.getByRole("heading",{name:"Accept workspace invitation"})).toBeVisible();
  await page.getByLabel("Your name").fill(person.name);
  await activate(page.getByRole("button",{name:"Join workspace"}));
  await expect(page).toHaveURL(new RegExp(workspace+"$"));
  if (page.viewportSize()?.width > 720) {
    await expect(page.getByRole("button",{name:"New request",exact:true})).toBeVisible();
  } else {
    await expect(page.getByRole("button",{name:"Open navigation"})).toBeVisible();
  }
}

async function navigate(page,name) {
  const mobile=page.viewportSize()?.width<721;
  if(mobile) await activate(page.getByRole("button",{name:"Open navigation"}));
  await activate(page.getByRole("button",{name,exact:true}));
}

async function enterRequest(page,{title=work,vendor="Fieldnote Studio",amount="1250.00",category="Software",quote}={}) {
  await navigate(page,"New request");
  await expect(page.getByRole("heading",{name:"New purchase request"})).toBeVisible();
  await page.getByLabel("Purchase title").fill(title);
  await page.getByLabel("Vendor",{exact:true}).fill(vendor);
  await page.getByLabel("Amount",{exact:true}).fill(amount);
  await page.getByLabel("Department or cost center").fill("Design");
  await roleChoice(page,"Category",category);
  await page.getByLabel("Business reason").fill("Annual accessibility and prototyping licenses for the product team.");
  if(quote) await page.getByLabel("Quote (optional)").setInputFiles({name:quoteName,mimeType:"application/pdf",buffer:quote});
}

async function decide(page,outcome,reason,onDialog) {
  const operation=outcome==="approved"?"Approve":"Reject";
  const trigger=page.getByRole("button",{name:operation+" request",exact:true});
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog=page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if(onDialog) await onDialog();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Space");
  await expect(dialog).toBeVisible();
  if(reason) await dialog.getByLabel("Reason for rejection").fill(reason);
  await pauseRecording();
  await activate(dialog.getByRole("button",{name:"Confirm "+(outcome==="approved"?"approval":"rejection")}));
  await expect(page.getByText(outcome==="approved"?"Approved":"Rejected",{exact:true}).first()).toBeVisible();
  await pauseRecording();
}

export async function approvalJourney({browser,origin,ses,db,restart,invokeMailSchedule,record=false}) {
  await mkdir("test-results",{recursive:true});
  const contexts=[];
  const errors=[];
  const options=record ? {recordVideo:{dir:"test-results/recordings",size:{width:1440,height:900}}} : {};
  async function actor(label,viewport=process.env.ASSENT_MOBILE==="1" ? mobileViewport : {width:1440,height:900}) {
    const context=await browser.newContext({...options,baseURL:origin,viewport,acceptDownloads:true});
    contexts.push({label,context});
    const page=await context.newPage();
    page.__assentStart=Date.now();
    page.on("pageerror",error=>errors.push(label+": "+error.message));
    return page;
  }
  const payloads={};
  const chapters=[];
  const clocks=new Map();
  function mark(page,start,label){
    const elapsed=(Date.now()-clocks.get(page))/1000;
    if(start) return elapsed;
    chapters.push({actor:contexts.find(({context})=>context===page.context()).label,title:label.name,start:label.start,end:elapsed});
    return elapsed;
  }
  try {
    const admin=await actor("01-admin");
    const employee=await actor("02-employee");
    const manager=await actor("03-manager");
    const finance=await actor("04-finance");
    const outsider=await actor("05-outsider");
    for(const page of [admin,employee,manager,finance,outsider]) clocks.set(page,page.__assentStart);
    const setupStart=mark(admin,true);
    await admin.goto(origin);
    await expect(admin.getByRole("heading",{name:"Welcome back"})).toBeVisible();
    await screenshot(admin,"entry");
    await pauseRecording();
    await inspectUI(admin,"entry","anonymous");
    payloads.verification=await signUp(admin,people.admin,origin,ses,undefined,(stage)=>inspectUI(admin,stage,"administrator"));
    await expect(admin.getByRole("heading",{name:"Create a workspace"})).toBeVisible();
    await inspectUI(admin,"workspace-create","administrator");
    const workspace=await newWorkspace(admin,workspaceName,people.admin);
    const invites={};
    for(const role of ["employee","manager","finance"]) invites[role]=await sendInvite(admin,people[role],ses,invokeMailSchedule);
    payloads.invitation=invites.employee;
    await pauseRecording();
    mark(admin,false,{name:"Create a workspace and invite reviewers",start:setupStart});
    const inviteStart=mark(employee,true);
    for(const [role,page] of [["employee",employee],["manager",manager],["finance",finance]]) {
      await signUp(page,people[role],origin,ses,action(invites[role]));
      if(role==="employee"){
        await expect(page.getByRole("heading",{name:"Accept workspace invitation"})).toBeVisible();
        await inspectUI(page,"invite-accept","employee");
      }
      await accept(page,people[role],workspace);
      if(role==="employee"){await pauseRecording();await inspectUI(page,"empty-requests","employee");mark(employee,false,{name:"Join with an independent verified employee identity",start:inviteStart});}
    }
    const policyStart=mark(admin,true);
    await admin.reload();
    await expect(admin.getByText(people.manager.name,{exact:true})).toBeVisible();
    await activate(admin.getByRole("link",{name:"Approval policy"}));
    await roleChoice(admin,"Default finance reviewer",people.finance.name);
    await admin.getByRole("checkbox",{name:"Hardware",exact:true}).check();
    await activate(admin.getByRole("button",{name:"Add currency threshold"}));
    await admin.getByLabel("Threshold amount 1").fill("5000.00");
    await activate(admin.getByRole("button",{name:"Add department manager"}));
    await admin.getByLabel("Department 1",{exact:true}).fill("Design");
    await roleChoice(admin,"Manager 1",people.manager.name);
    await activate(admin.getByRole("button",{name:"Save approval policy"}));
    await expect(admin.getByText("Approval policy saved.",{exact:true})).toBeVisible();
    // Wait for the saved policy controls to finish their focus transitions.
    await admin.evaluate(async () => {
      await document.fonts.ready;
      await Promise.allSettled(document.getAnimations()
        .filter(animation => animation instanceof CSSTransition)
        .map(animation => animation.finished));
    });
    await screenshot(admin,"settings");
    await pauseRecording();
    await inspectUI(admin,"settings","administrator");
    mark(admin,false,{name:"Configure manager and finance routing",start:policyStart});
    const quote=await filledQuote();

    const intakeStart=mark(employee,true);
    await enterRequest(employee,{quote});
    await screenshot(employee,"intake");
    await pauseRecording();
    await inspectUI(employee,"intake","employee");
    await employee.getByLabel("Amount",{exact:true}).fill("1250.001");
    await activate(employee.getByRole("button",{name:"Submit for approval"}));
    await expect(employee.getByRole("alert").filter({hasText:"Action needed"})).toContainText("Enter a positive amount");
    await expect(employee.getByLabel("Purchase title")).toHaveValue(work);
    await inspectUI(employee,"intake-validation","employee");
    await employee.getByLabel("Amount",{exact:true}).fill("1250.00");
    await activate(employee.getByRole("button",{name:"Submit for approval"}));
    await expect(employee.getByRole("heading",{name:work})).toBeVisible();
    await expect(employee.getByText("Routing rule · Department manager for Design",{exact:true})).toBeVisible();
    await expect(employee.getByText(people.manager.name+" · Department manager",{exact:true})).toBeVisible();
    mark(employee,false,{name:"Submit a purchase and attach a private quote",start:intakeStart});
    const request=pathOf(employee);
    assert.ok(request.startsWith(workspace+"/requests/"));
    payloads.review=await ses.mail(people.manager.email,review);
    assert.equal(new URL(action(payloads.review)).pathname,request);
    assert.ok(!payloads.review.Content.Simple.Body.Text.Data.includes("Fieldnote Studio"));
    assert.ok(!payloads.review.Content.Simple.Body.Html.Data.includes("1,250"));
    const attachment=endpoint(request+"/quote/1");
    const downloaded=await employee.request.get(attachment);
    assert.equal(downloaded.status(),200);
    assert.equal(sha(await downloaded.body()),sha(quote));
    assert.equal((await browser.newContext().then(async(c)=>{try{return await c.request.get(origin+attachment).then(x=>x.status());}finally{await c.close();}})),401);
    assert.equal((await finance.request.get(attachment)).status(),404);
    assert.equal((await post(employee,request+"/decision",origin,{revision:1,outcome:"approved"})).status(),403);
    assert.equal((await post(employee,workspace+"/policy",origin,{poAuthority:"external",financeReviewer:null,financeCategories:[],financeThresholds:[],departmentReviewers:[]})).status(),403);

    // Keep the fictional timeline stable in both the review and order captures.
    const fixtureRequestId=request.split("/").at(-1);
    await db.query("update request_revisions set submitted_at='2026-11-10 09:00:00+00' where request_id=$1",[fixtureRequestId]);
    const managerStart=mark(manager,true);
    await openFromMail(manager,payloads.review,origin);
    await expect(manager.getByRole("button",{name:"Approve request"})).toBeVisible();
    await screenshot(manager,"review");
    await pauseRecording();
    await inspectUI(manager,"review","manager");
    assert.equal((await manager.request.get(attachment)).status(),200);
    await decide(manager,"rejected","Use the annual price from the vendor.",()=>inspectUI(manager,"rejection-dialog","manager"));
    mark(manager,false,{name:"Review the quote and reject revision 1",start:managerStart});
    const firstRevisionStart=mark(employee,true);
    await employee.reload();
    await expect(employee.getByText("Use the annual price from the vendor.",{exact:true})).toBeVisible();
    await activate(employee.getByRole("link",{name:"Revise request",exact:true}));
    await employee.getByLabel("Amount",{exact:true}).fill("1400");
    await activate(employee.getByRole("button",{name:"Submit new revision"}));
    await expect(employee.getByText("Routing rule · Department manager for Design",{exact:true})).toBeVisible();
    mark(employee,false,{name:"Submit the updated purchase as revision 2",start:firstRevisionStart});
    const approveStart=mark(manager,true);
    await openFromMail(manager,await ses.mail(people.manager.email,review,1),origin);
    await decide(manager,"approved");
    mark(manager,false,{name:"Approve the revised purchase",start:approveStart});
    const reworkStart=mark(employee,true);
    await employee.reload();
    await expect(employee.getByText("Approved",{exact:true}).first()).toBeVisible();

    await activate(employee.getByRole("link",{name:"Revise request",exact:true}));
    await employee.getByLabel("Vendor",{exact:true}).fill("Fieldnote Studio International");
    await employee.getByLabel("Amount",{exact:true}).fill("5000");
    await activate(employee.getByRole("button",{name:"Submit new revision"}));
    await expect(employee.getByText("Routing rule · At or above the USD 5000.00 finance threshold",{exact:true})).toBeVisible();
    await expect(employee.getByText("Revision 3",{exact:true}).first()).toBeVisible();
    mark(employee,false,{name:"Revise vendor and amount and route to Finance",start:reworkStart});
    const financeStart=mark(finance,true);
    const financeMail=await ses.mail(people.finance.email,review);
    await openFromMail(finance,financeMail,origin);
    await expect(finance.getByRole("button",{name:"Approve request",exact:true})).toBeVisible();
    assert.equal((await post(finance,request+"/decision",origin,{revision:2,outcome:"approved"})).status(),409);
    const staleForm=new FormData();
    for(const [key,value] of Object.entries({
      title:work,vendor:"Fieldnote Studio",amount:"1400",currency:"USD",department:"Design",category:"Software",reason:"Stale revision",revision:"2",
    })) staleForm.set(key,value);
    assert.equal((await fetch(origin+endpoint(request+"/revise"),{
      method:"POST",headers:{Origin:origin,Cookie:(await employee.context().cookies()).map(x=>x.name+"="+x.value).join("; ")},body:staleForm,
    })).status,409);
    assert.equal((await post(finance,request+"/po",origin,{revision:3})).status(),409);
    await decide(finance,"approved");
    await activate(finance.getByRole("button",{name:"Issue purchase order",exact:true}));
    await expect(finance.getByRole("dialog")).toBeVisible();
    await inspectUI(finance,"issue-dialog","finance");
    const competingIssue=post(finance,request+"/po",origin,{revision:3});
    await activate(finance.getByRole("button",{name:"Issue PO",exact:true}));
    const issue=await competingIssue;
    assert.equal(issue.status(),200);
    assert.deepEqual(await issue.json(),{number:1});
    const repeat=await post(finance,request+"/po",origin,{revision:3});
    assert.deepEqual(await repeat.json(),{number:1});
    await expect(finance.getByRole("link",{name:"Download PO-000001",exact:true})).toBeVisible();
    const [pdfDownload]=await Promise.all([finance.waitForEvent("download"),finance.getByRole("link",{name:"Download PO-000001",exact:true}).click()]);
    await pdfDownload.saveAs("test-results/PO-000001.pdf");
    const pdf=await readFile("test-results/PO-000001.pdf");
    assert.equal(pdf.subarray(0,5).toString(),"%PDF-");
    assert.match(pdf.toString("latin1"),/\/FontFile2/);
    assert.match(pdf.toString("latin1"),/\/ToUnicode/);
    assert.equal((await employee.request.get(endpoint(request+"/po"))).status(),403);
    await db.query("update request_revisions set submitted_at=timestamptz '2026-11-10 09:00:00+00' + (revision-1)*interval '1 hour' where request_id=$1",[fixtureRequestId]);
    await db.query("update decisions set decided_at=timestamptz '2026-11-10 09:30:00+00' + (revision-1)*interval '1 hour' where request_id=$1",[fixtureRequestId]);
    await finance.reload();
    await expect(finance.getByRole("link",{name:"Download PO-000001",exact:true})).toBeVisible();
    await screenshot(finance,"issued-order");
    await pauseRecording();
    await inspectUI(finance,"issued-order","finance");
    const orderCount=await db.query("select count(*)::int as count from purchase_orders where request_id=$1",[request.split("/").at(-1)]);
    assert.equal(orderCount.rows[0].count,1);
    await navigate(finance,"Finance summary");
    await expect(finance.getByText("USD 5,000.00",{exact:true})).toBeVisible();
    await screenshot(finance,"finance");
    await pauseRecording();
    await inspectUI(finance,"finance-summary","finance");
    const [csvDownload]=await Promise.all([finance.waitForEvent("download"),finance.getByRole("link",{name:"Export approved CSV",exact:true}).click()]);
    await csvDownload.saveAs("test-results/approved.csv");
    assert.match(await readFile("test-results/approved.csv","utf8"),/"Fieldnote Studio International","USD","5000.00".*"PO-000001"/);
    mark(finance,false,{name:"Approve in Finance, issue one PO and export CSV",start:financeStart});

    // The independent workspace starts in a later verification window.
    await db.query("update auth_limits set window_start=date_trunc('minute',now())-interval '1 minute' where key='mail-dispatch:verify'");
    await signUp(outsider,people.outsider,origin,ses);
    const foreign=await newWorkspace(outsider,"Cobalt Orchard",people.outsider);
    assert.notEqual(foreign,workspace);
    assert.equal((await outsider.request.get(endpoint(request))).status(),404);
    assert.equal((await outsider.request.get(attachment.replace(workspace,foreign))).status(),404);
    assert.equal((await post(outsider,"/invite/"+new URL(action(invites.employee)).pathname.split("/").at(-1),origin,{displayName:"Other person"})).status(),404);
    assert.equal((await post(employee,"/invite/"+new URL(action(invites.employee)).pathname.split("/").at(-1),origin,{displayName:"Repeated invite"})).status(),409);

    await activate(admin.getByRole("link",{name:"Purchase order numbering"}));
    await roleChoice(admin,"Numbering authority","External accounting · CSV export");
    await activate(admin.getByRole("button",{name:"Save numbering"}));
    await expect(admin.getByText("Numbering saved.",{exact:true})).toBeVisible();
    await employee.goto(origin+workspace);
    await enterRequest(employee,{title:"New studio router",vendor:"=HYPERLINK(\"https://example.test\")",amount:"30",category:"Hardware"});
    await activate(employee.getByRole("button",{name:"Submit for approval"}));
    await expect(employee.getByText("Routing rule · Hardware is reviewed by finance",{exact:true})).toBeVisible();
    await expect(employee.getByText(people.finance.name+" · Finance reviewer",{exact:true})).toBeVisible();
    const external=pathOf(employee);
    await openFromMail(finance,await ses.mail(people.finance.email,review,1),origin);
    await decide(finance,"approved");
    await expect(finance.getByText(/Your accounting system owns PO numbers/)).toBeVisible();
    assert.equal((await post(finance,external+"/po",origin,{revision:1})).status(),409);
    assert.match(await (await finance.request.get(endpoint(workspace+"/commitments/csv"))).text(),/"'=HYPERLINK/);

    await verifyReviewerRoles({db,origin,workspace,employee,manager,finance,admin,outsider,people});

    await restart();
    const restartStart=mark(finance,true);
    await finance.goto(origin+request);
    await expect(finance.getByRole("link",{name:"Download PO-000001",exact:true})).toBeVisible();
    await expect(finance.getByText("Use the annual price from the vendor.",{exact:true})).toBeVisible();
    assert.equal(sha(await (await employee.request.get(attachment)).body()),sha(quote));
    assert.equal(await (await finance.request.get(endpoint(request+"/po"))).body().then(sha),sha(pdf));
    await pauseRecording();
    mark(finance,false,{name:"Reopen the order and audit after app and database restart",start:restartStart});

    await employee.setViewportSize({width:375,height:812});
    await employee.goto(origin+request);
    await expect(employee.getByText("Revision activity",{exact:true})).toBeVisible();
    assert.equal(await employee.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await screenshot(employee,"request-phone");
    await employee.goto(origin+workspace);
    await navigate(employee,"New request");
    await expect(employee.getByRole("heading",{name:"New purchase request"})).toBeVisible();
    await screenshot(employee,"intake-phone");
    await employee.getByLabel("Purchase title").focus();
    await employee.keyboard.press("Tab");
    await expect(employee.getByLabel("Vendor",{exact:true})).toBeFocused();
    assert.equal(await employee.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);

    const recovery=await actor("06-recovery", {width:375,height:812});
    await recovery.goto(origin);
    await activate(recovery.getByRole("button",{name:"Forgot password?"}));
    await inspectUI(recovery,"forgot-password","anonymous");
    await recovery.getByLabel("Work email").fill(people.employee.email);
    await activate(recovery.getByRole("button",{name:"Request reset"}));
    await expect(recovery.getByRole("status")).toContainText("If this account exists");
    payloads.reset=await ses.mail(people.employee.email,reset);
    await openFromMail(recovery,payloads.reset,origin);
    await expect(recovery.getByLabel("New password")).toBeVisible();
    await inspectUI(recovery,"reset-password","employee");
    const change="Updated fixture passphrase 2026!";
    await recovery.getByLabel("New password").fill(change);
    await activate(recovery.getByRole("button",{name:"Reset password",exact:true}));
    await expect(recovery.getByRole("heading",{name:"Password changed"})).toBeVisible();
    await openFromMail(recovery,payloads.reset,origin);
    await recovery.getByLabel("New password").fill(change);
    await activate(recovery.getByRole("button",{name:"Reset password",exact:true}));
    await expect(recovery.getByRole("alert").filter({hasText:"Action needed"})).toContainText(/expired|already been used/);

    assert.deepEqual(errors,[]);
    await writeFile("test-results/approval-evidence.json",JSON.stringify({origin,workspace,request,external,quoteSha256:sha(quote),pdfSha256:sha(pdf),checked:[
      "verified first use and independent role invitations","manager rejection and approval on immutable revisions","finance threshold and category routing",
      "private storage bytes and access","concurrent uniquely numbered order","spreadsheet-safe external export","app and PostgreSQL restart",
      "mobile layout and keyboard field order","native password reset and replay rejection",
    ]},null,2));
    if(record) await writeFile("test-results/recordings/chapters.json",JSON.stringify(chapters,null,2));
    return {payloads,workspace,admin,foreign,outsider,recordings:contexts};
  } catch(error) {
    for(const {label,context} of contexts){
      const page=context.pages()[0];
      if(page) await page.screenshot({path:"test-results/error-"+label+".png"}).catch(()=>{});
    }
    await Promise.all(contexts.map(({context})=>context.close()));
    throw error;
  }
}
