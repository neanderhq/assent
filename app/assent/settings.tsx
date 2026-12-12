"use client";

import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { AttioCard, AttioGrid, AttioInline, AttioSection, AttioStack } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import type { Member, Workspace } from "@/server/workspaces";
import { amountText, categories, currencies, roles } from "@/server/validation";
import { api, Choice, dataFrom, formatDate, Message, RetryState, TextField, useLoad, useSubmit } from "./common";

type Settings = {
  workspace:Workspace; members:Member[];
  invites:{id:string;email:string;role:string;expires_at:string;accepted_at:string|null;revoked_at:string|null}[];
  mail:{id:string;kind:string;recipient:string;status:string;attempts:number;last_error:string|null}[];
};

const capitalized = (value:string) => value.charAt(0).toUpperCase()+value.slice(1);
const noReviewer = "no-reviewer";

function Policy({settings,path,numbering}:{settings:Settings;path:string;numbering:boolean}) {
  const {workspace,members} = settings;
  const submit = useSubmit();
  const [poAuthority,setPoAuthority] = useState<string>(workspace.po_authority);
  const [financeReviewer,setFinanceReviewer] = useState(workspace.finance_reviewer ?? noReviewer);
  const [financeCategories,setFinanceCategories] = useState(workspace.finance_categories);
  const [thresholds,setThresholds] = useState(()=>Object.entries(workspace.finance_thresholds).map(([currency,amount])=>({id:crypto.randomUUID(),currency,amount:amountText(amount,currency)})));
  const [departments,setDepartments] = useState(()=>Object.entries(workspace.department_reviewers).map(([department,reviewer])=>({id:crypto.randomUUID(),department,reviewer})));
  const finance = members.filter(m=>m.role==="finance" && m.active).map(m=>({value:m.id,label:m.name}));
  const managers = members.filter(m=>m.role==="manager" && m.active).map(m=>({value:m.id,label:m.name}));
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit.run(async()=>{
      await api(path+"/policy",{
        poAuthority,financeReviewer:financeReviewer===noReviewer ? null : financeReviewer,financeCategories,
        financeThresholds:thresholds.map(({currency,amount})=>({currency,amount})),
        departmentReviewers:departments.map(({department,reviewer})=>({department,reviewer})),
      });
    },numbering ? "Numbering saved." : "Approval policy saved.");
  }
  return <form onSubmit={save}>
    <AttioStack gap={5}>
      {!numbering ? <AttioSection title="Approval policy" description="Finance categories and currency thresholds take priority. Other requests go to the department manager or the default finance reviewer.">
        <AttioCard padding={5}><AttioStack gap={4}>
          <Choice id="finance-reviewer" label="Default finance reviewer" value={financeReviewer} onChange={setFinanceReviewer}
            options={[{value:noReviewer,label:"No default reviewer"},...finance]}/>
          <fieldset><legend className="mb-1 font-medium">Always send these categories to finance</legend>
            <AttioGrid columns={3} min={145}>{categories.map((item)=><label className="flex min-h-11 items-center gap-2" key={item}>
              <Checkbox checked={financeCategories.includes(item)} onCheckedChange={(checked)=>setFinanceCategories((prev)=>checked===true ? [...prev,item] : prev.filter(x=>x!==item))}/>{item}
            </label>)}</AttioGrid>
          </fieldset>
          <section><h3 className="mb-2 font-medium">Finance thresholds</h3>
            <AttioStack gap={3}>{thresholds.map((item,index)=><AttioGrid key={item.id} columns={3} min={130}>
              <Choice id={"threshold-currency-"+index} label={"Threshold currency "+(index+1)} value={item.currency}
                onChange={(currency)=>setThresholds((prev)=>prev.map(x=>x.id===item.id ? {...x,currency} : x))}
                options={currencies.map(x=>({value:x,label:x}))}/>
              <TextField id={"threshold-amount-"+index} label={"Threshold amount "+(index+1)} inputMode="decimal" value={item.amount} required
                onChange={(event)=>setThresholds((prev)=>prev.map(x=>x.id===item.id ? {...x,amount:event.target.value} : x))}/>
              <div className="self-end"><Button type="button" variant="outline" aria-label={"Remove threshold "+(index+1)} onClick={()=>setThresholds(prev=>prev.filter(x=>x.id!==item.id))}>Remove</Button></div>
            </AttioGrid>)}
            <div><Button variant="outline" type="button" disabled={thresholds.length>=currencies.length} onClick={()=>setThresholds(prev=>[...prev,{id:crypto.randomUUID(),currency:"USD",amount:""}])}>Add currency threshold</Button></div>
            </AttioStack>
          </section>
          <section><h3 className="mb-2 font-medium">Department managers</h3>
            <AttioStack gap={3}>{departments.map((item,index)=><AttioGrid key={item.id} columns={3} min={130}>
              <TextField id={"department-name-"+index} label={"Department "+(index+1)} value={item.department} required maxLength={80}
                onChange={(event)=>setDepartments((prev)=>prev.map(x=>x.id===item.id ? {...x,department:event.target.value} : x))}/>
              <Choice id={"department-manager-"+index} label={"Manager "+(index+1)} value={item.reviewer} required
                onChange={(reviewer)=>setDepartments((prev)=>prev.map(x=>x.id===item.id ? {...x,reviewer} : x))} options={managers}/>
              <div className="self-end"><Button type="button" variant="outline" aria-label={"Remove department "+(index+1)} onClick={()=>setDepartments(prev=>prev.filter(x=>x.id!==item.id))}>Remove</Button></div>
            </AttioGrid>)}
            <div><Button variant="outline" type="button" disabled={departments.length>=50 || !managers.length}
              onClick={()=>setDepartments(prev=>[...prev,{id:crypto.randomUUID(),department:"",reviewer:managers[0]?.value ?? ""}])}>Add department manager</Button></div>
            {!managers.length && <p className="text-muted-foreground">Invite a manager and wait for them to join before adding a department rule.</p>}
            </AttioStack>
          </section>
        </AttioStack></AttioCard>
      </AttioSection> :
      <AttioSection title="Purchase order numbering" description="Choose where new purchase order numbers are assigned. Existing Assent purchase orders stay available for download.">
        <AttioCard><Choice id="numbering-authority" label="Numbering authority" value={poAuthority} onChange={setPoAuthority}
          options={[{value:"assent",label:"Assent · create and download PDF"},{value:"external",label:"External accounting · CSV export"}]}/></AttioCard>
      </AttioSection>}
      <Message error={submit.error} notice={submit.notice}/>
      <AttioInline><Button type="submit" disabled={submit.busy}>{submit.busy ? "Saving…" : numbering ? "Save numbering" : "Save approval policy"}</Button></AttioInline>
    </AttioStack>
  </form>;
}

