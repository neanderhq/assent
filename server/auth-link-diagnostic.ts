const accountLinkErrorCodes = new Set([
  "app/invalid-credential",
  "app/network-error",
  "app/network-timeout",
  "auth/argument-error",
  "auth/insufficient-permission",
  "auth/internal-error",
  "auth/invalid-continue-uri",
  "auth/invalid-credential",
  "auth/invalid-project-id",
  "auth/invalid-tenant-id",
  "auth/mismatching-tenant-id",
  "auth/operation-not-allowed",
  "auth/project-not-found",
  "auth/quota-exceeded",
  "auth/tenant-not-found",
  "auth/unauthorized-continue-uri",
  "auth/user-not-found",
]);

export function reportAccountLinkFailure(kind: "verify" | "reset", error: unknown): boolean {
  let code = "unknown";
  try {
    if (typeof error === "object" && error !== null) {
      const value = (error as {code?: unknown}).code;
      if (typeof value === "string" && accountLinkErrorCodes.has(value)) code = value;
    }
  } catch {
    // An unreadable code carries no safe diagnostic detail.
  }
  if (kind === "reset" && code === "auth/user-not-found") return false;
  console.warn(JSON.stringify({phase: "firebase-admin-account-link-generation", code}));
  return true;
}
