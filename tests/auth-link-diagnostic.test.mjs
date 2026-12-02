import assert from "node:assert/strict";
import { test } from "node:test";
import { reportAccountLinkFailure } from "../server/auth-link-diagnostic.ts";

const phase = "firebase-admin-account-link-generation";
const privateDetails = "alice@example.test uid-47 https://example.test/action?code=secret bearertoken secretvalue";

test("account link logs contain only the fixed phase and an exact allowlisted Firebase code", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const code of ["auth/insufficient-permission", "app/invalid-credential", "auth/unauthorized-continue-uri"]) {
    const error = Object.assign(new Error(privateDetails), {
      code,
      stack: privateDetails,
      email: privateDetails,
      uid: privateDetails,
      credential: privateDetails,
    });
    assert.equal(reportAccountLinkFailure("verify", error), true);
    assert.deepEqual(warn.mock.calls.at(-1).arguments, [JSON.stringify({phase, code})]);
  }
});

test("unknown and hostile error values collapse to the same constant without leaking", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const errors = [
    undefined,
    null,
    privateDetails,
    {code: "auth/unrecognized-provider-error", message: privateDetails},
    {code: "auth/insufficient-permission\n" + privateDetails},
    {code: new String("auth/insufficient-permission"), message: privateDetails},
    {get code() { throw new Error(privateDetails); }},
    new Proxy({}, {get() { throw new Error(privateDetails); }}),
  ];
  for (const error of errors) {
    assert.equal(reportAccountLinkFailure("verify", error), true);
    assert.deepEqual(warn.mock.calls.at(-1).arguments, [JSON.stringify({phase, code: "unknown"})]);
  }
});

test("a missing reset account retains the quiet path", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const error = {code: "auth/user-not-found", message: privateDetails};
  assert.equal(reportAccountLinkFailure("reset", error), false);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(reportAccountLinkFailure("verify", error), true);
  assert.deepEqual(warn.mock.calls[0].arguments, [JSON.stringify({phase, code: "auth/user-not-found"})]);
});
