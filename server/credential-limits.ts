import { isIP } from "node:net";

export function credentialSource(headers: Headers, trustedHeader = process.env.ASSENT_TRUSTED_CLIENT_IP_HEADER) {
  // Only configure a header that ingress overwrites with one verified client address.
  const peer = trustedHeader ? headers.get(trustedHeader)?.trim() : undefined;
  if (!peer || peer.includes("%")) return undefined;
  const family = isIP(peer);
  return family === 6 ? new URL(`http://[${peer}]`).hostname : family === 4 ? peer : undefined;
}

export async function checkCredentials<T>(
  source: string | undefined,
  email: string,
  limit: (kind: string, subject: string, max: number) => Promise<boolean>,
  verify: () => Promise<T>,
) {
  if (source) {
    if (!await limit("credential-source",source,120)) return null;
    if (!await limit("credential-account-source",JSON.stringify([source,email]),12)) return null;
  } else if (!await limit("credentials",email,12)) return null;
  return verify();
}
