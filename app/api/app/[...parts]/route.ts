import { NextRequest, NextResponse } from "next/server";
import { ZodError, z } from "zod";
import { ensureAccountMailSchedule } from "@/server/account-mail-schedule";
import { applyEmailAction, authenticate, endSession, resetEmail, sessionActor, sessionName, sessionSeconds } from "@/server/auth";
import { appOrigin } from "@/server/config";
import { AppError, missing } from "@/server/errors";
import { approvalCsv, numberLabel, orderPdf } from "@/server/exports";
import { dispatchMail, reportMailFailure } from "@/server/mail";
import { commitments, decidePurchase, issueOrder, purchaseDetails, purchases, quoteFor, readOrder, revisePurchase, submitPurchase } from "@/server/purchases";
import { downloadQuote, quoteLimit } from "@/server/storage";
import { decisionInput, emailAddress, identifier, inviteInput, policyInput, requestInput, workspaceInput } from "@/server/validation";
import { acceptInvite, createWorkspace, membership, myWorkspaces, readWorkspace, requireRole, revokeInvite, sendInvite, settings, updatePolicy } from "@/server/workspaces";

type Context = {params:Promise<{parts:string[]}>};
const headers = {"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"};
const result = (data: unknown, status = 200) => NextResponse.json(data,{status,headers});
const password = z.string().min(8).max(128);
const token = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const revision = z.coerce.number().int().positive().max(2147483647);

function errorResponse(error: unknown) {
  if (error instanceof AppError) return result({error:error.message},error.status);
  if (error instanceof ZodError) return result({error:error.issues[0]?.message || "Check the information and try again."},422);
  if (error instanceof SyntaxError) return result({error:"The submitted data could not be read."},422);
  console.error("Assent operation failed:",error instanceof Error ? error.name : "Unknown");
  return result({error:"Assent could not complete this action. Try again shortly."},503);
}

async function actorFor(req: NextRequest) {
  const actor = await sessionActor(req.cookies.get(sessionName)?.value);
  if (!actor) throw new AppError(401,"Sign in with a verified email address to continue.");
  return actor;
}

async function processMail(workspace: string | null, dedupeKey?: string, limit?: number) {
  if (workspace === null) await ensureAccountMailSchedule();
  await dispatchMail(workspace, dedupeKey, limit).catch(reportMailFailure);
}

function attachment(body: Uint8Array<ArrayBuffer> | string, type: string, filename: string) {
  return new NextResponse(body,{headers:{
    ...headers, "Content-Type":type,
    "Content-Disposition":"attachment; filename*=UTF-8''" + encodeURIComponent(filename).replaceAll("'","%27"),
  }});
}

export async function GET(req: NextRequest, context: Context) {
  try {
    const [section, space, page, item, action, part, extra] = (await context.params).parts;
    if (extra) throw missing();
    if (section === "session" && !space) {
      const actor = await sessionActor(req.cookies.get(sessionName)?.value);
      return result(actor ? { email:actor.email, workspaces:await myWorkspaces(actor) } : {email:null,workspaces:[]});
    }
    if (section !== "workspaces" || !space) throw missing();
    const actor = await actorFor(req);
    const id = identifier.parse(space);
    if (!page) {
      const member = await membership(id,actor);
      const [workspace, requests] = await Promise.all([readWorkspace(id),purchases(id,actor)]);
      await processMail(id, undefined, 1);
      return result({name:workspace.name,poAuthority:workspace.po_authority,member,requests});
    }
    if (page === "settings" && !item) return result(await settings(id,actor));
    if (page === "commitments" && item === "csv" && !action) {
      return attachment("\uFEFF" + approvalCsv(await commitments(id,actor)),"text/csv; charset=utf-8","assent-approved-commitments.csv");
    }
    if (page === "requests" && item) {
      const request = identifier.parse(item);
      if (!action) return result(await purchaseDetails(id,request,actor));
      if (action === "quote" && part) {
        const quote = await quoteFor(id,request,revision.parse(part),actor);
        return attachment(await downloadQuote(quote.key),quote.type,quote.name);
      }
      if (action === "po" && !part) {
        const order = await readOrder(id,request,actor);
        return attachment(await orderPdf(order),"application/pdf",numberLabel(order.number) + ".pdf");
      }
    }
    throw missing();
  } catch (error) { return errorResponse(error); }
}

function bodyWithin(req: NextRequest, maximum: number) {
  let length = 0;
  const stream = req.body?.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk, controller) {
      length += chunk.byteLength;
      if (length > maximum) throw new AppError(413,"The submitted data is too large.");
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream,{headers:{"Content-Type":req.headers.get("content-type") ?? ""}});
}

