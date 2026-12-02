"use client";

import Link from "next/link";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AttioFramework, type AttioFrameworkModel, type FrameworkObject, type FrameworkRecord } from "@/src/neander-design-pack/attio/2.0.0/AttioFramework";
import { AttioCard, AttioGrid, AttioInline, AttioSection, AttioStack } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import type { Purchase } from "@/server/purchases";
import type { Member } from "@/server/workspaces";
import { AccountAction, AccountEntry, JoinWorkspace, safeDestination, Workspaces, type Session } from "./accounts";
import { api, AuthSurface, formatAmount, navigateFresh, RetryState, useLoad } from "./common";
import { LoadPurchase, poLabel, PurchaseDetail, statusLabel } from "./purchase-detail";
import { PurchaseForm } from "./purchase-form";
import { SettingsPage } from "./settings";
import { WorkspaceFocus } from "./workspace-focus";

type Workroom = {name:string;poAuthority:"assent"|"external";member:Member;requests:Purchase[]};
type Stage = "new"|"detail"|"edit"|"settings"|"collection";

function asRecord(request: Purchase): FrameworkRecord {
  const fields = {
    vendor:request.vendor,
    status:statusLabel[request.status],
    amount:formatAmount(request.amount_minor,request.currency),
    department:request.department,
    reviewer:request.reviewer_name,
  };
  return {
    id:request.id,name:request.title,fields,
    recordPage:{
      properties:[
        {label:"Vendor",icon:"company",value:fields.vendor},
        {label:"Amount",icon:"chart",value:fields.amount},
        {label:"Status",icon:"activity",value:fields.status},
        {label:"Assigned reviewer",icon:"people",value:fields.reviewer},
        {label:"Department or cost center",icon:"folder",value:request.department},
        {label:"Current revision",icon:"note",value:request.revision},
        {label:"Purchase order",icon:"note",value:request.po_number ? poLabel(request.po_number) : null},
      ],
      primaryAction:{id:"open-request",label:"Open request",icon:"arrow"},
    },
  };
}

function collection(id:string,label:string,records:Purchase[],empty:string,icon:FrameworkObject["icon"]):FrameworkObject {
  return {
    id,label,singular:"Purchase",icon,color:id==="reviews" ? "purple" : id==="commitments" ? "cyan" : "blue",
    columns:[
      {key:"name",label:"Purchase",icon:"note",width:206,sortable:true},
      {key:"status",label:"Status",icon:"activity",width:145,sortable:true},
      {key:"vendor",label:"Vendor",icon:"company",width:150,sortable:true},
      {key:"amount",label:"Amount",icon:"chart",width:155,align:"right"},
      {key:"department",label:"Department",icon:"folder",width:145,sortable:true},
      {key:"reviewer",label:"Reviewer",icon:"people",width:155},
    ],
    records:records.map(asRecord),
    emptyState:records.length
      ? {title:"No matching requests",description:"Clear the filter or choose another view."}
      : {title:empty,description:id==="requests" ? "Open New request to submit a purchase for approval." : "Matching requests will appear here."},
  };
}

function FinanceSummary({requests,path,authority}:{requests:Purchase[];path:string;authority:Workroom["poAuthority"]}) {
  const amounts = new Map<string,bigint>();
  for (const request of requests) amounts.set(request.currency,(amounts.get(request.currency) ?? 0n)+BigInt(request.amount_minor));
  return <AttioStack gap={5}>
    <AttioSection title="Approved commitments by currency" description="Includes only requests with approval on their current revision.">
      {amounts.size ? <AttioGrid columns={3} min={140}>
        {[...amounts.entries()].sort().map(([currency,amount])=><AttioCard key={currency}>
          <p className="text-muted-foreground">{currency}</p>
          <p className="font-semibold text-xl tabular-nums">{formatAmount(amount,currency)}</p>
        </AttioCard>)}
      </AttioGrid> : <AttioCard><p>No approved commitments yet.</p></AttioCard>}
    </AttioSection>
    <AttioSection title="Accounting handoff" description={authority==="assent"
      ? "Export approved requests as CSV. Open an approved request to issue or download its Assent PO."
      : "Export approved requests as CSV and assign new PO numbers in your accounting system."}>
      <AttioInline><Button asChild><a href={"/api/app"+path+"/commitments/csv"}><Download aria-hidden="true"/>Export approved CSV</a></Button></AttioInline>
    </AttioSection>
  </AttioStack>;
}

