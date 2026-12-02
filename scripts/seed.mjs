import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("A disposable verification DATABASE_URL is required.");
const pool = new pg.Pool({connectionString:process.env.DATABASE_URL});
const db=await pool.connect();
const workspace="ac080000-0000-4000-a000-000000000001";
const members=[
  ["ac080000-0000-4000-a000-000000000011","assent-fixture-admin","admin@juniper.example","Mina Sol","admin"],
  ["ac080000-0000-4000-a000-000000000012","assent-fixture-employee","avery@juniper.example","Avery Chen","employee"],
  ["ac080000-0000-4000-a000-000000000013","assent-fixture-manager","jordan@juniper.example","Jordan Vale","manager"],
  ["ac080000-0000-4000-a000-000000000014","assent-fixture-finance","morgan@juniper.example","Morgan Reyes","finance"],
];
const rows=[
  ["ac080000-0000-4000-a000-000000000101","Design collaboration licenses","Fieldnote Studio",125000,"USD","Software","Annual accessibility and prototyping licenses.",2,null],
  ["ac080000-0000-4000-a000-000000000102","Office network upgrade","Northstar Hardware",725000,"USD","Hardware","Replace unreliable networking equipment at the studio.",3,"approved"],
  ["ac080000-0000-4000-a000-000000000103","Customer research incentives","Lantern Research",85000,"CAD","Professional services","Interview volunteers who use assistive technology.",2,"rejected"],
  ["ac080000-0000-4000-a000-000000000104","Screen reader testing","Atlas Assistive",230000,"GBP","Software","Add assistive technology to the release lab.",2,"approved"],
];

try {
  await db.query("begin");
  const created=await db.query("insert into workspaces(id,name,finance_reviewer,finance_categories,finance_thresholds,department_reviewers) values($1,$2,$3,$4,$5,$6) on conflict do nothing returning id",
    [workspace,"Juniper Signal",members[3][0],["Hardware"],{USD:500000},{design:members[2][0]}]);
  if (created.rowCount) {
    for (const [id,uid,email,name,role] of members) {
      await db.query("insert into members(id,workspace_id,user_id,email,name,role) values($1,$2,$3,$4,$5,$6)",[id,workspace,uid,email,name,role]);
    }
    for (const [id,title,vendor,amount,currency,category,reason,reviewer,outcome] of rows) {
      await db.query("insert into requests(id,workspace_id,requester_id,submit_key,current_revision) values($1,$2,$3,$1,1)",[id,workspace,members[1][0]]);
      await db.query("insert into request_revisions(request_id,revision,title,vendor,amount_minor,currency,department,category,reason,reviewer_id,route_reason) values($1,1,$2,$3,$4,$5,'Design',$6,$7,$8,$9)",
        [id,title,vendor,amount,currency,category,reason,members[reviewer][0],reviewer===3?"Hardware is reviewed by finance":"Department manager for Design"]);
      if (outcome) await db.query("insert into decisions(request_id,revision,actor_id,actor_name,outcome,reason) values($1,1,$2,$3,$4,$5)",
        [id,members[reviewer][0],members[reviewer][3],outcome,outcome==="rejected"?"Please provide the participant and budget breakdown.":null]);
    }
  }
  await db.query("commit");
  console.log(created.rowCount?"Added fictional Juniper Signal verification data.":"Existing Juniper Signal data preserved.");
} catch(error){await db.query("rollback");throw error;}
finally{db.release();await pool.end();}
