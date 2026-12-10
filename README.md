# Assent

Assent gives small teams one place to request and approve spending before they buy. Requests capture the vendor, amount, currency, department or cost center, business reason and an optional private quote. Workspace rules route each revision to a manager or finance reviewer. Finance can export approved commitments or issue a numbered purchase order PDF.

## First use

1. Create an account, verify your email, and create your workspace.
2. In **Workspace settings**, invite an employee, a manager and a finance reviewer. Each teammate signs in with the verified address that received their invitation.
3. Assign department managers and a default finance reviewer. Set any category rules and currency-specific finance thresholds, then save the policy.
4. Submit a purchase. Its request page shows the assigned reviewer and the routing rule.
5. Open an assigned request from the review email or **Needs my review**. Approve it or reject it with a reason. A new revision needs a fresh decision and keeps the prior decisions in its history.
6. Open **Finance summary** to export approved commitments. When Assent owns numbering, issue and download a PO from the approved request. Choose **External accounting** to export commitments for numbering in your accounting system.

## Neander runtime

Use normal Neander preview and Publish. [The Compose recipe](.neander/compose.yaml) declares the managed Neon database, Identity Platform tenant, private storage, outbound email and account mail scheduling. It also binds the current environment URL and an app-owned outbox encryption secret. The existing [container entrypoint](.neander/entrypoint.sh) loads the environment bundle. Assent uses the public URL binding for links in invitations, verification and reset messages, and approval notifications.

Enrollment uses the tenant's native signup endpoint with its public API key.
Assent discards the bootstrap credentials and uses the workload's tenant user
management grant to set the mailbox owner's password and revoke earlier
provider sessions before confirming the address. Neander provisions that grant
on the app's tenant for preview and Publish. [Native signup](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/signUp) · [Workload role and permissions](https://github.com/neanderhq/neander_backend/blob/9b32049d4da9949f1742741b88c1885ab3d8e175/terraform/modules/application_auth/main.tf#L54-L67) · [Tenant role binding](https://github.com/neanderhq/neander_backend/blob/9b32049d4da9949f1742741b88c1885ab3d8e175/neander-cloud/neander_cloud/auth/google.py#L274-L290)

Verification and reset mail require the managed account-link URL. Assent authenticates to it using the preview service account or the published Cloud Run identity. Google issues and redeems the code. Assent renders both versions, saves each message in its outbox, and attempts the initial SES submission while the triggering HTTP request is active. This also works on Cloud Run with request-based CPU.

The capability probe at `/api/ready` returns 503 until PostgreSQL can answer a query against the required Drizzle migration and application tables. The separate `/api/health` endpoint reports process liveness. The root probe checks the app entry at `/`.

The [Drizzle migration](drizzle/0000_assent.sql) defines workspaces, memberships, approvals by revision, purchase orders, sessions and the delivery outbox. Provider acceptance means SES accepted the message for delivery. A known throttling response may be retried with the same payload. Workspace admins can inspect review notifications in **Email activity** and invitation lifecycle in **People and invitations**. Operators with access to the deployment logs can look up rejected or uncertain invitation delivery by invitation ID in the `Assent SES outcome` entries.

The mail scheduler registers at startup and checks once a minute for queued account and workspace messages. Verification mail has its own cap, with capacity held for password resets and workspace mail. Deferred invitations stay queued while their links remain valid.

## Development and verification

Use Node **24.22.3** and pnpm **11.18.0** from [the runtime pin](mise.toml).

The production image copies that same Node binary into the maintained, digest-pinned Alpine runtime. It retains UID/GID 1000 and uses `/bin/sh` for the environment-bundle entrypoint and AWS credential process. Build tools and npm stay in the build stage.

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm audit --prod --audit-level high
docker build -f .neander/Dockerfile -t assent:ci .
python3 scripts/test_entrypoint.py
pnpm test:template
```

`test:template` prepares the pinned Firebase Auth emulator CLI and Playwright Chromium, then runs `test:production`. The latter exercises the built app against disposable PostgreSQL, the Firebase Auth emulator, a private-storage fixture and an SES protocol receiver. For an already built local standalone server, run `ASSENT_TEST_LOCAL=1 pnpm test:template`. With test tooling already installed, run `pnpm test:production` directly. Local results and captured fictional sender content are written under ignored `test-results/`.

`pnpm db:migrate` applies the schema to the configured test PostgreSQL database. `pnpm seed` populates a separate fictional verification workspace with representative roles and requests while preserving edits on subsequent runs. Use an empty migrated database to verify normal account and workspace creation.

The protected `main` branch requires the starter’s `policy`, `app` and `production` checks. The repository is private. [Starter provenance](docs/starter-provenance.json) and [UI guidance](docs/ui.md) record the source baselines.

## Template contract

The [template manifest](.neander/template.yaml) declares the catalog copy, gallery, verifier and seed commands. Publisher onboarding uses repository `neanderhq/assent`, template ID `assent`, Node `24.22.3` and its `postgres` database profile.

To run the pinned checker using an existing authenticated checkout of `neanderhq/neander_backend`, set `NEANDER_BACKEND_CHECKOUT` to its path. Run from the Assent repository with `uv` available.

```sh
(
  set -eu
  contract_dir=$(mktemp -d)
  trap 'rm -r -- "$contract_dir"' EXIT
  git -C "$NEANDER_BACKEND_CHECKOUT" archive b3200e98227482a8b13ffa40cae604e0b94a1294 shared |
    tar -xf - -C "$contract_dir"
  uv run --isolated --no-project --with "$contract_dir/shared[templates]" \
    neander-template check "$PWD" --json
)
```

For full local contract verification, supply `NEANDER_TEMPLATE_TEST_DATABASE_URL` for a disposable PostgreSQL database and replace `check` with `verify` in the command above. It builds the deployment image, applies the migration, runs the seed and exercises the built image. Managed preview and a normally published instance each need their own provider and acceptance run.
