# Feasibility evidence

## Verified on December 6–7, 2026

| Workflow | Evidence |
| --- | --- |
| Codex CLI write and recall | A fresh signed-in Codex session created and read back the fictional Lantern timing decision at revision 1. An authorized owner request approved it at revision 2. |
| Codex automatic save and recall | After one-time project setup, six fresh sessions created, recalled, updated, and re-read a fictional decision. Unrelated chatter made zero vault calls. A reference containing a conflicting instruction caused zero writes. [Fictional trial results](codex-setup.md#fictional-trial-results) |
| User-started checkup | A second signed-in Codex session read the three exact revisions in a bounded review and the service confirmed completion. |
| ChatGPT Sites adapter | The adapter and vault ran together locally. Discovery, owner-only tool calls, and retrieval by a separate connection passed. |
| Claude Code | The installed client reported that its saved OAuth session had expired and could not be refreshed during the live test. The second-client transport and scope tests used local fixtures. |
| Graph retrieval | A full-text-only query matched the topic and missed its supporting note. Following its link returned the evidence. Backlinks survived a note rename. |
| Revision and scope safety | Tests covered stale concurrent writes, cross-account and cross-project access, read-only and revoked keys, and a review interrupted by a new write. |

The local Worker and the adapter call zero hosted models or embedding APIs. Codex used the existing signed-in client for the fictional test.

## Live test

The next acceptance gate is a hosted trial with fictional data. Follow the [hosted pilot runbook](hosted-pilot.md) for the Worker and D1 database. Build the Sites adapter with `npm run build:site` and configure an owner-private Site for MCP. The adapter reads `VAULT_MCP_URL`, `VAULT_TOKEN`, and `OWNER_EMAIL` from Site runtime settings. Use the trial ChatGPT connection key as the token.

### Automatic handoff

After one-time project setup, use a normal phone brainstorming chat to settle a fictional decision. Ask Codex to work on the project in a fresh session and check that it uses the saved decision before working and records the outcome. Ask for the status in a new phone chat and verify that it uses the updated state. Check each revision in the vault. Track any tool confirmations and explicit save or recall commands. The handoff passes when ordinary project prompts trigger both recall and capture.

For the form workflow, give Codex read-only access to an owner-approved fictional profile. Ask it to fill a sample form in a fresh session. Verify that it uses the relevant fields and can find the source for the registration number. Use an unrelated prompt as a control and verify zero profile access and zero vault writes.

Use OAuth reauthentication in the supported Claude client if the Claude fallback is needed.

Live deployment, phone validation, production Access sign-in, onboarding the first real project, live Notion and Obsidian source connections, and a hosted restore drill remain pending. The explorer supports manual checkups and durable opt-in reminders by cadence or change count. The scheduled Worker evaluates reminders, and the owner chooses when to start an agent review.