function Team({settings,path,reload}:{settings:Settings;path:string;reload:()=>void}) {
  const submit = useSubmit();
  const [role,setRole] = useState<string>("employee");
  return <AttioSection title="People and invitations" description="Add the coworkers who will submit requests, review purchases or manage commitments.">
    <AttioCard padding={5}><AttioStack gap={4}>
      <form onSubmit={(event)=>{
        const form = dataFrom(event);
        const element = event.currentTarget;
        void submit.run(async()=>{
          await api(path+"/invites",{email:form.get("email"),role});
          element.reset();
          reload();
        },"Invitation queued.");
      }}>
        <AttioStack gap={3}>
          <AttioGrid columns={2} min={180}>
            <TextField id="invite-email" name="email" label="Invitee work email" type="email" required/>
            <Choice id="invite-role" label="Role" value={role} onChange={setRole} options={roles.map(x=>({value:x,label:capitalized(x)}))}/>
          </AttioGrid>
          <AttioInline><Button type="submit" disabled={submit.busy}>{submit.busy ? "Please wait…" : "Send invitation"}</Button></AttioInline>
        </AttioStack>
      </form>
      <Message error={submit.error} notice={submit.notice}/>
      <ul className="assent-rows">{settings.members.map((person)=><li key={person.id}>
        <div><strong className="assent-text">{person.name}</strong><p className="text-muted-foreground assent-text">{person.email}</p></div>
        <Badge variant="secondary">{capitalized(person.role)}</Badge>
      </li>)}</ul>
      {settings.invites.some((item)=>!item.accepted_at) && <><h3 className="font-semibold">Invitations</h3><ul className="assent-rows">
        {settings.invites.filter((item)=>!item.accepted_at).map((item)=><li key={item.id}>
          <div><strong className="assent-text">{item.email}</strong><p className="text-muted-foreground">{capitalized(item.role)} · {item.revoked_at ? "Revoked" : "Expires "+formatDate(item.expires_at)}</p></div>
          {!item.revoked_at && <Button variant="outline" disabled={submit.busy} aria-label={"Revoke invitation to "+item.email} onClick={()=>void submit.run(async()=>{
            await api(path+"/invites/"+item.id+"/revoke",{}); reload();
          },"Invitation revoked.")}>Revoke</Button>}
        </li>)}
      </ul></>}
    </AttioStack></AttioCard>
  </AttioSection>;
}

