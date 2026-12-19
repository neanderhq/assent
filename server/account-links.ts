import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { AppError } from "./errors";

const accountLinkPath = "/cloud/auth/account-link";
const invalid = () => new AppError(503, "The account email could not be prepared. Try again shortly.");

function publishedEndpoint(configured: string) {
  if (process.env.NEANDER_AUTH_CREDENTIAL_MODE !== "app-pass") throw invalid();
  const url = new URL(configured);
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  // The containerized Firebase fixture uses Docker's alias for its host.
  const fixture = emulator && url.origin === "http://" + emulator &&
    ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(url.hostname);
  if (url.origin !== process.env.NEANDER_PUBLISHED_RUNTIME_URL ||
      (!fixture && url.protocol !== "https:") || url.pathname !== accountLinkPath ||
      url.search || url.hash || url.username || url.password) throw invalid();
  return url.toString();
}

export async function accountActionCode(purpose: "verify" | "reset", email: string) {
  try {
    const configured = process.env.NEANDER_AUTH_ACCOUNT_LINK_URL;
    if (!configured) {
      const previewHelper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
      if (!previewHelper) throw invalid();
      const { requestPreviewAccountLink } = createRequire(previewHelper)(previewHelper) as {
        requestPreviewAccountLink(purpose: "verify" | "reset", email: string): Promise<string | null>;
      };
      return await requestPreviewAccountLink(purpose, email);
    }
    const url = publishedEndpoint(configured);
    const keyFile = process.env.NEANDER_STARTING_KEY_FILE;
    if (!keyFile) throw invalid();
    const key = (await readFile(keyFile, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw invalid();
    const headers = new Headers({ authorization: `Bearer ${key}`, "Content-Type": "application/json" });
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
