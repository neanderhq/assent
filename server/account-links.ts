import { Compute, ExternalAccountClient, GoogleAuth, IdTokenClient, Impersonated } from "google-auth-library";
import { readFile } from "node:fs/promises";
import { AppError } from "./errors";

const cloudScope = "https://www.googleapis.com/auth/cloud-platform";
const accountLinkPath = "/cloud/auth/account-link";
const invalid = () => new AppError(503, "The account email could not be prepared. Try again shortly.");
let cachedClient: { audience: string; client: IdTokenClient } | undefined;

function endpoint() {
  const configured = process.env.NEANDER_AUTH_ACCOUNT_LINK_URL;
  if (!configured) throw invalid();
  const url = new URL(configured);
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const fixture = emulator && url.origin === "http://" + emulator;
  if ((!fixture && url.protocol !== "https:") || url.pathname !== accountLinkPath ||
      url.search || url.hash || url.username || url.password) throw invalid();
  return url.toString();
}

async function workloadClient(audience: string) {
  if (cachedClient?.audience === audience) return cachedClient.client;
  const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  let client: IdTokenClient;
  if (adc) {
    const source = JSON.parse(await readFile(adc, "utf8"));
    const impersonationUrl = source.service_account_impersonation_url;
    const target = typeof impersonationUrl === "string" && impersonationUrl.match(
      /^https:\/\/iamcredentials\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\/([a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com):generateAccessToken$/,
    );
    if (!target || source.type !== "external_account" || source.token_url !== "https://sts.googleapis.com/v1/token" ||
        !source.credential_source?.executable) throw invalid();
    delete source.service_account_impersonation_url;
    delete source.service_account_impersonation;
    const federated = ExternalAccountClient.fromJSON({ ...source, scopes: [cloudScope] });
    if (!federated) throw invalid();
    const account = new Impersonated({ sourceClient: federated, targetPrincipal: target[1], targetScopes: [cloudScope], delegates: [] });
    client = new IdTokenClient({ targetAudience: audience, idTokenProvider: account });
  } else {
    client = await new GoogleAuth({ authClient: new Compute() }).getIdTokenClient(audience);
  }
  cachedClient = { audience, client };
  return client;
}

export async function accountActionCode(purpose: "verify" | "reset", email: string) {
  try {
    const url = endpoint();
    const client = await workloadClient(url);
    const headers = await client.getRequestHeaders();
    headers.set("Content-Type", "application/json");
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({purpose, email}),
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw invalid();
    const value: {status?: string; code?: unknown} = await response.json();
    if (value.status === "no_action") return null;
    if (value.status === "issued" && typeof value.code === "string" && /^[!-~]{1,2048}$/.test(value.code)) {
      return value.code;
    }
  } catch {
    // Identity and provider error messages can contain credentials, recipient or code.
  }
  throw invalid();
}
