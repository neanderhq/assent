import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { appOrigin } from "./config";
import { database, transaction } from "./db";
import { AppError, conflict, missing } from "./errors";
import { obsoleteMail, queueMail } from "./mail";
import { renderMail } from "./mail-template";
import { saveQuote, type Quote } from "./storage";
import { amountText, moneyMinor, type RequestInput, type decisionInput } from "./validation";
import { inWorkspace, membership, requireRole, type Actor, type Member, type Workspace } from "./workspaces";

export type Purchase = {
  id: string; requester_id: string; requester_name: string; revision: number; title: string;
  vendor: string; amount_minor: string; currency: string; department: string; category: string;
  reason: string; reviewer_id: string; reviewer_name: string; reviewer_role: "manager" | "finance" | null; route_reason: string;
  status: "pending" | "approved" | "rejected"; quote_name: string | null;
  submitted_at: string; decided_at: string | null; decision_by: string | null; decision_reason: string | null;
  po_number: number | null; updated_at: string;
};

const fields = "r.id,r.requester_id,requester.name as requester_name,v.revision,v.title,v.vendor,v.amount_minor,v.currency,v.department,v.category,v.reason,v.reviewer_id,reviewer.name as reviewer_name,v.reviewer_role,v.route_reason,coalesce(d.outcome,'pending') as status,v.quote_name,v.submitted_at,d.decided_at,d.actor_name as decision_by,d.reason as decision_reason,p.number as po_number,r.updated_at";
const joins = " from requests r join request_revisions v on v.request_id=r.id join members requester on requester.id=r.requester_id join members reviewer on reviewer.id=v.reviewer_id left join decisions d on d.request_id=r.id and d.revision=v.revision left join purchase_orders p on p.request_id=r.id and p.revision=v.revision ";
const visible = "($2='admin' or r.requester_id=$3 or v.reviewer_id=$3 or ($2='finance' and d.outcome='approved'))";

export async function purchases(workspace: string, actor: Actor) {
  const member = await membership(workspace, actor);
  const { rows } = await database().query<Purchase>(
    "select " + fields + joins + "where r.workspace_id=$1 and v.revision=r.current_revision and " + visible + " order by r.updated_at desc,r.id",
    [workspace,member.role,member.id],
  );
  return rows;
}

async function currentPurchase(workspace: string, id: string, member: Member, db: Pick<PoolClient, "query">) {
  const { rows: [request] } = await db.query<Purchase>(
    "select " + fields + joins + "where r.workspace_id=$1 and v.revision=r.current_revision and " + visible + " and r.id=$4",
    [workspace,member.role,member.id,id],
  );
  if (!request) throw missing();
  return request;
}

function readPurchase<T>(
  workspace: string, id: string, actor: Actor, read: (db: PoolClient, current: Purchase) => Promise<T>,
) {
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read read only");
    const member = await membership(workspace,actor,db);
    const current = await currentPurchase(workspace,id,member,db);
    return read(db,current);
  });
}

export async function purchaseDetails(workspace: string, id: string, actor: Actor) {
  return readPurchase(workspace,id,actor,async (db,current) => {
    const { rows: history } = await db.query<Purchase>(
      "select " + fields + joins + "where r.workspace_id=$1 and r.id=$2 order by v.revision desc",
      [workspace,id],
    );
    return {current, history};
  });
}

async function reviewRoute(db: PoolClient, workspace: Workspace, member: Member, input: RequestInput, amount: number) {
  const category = workspace.finance_categories.includes(input.category);
  const threshold = workspace.finance_thresholds[input.currency];
  const exceeds = threshold !== undefined && amount >= threshold;
  const manager = Object.hasOwn(workspace.department_reviewers,input.department.toLowerCase())
    ? workspace.department_reviewers[input.department.toLowerCase()] : null;
  if (category || exceeds) {
    const reviewer = await eligibleReviewer(db, workspace, member,workspace.finance_reviewer,"finance");
    if (!reviewer) throw conflict("This purchase requires an independent finance reviewer. Ask your administrator to update the approval policy.");
    return {reviewer, reason: category ? input.category + " is reviewed by finance" : "At or above the " + input.currency + " " + amountText(threshold,input.currency) + " finance threshold"};
  }
  const assigned = await eligibleReviewer(db, workspace, member,manager,"manager");
  if (assigned) return {reviewer:assigned, reason:"Department manager for " + input.department};
  const fallback = await eligibleReviewer(db, workspace, member,workspace.finance_reviewer,"finance");
  if (fallback) return {reviewer:fallback, reason:"Default finance review"};
  throw conflict("No independent reviewer is available for this department. Ask your administrator to set one in Approval policy.");
}

async function eligibleReviewer(db: PoolClient, workspace: Workspace, member: Member, id: string | null, role: string) {
  if (!id || id === member.id) return null;
  const { rows: [reviewer] } = await db.query<Member>("select id,email,name,role from members where id=$1 and workspace_id=$2 and role=$3 and active", [id,workspace.id,role]);
  return reviewer;
}

