# Feasibility evidence

## Verified on December 6–7, 2026

| Workflow | Evidence |
| --- | --- |
| Codex CLI write and recall | A fresh signed-in Codex session created and read back the fictional Lantern timing decision at revision 1. An authorized owner request approved it at revision 2. |
| Codex automatic save and recall | After one-time project instructions, a signed-in Codex session saved a proposed fictional decision from a regular project prompt. A fresh session using a read-only connection found it and identified its proposed status. Both prompts asked about the project. |
| User-started checkup | A second signed-in Codex session read the three exact revisions in a bounded review and the service confirmed completion. |
| ChatGPT Sites adapter | The adapter and vault ran together locally. Discovery, owner-only tool calls, and retrieval by a separate connection passed. |
| Claude Code | The installed client reported that its saved OAuth session had expired and could not be refreshed during the live test. The second-client transport and scope tests used local fixtures. |
| Graph retrieval | A full-text-only query matched the topic and missed its supporting note. Following its link returned the evidence. Backlinks survived a note rename. |
| Revision and scope safety | Tests covered stale concurrent writes, cross-account and cross-project access, read-only and revoked keys, and a review interrupted by a new write. |

The local Worker and the adapter call zero hosted models or embedding APIs. Codex used the existing signed-in client for the fictional test.

## Live test

The next acceptance gate is a hosted trial with fictional data. Build the Sites adapter with `npm run build:site`. The Cloudflare Worker needs an isolated trial D1 database and the adapter needs an owner-private Site configured for MCP. The adapter reads `VAULT_MCP_URL`, `VAULT_TOKEN`, and `OWNER_EMAIL` from Site runtime settings. Use the trial ChatGPT connection key as the token.

### Automatic handoff

Run this check for ChatGPT, Claude, and Codex with separate credentials for a fictional space. Where supported, turn off native memory in the test account and use fresh sessions. First use the **Connect UAM** test prompt to verify explicit discovery. Then ask ordinary questions without naming UAM and check tool traces, read revisions, and written revisions separately from the assistant's answers. Record the client, setup instructions used, native memory setting, and any required confirmations. An unrelated prompt should cause zero vault calls. Report unavailable client or memory settings separately from tested outcomes.

On December 8, Codex CLI passed explicit discovery, ordinary recall, and the unrelated-request control using the onboarding Worker on loopback. A fresh write-scoped session saved a fictional decision as proposed. A separate read-only session recalled its content and proposed status. Both used the opt-in instructions with native memory disabled. Claude Code's expired OAuth session blocked its test before tool use. ChatGPT client validation requires an isolated hosted trial that the client can reach.

#### Connector-only trial

With the revised server guidance, Codex CLI `0.174.0-alpha.17` passed four fresh fictional chats with no global or project instructions and native memory disabled. A question about Harbor Sketch triggered `list_spaces`, `search_memory`, and `read_memory`. An arithmetic question triggered zero vault calls. A plain correction triggered `update_memory` without asking to save or remember anything. The vault recorded the existing note at revision 2, and a new read-only chat retrieved the corrected fact.

A separate Codex chat ran the packaged seed command with two fictional facts available in the conversation. It submitted one batch, read the receipt, and read both saved records at their exact revision 1. Independent read-only calls confirmed both facts. The test exercised the upload and verification flow using the supplied chat context.

Claude Code `2.1.312` stopped before its first tool call because its OAuth session had expired and could not be refreshed. ChatGPT still needs a separate hosted trial. These results cover Codex against the local Worker.

Run the trial with an authenticated Codex home free of `AGENTS.md` and `AGENTS.override.md`. Set `UAM_TRIAL_CODEX_HOME` to that directory. The script starts a loopback Worker with disposable fictional records and writes tool traces and revision checks to `.generated/connector-trial-*/results.json`.

The trace includes elapsed time and token totals when the client reports them. Codex reports turn totals and Claude Code reports invocation totals. The trace does not reconstruct individual model calls from those aggregates.

```powershell
npm run build
node scripts/connector-trial.mjs --client codex --codex-home "$env:UAM_TRIAL_CODEX_HOME"
node scripts/connector-trial.mjs --client codex --codex-home "$env:UAM_TRIAL_CODEX_HOME" --seed-only
```

After one-time project setup, use a normal phone brainstorming chat to settle a fictional decision. Ask Codex to work on the project in a fresh session and check that it uses the saved decision before working and records the outcome. Ask for the status in a new phone chat and verify that it uses the updated state. Check each revision in the vault. Track any tool confirmations and explicit save or recall commands. The handoff passes when ordinary project prompts trigger both recall and capture.

For the form workflow, give Codex read-only access to an owner-approved fictional profile. Ask it to fill a sample form in a fresh session. Verify that it uses the relevant fields and can find the source for the registration number. Use an unrelated prompt as a control and verify zero profile access and zero vault writes.

Use OAuth reauthentication in the supported Claude client if the Claude fallback is needed.

Live deployment, phone validation, production Access sign-in, onboarding the first real project, Notion and Obsidian source connections, and a hosted restore drill remain pending. The local explorer supports manual checkups and opt-in weekly or change-count reminders when you visit the review page.
