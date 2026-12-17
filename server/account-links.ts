import { Compute, ExternalAccountClient, GoogleAuth, IdTokenClient, Impersonated } from "google-auth-library";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { AppError } from "./errors";

const cloudScope = "https://www.googleapis.com/auth/cloud-platform";
const accountLinkPath = "/cloud/auth/account-link";
const mintDeadlineMs = 12_000;
const iamTransport = { timeout: 10_000, retryConfig: { retry: 0 } };
const invalid = () => new AppError(503, "The account email could not be prepared. Try again shortly.");
type WorkloadClient = { audience: string; client: Promise<IdTokenClient>; mint?: Promise<Headers> };
let cachedClient: WorkloadClient | undefined;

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

async function createClient(audience: string) {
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
    const federated = ExternalAccountClient.fromJSON({
      ...source, scopes: [cloudScope], transporterOptions: iamTransport,
    });
    if (!federated) throw invalid();
    const account = new Impersonated({ sourceClient: federated, targetPrincipal: target[1], targetScopes: [cloudScope], delegates: [] });
    client = new IdTokenClient({ targetAudience: audience, idTokenProvider: account });
  } else {
    client = await new GoogleAuth({ authClient: new Compute() }).getIdTokenClient(audience);
  }
  return client;
}

function workloadHeaders(audience: string) {
  if (cachedClient?.audience !== audience) {
    const workload = { audience, client: createClient(audience) };
    cachedClient = workload;
    void workload.client.catch(() => {
      if (cachedClient === workload) cachedClient = undefined;
    });
  }
  const workload = cachedClient;
  if (workload.mint) return workload.mint;
  const result = Promise.withResolvers<Headers>();
  workload.mint = result.promise;
  // The SDK supports an IAM transport timeout. Its STS and attached Compute
  // metadata calls do not expose caller cancellation. Coalesce those calls
  // until they settle so a timeout cannot start additional work in flight.
  const deadline = setTimeout(() => result.reject(invalid()), mintDeadlineMs);
  deadline.unref();
  void workload.client.then(client => client.getRequestHeaders()).then(
    result.resolve, result.reject,
  ).finally(() => {
    clearTimeout(deadline);
    workload.mint = undefined;
  });
  return result.promise;
}

export async function accountActionCode(purpose: "verify" | "reset", email: string) {
  try {
    const previewHelper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
    if (previewHelper) {
      const { requestPreviewAccountLink } = createRequire(previewHelper)(previewHelper) as {
        requestPreviewAccountLink(purpose: "verify" | "reset", email: string): Promise<string | null>;
      };
      return await requestPreviewAccountLink(purpose, email);
    }
    const url = endpoint();
    let headers: Headers;
    if (process.env.NEANDER_AUTH_CREDENTIAL_MODE === "app-pass") {
      if (new URL(url).origin !== process.env.NEANDER_PUBLISHED_RUNTIME_URL) throw invalid();
      const keyFile = process.env.NEANDER_STARTING_KEY_FILE;
      if (!keyFile) throw invalid();
      const key = (await readFile(keyFile, "utf8")).trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw invalid();
      headers = new Headers({ authorization: `Bearer ${key}` });
    } else {
      headers = new Headers(await workloadHeaders(url));
    }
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
