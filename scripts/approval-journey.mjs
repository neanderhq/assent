import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import PDFDocument from "pdfkit";

const people={
  admin:{email:"mina@assent.example",name:"Mina Sol",role:"Admin"},
  employee:{email:"avery@assent.example",name:"Avery Chen",role:"Employee"},
  manager:{email:"jordan@assent.example",name:"Jordan Vale",role:"Manager"},
  finance:{email:"morgan@assent.example",name:"Morgan Reyes",role:"Finance"},
  outsider:{email:"casey@assent.example",name:"Casey Lin",role:"Admin"},
};
const workspaceName="Juniper Signal · Atelier d’Ångström — 見積チーム";
const password="Assent fixture only 2026!";
const work="Team design licenses";
const quoteName="Fieldnote Studio quote.pdf";
const review=/purchase request needs your review/;
const verify=/Verify your Assent email address/;
const invite=/You’re invited to/;
const reset=/Reset your Assent password/;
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
  await page.getByRole("combobox",{name,exact:true}).click();
  await page.getByRole("option",{name:value,exact:true}).click();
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
  await page.getByRole("button",{name:"Sign in",exact:true}).click();
}

async function signUp(page,person,origin,ses,activation) {
  await page.goto(activation ?? origin);
  await page.getByRole("button",{name:"Create account",exact:true}).click();
  await page.getByLabel("Work email").fill(person.email);
  await page.getByLabel("Password",{exact:true}).fill(password);
  await page.getByRole("button",{name:"Create account",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Check your email"})).toBeVisible();
  const message=await ses.mail(person.email,verify);
  await openFromMail(page,message,origin);
  await page.getByRole("button",{name:"Verify email",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Email verified"})).toBeVisible();
  await page.getByRole("link",{name:"Continue to sign in"}).click();
  await signIn(page,person);
  return message;
}

async function newWorkspace(page,name,person) {
  await expect(page.getByRole("heading",{name:"Create a workspace"})).toBeVisible();
  await page.getByLabel("Workspace name").fill(name);
  await page.getByLabel("Your name").fill(person.name);
  await page.getByRole("button",{name:"Create workspace"}).click();
  await expect(page.getByRole("heading",{name:"Workspace settings"})).toBeVisible();
  await expect(page.getByRole("heading",{name:"People and invitations"})).toBeVisible();
  return pathOf(page).replace(/\/settings$/,"");
}

async function sendInvite(admin,person,ses) {
  await admin.getByLabel("Invitee work email").fill(person.email);
  await roleChoice(admin,"Role",person.role);
  await admin.getByRole("button",{name:"Send invitation"}).click();
  await expect(admin.getByText("Invitation queued.",{exact:true})).toBeVisible();
  return ses.mail(person.email,invite);
}

async function accept(page,person,workspace) {
  await expect(page.getByRole("heading",{name:"Accept workspace invitation"})).toBeVisible();
  await page.getByLabel("Your name").fill(person.name);
  await page.getByRole("button",{name:"Join workspace"}).click();
  await expect(page).toHaveURL(new RegExp(workspace+"$"));
  await expect(page.getByRole("button",{name:"New request",exact:true})).toBeVisible();
}

async function navigate(page,name) {
  const mobile=page.viewportSize()?.width<721;
  if(mobile) await page.getByRole("button",{name:"Open navigation"}).click();
  await page.getByRole("button",{name,exact:true}).click();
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

async function decide(page,outcome,reason) {
  const operation=outcome==="approved"?"Approve":"Reject";
  const trigger=page.getByRole("button",{name:operation+" request",exact:true});
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog=page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if(reason) await dialog.getByLabel("Reason for rejection").fill(reason);
  await dialog.getByRole("button",{name:"Confirm "+(outcome==="approved"?"approval":"rejection")}).click();
  await expect(page.getByText(outcome==="approved"?"Approved":"Rejected",{exact:true}).first()).toBeVisible();
}

export async function approvalJourney({browser,origin,ses,db,restart,record=false}) {
  await mkdir("test-results",{recursive:true});
  const contexts=[];
  const errors=[];
  const options=record ? {recordVideo:{dir:"test-results/recordings",size:{width:1440,height:900}}} : {};
  async function actor(label,viewport={width:1440,height:900}) {
    const context=await browser.newContext({...options,baseURL:origin,viewport,acceptDownloads:true});
    contexts.push({label,context});
    const page=await context.newPage();
    page.on("pageerror",error=>errors.push(label+": "+error.message));
    return page;
  }
  const payloads={};
  try {
    const admin=await actor("01-admin");
    const employee=await actor("02-employee");
    const manager=await actor("03-manager");
    const finance=await actor("04-finance");
    const outsider=await actor("05-outsider");
    await admin.goto(origin);
    await expect(admin.getByRole("heading",{name:"Sign in to Assent"})).toBeVisible();
    await screenshot(admin,"entry");
    payloads.verification=await signUp(admin,people.admin,origin,ses);
    const workspace=await newWorkspace(admin,workspaceName,people.admin);
    const invites={};
    for(const role of ["employee","manager","finance"]) invites[role]=await sendInvite(admin,people[role],ses);
    payloads.invitation=invites.employee;
    for(const [role,page] of [["employee",employee],["manager",manager],["finance",finance]]) {
      await signUp(page,people[role],origin,ses,action(invites[role]));
      await accept(page,people[role],workspace);
    }
    await admin.reload();
    await expect(admin.getByText(people.manager.name,{exact:true})).toBeVisible();
    await roleChoice(admin,"Default finance reviewer",people.finance.name);
    await admin.getByRole("checkbox",{name:"Hardware",exact:true}).check();
    await admin.getByRole("button",{name:"Add currency threshold"}).click();
    await admin.getByLabel("Threshold amount 1").fill("5000.00");
    await admin.getByRole("button",{name:"Add department manager"}).click();
    await admin.getByLabel("Department 1",{exact:true}).fill("Design");
    await roleChoice(admin,"Manager 1",people.manager.name);
    await admin.getByRole("button",{name:"Save approval policy"}).click();
    await expect(admin.getByText("Approval policy saved.",{exact:true})).toBeVisible();
    await screenshot(admin,"settings");
    const quote=await filledQuote();

    await enterRequest(employee,{amount:"1250.001",quote});
    await screenshot(employee,"intake");
    await employee.getByRole("button",{name:"Submit for approval"}).click();
    await expect(employee.getByRole("alert").filter({hasText:"Action needed"})).toContainText("Enter a positive amount");
    await expect(employee.getByLabel("Purchase title")).toHaveValue(work);
    await employee.getByLabel("Amount",{exact:true}).fill("1250.00");
    await employee.getByRole("button",{name:"Submit for approval"}).click();
    await expect(employee.getByRole("heading",{name:work})).toBeVisible();
    await expect(employee.getByText("Routing rule · Department manager for Design",{exact:true})).toBeVisible();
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

    await openFromMail(manager,payloads.review,origin);
    await expect(manager.getByRole("button",{name:"Approve request"})).toBeVisible();
    await screenshot(manager,"review");
    assert.equal((await manager.request.get(attachment)).status(),200);
    await decide(manager,"rejected","Use the annual price from the vendor.");
    await employee.reload();
    await expect(employee.getByText("Use the annual price from the vendor.",{exact:true})).toBeVisible();
    await employee.getByRole("link",{name:"Revise request",exact:true}).click();
    await employee.getByLabel("Amount",{exact:true}).fill("1400");
    await employee.getByRole("button",{name:"Submit new revision"}).click();
    await expect(employee.getByText("Routing rule · Department manager for Design",{exact:true})).toBeVisible();
    await openFromMail(manager,await ses.mail(people.manager.email,review,1),origin);
    await decide(manager,"approved");
    await employee.reload();
    await expect(employee.getByText("Approved",{exact:true}).first()).toBeVisible();

    await employee.getByRole("link",{name:"Revise request",exact:true}).click();
    await employee.getByLabel("Vendor",{exact:true}).fill("Fieldnote Studio International");
    await employee.getByLabel("Amount",{exact:true}).fill("5000");
    await employee.getByRole("button",{name:"Submit new revision"}).click();
    await expect(employee.getByText("Routing rule · At or above the USD 5000.00 finance threshold",{exact:true})).toBeVisible();
    await expect(employee.getByText("Revision 3",{exact:true}).first()).toBeVisible();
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
    await finance.getByRole("button",{name:"Issue purchase order",exact:true}).click();
    await expect(finance.getByRole("dialog")).toBeVisible();
    const competingIssue=post(finance,request+"/po",origin,{revision:3});
    await finance.getByRole("button",{name:"Issue PO",exact:true}).click();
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
    assert.equal((await employee.request.get(endpoint(request+"/po"))).status(),403);
    await screenshot(finance,"issued-order");
    const orderCount=await db.query("select count(*)::int as count from purchase_orders where request_id=$1",[request.split("/").at(-1)]);
    assert.equal(orderCount.rows[0].count,1);
    await navigate(finance,"Finance summary");
    await expect(finance.getByText("USD 5,000.00",{exact:true})).toBeVisible();
    await screenshot(finance,"finance");
    const [csvDownload]=await Promise.all([finance.waitForEvent("download"),finance.getByRole("link",{name:"Export approved CSV",exact:true}).click()]);
    await csvDownload.saveAs("test-results/approved.csv");
    assert.match(await readFile("test-results/approved.csv","utf8"),/"Fieldnote Studio International","USD","5000.00".*"PO-000001"/);

    await signUp(outsider,people.outsider,origin,ses);
    const foreign=await newWorkspace(outsider,"Cobalt Orchard",people.outsider);
    assert.notEqual(foreign,workspace);
    assert.equal((await outsider.request.get(endpoint(request))).status(),404);
    assert.equal((await outsider.request.get(attachment.replace(workspace,foreign))).status(),404);
    assert.equal((await post(outsider,"/invite/"+new URL(action(invites.employee)).pathname.split("/").at(-1),origin,{displayName:"Other person"})).status(),404);
    assert.equal((await post(employee,"/invite/"+new URL(action(invites.employee)).pathname.split("/").at(-1),origin,{displayName:"Repeated invite"})).status(),409);

    await roleChoice(admin,"Numbering authority","External accounting · CSV export");
    await admin.getByRole("button",{name:"Save approval policy"}).click();
    await expect(admin.getByText("Approval policy saved.",{exact:true})).toBeVisible();
    await employee.goto(origin+workspace);
    await enterRequest(employee,{title:"New studio router",vendor:"=HYPERLINK(\"https://example.test\")",amount:"30",category:"Hardware"});
    await employee.getByRole("button",{name:"Submit for approval"}).click();
    await expect(employee.getByText("Routing rule · Hardware is reviewed by finance",{exact:true})).toBeVisible();
    const external=pathOf(employee);
    await openFromMail(finance,await ses.mail(people.finance.email,review,1),origin);
    await decide(finance,"approved");
    await expect(finance.getByText(/Your accounting system owns PO numbers/)).toBeVisible();
    assert.equal((await post(finance,external+"/po",origin,{revision:1})).status(),409);
    assert.match(await (await finance.request.get(endpoint(workspace+"/commitments/csv"))).text(),/"'=HYPERLINK/);

    await restart();
    await finance.goto(origin+request);
    await expect(finance.getByRole("link",{name:"Download PO-000001",exact:true})).toBeVisible();
    await expect(finance.getByText("Use the annual price from the vendor.",{exact:true})).toBeVisible();
    assert.equal(sha(await (await employee.request.get(attachment)).body()),sha(quote));
    assert.equal(await (await finance.request.get(endpoint(request+"/po"))).body().then(sha),sha(pdf));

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
    await recovery.getByRole("button",{name:"Forgot password?"}).click();
    await recovery.getByLabel("Work email").fill(people.employee.email);
    await recovery.getByRole("button",{name:"Request reset"}).click();
    await expect(recovery.getByRole("status")).toContainText("If this account exists");
    payloads.reset=await ses.mail(people.employee.email,reset);
    await openFromMail(recovery,payloads.reset,origin);
    const change="Updated fixture passphrase 2026!";
    await recovery.getByLabel("New password").fill(change);
    await recovery.getByRole("button",{name:"Reset password",exact:true}).click();
    await expect(recovery.getByRole("heading",{name:"Password changed"})).toBeVisible();
    await openFromMail(recovery,payloads.reset,origin);
    await recovery.getByLabel("New password").fill(change);
    await recovery.getByRole("button",{name:"Reset password",exact:true}).click();
    await expect(recovery.getByRole("alert").filter({hasText:"Action needed"})).toContainText(/expired|already been used/);

    assert.deepEqual(errors,[]);
    await writeFile("test-results/approval-evidence.json",JSON.stringify({origin,workspace,request,external,quoteSha256:sha(quote),pdfSha256:sha(pdf),checked:[
      "verified first use and independent role invitations","manager rejection and approval on immutable revisions","finance threshold and category routing",
      "private storage bytes and access","concurrent uniquely numbered order","spreadsheet-safe external export","app and PostgreSQL restart",
      "mobile layout and keyboard field order","native password reset and replay rejection",
    ]},null,2));
    return {payloads,workspace,admin,recordings:contexts};
  } catch(error) {
    for(const {label,context} of contexts){
      const page=context.pages()[0];
      if(page) await page.screenshot({path:"test-results/error-"+label+".png"}).catch(()=>{});
    }
    await Promise.all(contexts.map(({context})=>context.close()));
    throw error;
  }
}
