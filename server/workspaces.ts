import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { appOrigin } from "./config";
import { database, takeBudget, transaction } from "./db";
import { AppError, conflict, missing } from "./errors";
import { obsoleteMail, queueMail } from "./mail";
import { renderMail } from "./mail-template";
import { moneyMinor, type inviteInput, type policyInput, type workspaceInput } from "./validation";

export type Actor = { uid: string; email: string; verified: boolean };
export type Role = "employee" | "manager" | "finance" | "admin";
export type Member = { id: string; email: string; name: string; role: Role; active: boolean };
export type Workspace = {
  id: string; name: string; po_authority: "assent" | "external"; next_po: number;
  finance_reviewer: string | null; finance_categories: string[];
  finance_thresholds: Record<string, number>; department_reviewers: Record<string, string>;
};

export async function myWorkspaces(actor: Actor) {
  const { rows } = await database().query<{ id: string; name: string; role: Role }>(
    "select w.id,w.name,m.role from workspaces w join members m on m.workspace_id=w.id where m.user_id=$1 and m.email=$2 and m.active order by w.name,w.id",
    [actor.uid, actor.email],
  );
  return rows;
}

export async function membership(id: string, actor: Actor, db = database() as Pick<PoolClient, "query">) {
  const { rows: [member] } = await db.query<Member>(
    "select id,email,name,role,active from members where workspace_id=$1 and user_id=$2 and email=$3 and active",
    [id, actor.uid, actor.email],
  );
  if (!member) throw missing();
  return member;
}

export async function readWorkspace(id: string, db = database() as Pick<PoolClient, "query">, lock = false) {
  const { rows: [workspace] } = await db.query<Workspace>("select * from workspaces where id=$1" + (lock ? " for update" : ""), [id]);
  if (!workspace) throw missing();
  return workspace;
}

export async function inWorkspace<T>(
  id: string, actor: Actor, act: (db: PoolClient, workspace: Workspace, member: Member) => Promise<T>,
) {
  await membership(id, actor);
  return transaction(async (db) => {
    const workspace = await readWorkspace(id, db, true);
    const member = await membership(id, actor, db);
    return act(db, workspace, member);
  });
}

export function requireRole(member: Member, role: Role) {
  if (member.role !== role) throw new AppError(403, "Your workspace role cannot do this.");
}

export async function createWorkspace(actor: Actor, input: z.infer<typeof workspaceInput>, id: string) {
  return transaction(async (db) => {
    // Browser-generated intent ID keeps a retry from creating a second workspace.
    const result = await db.query("insert into workspaces(id,name) values($1,$2) on conflict do nothing returning id", [id,input.name]);
    if (result.rowCount) {
      await db.query("insert into members(id,workspace_id,user_id,email,name,role) values($1,$2,$3,$4,$5,'admin')",
        [randomUUID(),id,actor.uid,actor.email,input.displayName]);
    }
    await membership(id, actor, db);
    return {id};
  });
}

export async function settings(id: string, actor: Actor) {
  const member = await membership(id, actor);
  requireRole(member, "admin");
  const [workspace, members, invites, mail] = await Promise.all([
    readWorkspace(id),
    database().query<Member>("select id,email,name,role,active from members where workspace_id=$1 order by active desc,name", [id]),
    database().query("select id,email,role,expires_at,accepted_at,revoked_at from invites where workspace_id=$1 order by created_at desc limit 100", [id]),
    database().query("select id,kind,recipient,status,attempts,last_error from outbox where workspace_id=$1 and kind<>'invite' order by created_at desc limit 75", [id]),
  ]);
  return { workspace, members: members.rows, invites: invites.rows, mail: mail.rows };
}

