import { createServer, request as send } from "node:http";
import { once } from "node:events";

export async function storageFixture(port) {
  let uploadRequests = 0;
  let failUploads = false;
  // The SDK's standard emulator switch removes the API prefix from object reads.
  // Keep this compatibility mapping in the test transport.
  const proxy=createServer((request,response)=>{
    const path=request.url.startsWith("/b/") ? "/storage/v1"+request.url : request.url;
    if (request.method === "POST" && /\/b\/[^/]+\/o(?:\?|$)/.test(path)) {
      uploadRequests++;
      if (failUploads) {
        request.resume();
        response.writeHead(503, {"Content-Type":"application/json"});
        response.end(JSON.stringify({error:{code:503,message:"Fixture could not confirm the save"}}));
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
    port:proxy.address().port, close:()=>proxy.close(),
    uploadRequests:()=>uploadRequests,
    setFailUploads:(fail)=>{failUploads=fail;},
    async seedQuote(bucket,key,bytes) {
      const query = new URLSearchParams({uploadType:"media",name:key});
      const response = await fetch("http://127.0.0.1:"+port+"/upload/storage/v1/b/"+bucket+"/o?"+query, {
        method:"POST", headers:{"Content-Type":"application/pdf"}, body:bytes,
      });
      if (!response.ok) throw new Error("Could not seed fixture quote (HTTP "+response.status+").");
      await response.arrayBuffer();
    },
  };
}
