"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ArrowLeft, Download, FileText, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { AttioCard, AttioGrid, AttioInline, AttioSection, AttioStack } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import type { Purchase } from "@/server/purchases";
import type { Member } from "@/server/workspaces";
import { api, dataFrom, formatAmount, formatDate, Message, RetryState, useLoad, useSubmit } from "./common";

export const statusLabel = {pending:"Awaiting approval",approved:"Approved",rejected:"Rejected"} as const;
export const poLabel = (value:number) => "PO-" + String(value).padStart(6,"0");

function assignedReviewer(purchase:Purchase) {
  const role = purchase.reviewer_role === "finance" ? "Finance reviewer"
    : purchase.reviewer_role === "manager" ? "Department manager" : null;
  return purchase.reviewer_name + (role ? " · " + role : "");
}

function Status({status}:{status:Purchase["status"]}) {
  const variant = status==="rejected" ? "destructive" : status==="approved" ? "secondary" : "outline";
  return <Badge variant={variant}>{statusLabel[status]}</Badge>;
}

function Decision({path,purchase}: {path:string;purchase:Purchase}) {
  const submit = useSubmit();
  const [open,setOpen] = useState<"approved"|"rejected"|null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  return <div>
    <AttioInline>
      <Button onClick={(event)=>{opener.current=event.currentTarget;setOpen("approved");}}>Approve request</Button>
      <Button variant="outline" onClick={(event)=>{opener.current=event.currentTarget;setOpen("rejected");}}>Reject request</Button>
    </AttioInline>
    <Dialog open={!!open} onOpenChange={(next)=>{if(!next && !submit.busy) setOpen(null);}}>
      <DialogContent onCloseAutoFocus={(event)=>{event.preventDefault();opener.current?.focus();}}>
        <DialogHeader>
          <DialogTitle>{open==="approved" ? "Approve this revision?" : "Reject this revision?"}</DialogTitle>
          <DialogDescription>Revision {purchase.revision} · {purchase.vendor} · {formatAmount(purchase.amount_minor,purchase.currency)}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event)=>{
          const form = dataFrom(event);
          void submit.run(async()=>{
            await api(path+"/decision",{revision:purchase.revision,outcome:open,reason:form.get("reason")});
            window.location.reload();
          });
        }}>
          <Field><FieldLabel htmlFor="decision-reason">{open==="approved" ? "Note (optional)" : "Reason for rejection"}</FieldLabel>
            <Textarea id="decision-reason" name="reason" maxLength={1600} required={open==="rejected"}/></Field>
          <Message error={submit.error}/>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={submit.busy} onClick={()=>setOpen(null)}>Cancel</Button>
            <Button type="submit" variant={open==="rejected" ? "destructive" : "default"} disabled={submit.busy}>{submit.busy ? "Saving…" : open==="approved" ? "Confirm approval" : "Confirm rejection"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </div>;
}

