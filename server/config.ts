import { AppError } from "./errors";

export function appOrigin() {
  const value = process.env.APP_ORIGIN;
  if (!value) throw new AppError(503, "Neander has not supplied this environment’s app URL.");
  const url = new URL(value);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new AppError(503, "The environment’s app URL is invalid.");
  }
  return url.origin;
}

export function publicAuthConfig() {
  const projectId = process.env.NEANDER_AUTH_PROJECT_ID;
  const tenantId = process.env.NEANDER_AUTH_TENANT_ID;
  const apiKey = process.env.NEANDER_AUTH_API_KEY;
  const authDomain = process.env.NEANDER_AUTH_DOMAIN;
  if (!projectId || !tenantId || !apiKey || !authDomain) {
    throw new AppError(503, "Neander managed sign-in is not configured in this environment.");
  }
  return {projectId, tenantId, apiKey, authDomain};
}
