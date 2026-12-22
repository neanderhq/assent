"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { ArrowRight, Plus } from "lucide-react";
import { api, AuthSurface, dataFrom, Message, navigateFresh, TextField, useSubmit } from "./common";

export type Session = {email:string|null;workspaces:{id:string;name:string;role:string}[]};
type Mode = "signin"|"signup"|"forgot"|"verify";

export function AccountEntry({returnTo,invite=false,recoverEnrollment=false}:{returnTo:string;invite?:boolean;recoverEnrollment?:boolean}) {
  const [mode,setMode] = useState<Mode>(recoverEnrollment ? "signup" : "signin");
  const [email,setEmail] = useState("");
  const [password,setPassword] = useState("");
  const [verification,setVerification] = useState("");
  const [reset,setReset] = useState(false);
  const submit = useSubmit();
  const titles = {
    signin:invite ? "Sign in to join your workspace" : "Welcome back",
    signup:recoverEnrollment ? "Request a new verification link" : "Create your account",
    forgot:"Reset your password",verify:"Check your email",
  };
  const subtitles = {
    signin:"Sign in to manage purchase requests and approvals.",
    signup:invite ? "Use the email address that received your invitation." : "Use your work email to create or join a workspace.",
    forgot:"Enter your work email and we’ll send reset instructions if the account exists.",
    verify:verification || "Verify your address before you can create or join a workspace.",
  };
  function change(next:Mode) {
    setMode(next);
    setReset(false);
    setPassword("");
  }
  function send(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit.run(async () => {
      if (mode === "forgot") {
        await api("/auth/forgot",{email,returnTo});
        setReset(true);
        return;
      }
      const answer = await api<{verified:boolean;queued?:boolean}>("/auth/" + (mode === "verify" ? "resend" : mode),{
        email,returnTo,...(mode === "signin" ? {password} : {}),
      });
      if (answer.verified) {
        navigateFresh(returnTo);
        return;
      }
      setPassword("");
      setVerification(answer.queued ? "Verification email queued. Open the link in your inbox to set your password."
        : "Verify your address, or request a fresh email below.");
      setMode("verify");
    });
  }
  return <AuthSurface title={titles[mode]} description={subtitles[mode]}>
    <form className="assent-auth-form" onSubmit={send}>
      {mode !== "verify" && !reset && <TextField id="email" label="Work email" type="email" autoComplete="email" value={email} onChange={(event)=>setEmail(event.target.value)} required/>}
      {mode === "signin" && <TextField id="password" label="Password" type="password" value={password}
        autoComplete="current-password" minLength={1} onChange={(event)=>setPassword(event.target.value)} required/>}
      <Message error={submit.error} notice={reset ? "If this account exists, a reset email has been requested." : undefined}/>
      {!reset && <Button type="submit" size="lg" className="assent-auth-submit" disabled={submit.busy}>
        {submit.busy ? "Please wait…" : {
          signin:"Sign in",signup:recoverEnrollment ? "Send verification email" : "Create account",
          forgot:"Request reset",verify:"Resend verification",
        }[mode]}
      </Button>}
    </form>
    <div className="assent-auth-links">
      {mode === "signin" && <><Button variant="secondary" size="lg" onClick={()=>change("signup")}>Create account</Button><Button variant="ghost" size="lg" onClick={()=>change("forgot")}>Forgot password?</Button></>}
      {mode !== "signin" && <Button variant="secondary" size="lg" onClick={()=>change("signin")}>Back to sign in</Button>}
    </div>
  </AuthSurface>;
}