function IssueOrder({path,purchase}: {path:string;purchase:Purchase}) {
  const submit = useSubmit();
  const [open,setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={(next)=>{if(!submit.busy)setOpen(next);}}>
    <DialogTrigger asChild><Button>Issue purchase order</Button></DialogTrigger>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Issue a purchase order?</DialogTitle>
        <DialogDescription>Neander Purchase Approvals will assign one PO number for the approved revision. The request will be locked after issuance.</DialogDescription>
      </DialogHeader>
      <Message error={submit.error}/>
      <DialogFooter>
        <Button variant="outline" disabled={submit.busy} onClick={()=>setOpen(false)}>Cancel</Button>
        <Button disabled={submit.busy} onClick={()=>void submit.run(async()=>{
          await api(path+"/po",{revision:purchase.revision});
          window.location.reload();
        })}>{submit.busy ? "Issuing…" : "Issue PO"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export type Details = {current:Purchase;history:Purchase[]};

function RevisionActivity({history,apiPath}:{history:Purchase[];apiPath:string}) {
  return <AttioSection title="Revision activity">
    <ol className="assent-history">{history.map((item)=><li key={item.revision}>
      <AttioCard>
        <AttioStack gap={2}>
          <AttioInline justify="between"><h3 className="font-semibold">Revision {item.revision}</h3><Status status={item.status}/></AttioInline>
          <p className="assent-text">{item.vendor} · {formatAmount(item.amount_minor,item.currency)}</p>
          <p className="text-muted-foreground">Submitted {formatDate(item.submitted_at)} · Assigned to {assignedReviewer(item)}</p>
          {item.decided_at && <p className="assent-text">{statusLabel[item.status]} by {item.decision_by} · {formatDate(item.decided_at)}</p>}
          {item.decision_reason && <p className="whitespace-pre-wrap assent-text">{item.decision_reason}</p>}
          {item.quote_name && <a className="assent-text underline" href={apiPath+"/quote/"+item.revision}>Download revision {item.revision} quote</a>}
        </AttioStack>
      </AttioCard>
    </li>)}</ol>
  </AttioSection>;
}

export function PurchaseDetail({path,details,member,poAuthority}:{
  path:string;details:Details;member:Member;poAuthority:"assent"|"external";
}) {
  const {current:r,history}=details;
  const base = path.split("/requests/")[0];
  const apiPath = "/api/app"+path;
  const canDecide = r.status === "pending" && r.reviewer_id === member.id && ["manager","finance"].includes(member.role);
  const canRevise = r.requester_id === member.id && !r.po_number;
  const facts = [
    ["Vendor",r.vendor],["Amount",formatAmount(r.amount_minor,r.currency)],["Requested by",r.requester_name],
    ["Department or cost center",r.department],["Category",r.category],["Assigned reviewer",assignedReviewer(r)],
  ];
  return <AttioStack gap={5}>
    <AttioInline justify="between">
      <Button variant="ghost" asChild><Link href={base}><ArrowLeft aria-hidden="true"/>Back to requests</Link></Button>
      {canRevise && <Button variant="outline" asChild><Link href={path+"/edit"}><Pencil aria-hidden="true"/>Revise request</Link></Button>}
    </AttioInline>
    <AttioCard padding={5}>
      <AttioStack gap={4}>
        <AttioInline><Status status={r.status}/><span className="text-muted-foreground">Revision {r.revision}</span>
          {r.po_number && <Badge variant="secondary">{poLabel(r.po_number)}</Badge>}</AttioInline>
        <AttioGrid columns={3} min={145}>
          {facts.map(([label,value])=><dl key={label}>
            <dt className="text-muted-foreground">{label}</dt><dd className="font-medium assent-text">{value}</dd>
          </dl>)}
        </AttioGrid>
        <p className="text-muted-foreground">Routing rule · {r.route_reason}</p>
        <div><h2 className="text-sm font-semibold">Business reason</h2><p className="whitespace-pre-wrap assent-text">{r.reason}</p></div>
        {r.quote_name && <AttioInline><Button variant="outline" className="max-w-full h-auto min-h-9 whitespace-normal" asChild><a href={apiPath+"/quote/"+r.revision}><FileText aria-hidden="true"/><span className="assent-text">Download quote · {r.quote_name}</span></a></Button></AttioInline>}
        {canDecide && <Decision path={path} purchase={r}/>}
        {member.role === "finance" && r.status==="approved" && (r.po_number
          ? <AttioInline><Button asChild><a href={apiPath+"/po"}><Download aria-hidden="true"/>Download {poLabel(r.po_number)}</a></Button></AttioInline>
          : poAuthority === "assent" ? <IssueOrder path={path} purchase={r}/> : <Message notice="Your accounting system owns PO numbers. Export this approved request from Finance summary."/>)}
      </AttioStack>
    </AttioCard>
    <RevisionActivity history={history} apiPath={apiPath}/>
  </AttioStack>;
}

export function LoadPurchase({path,loaded}: {path:string;loaded:(d:Details)=>React.ReactNode}) {
  const query = useLoad<Details>(path);
  if (!query.value) return <RetryState error={query.error} retry={query.reload}/>;
  return loaded(query.value);
}
