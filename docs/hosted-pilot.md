# Host the fictional pilot

Use the owner-approved Cloudflare account and a supported Node.js version, either 24.15 or later on the 24.x line or 26 and later. Provision a dedicated D1 database and a Worker named `universal-agent-memory-pilot`. The Harbor Sketch fixtures contain fictional records. Access uses the owner’s sign-in email.

## Provision and deploy

From the repository root, install the dependencies, confirm the Wrangler login, and create the dedicated D1 database.

```powershell
npm ci
npx wrangler whoami
$env:CLOUDFLARE_ACCOUNT_ID = Read-Host 'Authorized Cloudflare account ID'
npx wrangler d1 create universal-agent-memory-pilot
$uamDatabaseId = Read-Host 'ID of the dedicated pilot D1 database'
npm run trial -- configure --account-id $env:CLOUDFLARE_ACCOUNT_ID --database-id $uamDatabaseId
npm run build -- --config wrangler.trial.jsonc
```

The generated `wrangler.trial.jsonc` is ignored by Git. It targets the dedicated database, disables preview URLs, and turns off the local login and trial endpoints. The checked-in `wrangler.jsonc` is for local development.

```powershell
$env:UAM_TRIAL_OWNER_EMAIL = Read-Host 'Email allowed in the pilot Access policy'
npm run trial -- seed --remote
Remove-Item Env:UAM_TRIAL_OWNER_EMAIL
npx wrangler deploy --config wrangler.trial.jsonc
```

The seed checks the live database name and ID before applying migrations. You can rerun it with the same `.trial/remote.json` to preserve existing records and keys. The file holds the fictional connection credentials and the owner mapping. Initial agent keys last 48 hours. Issue replacement keys in **Connections** after signing in. [D1 commands](https://developers.cloudflare.com/d1/wrangler-commands/)

## Configure sign-in and check the deployment

In Cloudflare Zero Trust, add a self-hosted Access application for the Worker hostname with `/vault` and `/vault/*` as its two paths. Allow the email supplied when seeding. The browser uses Access identity. Agents authenticate to `/mcp` with their project keys, and note refresh jobs use source-specific keys on `/sources/*`. Leave those two machine endpoints reachable outside browser Access. [Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Access path matching](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) · [Note source setup](note-sources.md)

1. Open `/vault` on desktop and phone as the invited owner. Confirm Harbor Sketch opens. Check in a separate signed-out browser that `/vault` and `/vault/export` require sign-in, then confirm an uninvited account cannot view the vault.
2. Verify that `/health` returns `{"status":"ok"}` and that a request to `/mcp` without a valid key gets HTTP 401 with `WWW-Authenticate: Bearer`. If either endpoint redirects to sign-in, check whether a Worker-wide or account-wide Access policy covers the machine routes. Connect a client with the scoped Codex key from `.trial/remote.json`. Verify that `list_spaces` returns only Harbor Sketch, read `state.md`, and write and read back a new fictional decision. [Access policy hierarchy](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#understand-access-hierarchy)
3. Verify that `/vault/session`, `/trial/checkups`, and `/trial/approvals` are unavailable. Keep the Worker URL, deployed version, test date, and results with the pilot evidence. Keep connection keys in your local credential storage.
4. In **Memory Checkup**, opt in to a cadence or a change threshold for the fictional project. Cloudflare checks eligible spaces every 15 minutes. Verify that the invitation appears on the files page, persists when you reopen the vault, can be deferred or dismissed, and opens one scoped checkup. [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
5. In that fictional review, flag an ambiguity, defer one finding, and pause after recording part of the review. Make another edit, then resume the same session. Verify the outcome lists the reviewed revisions, the deferred finding stays open, and the edit made during review appears in the next session.

The [ChatGPT Sites setup and handoff test](feasibility.md#live-test) use this HTTPS endpoint and the separate ChatGPT key.

Measure the fictional workload and verify health and error alerts in the isolated configuration before onboarding real data. [Pilot operations](pilot-operations.md)

## Invite an owner

Allow the approved sign-in email in the same Access application and create a seven-day vault invitation against the dedicated D1 database.

```powershell
$env:UAM_TRIAL_OWNER_EMAIL = Read-Host 'Invited owner’s Access email'
npm run trial -- invite --remote
Remove-Item Env:UAM_TRIAL_OWNER_EMAIL
```

Give the invitee the `/vault` URL. After signing in, they name their first project and create their vault. It includes a private Personal space. When testing with two owners, confirm each can export their own project and cannot open or export the other owner’s project.

From **Connections**, the owner can create a read-only or writable key for the selected space, replace it, or revoke it. Replacement keeps the connection and its permissions and invalidates the old key immediately.

Use a separate fictional owner for the exit test. Download a project and whole-vault ZIP with history, then open both offline. Delete that fictional vault from **Vault data**. Check that the owner, agent keys, and note source keys lose access, while the other owner keeps access to their vault. Include this application deletion in the next isolated recovery drill. [Export and deletion](vault-data.md)

## Roll back a Worker release

Record the current version before a rollout. Back up D1 before schema changes and check that the rollback version supports the current schema. [Worker deployments and rollback](https://developers.cloudflare.com/workers/wrangler/commands/workers/) · [D1 backup and recovery](recovery.md)

```powershell
npx wrangler deployments list --config wrangler.trial.jsonc
$uamPreviousVersion = Read-Host 'Previous Worker version ID'
npx wrangler rollback $uamPreviousVersion --config wrangler.trial.jsonc
```

Repeat the sign-in and scoped MCP checks after a rollback.
