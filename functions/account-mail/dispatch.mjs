export async function handler(event) {
  const origin = new URL(process.env.ASSENT_ACCOUNT_MAIL_ORIGIN);
  if (origin.protocol !== "https:" || typeof event?.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(event.token)) {
    throw new Error("Assent account mail bindings are incomplete");
  }
  const response = await fetch(new URL("/api/jobs/account-mail", origin), {
    method: "POST", headers: { Authorization: "Bearer " + event.token },
    // Allow the recovery lookup, one-minute claim window and a final in-flight
    // send to finish before the callback stops waiting.
    redirect: "error", signal: AbortSignal.timeout(150_000),
  });
  if (!response.ok) throw new Error("Neander Purchase Approvals account mail returned HTTP " + response.status);
}
