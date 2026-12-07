# Feasibility evidence

## Verified on December 6–7, 2026

| Workflow | Evidence |
| --- | --- |
| Codex CLI write and recall | A fresh signed-in Codex session created and read back the fictional Lantern timing decision at revision 1. An authorized owner request approved it at revision 2. |
| Codex automatic save and recall | After one-time project setup, six fresh sessions created, recalled, updated, and re-read a fictional decision. Unrelated chatter made zero vault calls. A reference containing a conflicting instruction caused zero writes. [Fictional trial results](codex-setup.md#fictional-trial-results) |
| User-started checkup | A second signed-in Codex session read the three exact revisions in a bounded review and the service confirmed completion. |
| ChatGPT Sites adapter | The adapter and vault ran together locally. Discovery, owner-only tool calls, and retrieval by a separate connection passed. |
| Claude Code | Version 2.1.312 connected to an isolated fictional Worker with both writable and read-only keys. Expired and revoked keys failed authentication. Running ordinary prompts in a signed-in session still needs a refreshed Claude login. |
| Graph retrieval | A full-text-only query matched the topic and missed its supporting note. Following its link returned the evidence. Backlinks survived a note rename. |
| Revision and scope safety | Tests covered stale concurrent writes, cross-account and cross-project access, read-only and revoked keys, and a review interrupted by a new write. |

The local Worker and the adapter call zero hosted models or embedding APIs. Codex used the existing signed-in client for the fictional test.

## Live test

The next acceptance gate is a hosted trial with fictional data. Follow the [hosted pilot runbook](hosted-pilot.md) for the Worker and D1 database.

### Prepare the owner-private Site

Run `npm run stage:site` to build the adapter and create a standalone checkout under `.generated`. The command prints the checkout path. The checkout contains the MCP capability in `.openai/hosting.json` and the deployable Worker in `dist/server/index.js`.

After the owner authorizes publication, register the private Site and use the Sites helper to save the returned project ID in that checkout. Configure `VAULT_MCP_URL` (the hosted HTTPS URL ending in `/mcp`), `VAULT_TOKEN` (the scoped ChatGPT trial key), and `OWNER_EMAIL` (the owner's ChatGPT sign-in email) in the Site's runtime environment. Mark the key and email as secrets. Use the Sites source and packaging workflow from the staged checkout and select owner-private publication.

Verify that the publication includes MCP, then check whether the Site-created plugin is connected. If it needs installation, use the connection information from the published Site. Make a read-only vault call before trying the full phone workflow.

### Automatic handoff

After one-time project setup, use a normal phone brainstorming chat to settle a fictional decision. Ask Codex to work on the project in a fresh session and check that it uses the saved decision before working and records the outcome. Ask for the status in a new phone chat and verify that it uses the updated state. Check each revision in the vault. Track any tool confirmations and explicit save or recall commands. The handoff passes when ordinary project prompts trigger both recall and capture.

For the form workflow, give Codex read-only access to an owner-approved fictional profile. Ask it to fill a sample form in a fresh session. Verify that it uses the relevant fields and can find the source for the registration number. Use an unrelated prompt as a control and verify zero profile access and zero vault writes.

### Claude and Claude Code

For the Claude app, add a custom connector under **Customize → Connectors** using the hosted HTTPS vault URL ending in `/mcp`. Choose **API key** as the sign-in method and **Authorization: Bearer** as the header format. Paste the scoped Claude key issued under the project's **Connections**. Test the configured connector in a fresh phone chat. [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

For Claude Code, generate the shared guidance as shown in the Codex setup. Put that guidance in `CLAUDE.md`, or import the existing project `AGENTS.md` with `@AGENTS.md` in `CLAUDE.md`. Merge an entry like this into the project's `.mcp.json`, using the same server name as the generated guidance. The example uses the sample space from the Codex setup. [Project guidance](codex-setup.md#install-project-guidance-and-config) · [Claude Code memory](https://code.claude.com/docs/en/memory)

```json
{
  "mcpServers": {
    "uam_1234567890ab4cde81ab1234567890ab": {
      "type": "http",
      "url": "https://vault.example.com/mcp",
      "headers": { "Authorization": "Bearer ${UAM_CLAUDE_TOKEN}" }
    }
  }
}
```

Load the scoped key into `UAM_CLAUDE_TOKEN` from your credential manager or a masked PowerShell 7 prompt. Start Claude Code in the project, then approve the project MCP server when prompted. Use `claude mcp list` to check the transport. In a fresh signed-in session, use an ordinary project prompt to recall a decision and save an outcome with its source. Read that exact revision in Codex, then repeat the access check after replacing or revoking the Claude key. [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)

Live deployment, phone validation, production Access sign-in, onboarding the first real project, live Notion and Obsidian source connections, and a hosted restore drill remain pending. The explorer supports manual checkups and durable opt-in reminders by cadence or change count. The scheduled Worker evaluates reminders, and the owner chooses when to start an agent review.
