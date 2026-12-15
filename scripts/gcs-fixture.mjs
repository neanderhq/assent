import { createServer, request as send } from "node:http";
import { once } from "node:events";

export async function storageFixture(port) {
  let uploads=0;
  let withholdAcknowledgement=false;
  // The SDK's standard emulator switch removes the API prefix from object reads.
  // Keep this compatibility mapping in the test transport.
  const proxy=createServer((request,response)=>{
    const path=request.url.startsWith("/b/") ? "/storage/v1"+request.url : request.url;
    if (request.method==="POST" && /\/b\/[^/]+\/o(?:\?|$)/.test(path)) {
      uploads++;
      if (withholdAcknowledgement) {
        request.resume();
        response.writeHead(503,{"Content-Type":"application/json"}).end('{"error":{"code":503,"message":"Fixture acknowledgement unavailable"}}');
        return;
      }
    }
    const upstream=send({hostname:"127.0.0.1",port,path,method:request.method,headers:request.headers},result=>{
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
    async withoutAcknowledgement(operation) {
      withholdAcknowledgement=true;
      try { return await operation(); } finally { withholdAcknowledgement=false; }
    },
    async seedQuote(bucket,key,bytes) {
      const query=new URLSearchParams({uploadType:"media",name:key});
      const result=await fetch("http://127.0.0.1:"+port+"/upload/storage/v1/b/"+bucket+"/o?"+query,{
        method:"POST",headers:{"Content-Type":"application/pdf"},body:bytes,
      });
      if (!result.ok) throw new Error("Quote fixture setup failed with HTTP "+result.status);
      await result.arrayBuffer();
    },
  };
}