function WorkspaceApp({id,stage,request,session}:{id:string;stage:Stage;request?:string;session:Session}) {
  const path = "/workspaces/"+id;
  const requestPath = path+"/requests/"+request;
  const query = useLoad<Workroom>(path);
  if (!query.value) return <AuthSurface title="Workspace"><RetryState error={query.error} retry={query.reload}/><Button variant="link" asChild><Link href="/">Your workspaces</Link></Button></AuthSurface>;
  const {name,member,requests,poAuthority} = query.value;
  const own = requests.filter(r=>r.requester_id===member.id);
  const review = requests.filter(r=>r.reviewer_id===member.id && r.status==="pending");
  const approved = requests.filter(r=>r.status==="approved");
  const visible = member.role==="admin" ? requests : own;
  const objects = [collection("requests","Requests",visible,"No purchase requests","note")];
  if (member.role==="manager" || member.role==="finance") objects.push(collection("reviews","Needs my review",review,"No requests need your review","task"));
  if (member.role==="finance") objects.push(collection("commitments","Commitments",approved,"No approved commitments yet","chart"));
  const pages:NonNullable<AttioFrameworkModel["pages"]> = [{
    id:"new",label:"New request",icon:"plus",title:"New purchase request",
    description:"Enter the purchase details and submit them for approval.",
    width:"default",content:<PurchaseForm workspace={id}/>,
  }];
  if (member.role==="admin") pages.push({
    id:"workspace-settings",label:"Workspace settings",icon:"settings",title:"Workspace settings",
    description:"Manage your team, approval rules and purchase order numbering.",content:<SettingsPage path={path}/>,
  });
  if (member.role==="finance") pages.push({
    id:"finance",label:"Finance summary",icon:"chart",title:"Finance summary",
    content:<FinanceSummary requests={approved} path={path} authority={poAuthority}/>,
  });
  if (stage==="detail" || stage==="edit") {
    const current = requests.find(r=>r.id===request);
    const isEdit = stage==="edit";
    pages.push({
      id:"purchase",label:isEdit?"Revise request":"Purchase details",icon:"note",
      title:isEdit?"Revise purchase request":current?.title ?? "Purchase request",
      content:<LoadPurchase path={requestPath} loaded={(details)=>isEdit && (details.current.requester_id!==member.id || details.current.po_number)
        ? <RetryState error="This request cannot be revised by this account."/>
        : isEdit ? <PurchaseForm workspace={id} purchase={details.current}/>
          : <PurchaseDetail path={requestPath} details={details} member={member} poAuthority={poAuthority}/>}/>
    });
  }
  const landing = member.role==="manager" || (member.role==="finance" && review.length)
    ? "object:reviews" : member.role==="finance" ? "object:commitments" : "object:requests";
  const initialPage =
    stage==="new" ? "page:new" :
    stage==="settings" && member.role==="admin" ? "page:workspace-settings" :
    stage==="detail" || stage==="edit" ? "page:purchase" : landing;
  const model:AttioFrameworkModel = {
    workspace:name,initials:name[0],workspaceId:id,workspaceColor:"var(--primary)", objects,pages,
    workspaces:session.workspaces.map(w=>({id:w.id,name:w.name,initials:w.name[0]})),
  };
  return <WorkspaceFocus key={id+":"+stage+":"+request}><AttioFramework initialPage={initialPage} model={model} actions={{
    switchWorkspace:(next)=>navigateFresh("/workspaces/"+next),
    openInviteMembers:member.role==="admin" ? ()=>navigateFresh(path+"/settings") : undefined,
    recordAction:(_object,record,action)=>{
      if (action==="custom:open-request") navigateFresh(path+"/requests/"+record);
    },
    signOut:async()=>{
      await api("/auth/signout",{});
      navigateFresh("/");
      return true;
    },
  }}/></WorkspaceFocus>;
}

export function Assent({location,query}:{location:string[];query?:Record<string,string>}) {
  const [section,id,page,item,action] = location;
  const authAction = section==="auth" && id==="action";
  const session = useLoad<Session>(authAction ? null : "/session");
  if (authAction) return <AccountAction search={new URLSearchParams(query)}/>;
  if (!session.value) return <AuthSurface title="Welcome to Assent"><RetryState error={session.error} retry={session.reload}/></AuthSurface>;
  const returnTo = safeDestination("/"+location.join("/"));
  const account = session.value;
  if (!account.email) return <AccountEntry returnTo={returnTo} invite={section==="invite"}/>;
  if (section==="invite" && id) return <JoinWorkspace token={id} email={account.email}/>;
  if (section==="workspaces" && id) {
    const stage = page==="settings" ? "settings" : page==="new" ? "new" : page==="requests" && item ? action==="edit" ? "edit" : "detail" : "collection";
    return <WorkspaceApp id={id} stage={stage} request={item} session={account}/>;
  }
  return <Workspaces session={account}/>;
}

