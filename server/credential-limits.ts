import { isIP } from "node:net";

export function credentialSource(headers: Headers, cloudRun = Boolean(process.env.K_SERVICE)) {
  // The Cloud Run ingress appends its observed peer to the forwarding chain.
  const peer = cloudRun ? headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
  return peer && isIP(peer) ? peer : "unknown";
}

export async function checkCredentials<T>(
  source: string,
  email: string,
  limit: (kind: string, subject: string, max: number) => Promise<boolean>,
  verify: () => Promise<T>,
) {
  if (!await limit("credential-source",source,120)) return null;
  if (!await limit("credential-account-source",JSON.stringify([source,email]),12)) return null;
  return verify();
}
