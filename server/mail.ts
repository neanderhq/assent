import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { database, takeBudget, transaction } from "./db";
import type { MailContent, MailKind } from "./mail-template";

type Encrypted = {iv: string; body: string; tag: string};
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const totalDeliveriesPerMinute = 30;
const workspaceDeliveriesPerMinute = 12;
const immediateWorkspaceLimit = 8;
const mailBudgets = {
  reset:{immediate:3,scheduled:6},
  "pending-reset":{immediate:1,scheduled:2},
  verify:{immediate:4,scheduled:4},
  workspace:{immediate:12,scheduled:18},
} as const;
type MailBudget = keyof typeof mailBudgets;
const deliveryBudget = `case when workspace_id is not null then 'workspace'
  when kind='reset' and not verified_recovery then 'pending-reset' else kind end`;
const recipientWindow = 15 * 60;
const deliveryScope = `(($2::boolean and workspace_id is not null)
  or (not $2::boolean and workspace_id is not distinct from $1))`;

function key() {
  const secret = process.env.ASSENT_OUTBOX_SECRET;
  if (!secret || secret.length < 32) throw new Error("Missing managed outbox secret.");
  return createHash("sha256").update(secret).digest();
}

function encrypt(id: string, value: MailContent): Encrypted {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(id));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {iv: base64(iv), body: base64(body), tag: base64(cipher.getAuthTag())};
}

function decrypt(id: string, value: Encrypted): MailContent {
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(value.iv, "base64url"));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.body, "base64url")), decipher.final()]).toString("utf8"));
}

export async function queueMail(db: PoolClient, input: {
  kind: MailKind; recipient: string; content: MailContent; key: string; expires: Date;
  workspace?: string; relatedId?: string; revision?: number; verifiedRecovery?: boolean;
}) {
  const id = randomUUID();
  await db.query(
    "insert into outbox (id, workspace_id, kind, dedupe_key, recipient, payload, expires_at, related_id, related_revision, verified_recovery) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (dedupe_key) do nothing",
    [id, input.workspace ?? null, input.kind, input.key, input.recipient, encrypt(id, input.content), input.expires, input.relatedId ?? null, input.revision ?? null,input.verifiedRecovery ?? false],
  );
}

export async function obsoleteMail(db: PoolClient, workspace: string, kind: "invite" | "review", relatedId: string, revision?: number) {
  await db.query(
    "update outbox set status='obsolete', payload=null where workspace_id=$1 and kind=$2 and related_id=$3 and status in ('queued','retry') and ($4::integer is null or related_revision<=$4)",
    [workspace, kind, relatedId, revision ?? null],
  );
}

const eligibleMail = `
  (job.kind<>'review' or exists (
    select 1 from requests r
    join request_revisions v on v.request_id=r.id and v.revision=r.current_revision
    join members m on m.id=v.reviewer_id
    where r.id=job.related_id and r.current_revision=job.related_revision
      and m.active and m.email=job.recipient
      and not exists (select 1 from decisions d where d.request_id=r.id and d.revision=r.current_revision)
  )) and (job.kind<>'invite' or exists (
    select 1 from invites i where i.id=job.related_id and i.accepted_at is null and i.revoked_at is null
  ))`;

type MailJob = {
  id: string; kind: MailKind; recipient: string; payload: Encrypted; attempts: number; workspace_id: string|null; related_id: string|null;
};

function messageText(error: unknown) {
  if (typeof error === "object" && error && "name" in error && typeof error.name === "string") {
    return error.name.replace(/[^a-zA-Z0-9_ -]/g, "").slice(0, 70);
  }
  return "Provider response unavailable";
}

const diagnosticErrors = new Set([
  "AccessDenied", "AccessDeniedException", "CredentialsProviderError",
  "MessageRejected", "ThrottlingException", "TimeoutError", "AbortError",
]);

function reportOutcome(job: Pick<MailJob, "kind" | "related_id">, status: string, reason?: string) {
  const invite = job.kind === "invite" && job.related_id ? { invitationId: job.related_id } : {};
  console.info("Assent SES outcome:", JSON.stringify({ kind: job.kind, status, reason, ...invite }));
}

