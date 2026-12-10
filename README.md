# UAM

A private Markdown vault for connected agents. The Worker serves the same records to MCP clients and to the owner’s browser. D1 stores revisions, full-text search, linked records, and checkup outcomes.

## Connect a hosted vault

For an OAuth-enabled deployment, add the same `https://<vault-host>/mcp` URL in Claude, Claude Code, Codex, or ChatGPT. Sign in, select a memory space, and choose **Read only** or **Read and write**. New vaults start with a private **Personal** space. Use **New memory space** in the vault menu when you want a separate space. Each connection covers one space and can be revoked under **Connections**. ChatGPT custom MCP permissions depend on the account plan and workspace. [Claude setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Codex setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [ChatGPT setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

On Windows, download the wizard from **Connect UAM** for setup with detected clients. After granting **Read and write**, use **Copy seed command** in a fresh chat to save durable memories from sources the assistant can access and verify the saved records. Retrying a batch uses the same run and batch IDs. The assistant reports unresolved conflicts and coverage limits. There is a separate test prompt for read-only connections and a reviewed file upload under **Import memories**.

UAM provides recall and write-back guidance in its MCP server instructions when the assistant connects. Each space is a privacy boundary. UAM enforces which spaces a connection can access, and assistants use the guidance to decide which information from their own context belongs in each space.

To enable OAuth on the Worker, create a Cloudflare KV namespace and bind it as `OAUTH_KV`. Set `OAUTH_ISSUER` to the exact HTTPS origin of the deployment, such as `https://vault.example.com`, and disable `TRIAL_MODE`. Clients use automatic registration (DCR) by default. Set `OAUTH_CIMD` to `enabled` only after verifying the deployed Worker can fetch the target clients’ metadata documents. The `global_fetch_strictly_public` compatibility flag enables that lookup. The same `/mcp` endpoint accepts existing project keys.

When moving to a new domain, keep the old hostname routed to the same Worker. Bind the original OAuth namespace as `OAUTH_LEGACY_KV` and set `OAUTH_LEGACY_ISSUER` to its exact origin. Use a new `OAUTH_KV` namespace for the new issuer. Visitors to the old homepage are sent to the new one. Existing MCP connections continue to use the old issuer, and both hostnames use the same vault database.

Keep `/mcp`, `/oauth/register`, `/oauth/token`, and the OAuth discovery paths reachable to MCP clients. `/mcp` authenticates requests using project keys or OAuth. A deployment using Cloudflare Access for browser sign-in protects `/authorize`, `/vault`, and `/vault/*` under the same application and limits its policy to authorized users. [Cloudflare Access path rules](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Workers OAuth Provider](https://github.com/cloudflare/workers-oauth-provider)

### Sign in by email for an invited test

Apply the D1 migrations and enable `UAM_EMAIL_SIGN_IN`. Bind Cloudflare Email Sending as `EMAIL`, set `UAM_EMAIL_FROM` to an address on an onboarded sending domain, and set a random `UAM_EMAIL_AUTH_SECRET` Worker secret with at least 32 bytes of entropy. Leave the browser paths outside Cloudflare Access on this deployment. UAM verifies the email code and manages the browser session directly. For a small test, the email binding can also restrict both the sender and the permitted recipients. [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) · [Email binding restrictions](https://developers.cloudflare.com/email-service/configuration/send-bindings/)

Set `UAM_SIGNUP_LIMIT` to the maximum number of vaults for this deployment. Add each approved tester to `signup_invites` with a lowercase email address and an expiry date, then give them the root URL. UAM only sends codes to existing owners and addresses with a valid invite. The invite is redeemed in the same database transaction that creates a vault. Set the limit to `0` to pause new vaults while existing owners can sign in. Public paid enrollment requires a separate subscription verification flow before invitations or vaults can be provisioned.

Deployments can use `EMAIL_AUTH_LIMIT` for per-IP sign-in throttling and `OAUTH_REGISTRATION_LIMIT` for per-IP dynamic client registration throttling. The email flow also limits sends and code attempts per address in D1.

For an invite-only hosted Free cohort, use the [Free tier deployment and capacity runbook](docs/free-tier.md).

### Production releases

After Core checks pass on `main`, GitHub Actions applies pending D1 migrations, deploys the checked Worker version, and checks health and OAuth discovery at the production hostname. The `production` GitHub environment accepts `main` and supplies `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and `UAM_WRANGLER_CONFIG`. The token needs Editor access to the existing `uam` Worker and D1 Write for its account. Manage route changes separately in Cloudflare. [Worker permissions](https://developers.cloudflare.com/workers/authorization/workers/)

## Run the fictional vault

Use Node.js 26 and npm. From this directory, run the following in PowerShell.

```powershell
npm ci
npm run trial -- seed
npm run dev
```

Open [the local vault](http://127.0.0.1:8787/vault). Use the owner key under `clients.owner.token` in the ignored `.trial/local.json` file. The seed creates a fictional Harbor Sketch project and unrelated records for isolation checks. Keys from the seed expire after 48 hours.

For an isolated Codex CLI session, load the Codex connection key into the current PowerShell process.

```powershell
$uamTrial = Get-Content -Raw -LiteralPath '.trial/local.json' | ConvertFrom-Json
$env:UAM_TRIAL_AGENT_TOKEN = $uamTrial.clients.codex.token
codex -c 'mcp_servers.uam.url="http://127.0.0.1:8787/mcp"' -c 'mcp_servers.uam.bearer_token_env_var="UAM_TRIAL_AGENT_TOKEN"'
```

Ask Codex to find Harbor Sketch and read its project state. In the explorer, open Memory Checkup, choose Codex, and start a checkup. Copy the resulting prompt into that session. The service records the exact reviewed revisions.

## Work in the vault

- Create and edit Markdown, approve decisions, rename or move files, inspect history, and restore an older revision. **Export options** downloads a project or vault ZIP with optional note history. Source links, writer, and revision are visible on each file.
- Open **Import memories** to preview, edit, and save selected Markdown, text, or JSON notes. UAM checks for duplicates within the destination project. [Reviewed imports](docs/reviewed-import.md)
- Link a note using a relative Markdown link or a vault-relative wikilink. For example, a note in `notes/` can link to `[Project state](../state.md)`. Related notes and backlinks appear on the file. Agents can propose a typed relationship for the owner to review.
- Start a Memory Checkup to find exact duplicates and notes whose review dates have arrived. Findings link to the exact note revisions they describe.
- Issue a read-only or writable key for the selected space in Connections. The key is shown once. Revoke it from the same screen.

Operators can capture encrypted D1 backups and prepare a restore for an isolated database. [Backup and recovery](docs/recovery.md)

The competitive pilot adds evidence search, entity review, shared team spaces, portable Notion and Obsidian migration, and test-mode plans. [Staging and verification](docs/competitive-pilot.md)

## Verification

```powershell
npm run check
```

This runs TypeScript, Stylelint, both Worker builds, the D1 and MCP integration tests, and the explorer’s Chrome tests. The browser tests use an installed Chrome, temporary local data, and reviewed desktop and phone snapshots.

[Feasibility evidence](docs/feasibility.md) · [Explorer design system](docs/design-system.md)

See [retrieval evaluation](docs/retrieval.md) for the fictional search benchmark and offline semantic prototype.

## License

Copyright © 2026 Qiyun Dai.

UAM is available under the [Elastic License 2.0](LICENSE). You may self-host and modify it under the terms of the license. The license restricts third-party hosted or managed services that give users access to substantial functionality.
