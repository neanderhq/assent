"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AttioCard, AttioGrid, AttioInline, AttioStack } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import type { Purchase } from "@/server/purchases";
import { categories, currencies } from "@/server/validation";
import { api, Choice, dataFrom, Message, navigateFresh, TextField, useSubmit } from "./common";

export function PurchaseForm({workspace,purchase}: { workspace:string; purchase?:Purchase }) {
  const [currency,setCurrency] = useState(purchase?.currency ?? "USD");
  const [category,setCategory] = useState(purchase?.category ?? "");
  const [intent] = useState(()=>crypto.randomUUID());
  const [remove,setRemove] = useState(false);
  const submit = useSubmit();
  const base = "/workspaces/" + workspace;
  const source = base + "/requests" + (purchase ? "/" + purchase.id : "");
  const amount = purchase ? (Number(purchase.amount_minor)/(purchase.currency==="JPY" ? 1 : 100)).toFixed(purchase.currency==="JPY" ? 0 : 2) : "";
  function submitForm(event:FormEvent<HTMLFormElement>) {
    const data = dataFrom(event);
    data.set("currency",currency);
    data.set("category",category);
    data.set("intent",intent);
    if (purchase) data.set("revision",String(purchase.revision));
    if (remove) data.set("removeQuote","yes");
    void submit.run(async () => {
      const result = await api<{id:string}>(source + (purchase ? "/revise" : ""),data);
      navigateFresh(base+"/requests/"+result.id);
    });
  }
  return <AttioCard padding={5}>
    <form onSubmit={submitForm}>
      <AttioStack gap={5}>
        {purchase && <Message notice={"Saving creates revision " + (purchase.revision+1) + " and sends it for a new decision. Prior decisions stay in activity."}/>}
        <TextField id="title" name="title" label="Purchase title" placeholder="e.g. Team design licenses" defaultValue={purchase?.title} maxLength={110} required/>
        <TextField id="vendor" name="vendor" label="Vendor" placeholder="Vendor name" defaultValue={purchase?.vendor} maxLength={140} required/>
        <AttioGrid columns={2} min={190}>
          <TextField id="amount" name="amount" label="Amount" inputMode="decimal" placeholder="0.00" defaultValue={amount} maxLength={16} required/>
          <Choice id="currency" label="Currency" value={currency} onChange={setCurrency} options={currencies.map(x=>({value:x,label:x}))} required/>
          <TextField id="department" name="department" label="Department or cost center" defaultValue={purchase?.department} maxLength={80} placeholder="e.g. Design" required/>
          <Choice id="category" label="Category" value={category} onChange={setCategory} options={categories.map(x=>({value:x,label:x}))} required/>
        </AttioGrid>
        <Field><FieldLabel htmlFor="reason">Business reason</FieldLabel>
          <Textarea id="reason" name="reason" className="min-h-24" placeholder="What will this purchase help your team do?" defaultValue={purchase?.reason} maxLength={1600} required/>
        </Field>
        <Field><FieldLabel htmlFor="quote">Quote (optional)</FieldLabel>
          <Input id="quote" name="quote" aria-describedby="quote-help" type="file" accept="application/pdf,image/png,image/jpeg"/>
          <FieldDescription id="quote-help">PDF, PNG or JPEG up to 5 MB. Only people who can view this request can download it.</FieldDescription>
          {purchase?.quote_name && <label className="flex min-h-11 items-center gap-2"><Checkbox checked={remove} onCheckedChange={(value)=>setRemove(value===true)}/> Remove {purchase.quote_name} from the new revision</label>}
        </Field>
        <Message error={submit.error}/>
        <AttioInline>
          <Button type="submit" disabled={submit.busy}>{submit.busy ? "Submitting…" : purchase ? "Submit new revision" : "Submit for approval"}</Button>
          <Button variant="outline" asChild><Link href={purchase ? source : base}>Cancel</Link></Button>
        </AttioInline>
      </AttioStack>
    </form>
  </AttioCard>;
}
