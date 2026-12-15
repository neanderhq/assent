import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const MiB=1024*1024;
const pdf=Buffer.from("%PDF-");
const quote={name:"quota.pdf",mimeType:"application/pdf",buffer:pdf};
const purchase={
  title:"Quote quota fixture",vendor:"Fixture supplies",amount:"20",currency:"USD",
  department:"Design",category:"Software",reason:"Check quote allocation",
};

export async function verifyQuoteQuota({db,storage,origin,space,admin,foreign,outsider,until,bucket,withSecondApp}) {
  const workspace=space.split("/").at(-1);
  const otherWorkspace=foreign.split("/").at(-1);
  const post=(page,base,path,multipart)=>page.request.post(base+"/api/app"+path,{
    multipart,headers:{Origin:base},
  });
  const submit=(page,path,base=origin)=>post(page,base,path+"/requests",{...purchase,intent:randomUUID(),quote});
  const usage=async (scope="")=>(await db.query(`
    select count(*)::int as objects, coalesce(sum(bytes),0)::int as bytes
    from quote_reservations where starts_with(object_key,$1)
  `,[scope])).rows[0];
  const expectQuota=async (response)=>{
    assert.equal(response.status(),422);
    assert.deepEqual(await response.json(),{error:"Quote storage is full. Submit without a new quote."});
  };
  const withoutUpload=async (action)=>{
    const before=storage.uploads();
    await expectQuota(await action());
    assert.equal(storage.uploads(),before,"Quota rejection must precede the upload");
  };
  const accepted=async (action)=>{
    const before=storage.uploads();
    const response=await action();
    assert.equal(response.status(),201);
    assert.equal(storage.uploads(),before+1);
    return response.json();
  };
  const reviewer=randomUUID();
  await db.query(`
    insert into members (id,workspace_id,user_id,email,name,role)
    values ($1,$2,$3,'quota-reviewer@example.test','Quota reviewer','finance')
  `,[reviewer,otherWorkspace,"quota-reviewer-"+reviewer]);
  await db.query("update workspaces set finance_reviewer=$1 where id=$2",[reviewer,otherWorkspace]);

  // One retained object predates reservations. The approval journey also left a
  // visible object that already has a reservation and must count only once.
  const scope="quotes/"+workspace+"/";
  await storage.seedQuote(bucket,scope+randomUUID(),pdf);
  const {id}=await accepted(()=>submit(admin,space));
  const path=space+"/requests/"+id;
  const revise=(fields)=>post(admin,origin,path+"/revise",{...purchase,revision:"1",...fields});

  const usageBeforeError=await usage(scope);
  const reservations=async ()=>(await db.query(
    "select object_key,bytes from quote_reservations where starts_with(object_key,$1)",[scope],
  )).rows;
  const existingKeys=new Set((await reservations()).map(({object_key})=>object_key));
  const unacknowledgedPdf=Buffer.from("%PDF- unacknowledged quote");
  const intent=randomUUID();
  let reservation;
  const uncertain=await storage.withoutAcknowledgement(
    ()=>post(admin,origin,space+"/requests",{...purchase,intent,quote:{...quote,buffer:unacknowledgedPdf}}),
    async ()=>{
      const added=(await reservations()).filter(({object_key})=>!existingKeys.has(object_key));
      assert.equal(added.length,1,"One new reservation must be visible to the PostgreSQL probe before upload");
      [reservation]=added;
      assert.equal(reservation.bytes,unacknowledgedPdf.length,"The byte charge must be committed before upload");
    },
  );
  assert.equal(uncertain.status(),503);
  assert.deepEqual(await uncertain.json(),{error:"The quote could not be saved. Your request has not been submitted."});
  assert.deepEqual(await storage.readQuote(bucket,reservation.object_key),unacknowledgedPdf,"Storage must contain the reserved quote");
  assert.deepEqual((await reservations()).find(({object_key})=>object_key===reservation.object_key),reservation);
  assert.deepEqual(await usage(scope),{objects:usageBeforeError.objects+1,bytes:usageBeforeError.bytes+unacknowledgedPdf.length});
  assert.equal((await db.query("select 1 from requests where submit_key=$1",[intent])).rowCount,0);

  // Preload reservations directly to keep the production probe small.
  const marker="quota-fixture-"+randomUUID();
  const clear=()=>db.query("delete from quote_reservations where split_part(object_key,'/',3) like $1",[marker+"-%"]);
  const pad=async (workspaceId,sizes)=>{
    await db.query(`
      insert into quote_reservations (object_key, bytes)
      select 'quotes/' || coalesce($1::text, $2::text || '-' || ((slot-1)/20)) || '/' || $2 || '-' || slot, bytes
      from unnest($3::integer[]) with ordinality as padding(bytes,slot)
    `,[workspaceId,marker,sizes]);
  };
  const fillBytes=(bytes)=>Array.from({length:Math.ceil(bytes/(5*MiB))},(_,index)=>Math.min(5*MiB,bytes-index*5*MiB));
  const local=await usage(scope);
  await pad(workspace,fillBytes(100*MiB-local.bytes-pdf.length));
  await withoutUpload(()=>revise({quote}));
  await clear();

  // Stop one object short, counting the legacy object exactly once.
  await pad(workspace,Array(98-local.objects).fill(pdf.length));
  await accepted(()=>submit(admin,space));
  await withoutUpload(()=>submit(admin,space));
  await accepted(()=>submit(outsider,foreign));
  const uploadsBeforeReuse=storage.uploads();
  const usageBeforeReuse=await usage();
  const reused=await revise({});
  assert.equal(reused.status(),200);
  assert.deepEqual(await reused.json(),{id,revision:2});
  assert.deepEqual(await usage(),usageBeforeReuse);
  assert.equal(storage.uploads(),uploadsBeforeReuse);
  await clear();

  const replacement=Buffer.from("%PDF- replacement quote");
  const revised=await revise({revision:"2",quote:{...quote,name:"replacement.pdf",buffer:replacement}});
  assert.equal(revised.status(),200);
  assert.deepEqual(await revised.json(),{id,revision:3});
  assert.equal(storage.uploads(),uploadsBeforeReuse+1);
  for (const [revision,bytes] of [[1,pdf],[2,pdf],[3,replacement]]) {
    const download=await admin.request.get(origin+"/api/app"+path+"/quote/"+revision);
    assert.equal(download.status(),200);
    assert.deepEqual(await download.body(),bytes,"Quote bytes must match revision "+revision);
  }

  const retained=await usage();
  await pad(null,fillBytes(1024*MiB-retained.bytes-pdf.length));
  await withoutUpload(()=>submit(admin,space));
  await clear();

  await pad(null,Array(998-retained.objects).fill(pdf.length));
  const uploadsBeforeRace=storage.uploads();
  await withSecondApp(async (peer)=>{
    const lock=await db.connect();
    let submissions;
    try {
      await lock.query("begin");
      await lock.query("select pg_advisory_xact_lock(1313161540, 2)");
      submissions=Promise.allSettled([submit(admin,space),submit(outsider,foreign,peer)]);
      await until(async ()=>(await db.query(`
        select count(distinct pid)::int as sessions from pg_locks
        where locktype='advisory' and classid=1313161540 and objid=2 and objsubid=2 and not granted
      `)).rows[0].sessions===2,"Both app instances must wait in independent PostgreSQL sessions");
      assert.equal(storage.uploads(),uploadsBeforeRace);
    } finally {
      try { await lock.query("rollback"); } finally { lock.release(); }
      if (submissions) await submissions;
    }
    const responses=(await submissions).map((result)=>{
      if (result.status==="rejected") throw result.reason;
      return result.value;
    });
    assert.deepEqual(responses.map(response=>response.status()).sort(),[201,422]);
    await expectQuota(responses.find(response=>response.status()===422));
    assert.equal(storage.uploads(),uploadsBeforeRace+1);
    assert.equal((await usage()).objects,999,"Exactly one reservation can take the final slot beside the legacy object");
  });
  await clear();
  console.log("PASS: PostgreSQL enforces all quote quotas, preserves reuse and uncertain writes, and serializes competing app instances.");
}
