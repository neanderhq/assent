import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";

export async function sesFixture(port=0, { scheduleFailures = 0 } = {}) {
  const received = [];
  const modes = new Map();
  const acknowledgements = new Map();
  let accountSchedule;
  let failedScheduleRequests = 0;
  const server = createServer(async (request,response) => {
    const path = new URL(request.url,"http://127.0.0.1").pathname;
    const scheduler = path === "/schedules/assent-account-mail";
    if (!scheduler && (request.method !== "POST" || path !== "/v2/email/outbound-emails")) {
      response.writeHead(404).end();
      return;
    }
    const pieces = [];
    for await (const piece of request) pieces.push(piece);
    const data = pieces.length ? JSON.parse(Buffer.concat(pieces).toString()) : {};
    if (scheduler) {
      response.setHeader("Content-Type","application/json");
      const arn = "arn:aws:scheduler:us-east-1:111111111111:schedule/assent-fixture/assent-account-mail";
      if (request.method === "GET") {
        if (failedScheduleRequests < scheduleFailures) {
          failedScheduleRequests++;
          response.writeHead(503).end("{}");
          return;
        }
        if (accountSchedule) response.end(JSON.stringify(accountSchedule));
        else response.writeHead(404,{"x-amzn-errortype":"ResourceNotFoundException"}).end("{}");
      } else if (request.method === "POST" || request.method === "PUT") {
        accountSchedule = {...data,Arn:arn};
        response.end(JSON.stringify({ScheduleArn:arn}));
      } else response.writeHead(404).end();
      return;
    }
    const recipient = data.Destination.ToAddresses[0];
    const mode = modes.get(recipient);
    received.push({mode:mode ?? "success",data});
    const acknowledgement = acknowledgements.get(recipient);
    if (acknowledgement) {
      acknowledgements.delete(recipient);
      acknowledgement.received();
      await acknowledgement.release;
    }
    if (mode==="drop") { request.socket.destroy(); return; }
    response.setHeader("Content-Type","application/json");
    if (mode==="throttle") {
      response.writeHead(429).end(JSON.stringify({message:"Fixture throttled the request"}));
      return;
    }
    if (mode==="reject") {
      response.writeHead(400).end(JSON.stringify({message:"Fixture rejected the recipient"}));
      return;
    }
    response.end(JSON.stringify({MessageId:"assent-fixture-"+received.length}));
  });
  server.listen(port,"0.0.0.0");
  await once(server,"listening");
  const endpoint = "http://127.0.0.1:"+server.address().port;
  function messages(recipient, subject) {
    return received.filter(({data})=>data.Destination.ToAddresses[0]===recipient && data.Content.Simple.Subject.Data.match(subject));
  }
  async function mail(recipient, subject, index=0) {
    for(let attempt=0;attempt<100;attempt++){
      const entry=messages(recipient,subject)[index];
      if(entry) return entry.data;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail("No matching SES request for "+recipient+" "+subject);
  }
  function holdAcknowledgement(recipient) {
    assert.ok(!acknowledgements.has(recipient));
    const send = Promise.withResolvers();
    const reply = Promise.withResolvers();
    acknowledgements.set(recipient, {received:send.resolve,release:reply.promise});
    return {received:send.promise,release:reply.resolve};
  }
  return {endpoint,received,messages,mail,holdAcknowledgement,get accountSchedule(){return accountSchedule;},
    get failedScheduleRequests(){return failedScheduleRequests;},
    allowSchedule(){scheduleFailures=0;},
    setMode:(email,mode)=>modes.set(email,mode),close:()=>server.close()};
}
