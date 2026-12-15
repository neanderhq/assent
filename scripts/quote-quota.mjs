import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const pdf = Buffer.from("%PDF-");
const quote = {name:"quote.pdf",mimeType:"application/pdf",buffer:pdf};
const purchase = {
  title:"Quote quota fixture", vendor:"Fixture supplies", amount:"20", currency:"USD",
  department:"Design", category:"Software", reason:"Verify retained quote usage",
};
const full = {error:"Quote storage is full. Submit without a new quote."};

export async function verifyQuoteQuota({db,storage,bucket,origin,space,admin,foreign,outsider,until}) {
  const workspace = space.split("/").at(-1);
  const otherWorkspace = foreign.split("/").at(-1);
  const post = (page,path,multipart) => page.request.post(origin+"/api/app"+path, {
    multipart, headers:{Origin:origin},
  });
  const submit = (page,space,intent,file = quote) => post(page,space+"/requests", {
    ...purchase, intent, ...(file && {quote:file}),
  });
  const expectFull = async (response) => {
    assert.equal(response.status(),422);
    assert.deepEqual(await response.json(),full);
  };

  const legacy = await submit(admin,space,randomUUID(),null);
  assert.equal(legacy.status(),201);
  const {id:legacyId} = await legacy.json();
  const legacyKeys = Array.from({length:20},()=>"quotes/"+workspace+"/"+randomUUID());
  for (const key of legacyKeys) await storage.seedQuote(bucket,key,pdf);
  await storage.seedQuote(bucket,"quotes/"+randomUUID()+"/"+randomUUID(),pdf);
  await db.query(`
    insert into request_revisions
      (request_id,revision,title,vendor,amount_minor,currency,department,category,reason,
       quote_key,quote_name,quote_type,reviewer_id,route_reason)
    select request_id,legacy.ordinal+1,title,vendor,amount_minor,currency,department,category,reason,
           legacy.key,'legacy.pdf','application/pdf',reviewer_id,route_reason
    from request_revisions cross join unnest($2::text[]) with ordinality as legacy(key,ordinal)
    where request_id=$1 and revision=1
  `,[legacyId,legacyKeys]);
  await db.query("update requests set current_revision=21 where id=$1",[legacyId]);

  const accepted = await submit(admin,space,randomUUID());
  assert.equal(accepted.status(),201,"Twenty small historical quotes leave room for a new quote");
  const {id} = await accepted.json();
  const path = space+"/requests/"+id;
  const revise = (file) => post(admin,path+"/revise",{...purchase,revision:"1",...(file && {quote:file})});

  const reserved = () => db.query(
    "select key,attempts from auth_limits where key like $1 order by key",["quote:quotes/"+workspace+"/%"],
  ).then(result=>result.rows);
  const before = await reserved();
  const ambiguousIntent = randomUUID();
  const uploadsBeforeError = storage.uploadRequests();
  storage.setFailUploads(true);
  try {
    const uncertain = await submit(admin,space,ambiguousIntent);
    assert.equal(uncertain.status(),503);
    assert.deepEqual(await uncertain.json(),{error:"The quote could not be saved. Your request has not been submitted."});
  } finally {
    storage.setFailUploads(false);
  }
  assert.ok(storage.uploadRequests() > uploadsBeforeError);
  const after = await reserved();
  assert.equal(after.length,before.length+1);
  assert.deepEqual(after.filter(row=>!before.some(previous=>previous.key===row.key)).map(row=>row.attempts),[pdf.length]);
  assert.equal((await db.query("select id from requests where submit_key=$1",[ambiguousIntent])).rowCount,0);

  const padding = "quote:quotes/"+workspace+"/fixture-bytes";
  const localBytes = legacyKeys.length*pdf.length + after.reduce((sum,row)=>sum+row.attempts,0);
  await db.query("insert into auth_limits (key,attempts) values ($1,$2)",[padding,100*1024*1024-localBytes]);
  const uploadsAtCapacity = storage.uploadRequests();
  await expectFull(await revise(quote));
  assert.equal(storage.uploadRequests(),uploadsAtCapacity);
  await db.query("delete from auth_limits where key=$1",[padding]);

  // Give the existing second workspace an independent reviewer for its purchase.
  const reviewer = randomUUID();
  await db.query(`
    insert into members (id,workspace_id,user_id,email,name,role)
    values ($1,$2,$3,'quota-reviewer@example.test','Quota reviewer','finance')
  `,[reviewer,otherWorkspace,"quota-reviewer-"+reviewer]);
  await db.query("update workspaces set finance_reviewer=$1 where id=$2",[reviewer,otherWorkspace]);
  // Every stored quote except the legacy objects and orphan has a matching reservation.
  const deploymentPadding = "quote:quotes/"+randomUUID()+"-";
  await db.query(`
    insert into auth_limits (key,attempts)
    select $1::text || (slot / 50) || '/' || slot, $2
    from generate_series(1, 999 - $3::integer -
      (select count(*)::integer from auth_limits where key like 'quote:quotes/%')) as slot
  `,[deploymentPadding,pdf.length,legacyKeys.length+1]);

  const lock = await db.connect();
  let competing;
  try {
    await lock.query("begin");
    await lock.query("select pg_advisory_xact_lock(1313161540, 2)");
    competing = Promise.allSettled([
      submit(admin,space,randomUUID()),
      submit(outsider,foreign,randomUUID()),
    ]);
    await until(async()=> (await db.query(`
      select 1 from pg_locks where locktype='advisory' and classid=1313161540
        and objid=2 and objsubid=2 and not granted
    `)).rowCount > 0,"A quote submission did not wait for the deployment lock.");
    assert.equal(storage.uploadRequests(),uploadsAtCapacity);
  } finally {
    try { await lock.query("rollback"); } finally { lock.release(); }
  }
  const results = (await competing).map(result=>{
    if (result.status==="rejected") throw result.reason;
    return result.value;
  });
  assert.deepEqual(results.map(response=>response.status()).sort(),[201,422]);
  await expectFull(results.find(response=>response.status()===422));
  assert.equal(storage.uploadRequests(),uploadsAtCapacity+1,"Only one upload can use the last deployment slot");
  await expectFull(await revise(quote));
  const reused = await revise();
  assert.equal(reused.status(),200);
  assert.deepEqual(await reused.json(),{id,revision:2});
  assert.equal(storage.uploadRequests(),uploadsAtCapacity+1);
  for (const revision of [1,2]) {
    const download = await admin.request.get(origin+"/api/app"+path+"/quote/"+revision);
    assert.equal(download.status(),200);
    assert.deepEqual(await download.body(),pdf);
  }
  await db.query("delete from auth_limits where starts_with(key,$1)",[deploymentPadding]);
  console.log("PASS: PostgreSQL quote quota counts historical and unreferenced objects, retains uncertain saves, and admits only one upload at the deployment boundary.");
}
