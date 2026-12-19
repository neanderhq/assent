import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const helperUrl = new URL("../server/account-links.ts", import.meta.url);
const errorsUrl = new URL("../server/errors.ts", import.meta.url);
const errors = stripTypeScriptTypes(await readFile(errorsUrl, "utf8"), { mode: "transform" });
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === helperUrl.href && specifier === "./errors") {
      return nextResolve(`data:text/javascript,${encodeURIComponent(errors)}`, context);
    }
    return nextResolve(specifier, context);
  },
});
const { accountActionCode } = await import(helperUrl.href);
hooks.deregister();

const origin = "https://runtime.example.test";
const endpoint = origin + "/cloud/auth/account-link";
const email = "assent@example.test";
const unavailable = {
  status: 503,
  message: "The account email could not be prepared. Try again shortly.",
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "assent-account-links-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const startingKey = randomBytes(32).toString("base64url");
  const keyFile = join(dir, "starting-key");
  await writeFile(keyFile, startingKey + "\n", { mode: 0o600 });

  const environment = {
    NEANDER_AUTH_ACCOUNT_LINK_URL: endpoint,
    NEANDER_AUTH_CREDENTIAL_MODE: "app-pass",
    NEANDER_PUBLISHED_RUNTIME_URL: origin,
    NEANDER_STARTING_KEY_FILE: keyFile,
    NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: undefined,
    FIREBASE_AUTH_EMULATOR_HOST: undefined,
  };
  for (const [name, value] of Object.entries(environment)) {
    const original = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  return { dir, startingKey };
}

test("the web manifest declares the credential mode alongside its account-link binding", async () => {
  const manifest = await readFile(new URL("../.neander/compose.yaml", import.meta.url), "utf8");
  for (const name of ["NEANDER_AUTH_ACCOUNT_LINK_URL", "NEANDER_AUTH_CREDENTIAL_MODE"]) {
    const binding = manifest.split(/^    - service: /m).find(entry =>
      entry.startsWith(`web\n      name: ${name}\n`));
    assert.ok(binding, name);
    assert.match(binding, /^      required: false$/m);
    assert.match(binding, /^      source: provisioned$/m);
    assert.match(binding, /^      provider: IdentityPlatform$/m);
  }
});

test("published account links send the starting key to the configured runtime without following redirects", async t => {
  const { startingKey } = await fixture(t);
  const responses = [
    Response.json({ status: "issued", code: "fixture-code" }),
    Response.json({ status: "no_action" }),
    new Response(null, { status: 503 }),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
  assert.equal(await accountActionCode("verify", email), "fixture-code");
  assert.equal(await accountActionCode("reset", email), null);
  await assert.rejects(accountActionCode("verify", email), unavailable);
  assert.equal(fetch.mock.callCount(), 3);
  for (const [index, purpose] of ["verify", "reset", "verify"].entries()) {
    const [url, request] = fetch.mock.calls[index].arguments;
    assert.equal(url, endpoint);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("authorization"), "Bearer " + startingKey);
    assert.deepEqual(JSON.parse(request.body), { purpose, email });
  }
});

test("invalid published configuration fails without contacting a broker or switching to Preview", async t => {
  const { dir } = await fixture(t);
  const preview = join(dir, "preview.cjs");
  await writeFile(preview, 'exports.requestPreviewAccountLink = async () => "preview-code";');
  process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = preview;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  delete process.env.NEANDER_AUTH_CREDENTIAL_MODE;
  await assert.rejects(accountActionCode("verify", email), unavailable);
  process.env.NEANDER_AUTH_CREDENTIAL_MODE = "unsupported";
  await assert.rejects(accountActionCode("verify", email), unavailable);
  process.env.NEANDER_AUTH_CREDENTIAL_MODE = "app-pass";
  for (const url of [
    "https://other.example.test/cloud/auth/account-link",
    origin + "/cloud/auth/first-publisher",
    endpoint + "?query=value",
  ]) {
    process.env.NEANDER_AUTH_ACCOUNT_LINK_URL = url;
    await assert.rejects(accountActionCode("verify", email), unavailable);
  }
  process.env.NEANDER_PUBLISHED_RUNTIME_URL = "http://runtime.example.test";
  process.env.NEANDER_AUTH_ACCOUNT_LINK_URL = "http://runtime.example.test/cloud/auth/account-link";
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "runtime.example.test";
  await assert.rejects(accountActionCode("verify", email), unavailable);
  process.env.NEANDER_PUBLISHED_RUNTIME_URL = origin;
  process.env.NEANDER_AUTH_ACCOUNT_LINK_URL = endpoint;
  process.env.NEANDER_STARTING_KEY_FILE = join(dir, "missing-key");
  await assert.rejects(accountActionCode("verify", email), unavailable);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Preview loads the mounted helper when there is no published endpoint", async t => {
  const { dir } = await fixture(t);
  delete process.env.NEANDER_AUTH_ACCOUNT_LINK_URL;
  delete process.env.NEANDER_AUTH_CREDENTIAL_MODE;
  delete process.env.NEANDER_STARTING_KEY_FILE;
  const preview = join(dir, "preview.cjs");
  await writeFile(preview, `
    exports.requestPreviewAccountLink = async (purpose, email) => {
      if (email !== "assent@example.test") throw new Error("Unexpected recipient");
      if (purpose === "verify") return "preview-code";
      if (purpose === "reset") return null;
      throw new Error("Unexpected purpose");
    };
  `);
  process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = preview;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  assert.equal(await accountActionCode("verify", email), "preview-code");
  assert.equal(await accountActionCode("reset", email), null);
  process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = join(dir, "missing.cjs");
  await assert.rejects(accountActionCode("verify", email), unavailable);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the Firebase emulator fixture uses app-pass on its own loopback origin", async t => {
  await fixture(t);
  const host = "127.0.0.1:12345";
  process.env.FIREBASE_AUTH_EMULATOR_HOST = host;
  process.env.NEANDER_PUBLISHED_RUNTIME_URL = "http://" + host;
  process.env.NEANDER_AUTH_ACCOUNT_LINK_URL = `http://${host}/cloud/auth/account-link`;
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ status: "issued", code: "fixture-code" }));
  assert.equal(await accountActionCode("verify", email), "fixture-code");
  assert.equal(fetch.mock.callCount(), 1);
});