async function insertRevision(db: PoolClient, workspace: Workspace, member: Member, id: string, revision: number, input: RequestInput, file?: File, previous?: Quote) {
  const amount = moneyMinor(input.amount,input.currency);
  const {reviewer,reason} = await reviewRoute(db,workspace,member,input,amount);
  const quote = file ? await saveQuote(workspace.id,file) : previous;
  await db.query(
    "insert into request_revisions(request_id,revision,title,vendor,amount_minor,currency,department,category,reason,quote_key,quote_name,quote_type,reviewer_id,route_reason,reviewer_role) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
    [id,revision,input.title,input.vendor,amount,input.currency,input.department,input.category,input.reason,quote?.key ?? null,quote?.name ?? null,quote?.type ?? null,reviewer.id,reason,reviewer.role],
  );
  const link = appOrigin() + "/workspaces/" + workspace.id + "/requests/" + id;
  await queueMail(db, {
    kind:"review", key:"review:" + id + ":" + revision, recipient:reviewer.email, workspace:workspace.id,
    relatedId:id, revision, expires:new Date(Date.now() + 7 * 86400_000), content:renderMail("review",link),
  });
}

export async function submitPurchase(workspace: string, actor: Actor, key: string, input: RequestInput, file?: File) {
  return inWorkspace(workspace, actor, async (db, space, member) => {
    const { rows: [existing] } = await db.query<{id:string}>("select id from requests where workspace_id=$1 and requester_id=$2 and submit_key=$3", [workspace,member.id,key]);
    if (existing) return {id:existing.id};
    const id = randomUUID();
    await db.query("insert into requests(id,workspace_id,requester_id,submit_key,current_revision) values($1,$2,$3,$4,1)", [id,workspace,member.id,key]);
    await insertRevision(db,space,member,id,1,input,file);
    return {id};
  });
}

export async function revisePurchase(workspace: string, id: string, actor: Actor, baseRevision: number, input: RequestInput, file?: File, remove = false) {
  return inWorkspace(workspace, actor, async (db, space, member) => {
    const current = await currentPurchase(workspace,id,member,db);
    if (current.requester_id !== member.id) throw new AppError(403, "Only the requester can revise this purchase.");
    if (current.revision !== baseRevision) throw conflict("This request changed. Reload it before starting a new revision.");
    if (current.po_number) throw conflict("An issued purchase order locks this request. Start a new request for changed spend.");
    let previous: Quote | undefined;
    if (!remove && !file && current.quote_name) {
      previous = (await db.query<Quote>("select quote_key as key,quote_name as name,quote_type as type from request_revisions where request_id=$1 and revision=$2",
        [id,baseRevision])).rows[0];
    }
    const revision = baseRevision + 1;
    await insertRevision(db,space,member,id,revision,input,file,previous);
    await db.query("update requests set current_revision=$2,updated_at=now() where id=$1", [id,revision]);
    await obsoleteMail(db, workspace, "review", id, baseRevision);
    return {id,revision};
  });
}

export async function decidePurchase(workspace: string, id: string, actor: Actor, input: z.infer<typeof decisionInput>) {
  return inWorkspace(workspace, actor, async (db, space, member) => {
    const current = await currentPurchase(workspace,id,member,db);
    if (current.reviewer_id !== member.id || current.requester_id === member.id || !["manager","finance"].includes(member.role)) {
      throw new AppError(403, "Only the independent assigned reviewer can decide this request.");
    }
    if (current.revision !== input.revision) throw conflict("This request was revised. Open the current revision before deciding.");
    if (current.status !== "pending") throw conflict("A decision is already recorded for this revision.");
    await db.query("insert into decisions(request_id,revision,actor_id,actor_name,outcome,reason) values($1,$2,$3,$4,$5,$6)",
      [id,input.revision,member.id,member.name,input.outcome,input.reason || null]);
    await db.query("update requests set updated_at=now() where id=$1", [id]);
    return {id, status:input.outcome};
  });
}

export async function quoteFor(workspace: string, id: string, revision: number, actor: Actor) {
  return readPurchase(workspace,id,actor,async (db) => {
    const { rows: [quote] } = await db.query<Quote>("select quote_key as key,quote_name as name,quote_type as type from request_revisions where request_id=$1 and revision=$2 and quote_key is not null", [id,revision]);
    if (!quote) throw missing();
    return quote;
  });
}

export type Order = Purchase & {number: number; buyer_name: string; issued_at: string};

export async function issueOrder(workspace: string, id: string, actor: Actor, revision: number) {
  return inWorkspace(workspace, actor, async (db, space, member) => {
    requireRole(member, "finance");
    const current = await currentPurchase(workspace,id,member,db);
    if (current.revision !== revision || current.status !== "approved") throw conflict("A purchase order needs approval on the current revision.");
    if (current.po_number) return {number:current.po_number};
    if (space.po_authority !== "assent") throw conflict("Your accounting system owns PO numbers. Export the approved request instead.");
    await db.query("insert into purchase_orders(request_id,revision,workspace_id,number,buyer_name,issuer_id) values($1,$2,$3,$4,$5,$6)",
      [id,revision,workspace,space.next_po,space.name,member.id]);
    await db.query("update workspaces set next_po=next_po+1 where id=$1", [workspace]);
    return {number:space.next_po};
  });
}

export async function readOrder(workspace: string, id: string, actor: Actor) {
  const member = await membership(workspace,actor);
  requireRole(member, "finance");
  const { rows: [order] } = await database().query<Order>(
    "select " + fields + ",p.number,p.buyer_name,p.issued_at" + joins + "where r.workspace_id=$1 and r.id=$2 and p.number is not null",
    [workspace,id],
  );
  if (!order) throw missing();
  return order;
}

export async function commitments(workspace: string, actor: Actor) {
  const member = await membership(workspace,actor);
  requireRole(member, "finance");
  return (await database().query<Purchase>(
    "select " + fields + joins + "where r.workspace_id=$1 and r.current_revision=v.revision and d.outcome='approved' order by r.updated_at desc,r.id",
    [workspace],
  )).rows;
}
