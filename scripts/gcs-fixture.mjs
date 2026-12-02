import { createServer, request as send } from "node:http";
import { once } from "node:events";

export async function storageFixture(port) {
  // The SDK's standard emulator switch removes the API prefix from object reads.
  // Keep this compatibility mapping in the test transport.
  const proxy=createServer((request,response)=>{
    const path=request.url.startsWith("/b/") ? "/storage/v1"+request.url : request.url;
    const upstream=send({hostname:"127.0.0.1",port,path,method:request.method,headers:request.headers},result=>{
      response.writeHead(result.statusCode,result.headers);
      result.pipe(response);
    });
    upstream.on("error",()=>response.writeHead(502).end());
    request.pipe(upstream);
  });
  proxy.listen(0,"0.0.0.0");
  await once(proxy,"listening");
  return {port:proxy.address().port,close:()=>proxy.close()};
}