export function AccountAction({search}:{search:URLSearchParams}) {
  const mode = search.get("mode");
  const code = search.get("code");
  const returnTo = safeDestination(search.get("returnTo"));
  const submit = useSubmit();
  const [done,setDone] = useState(false);
  const [recover,setRecover] = useState(false);
  const verify = mode === "verifyEmail";
  const valid = code && (verify || mode === "resetPassword");
  if (recover) return <AccountEntry returnTo={returnTo} invite={returnTo.startsWith("/invite/")} recoverEnrollment/>;
  return <AuthSurface title={done ? (verify ? "Email verified" : "Password changed") : verify ? "Verify your email" : "Choose a new password"}
    description={done ? "Sign in to continue to Neander Purchase Approvals." : undefined}>
    {!valid && <Message error="This account link is invalid. Request a new link."/>}
    {valid && !done && <form className="space-y-4" onSubmit={(event)=>{
      const form = dataFrom(event);
      void submit.run(async () => {
        await api("/auth/action",{mode,code,password:form.get("password")});
        setDone(true);
      });
    }}>
      <TextField id="reset-password" name="password" label="New password" type="password" minLength={8} maxLength={128} autoComplete="new-password" required/>
      <Message error={submit.error}/>
      <Button type="submit" disabled={submit.busy}>{submit.busy ? "Please wait…" : verify ? "Verify email" : "Reset password"}</Button>
    </form>}
    {verify && !done && <Button type="button" variant="link" onClick={()=>setRecover(true)}>
      Request a new verification link
    </Button>}
    {(done || !valid) && <Button asChild><Link href={returnTo}>Continue to sign in <ArrowRight aria-hidden="true"/></Link></Button>}
  </AuthSurface>;
}

export function safeDestination(path:string|null) {
  if (path && (/^\/invite\/[a-zA-Z0-9_-]{43}$/.test(path) || /^\/workspaces\/[0-9a-f-]{36}(?:\/requests\/[0-9a-f-]{36})?$/.test(path))) return path;
  return "/";
}

export function Workspaces({session}:{session:Session}) {
  const [creating,setCreating] = useState(!session.workspaces.length);
  const [intent] = useState(()=>crypto.randomUUID());
  const submit = useSubmit();
  return <AuthSurface compact={!creating} title={creating ? "Create a workspace" : "Your workspaces"}
    description={creating ? "Set up a place for your team to request and review purchases." : session.email ?? undefined}>
    {creating ? <form className="space-y-4" onSubmit={(event)=>{
      const form = dataFrom(event);
      void submit.run(async () => {
        const data = await api<{id:string}>("/workspaces",{name:form.get("name"),displayName:form.get("displayName"),intent});
        navigateFresh("/workspaces/"+data.id+"/settings");
      });
    }}>
      <TextField id="workspace-name" name="name" label="Workspace name" required maxLength={100} autoComplete="organization"/>
      <TextField id="display-name" name="displayName" label="Your name" required maxLength={80} autoComplete="name"/>
      <Message error={submit.error}/>
      <Button type="submit" disabled={submit.busy}>{submit.busy ? "Creating…" : "Create workspace"}</Button>
      {!!session.workspaces.length && <Button variant="link" onClick={()=>setCreating(false)}>Back to workspaces</Button>}
    </form> : <div className="space-y-2">
      {session.workspaces.map((space) => <Link key={space.id} className="relative flex min-h-11 items-center justify-center rounded-lg border px-10 py-2 font-medium shadow-xs hover:bg-muted" href={"/workspaces/"+space.id}>
        <span className="break-all">{space.name} <span className="ml-2 text-muted-foreground capitalize">{space.role}</span></span><ArrowRight className="absolute right-4" size={16} aria-hidden="true"/>
      </Link>)}
      <Button className="w-full" type="button" variant="outline" onClick={()=>setCreating(true)}><Plus aria-hidden="true"/>New workspace</Button>
    </div>}
    <Button className="mx-auto mt-2 flex" variant="ghost" disabled={submit.busy} onClick={()=>void submit.run(async()=>{
      await api("/auth/signout",{}); navigateFresh("/");
    })}>Sign out</Button>
  </AuthSurface>;
}

export function JoinWorkspace({token,email}:{token:string;email:string}) {
  const submit = useSubmit();
  return <AuthSurface title="Accept workspace invitation" description={"You’re signed in as " + email + ". Use the invited email address to join."}>
    <form className="space-y-4" onSubmit={(event)=>{
      const form = dataFrom(event);
      void submit.run(async () => {
        const data = await api<{id:string}>("/invite/"+token,{displayName:form.get("displayName")});
        navigateFresh("/workspaces/"+data.id);
      });
    }}>
      <TextField id="join-name" name="displayName" label="Your name" required maxLength={80} autoComplete="name"/>
      <Message error={submit.error}/>
      <Button type="submit" disabled={submit.busy}>{submit.busy ? "Joining…" : "Join workspace"}</Button>
      <Button variant="link" onClick={()=>void submit.run(async()=>{
        await api("/auth/signout",{});
        window.location.reload();
      })}>Use a different account</Button>
    </form>
  </AuthSurface>;
}
