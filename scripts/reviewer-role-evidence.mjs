import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";

export async function verifyReviewerRoleMigration(db) {
  const client=await db.connect();
  try {
    await client.query("begin");
    await client.query("create temporary table request_revisions (revision integer) on commit drop");
    await client.query("insert into request_revisions values (1)");
    await client.query(await readFile(new URL("../drizzle/0004_reviewer_role.sql",import.meta.url),"utf8"));
    assert.deepEqual((await client.query("select * from pg_temp.request_revisions")).rows,[{revision:1,reviewer_role:null}]);
    await client.query("insert into pg_temp.request_revisions values (2,'manager'),(3,'finance'),(4,null)");
    await assert.rejects(client.query("insert into pg_temp.request_revisions values (5,'employee')"),{code:"23514"});
  } finally {
    await client.query("rollback");
    client.release();
  }
  console.log("PASS: reviewer-role migration preserves unknown history as null and constrains new role values.");
}

export async function verifyReviewerRoles({db,origin,workspace,employee,manager,finance,admin,outsider,people}) {
  const workspaceId=workspace.split("/").at(-1);
  const members=(await db.query("select id,name,role,email from members where workspace_id=$1",[workspaceId])).rows;
  const managerMember=members.find(member=>member.email===people.manager.email);
  const financeMember=members.find(member=>member.email===people.finance.email);
  const endpoint=route=>"/api/app"+route;
  const post=(page,route,data)=>page.request.post(endpoint(route),{data,headers:{Origin:origin}});
  const input={
    title:"Reviewer capacity history",vendor:"Fieldnote Studio",amount:"6000",currency:"USD",
    department:"Design",category:"Software",reason:"Fictional role-history regression purchase.",
  };
  const submission=await employee.request.post(endpoint(workspace+"/requests"),{
    multipart:{...input,intent:randomUUID()},headers:{Origin:origin},
  });
  assert.equal(submission.status(),201);
  const {id}=await submission.json();
  const path=workspace+"/requests/"+id;
  const assignments=async expected=>{
    const response=await employee.request.get(endpoint(path));
    assert.equal(response.status(),200);
    const details=await response.json();
    assert.deepEqual(details.history.map(item=>[item.revision,item.reviewer_id,item.reviewer_role]),expected);
    assert.equal(details.current.reviewer_role,expected[0][2]);
    for(const item of [details.current,...details.history]) {
      assert.equal(Object.keys(item).some(key=>/email|phone|contact/.test(key)),false);
    }
    return details;
  };
  const display=async (name,role)=>{
    await employee.goto(origin+path);
    const label=name+(role ? " · "+role : "");
    await expect(employee.locator("dl").filter({has:employee.getByText("Assigned reviewer",{exact:true})}).locator("dd")).toHaveText(label);
    await expect(employee.locator(".assent-history li").first()).toContainText("Assigned to "+label);
    const body=await employee.locator("body").innerText();
    for(const member of members) assert.ok(!body.includes(member.email));
  };
  const revise=async revision=>{
    const response=await employee.request.post(endpoint(path+"/revise"),{
      multipart:{...input,revision:String(revision)},headers:{Origin:origin},
    });
    assert.equal(response.status(),200);
  };
  const financeAssignment=[1,financeMember.id,"finance"];
  await assignments([financeAssignment]);
  await display(financeMember.name,"Finance reviewer");
  await expect(employee.getByText("Routing rule · At or above the USD 5000.00 finance threshold",{exact:true})).toBeVisible();
  assert.equal((await post(finance,path+"/decision",{revision:1,outcome:"rejected",reason:"Correct the annual amount."})).status(),200);
  input.amount="1400";
  await revise(1);
  const managerAssignment=[2,managerMember.id,"manager"];
  await assignments([managerAssignment,financeAssignment]);
  await display(managerMember.name,"Department manager");
  await expect(employee.locator(".assent-history li").last()).toContainText("Assigned to "+financeMember.name+" · Finance reviewer");
  assert.equal((await finance.request.get(endpoint(path))).status(),404);
  assert.equal((await outsider.request.get(endpoint(path))).status(),404);
  assert.equal((await post(employee,path+"/decision",{revision:2,outcome:"approved"})).status(),403);

  // Simulate later membership changes using only the disposable production fixture.
  await db.query("update members set role='employee' where id=$1",[financeMember.id]);
  await db.query("update members set role='finance' where id=$1",[managerMember.id]);
  try {
    await assignments([managerAssignment,financeAssignment]);
    await display(managerMember.name,"Department manager");
    await expect(employee.locator(".assent-history li").last()).toContainText("Assigned to "+financeMember.name+" · Finance reviewer");
    assert.equal((await post(finance,path+"/decision",{revision:2,outcome:"approved"})).status(),404);
    assert.equal((await post(manager,path+"/decision",{revision:2,outcome:"rejected",reason:"Correct the department."})).status(),200);
    const policy=await post(admin,workspace+"/policy",{
      poAuthority:"external",financeReviewer:managerMember.id,financeCategories:["Hardware"],
      financeThresholds:[{currency:"USD",amount:"5000"}],departmentReviewers:[],
    });
    assert.equal(policy.status(),200);
    await revise(2);
    await assignments([[3,managerMember.id,"finance"],managerAssignment,financeAssignment]);
    await display(managerMember.name,"Finance reviewer");
    await expect(employee.getByText("Routing rule · Default finance review",{exact:true})).toBeVisible();
    await expect(employee.locator(".assent-history li").nth(1)).toContainText("Assigned to "+managerMember.name+" · Department manager");
    await db.query("update members set role='employee' where id=$1",[managerMember.id]);
    assert.equal((await post(manager,path+"/decision",{revision:3,outcome:"approved"})).status(),403);
    await db.query("update members set role='finance' where id=$1",[managerMember.id]);
    assert.equal((await post(manager,path+"/decision",{revision:3,outcome:"rejected",reason:"Please correct the department."})).status(),200);

    // Legacy rows have no reliable role, even when their route text or member suggests one.
    await db.query("update request_revisions set reviewer_role=null where request_id=$1 and revision in (2,3)",[id]);
    await assignments([[3,managerMember.id,null],[2,managerMember.id,null],financeAssignment]);
    await display(managerMember.name,null);
    for(const item of [employee.locator(".assent-history li").first(),employee.locator(".assent-history li").nth(1)]) {
      await expect(item).not.toContainText("Finance reviewer");
      await expect(item).not.toContainText("Department manager");
    }
  } finally {
    await db.query("update members set role='manager' where id=$1",[managerMember.id]);
    await db.query("update members set role='finance' where id=$1",[financeMember.id]);
    const restored=await post(admin,workspace+"/policy",{
      poAuthority:"external",financeReviewer:financeMember.id,financeCategories:["Hardware"],
      financeThresholds:[{currency:"USD",amount:"5000"}],departmentReviewers:[{department:"Design",reviewer:managerMember.id}],
    });
    assert.equal(restored.status(),200);
  }
  await revise(3);
  await assignments([[4,managerMember.id,"manager"],[3,managerMember.id,null],[2,managerMember.id,null],financeAssignment]);
  await display(managerMember.name,"Department manager");
  await expect(employee.locator(".assent-history li").nth(1)).not.toContainText("Finance reviewer");
  await expect(employee.locator(".assent-history li").nth(2)).not.toContainText("Department manager");
  console.log("PASS: Finance USD 6000, corrected manager resubmission, fallback, changed membership roles, legacy history and unchanged access/contact boundaries.");
}