const mailStatus:Record<string,string> = {
  queued:"Queued", sending:"Sending", accepted:"Accepted by email provider", retry:"Waiting to retry",
  failed:"Provider rejected", unknown:"Delivery uncertain", obsolete:"Expired or no longer needed",
};

function Notifications({settings,path,reload}:{settings:Settings;path:string;reload:()=>void}) {
  const submit = useSubmit();
  const [show,setShow] = useState(false);
  return <AttioSection title="Email activity" description="Provider acceptance records handoff to the email service. Inbox delivery is a separate event.">
    <AttioCard><AttioStack gap={3}>
      <AttioInline>
        <Button variant="outline" aria-expanded={show} onClick={()=>setShow(!show)}>{show ? "Hide email activity" : "Show email activity"}</Button>
        {show && <><Button variant="outline" onClick={reload}>Refresh activity</Button>
          <Button variant="outline" disabled={submit.busy} onClick={()=>void submit.run(async()=>{
            await api(path+"/mail",{});reload();
          },"Eligible messages queued for processing.")}>Process due messages</Button></>}
      </AttioInline>
      <Message error={submit.error} notice={submit.notice}/>
      {show && (settings.mail.length ? <ul className="assent-rows">{settings.mail.map((item)=><li key={item.id}>
        <div><strong className="assent-text">{item.recipient}</strong><p className="text-muted-foreground">{item.kind==="invite"?"Workspace invitation":"Review assignment"} · {item.attempts} attempts</p>
          {item.last_error && <p className="text-muted-foreground assent-text">{item.last_error}</p>}</div>
        <Badge variant="outline">{mailStatus[item.status] ?? item.status}</Badge>
      </li>)}</ul> : <p className="text-muted-foreground">No workspace notifications yet.</p>)}
    </AttioStack></AttioCard>
  </AttioSection>;
}

const sections = [
  ["people","People and invitations"],
  ["approval","Approval policy"],
  ["numbering","Purchase order numbering"],
  ["email","Email activity"],
] as const;

export function SettingsPage({path}:{path:string}){
  const requested = useSearchParams().get("section");
  const section = sections.find(([id])=>id===requested)?.[0] ?? "people";
  return <div className="assent-settings">
    <h1 className="sr-only">Workspace settings</h1>
    <nav aria-label="Settings navigation">
      {sections.map(([id,label])=><Link key={id} aria-current={section===id ? "page" : undefined}
        href={path+"/settings"+(id==="people" ? "" : "?section="+id)}>{label}</Link>)}
    </nav>
    <div className="min-w-0">
      <SettingsSection key={section} section={section} path={path}/>
    </div>
  </div>;
}

function SettingsSection({path,section}:{path:string;section:typeof sections[number][0]}){
  const query = useLoad<Settings>(path+"/settings");
  if (!query.value) return <RetryState error={query.error} retry={query.reload}/>;
  const props = {path,settings:query.value,reload:query.reload};
  return <AttioStack gap={6}>
    {section==="people" ? <Team {...props}/> :
      section==="email" ? <Notifications {...props}/> :
      <Policy path={path} settings={query.value} numbering={section==="numbering"}/>}
    <AttioInline><Button variant="outline" asChild><Link href={path}>Back to requests</Link></Button></AttioInline>
  </AttioStack>;
}
