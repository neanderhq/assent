"use client";

import Image from "next/image";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// Rebuild the view after account, workspace, or current-revision changes.
export function navigateFresh(path: string) {
  window.location.assign(new URL(path, window.location.origin));
}

export async function api<T>(endpoint: string, body?: Record<string,unknown> | FormData): Promise<T> {
  const response = await fetch("/api/app" + endpoint, body === undefined ? {cache:"no-store"} : {
    method:"POST",
    headers:body instanceof FormData ? undefined : {"Content-Type":"application/json"},
    body:body instanceof FormData ? body : JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error ?? "Neander Purchase Approvals could not complete the request.");
  return json;
}

export function useLoad<T>(path: string | null) {
  const [response,setResponse] = useState<{ path:string; value?:T; error?:string }>();
  const [count,setCount] = useState(0);
  const reload = useCallback(() => setCount((value) => value+1),[]);
  useEffect(() => {
    if (!path) return;
    let valid = true;
    api<T>(path).then(
      (value) => { if (valid) setResponse({path,value}); },
      (error: Error) => { if (valid) setResponse({path,error:error.message}); },
    );
    return () => { valid = false; };
  },[path,count]);
  return {value:response?.path === path ? response.value : undefined,error:response?.path === path ? response.error : undefined,reload};
}

export function useSubmit() {
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  async function run(action: () => Promise<void>, success?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); if (success) setNotice(success); }
    catch (error) { setError(error instanceof Error ? error.message : "Something went wrong. Try again."); }
    finally { setBusy(false); }
  }
  return {busy,error,notice,run};
}

export function Message({error,notice}:{error?:string;notice?:string}) {
  if (error) return <Alert variant="destructive" role="alert" className="*:data-[slot=alert-description]:text-foreground"><AlertTitle>Action needed</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>;
  if (notice) return <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert>;
  return null;
}

type TextProps = React.ComponentProps<typeof Input> & {id:string;label:string;hint?:string};
export function TextField({id,label,hint,...props}:TextProps) {
  return <Field><FieldLabel htmlFor={id}>{label}</FieldLabel><Input id={id} aria-describedby={hint ? id+"-hint" : undefined} {...props}/>
    {hint && <FieldDescription id={id+"-hint"}>{hint}</FieldDescription>}</Field>;
}

export function Choice({id,label,value,onChange,options,placeholder,required = false}:{
  id:string;label:string;value:string;onChange:(value:string)=>void;options:{value:string;label:string}[];
  placeholder?:string; required?:boolean;
}) {
  return <Field><FieldLabel htmlFor={id}>{label}</FieldLabel><Select value={value} onValueChange={onChange} required={required}>
    <SelectTrigger id={id} className="w-full"><SelectValue placeholder={placeholder ?? "Choose an option"}/></SelectTrigger>
    <SelectContent>{options.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
  </Select></Field>;
}

export function Brand() {
  return <span className="assent-brand"><Image className="assent-mark" src="/product-mark.svg" alt="" aria-hidden="true" width={36} height={36}/><span>Neander Purchase Approvals</span></span>;
}

export function AuthSurface({title,description,compact,children}:{title:string;compact?:boolean;description?:string;children:ReactNode}) {
  return <main className="assent-auth">
    <div className="assent-auth-inner">
      <div className="assent-auth-brand"><Brand/></div>
      <div className="assent-auth-card" data-compact={compact || undefined}>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="assent-auth-description text-muted-foreground">{description}</p>}
        <div className="assent-auth-body">{children}</div>
      </div>
      <p className="assent-auth-footer">Purchase requests and approvals in one place.</p>
    </div>
  </main>;
}

export function dataFrom(form: FormEvent<HTMLFormElement>) {
  form.preventDefault();
  return new FormData(form.currentTarget);
}

export function formatDate(value: string | null) {
  return value ? new Intl.DateTimeFormat("en", {dateStyle:"medium",timeStyle:"short"}).format(new Date(value)) : "—";
}

export function formatAmount(value: string | number | bigint, currency: string) {
  const minor = BigInt(value);
  const scale = currency === "JPY" ? 1n : 100n;
  const whole = new Intl.NumberFormat("en").format(minor / scale);
  const fraction = scale === 1n ? "" : "." + String(minor % scale).padStart(2,"0");
  return currency + " " + whole + fraction;
}

export function RetryState({error,retry}:{error?:string;retry?:()=>void}) {
  return error
    ? <div className="space-y-3" role="alert"><Message error={error}/>{retry && <Button variant="outline" onClick={retry}>Try again</Button>}</div>
    : <p role="status" className="text-muted-foreground">Loading…</p>;
}
