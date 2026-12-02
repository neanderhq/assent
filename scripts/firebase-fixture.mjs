import assert from "node:assert/strict";

export const authProject="demo-assent";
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
