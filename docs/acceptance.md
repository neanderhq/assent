# Acceptance and public release

The starter is always private. Project repositories stay private until the user
accepts delivery. A separate explicit user authorization selects whether and when
the accepted project becomes public. No scheduled or PR workflow performs this.

Before public release, a maintainer must:

1. Obtain the owner's delivery acceptance and authorization for public release.
2. Inspect tracked source and Git history for secrets, real customer data/private
   documents, credentials and incompatible third-party material. `.gitignore`
   alone is not sufficient. Resolve findings and review the intended open-source
   LICENSE and documentation, updating the copied private notice appropriately.
   The starter supplies no default open-source license.
3. Through a reviewed PR, set `deliveryAccepted: true`,
   `publicReleaseApproved: true` and a nonempty `acceptanceReference` in
   `project.json`. The reference should identify the actual user approval; these
   booleans cannot manufacture permission. Keep the repository private while
   this PR and all product checks are reviewed.
4. Record the exact accepted main SHA and confirm all required CI checks succeeded
   for that revision. From a maintainer account, run:

```sh
python3 scripts/repository.py publish \
  --repo neanderhq/your-project \
  --accepted-sha EXACT_REVIEWED_MAIN_SHA \
  --approval-reference ACTUAL_USER_APPROVAL_REFERENCE \
  --confirm-public neanderhq/your-project
```

The operator rejects the reusable starter and other template repositories,
requires private state, exact main SHA, recorded acceptance/public approval,
matching reference, LICENSE presence and current successful required checks.
It re-reads main immediately before the one visibility change and verifies it.
A repository administrator can still change GitHub settings manually; this is
an operator guard plus maintainer ownership, not protection from administrators.
Do not rerun an uncertain visibility mutation without reading remote state first.

Public release does not register a template, deploy an app, provision services,
move money, close contracts or announce a launch. Those remain separate actions.
