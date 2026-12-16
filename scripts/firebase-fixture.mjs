import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as send } from "node:http";

export const authProject="demo-assent";

export async function authFixture(port,tenant) {
  const generatedActions=new Set();
  let deniedMetadata=false;
  let accountLinkRequests=0;
  let heldLinks;
  let heldProviderRequest;
  const endpoint="/cloud/auth/account-link";
  const json=(response,status,value)=>response.writeHead(status,{"Content-Type":"application/json"}).end(JSON.stringify(value));
  const expires=Math.floor(Date.now()/1000)+3600;
  const workloadToken=host=>{
    const payload=Buffer.from(JSON.stringify({aud:"http://"+host+endpoint,exp:expires})).toString("base64url");
    return "fixture."+payload+".signature";
  };
  const proxy=createServer(async (request,response)=>{
    function forward() {
      const upstream=send({hostname:"127.0.0.1",port,path:request.url,method:request.method,headers:request.headers},result=>{
        response.writeHead(result.statusCode,result.headers);
        result.pipe(response);
      });
      upstream.on("error",()=>response.writeHead(502).end());
      request.pipe(upstream);
    }
    const url=new URL(request.url,"http://"+request.headers.host);
    if (url.pathname==="/computeMetadata/v1/instance/service-accounts/default/identity") {
      const audience=url.searchParams.get("audience");
      if (deniedMetadata || request.headers["metadata-flavor"]!=="Google" || audience!==url.origin+endpoint) {
        return response.writeHead(403,{"Metadata-Flavor":"Google"}).end();
      }
      return response.writeHead(200,{"Metadata-Flavor":"Google"}).end(workloadToken(url.host));
    }
    if (url.pathname.endsWith(":sendOobCode")) {
      return json(response,403,{error:{message:"PERMISSION_DENIED"}});
    }
    if (url.pathname!==endpoint) {
      const hold=heldProviderRequest;
      if (hold && request.method==="POST" && url.pathname.endsWith("/accounts:"+hold.method)) {
        heldProviderRequest=undefined;
        hold.received.resolve();
        await hold.resume.promise;
      }
      return forward();
    }
    accountLinkRequests++;
    try {
      if (request.method!=="POST" || request.headers.authorization!=="Bearer "+workloadToken(url.host)) {
        return json(response,401,{status:"denied"});
      }
      const chunks=[];
      for await (const chunk of request) chunks.push(chunk);
      const {purpose,email,...other}=JSON.parse(Buffer.concat(chunks));
      const requestType={verify:"VERIFY_EMAIL",reset:"PASSWORD_RESET"}[purpose];
      if (!requestType || typeof email!=="string" || Object.keys(other).length) return json(response,422,{status:"invalid_request"});
      const hold=heldLinks;
      if (hold?.addresses.has(email)) {
        hold.addresses.delete(email);
        if (!hold.addresses.size) hold.received.resolve();
        await hold.resume.promise;
      }
      const upstream=await fetch(
        "http://127.0.0.1:"+port+"/identitytoolkit.googleapis.com/v1/projects/"+authProject+"/tenants/"+tenant+"/accounts:sendOobCode",{
          method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer owner"},
          body:JSON.stringify({requestType,email,returnOobLink:true}),
        },
      );
      const value=await upstream.json();
      if (!upstream.ok) {
        if (value?.error?.message==="EMAIL_NOT_FOUND") return json(response,200,{status:"no_action"});
        return json(response,503,{status:"unavailable"});
      }
      const code=new URL(value.oobLink).searchParams.get("oobCode");
      if (!code) return json(response,503,{status:"unavailable"});
      generatedActions.add(requestType);
      return json(response,200,{status:"issued",code});
    } catch {
      return json(response,503,{status:"unavailable"});
    }
  });
  proxy.listen(0,"0.0.0.0");
  await once(proxy,"listening");
  return {
    port:proxy.address().port,generatedActions,
    setMetadataDenied(value) { deniedMetadata=value; },
    holdAccountLinks(emails) {
      const received=Promise.withResolvers();
      const resume=Promise.withResolvers();
      heldLinks={addresses:new Set(emails),received,resume};
      return {received:received.promise,release() {
        heldLinks=undefined;
        resume.resolve();
      }};
    },
    get accountLinkRequests() { return accountLinkRequests; },
    holdNextProviderRequest(method) {
      const received=Promise.withResolvers();
      const resume=Promise.withResolvers();
      const hold={method,received,resume};
      heldProviderRequest=hold;
      return {received:received.promise,release() {
        if (heldProviderRequest===hold) heldProviderRequest=undefined;
        resume.resolve();
      }};
    },
    close:()=>proxy.close(),
  };
}

export async function newFixtureTenant(host) {
  for(let count=0; count<100; count++) {
    try {
      const url="http://"+host+"/identitytoolkit.googleapis.com/v2/projects/"+authProject+"/tenants";
      const response=await fetch(url,{method:"POST",headers:{
        "Authorization":"Bearer owner","Content-Type":"application/json",
      },body:JSON.stringify({displayName:"Assent test tenant",allowPasswordSignup:true,enableEmailLinkSignin:false})});
      if(response.ok){
        const tenant=await response.json();
        assert.ok(tenant.tenantId);
        return tenant.tenantId;
      }
    } catch { /* wait for the disposable emulator to start */ }
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  throw new Error("Disposable Firebase Auth emulator failed to become ready.");
}

export async function seedFixtureIdentities(tenantId) {
  const { initializeApp }=await import("firebase-admin/app");
  const { getAuth }=await import("firebase-admin/auth");
  const app=initializeApp({projectId:authProject},"assent-seed-fixtures");
  const tenant=getAuth(app).tenantManager().authForTenant(tenantId);
  const roles=[["admin","admin"],["employee","avery"],["manager","jordan"],["finance","morgan"]];
  for(const [role,mail] of roles){
    const email=mail+"@juniper.example";
    await tenant.createUser({uid:"assent-fixture-"+role,email,password:"Assent seeded fixture only!",emailVerified:true});
  }
}
