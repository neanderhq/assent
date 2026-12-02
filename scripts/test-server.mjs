import { createServer } from 'node:net';
import { setTimeout } from 'node:timers/promises';
export async function freePort() {
  const server=createServer(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port; await new Promise(r=>server.close(r)); return port;
}
export async function waitReady(origin, exited=()=>false) {
  for(let attempt=0;attempt<100;attempt++) {
    if(exited()) throw new Error('Application exited before readiness');
    try { if((await fetch(origin+'/api/health',{signal:AbortSignal.timeout(1000)})).ok)return; } catch {}
    await setTimeout(200);
  }
  throw new Error('Application did not become healthy');
}
