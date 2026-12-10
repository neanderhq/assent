import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as send } from "node:http";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

export const authProject="demo-assent";

export async function authFixture(port,tenant) {
  const generatedActions=new Set();
  let deniedMetadata=false;
  let accountLinkRequests=0;
  let heldUserLookup;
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
    if (heldUserLookup && url.pathname.endsWith("/accounts:lookup")) {
      const lookup=heldUserLookup;
      heldUserLookup=undefined;
      lookup.received();
      await lookup.released;
    }
    if (url.pathname!==endpoint) return forward();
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
    async seedPendingPasswordSession(email,password) {
      const previous = process.env.FIREBASE_AUTH_EMULATOR_HOST;
      process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:" + port;
      const app = initializeApp({projectId:authProject},"assent-pending-session-fixture");
      try {
        const native = getAuth(app).tenantManager().authForTenant(tenant);
        const user = await native.getUserByEmail(email);
        assert.equal(user.emailVerified,false);
        await native.updateUser(user.uid,{password});
        const session = await fetch(
          `http://127.0.0.1:${port}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${authProject}`,{
            method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({email,password,tenantId:tenant,returnSecureToken:true}),
          },
        );
        assert.equal(session.status,200);
        const {refreshToken,idToken} = await session.json();
        assert.ok(refreshToken && idToken);
        const claims = await native.verifyIdToken(idToken,true);
        assert.equal(claims.email_verified,false);
        const refresh = () => fetch(`http://127.0.0.1:${port}/securetoken.googleapis.com/v1/token?key=${authProject}`,{
          method:"POST",body:new URLSearchParams({grant_type:"refresh_token",refresh_token:refreshToken}),
        });
        return {
          authenticatedAt:claims.auth_time * 1000,
          async verifyOriginalSession() {
            return native.verifyIdToken(idToken,true);
          },
          refresh,
          async assertRefreshedSessionRevoked() {
            const response = await refresh();
            if (!response.ok) {
              assert.ok([400,401].includes(response.status));
              return;
            }
            // The local emulator may mint another ID token from an old refresh token.
            // Check revocation on the token returned by that actual exchange, too.
            const {id_token:refreshed} = await response.json();
            assert.ok(refreshed);
            await assert.rejects(native.verifyIdToken(refreshed,true),{code:"auth/id-token-revoked"});
          },
          async close() {
            await deleteApp(app);
            if (previous === undefined) delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
            else process.env.FIREBASE_AUTH_EMULATOR_HOST = previous;
          },
        };
      } catch (error) {
        await deleteApp(app);
        if (previous === undefined) delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
        else process.env.FIREBASE_AUTH_EMULATOR_HOST = previous;
        throw error;
      }
    },
    holdNextUserLookup() {
      const received=Promise.withResolvers();
      const released=Promise.withResolvers();
      heldUserLookup={received:received.resolve,released:released.promise};
      return {received:received.promise,release:released.resolve};
    },
    get accountLinkRequests() { return accountLinkRequests; },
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