function jsonBody(req: NextRequest) {
  return bodyWithin(req,64*1024).json();
}

async function purchaseForm(req: NextRequest) {
  const form = await bodyWithin(req,quoteLimit+64*1024).formData();
  const quote = form.get("quote");
  return {
    input:requestInput.parse(Object.fromEntries(form)),
    file:quote instanceof File && quote.size > 0 ? quote : undefined,
    form,
  };
}

export async function POST(req: NextRequest, context: Context) {
  try {
    const origin = appOrigin();
    if (req.headers.get("origin") !== origin) throw new AppError(403,"Open Assent in its own tab and try again.");
    const [section, space, page, item, action, part, extra] = (await context.params).parts;
    if (extra || Number(req.headers.get("content-length") ?? 0) > quoteLimit + 64*1024) {
      throw new AppError(413,"The submitted data is too large.");
    }
    if (section === "auth" && !page) {
      if (space === "signout") {
        await endSession(req.cookies.get(sessionName)?.value);
        const response = result({signedOut:true});
        response.cookies.set(sessionName,"",{path:"/",maxAge:0,httpOnly:true,sameSite:"lax",secure:origin.startsWith("https:")});
        return response;
      }
      if (space === "signin" || space === "signup" || space === "resend") {
        const input = z.object({email:emailAddress,password:space === "signup" ? password : z.string().min(1).max(128),returnTo:z.string().optional()}).parse(await jsonBody(req));
        const auth = await authenticate(space,input.email,input.password,input.returnTo);
        if (!auth.verified) {
          if (auth.key) await processMail(null, auth.key, 1);
          return result({verified:false,queued:auth.queued});
        }
        const response = result({verified:true});
        response.cookies.set(sessionName,auth.cookie,{path:"/",maxAge:sessionSeconds,httpOnly:true,sameSite:"lax",secure:origin.startsWith("https:")});
        return response;
      }
      if (space === "forgot") {
        const input = z.object({email:emailAddress,returnTo:z.string().optional()}).parse(await jsonBody(req));
        const key = await resetEmail(input.email,input.returnTo);
        if (key) await processMail(null, undefined, 1);
        return result({requested:true});
      }
      if (space === "action") {
        const input = z.discriminatedUnion("mode",[
          z.object({mode:z.literal("verifyEmail"),code:z.string().min(8).max(2048)}),
          z.object({mode:z.literal("resetPassword"),code:z.string().min(8).max(2048),password}),
        ]).parse(await jsonBody(req));
        await applyEmailAction(input.mode,input.code,"password" in input ? input.password : undefined);
        return result({complete:true});
      }
    }
    const actor = await actorFor(req);
    if (section === "invite" && space && !page) {
      const {displayName} = workspaceInput.pick({displayName:true}).parse(await jsonBody(req));
      return result(await acceptInvite(actor,token.parse(space),displayName));
    }
    if (section !== "workspaces") throw missing();
    if (!space) {
      const input = workspaceInput.extend({intent:identifier}).parse(await jsonBody(req));
      return result(await createWorkspace(actor,input,input.intent),201);
    }
    const id = identifier.parse(space);
    if (page === "policy" && !item) return result(await updatePolicy(id,actor,policyInput.parse(await jsonBody(req))));
    if (page === "mail" && !item) {
      requireRole(await membership(id,actor),"admin");
      await processMail(id);
      return result({queued:true},202);
    }
    if (page === "invites") {
      if (item && action === "revoke" && !part) return result(await revokeInvite(id,actor,identifier.parse(item)));
      if (!item) {
        const saved = await sendInvite(id,actor,inviteInput.parse(await jsonBody(req)));
        await processMail(id, "invite:" + saved.id);
        return result(saved,201);
      }
    }
    if (page === "requests") {
      if (!item) {
        const {input,file,form} = await purchaseForm(req);
        const saved = await submitPurchase(id,actor,identifier.parse(form.get("intent")),input,file);
        await processMail(id, "review:" + saved.id + ":1");
        return result(saved,201);
      }
      const request = identifier.parse(item);
      if (action === "revise" && !part) {
        const {input,file,form} = await purchaseForm(req);
        const saved = await revisePurchase(id,request,actor,revision.parse(form.get("revision")),input,file,form.get("removeQuote")==="yes");
        await processMail(id, "review:" + saved.id + ":" + saved.revision);
        return result(saved);
      }
      if (action === "decision" && !part) return result(await decidePurchase(id,request,actor,decisionInput.parse(await jsonBody(req))));
      if (action === "po" && !part) {
        const input = z.object({revision}).parse(await jsonBody(req));
        return result(await issueOrder(id,request,actor,input.revision));
      }
    }
    throw missing();
  } catch (error) { return errorResponse(error); }
}