// Null targets account mail. An omitted workspace targets due mail across workspaces.
export async function dispatchMail(workspace: string | null | undefined, dedupeKey?: string, limit = 12, scheduled = false) {
  // Stop claiming after a minute. Each claimed send gets its own minute below,
  // still below the three-minute interrupted-send threshold.
  const deadline = Date.now() + 60_000;
  const db = database();
  const sender = process.env.NEANDER_EMAIL_FROM;
  const configuration = process.env.AWS_SES_CONFIGURATION_SET;
  const region = process.env.AWS_REGION;
  if (!sender || !configuration || !region) return;
  const ses = new SESv2Client({ region, maxAttempts: 1 });
  const scope = [workspace ?? null, workspace === undefined];
  // Workspace requests must not wait on the recipient cooldown shared across workspaces.
  const scopedMail = scheduled ? deliveryScope : `${deliveryScope} and kind<>'invite'`;
  try {
    const { rows: interrupted } = await db.query<Pick<MailJob, "kind" | "related_id">>(
      `update outbox set status='unknown', payload=null, last_error='Send acknowledgement unavailable'
       where status='sending' and touched_at < now()-interval '3 minutes' and ${scopedMail} returning kind,related_id`,
      scope,
    );
    for (const job of interrupted) reportOutcome(job, "unknown", "send_interrupted");
    await db.query(
      `update outbox job set status='obsolete', payload=null where status in ('queued','retry')
       and ${scopedMail} and (expires_at<=now() or not (${eligibleMail}))`,
      scope,
    );
    const limitedKinds = new Set<MailBudget>();
    const limitedWorkspaces = new Set<string>();
    const servedWorkspaces = new Set<string>();
    for (let count = 0; count < limit && Date.now() < deadline; count++) {
      const job = await transaction(async (claim) => {
        const { rows: [candidate] } = await claim.query<Pick<MailJob, "id" | "recipient" | "kind" | "workspace_id"> & {budget:MailBudget}>(
          `select id, kind, recipient, workspace_id, (${deliveryBudget}) as budget from outbox job where ${scopedMail} and status in ('queued','retry')
             and next_at<=now() and expires_at>now() and ($3::text is null or dedupe_key=$3)
             and not ((${deliveryBudget})=any($4::text[]))
             and (workspace_id is null or not (workspace_id=any($5::uuid[]))) and ${eligibleMail}
             and (kind<>'invite' or not exists (
               select 1 from auth_limits cooldown
               where cooldown.key='invite-delivery:' || encode(sha256(convert_to(lower(job.recipient),'UTF8')),'hex')
                 and cooldown.attempts>=1 and cooldown.window_start>statement_timestamp()-make_interval(secs => $6)
             ))
           order by (kind='reset' and verified_recovery) desc, next_at, id for update skip locked limit 1`,
          [...scope,dedupeKey ?? null,[...limitedKinds],[...limitedWorkspaces,...servedWorkspaces],recipientWindow],
        );
        if (!candidate) return;
        await claim.query("savepoint dispatch_budget");
        if (candidate.kind === "invite") {
          const recipient = "invite-delivery:" + createHash("sha256").update(candidate.recipient.toLowerCase()).digest("hex");
          if (!await takeBudget(claim,recipient,recipientWindow,1)) {
            await claim.query(
              `update outbox set next_at=(select window_start+make_interval(secs => $3)
                 from auth_limits where key=$2) where id=$1`, [candidate.id,recipient,recipientWindow],
            );
            return "deferred" as const;
          }
        }
        const { budget, workspace_id } = candidate;
        const laneBudget = mailBudgets[budget][scheduled ? "scheduled" : "immediate"];
        if (!await takeBudget(claim,"mail-dispatch:"+budget,60,laneBudget,true)) {
          await claim.query("rollback to savepoint dispatch_budget");
          return {limitedKind:budget,limitedWorkspace:null};
        }
        const workspaceBudget = scheduled ? workspaceDeliveriesPerMinute : immediateWorkspaceLimit;
        if (workspace_id && !await takeBudget(claim,"mail-dispatch:workspace:"+workspace_id,60,workspaceBudget)) {
          await claim.query("rollback to savepoint dispatch_budget");
          return {limitedKind:null,limitedWorkspace:workspace_id};
        }
        if (!await takeBudget(claim,"mail-dispatch:total",60,totalDeliveriesPerMinute,true)) {
          await claim.query("rollback to savepoint dispatch_budget");
          return;
        }
        const { rows: [job] } = await claim.query<MailJob>(
          "update outbox set status='sending', attempts=attempts+1, touched_at=clock_timestamp() where id=$1 returning id,kind,recipient,payload,attempts,workspace_id,related_id",
          [candidate.id],
        );
        return job;
      });
      if (!job) {
        if (!servedWorkspaces.size) return;
        servedWorkspaces.clear();
        continue;
      }
      if (job === "deferred") continue;
      if (!("id" in job)) {
        if (job.limitedKind) limitedKinds.add(job.limitedKind);
        if (job.limitedWorkspace) limitedWorkspaces.add(job.limitedWorkspace);
        continue;
      }
      if (scheduled && job.workspace_id) servedWorkspaces.add(job.workspace_id);
      let content: MailContent;
      try {
        content = decrypt(job.id, job.payload);
      } catch {
        await db.query("update outbox set status='failed',payload=null,last_error='Stored message unavailable' where id=$1 and status='sending'", [job.id]);
        reportOutcome(job, "failed", "stored_message_unavailable");
        continue;
      }
      let messageId: string | undefined;
      try {
        const result = await ses.send(new SendEmailCommand({
          FromEmailAddress: sender, ConfigurationSetName: configuration,
          Destination: { ToAddresses: [job.recipient] }, EmailTags: [{ Name: "assent_job", Value: job.id }],
          Content: { Simple: { Subject: { Charset: "UTF-8", Data: content.subject },
            Body: { Html: { Charset: "UTF-8", Data: content.html }, Text: { Charset: "UTF-8", Data: content.text } } } },
        }), { abortSignal: AbortSignal.timeout(60_000) });
        messageId = result.MessageId;
      } catch (error) {
        const code = messageText(error);
        const http = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
        const declined = http !== undefined && http >= 400 && http < 500 && http !== 408;
        const retry = declined && http === 429 && job.attempts < 4;
        const status = retry ? "retry" : declined ? "failed" : "unknown";
        await db.query(
          "update outbox set status=$2,last_error=$3,touched_at=now(),next_at=now()+make_interval(secs => $4),payload=case when $2='retry' then payload end where id=$1 and status='sending'",
          [job.id,status,code,60 * 2 ** (job.attempts - 1)],
        );
        reportOutcome(job, status, diagnosticErrors.has(code) ? code : "provider_error");
        continue;
      }
      const status = messageId ? "accepted" : "unknown";
      await db.query(
        "update outbox set status=$2, message_id=$3, payload=null, touched_at=now(), last_error=$4 where id=$1 and status='sending'",
        [job.id,status,messageId ?? null,messageId ? null : "No SES message ID in response"],
      );
      reportOutcome(job, status, messageId ? undefined : "missing_acknowledgement");
    }
  } finally {
    ses.destroy();
  }
}

export function reportMailFailure(error: unknown) {
  console.error("Assent outbound processing interrupted:", messageText(error));
}
