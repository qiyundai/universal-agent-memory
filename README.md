# Universal Agent Memory

A private Markdown vault for connected agents. The Worker serves the same records to MCP clients and to the owner’s browser. D1 stores revisions, full-text search, linked records, and checkup outcomes.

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

The one-time project setup lets Codex recall and save memory during ordinary work. [Connect Codex once per project](docs/codex-setup.md)

[Reuse verified personal details](docs/personal-profile.md) · [Import selected memories](docs/reviewed-import.md) · [Connect Notion or Obsidian](docs/note-sources.md)

## Work in the vault

- Create and edit Markdown, approve decisions, rename or move files, inspect history, restore an older revision, and export a portable ZIP. Source links, writer, and revision are visible on each file.
- Link a note using a relative Markdown link or a vault-relative wikilink. For example, a note in `notes/` can link to `[Project state](../state.md)`. Related notes and backlinks appear on the file. Agents can propose a typed relationship for the owner to review.
- Link directly to a connected Notion page using its Notion URL. Open **Memory Checkup** to find unresolved links in the project. When the owner accepts a supersession, agent search and related notes lead to the current record. Both records remain available through the supersession history.
- Filter the library by space, tag, status, recency, and pending review. A flagged note links to the revision that was recorded with the evidence, where the owner can resolve, defer, or dismiss the issue.
- Start a Memory Checkup to review identical Markdown, rejected stale edits, records that reached a review date, and different structured values for the same subject in overlapping periods. Use **Review metadata** in the editor to add an optional review date, subject key, structured value, or effective dates. Review dates and effective dates are calendar days, evaluated against the UTC date.
- Issue a read-only or writable key for the selected space in Connections. The key is shown once. Revoke it from the same screen.

## Verification

```powershell
npm run check
```

This runs TypeScript, Stylelint, both Worker builds, the D1 and MCP integration tests, and the explorer’s Chrome tests. The browser tests use an installed Chrome, temporary local data, and reviewed desktop and phone snapshots.

[Feasibility evidence](docs/feasibility.md) · [Hosted fictional pilot](docs/hosted-pilot.md) · [Explorer design system](docs/design-system.md)

## License

Copyright © 2026 Qiyun Dai.

Universal Agent Memory is available under the [Elastic License 2.0](LICENSE). You may self-host and modify it under the terms of the license. The license restricts third-party hosted or managed services that give users access to substantial functionality.