export async function updatePolicy(id: string, actor: Actor, input: z.infer<typeof policyInput>) {
  return inWorkspace(id, actor, async (db, workspace, member) => {
    requireRole(member, "admin");
    const { rows: members } = await db.query<Member>("select id,role,active from members where workspace_id=$1 and active", [id]);
    const hasRole = (person: string, role: Role) => members.some((candidate) => candidate.id === person && candidate.role === role);
    if (input.financeReviewer && !hasRole(input.financeReviewer, "finance")) throw new AppError(422, "Choose an active finance reviewer.");
    if (!input.financeReviewer && (input.financeCategories.length || input.financeThresholds.length)) {
      throw new AppError(422, "Choose a finance reviewer before adding finance rules.");
    }
    const thresholds: Record<string, number> = Object.create(null);
    for (const item of input.financeThresholds) {
      if (Object.hasOwn(thresholds, item.currency)) throw new AppError(422, "Set one threshold per currency.");
      thresholds[item.currency] = moneyMinor(item.amount, item.currency);
    }
    const departments: Record<string, string> = Object.create(null);
    for (const item of input.departmentReviewers) {
      if (!hasRole(item.reviewer, "manager")) throw new AppError(422, "Choose an active manager for " + item.department + ".");
      const department = item.department.toLowerCase();
      if (Object.hasOwn(departments, department)) throw new AppError(422, "Set one manager per department.");
      departments[department] = item.reviewer;
    }
    await db.query("update workspaces set po_authority=$2,finance_reviewer=$3,finance_categories=$4,finance_thresholds=$5,department_reviewers=$6 where id=$1",
      [workspace.id,input.poAuthority,input.financeReviewer,[...new Set(input.financeCategories)],thresholds,departments]);
    return {saved:true};
  });
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export async function sendInvite(id: string, actor: Actor, input: z.infer<typeof inviteInput>) {
  return inWorkspace(id, actor, async (db, workspace, member) => {
    requireRole(member, "admin");
    const { rowCount } = await db.query("select id from members where workspace_id=$1 and email=$2", [id,input.email]);
    if (rowCount) throw conflict("That address already has a workspace membership.");
    const { rows: [existing] } = await db.query<{id:string}>(
      "select id from invites where workspace_id=$1 and email=$2 and accepted_at is null and revoked_at is null and expires_at>now()",
      [id,input.email],
    );
    if (existing) throw conflict("An active invitation already exists. Revoke it before sending a new one.");
    if (!await takeBudget(db, "invite-sender:" + digest(actor.uid), 3600, 10)
      || !await takeBudget(db, "invite-recipient:" + workspace.id + ":" + digest(input.email.toLowerCase()), 900, 1)) {
      throw new AppError(429, "Too many invitations. Try again later.");
    }
    const invite = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + 7 * 86400_000);
    await db.query("insert into invites(id,workspace_id,email,role,token_hash,created_by,expires_at) values($1,$2,$3,$4,$5,$6,$7)",
      [invite,id,input.email,input.role,digest(token),member.id,expires]);
    await queueMail(db, {
      kind:"invite", key:"invite:" + invite, recipient:input.email, workspace:id, relatedId:invite,
      expires, content:renderMail("invite", appOrigin() + "/invite/" + token,workspace.name),
    });
    return {id:invite};
  });
}

export async function revokeInvite(id: string, actor: Actor, invite: string) {
  return inWorkspace(id, actor, async (db, workspace, member) => {
    requireRole(member, "admin");
    const result = await db.query("update invites set revoked_at=now() where id=$1 and workspace_id=$2 and accepted_at is null and revoked_at is null", [invite,workspace.id]);
    if (!result.rowCount) throw missing();
    await obsoleteMail(db, workspace.id, "invite", invite);
    return {revoked:true};
  });
}

export async function acceptInvite(actor: Actor, token: string, name: string) {
  const hash = digest(token);
  const { rows: [candidate] } = await database().query<{workspace_id:string}>("select workspace_id from invites where token_hash=$1", [hash]);
  if (!candidate) throw missing();
  return transaction(async (db) => {
    const workspace = await readWorkspace(candidate.workspace_id, db, true);
    const { rows: [invite] } = await db.query<{id:string;email:string;role:Role;valid:boolean;accepted_at:Date|null}>(
      "select id,email,role,accepted_at, expires_at>now() and revoked_at is null as valid from invites where token_hash=$1", [hash],
    );
    if (!invite || invite.email !== actor.email) throw missing();
    if (!invite.valid || invite.accepted_at) throw conflict("This invitation has expired or already been used. Ask an administrator for a new invitation.");
    const result = await db.query("insert into members(id,workspace_id,user_id,email,name,role) values($1,$2,$3,$4,$5,$6) on conflict do nothing returning id",
      [randomUUID(),workspace.id,actor.uid,actor.email,name,invite.role]);
    if (!result.rowCount) throw conflict("This account already has a workspace membership.");
    await db.query("update invites set accepted_at=now() where id=$1", [invite.id]);
    return {id:workspace.id};
  });
}
