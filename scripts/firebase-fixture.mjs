import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as send } from "node:http";

export const authProject="demo-assent";

export async function authFixture(port) {
  const generatedActions=new Set();
  const proxy=createServer(async (request,response)=>{
    function forward(body) {
      const upstream=send({hostname:"127.0.0.1",port,path:request.url,method:request.method,headers:request.headers},result=>{
        response.writeHead(result.statusCode,result.headers);
        result.pipe(response);
      });
      upstream.on("error",()=>response.writeHead(502).end());
      if(body) upstream.end(body);
      else request.pipe(upstream);
    }
    if (!request.url.endsWith(":sendOobCode")) return forward();
    try {
      const chunks=[];
      for await (const chunk of request) chunks.push(chunk);
      const body=Buffer.concat(chunks);
      const action=JSON.parse(body);
      // Real Identity Platform rejects unregistered continue URLs. The emulator allows them.
      if (action.continueUrl) {
        response.writeHead(400,{"Content-Type":"application/json"});
        response.end(JSON.stringify({error:{code:400,message:"UNAUTHORIZED_DOMAIN"}}));
        return;
      }
      if (action.returnOobLink) generatedActions.add(action.requestType);
      forward(body);
    } catch {
      response.writeHead(400).end();
    }
  });
  proxy.listen(0,"0.0.0.0");
  await once(proxy,"listening");
  return {port:proxy.address().port,generatedActions,close:()=>proxy.close()};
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
