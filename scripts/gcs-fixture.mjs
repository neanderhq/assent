import { createServer, request as send } from "node:http";
import { once } from "node:events";

export async function storageFixture(port) {
  let uploads=0;
  let acknowledgementFault;
  // The SDK's standard emulator switch removes the API prefix from object reads.
  // Keep this compatibility mapping in the test transport.
  const proxy=createServer(async (request,response)=>{
    const path=request.url.startsWith("/b/") ? "/storage/v1"+request.url : request.url;
    const upload=request.method==="POST" && /\/b\/[^/]+\/o(?:\?|$)/.test(path);
    const fault=upload ? acknowledgementFault : undefined;
    if (upload) uploads++;
    if (fault) {
      if (fault.accepted || fault.error) {
        request.resume();
        response.destroy();
        return;
      }
      try {
        // Let the probe inspect committed state before the emulator sees the upload.
        await fault.beforeUpload();
      } catch (error) {
        fault.error=error;
        request.resume();
        response.destroy();
        return;
      }
    }
    const upstream=send({hostname:"127.0.0.1",port,path,method:request.method,headers:request.headers},result=>{
      if (fault && result.statusCode>=200 && result.statusCode<300) {
        result.once("end",()=>{
          fault.accepted=true;
          response.destroy();
        });
        result.once("error",()=>response.destroy());
        result.resume();
        return;
      }
      response.writeHead(result.statusCode,result.headers);
      result.pipe(response);
    });
    upstream.on("error",()=>response.writeHead(502).end());
    request.pipe(upstream);
  });
  proxy.listen(0,"0.0.0.0");
  await once(proxy,"listening");
  return {
    port:proxy.address().port,
    close:()=>proxy.close(),
    uploads:()=>uploads,
    async withoutAcknowledgement(operation,beforeUpload) {
      const fault={beforeUpload,accepted:false,error:undefined};
      acknowledgementFault=fault;
      try {
        const response=await operation();
        if (fault.error) throw fault.error;
        if (!fault.accepted) throw new Error("Storage never accepted the unacknowledged upload");
        return response;
      } finally {
        acknowledgementFault=undefined;
      }
    },
    async seedQuote(bucket,key,bytes) {
      const query=new URLSearchParams({uploadType:"media",name:key});
      const result=await fetch("http://127.0.0.1:"+port+"/upload/storage/v1/b/"+bucket+"/o?"+query,{
        method:"POST",headers:{"Content-Type":"application/pdf"},body:bytes,
      });
      if (!result.ok) throw new Error("Quote fixture setup failed with HTTP "+result.status);
      await result.arrayBuffer();
    },
    async readQuote(bucket,key) {
      const path="/storage/v1/b/"+bucket+"/o/"+encodeURIComponent(key);
      const result=await fetch("http://127.0.0.1:"+port+path+"?alt=media");
      if (!result.ok) throw new Error("Quote fixture read failed with HTTP "+result.status);
      return Buffer.from(await result.arrayBuffer());
    },
  };
}
