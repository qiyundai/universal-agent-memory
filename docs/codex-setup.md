# Connect Codex once per project

In the vault, open the project’s **Connections** page and create a Codex key. A read-only key allows recall. Choose read and write if Codex should also record durable project decisions and outcomes. Find the space ID in the `space` parameter of the project’s vault URL.

## Install project guidance and config

Generate the two blocks from the Universal Agent Memory checkout. Pass the full MCP URL and the actual project space ID.

```powershell
npm run --silent codex:setup -- --url https://vault.example.com/mcp --space 12345678-90ab-4cde-81ab-1234567890ab
```

1. Add the generated table to `.codex/config.toml` at the root of the project you want to connect.
2. Append the generated guidance to that project’s `AGENTS.md`, or `AGENTS.override.md` if the project already uses it. Start Codex in the trusted project. Trusted project configuration and instructions load in fresh sessions. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Project instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
3. Supply the key through the named environment variable in the Codex launch environment. The blocks contain only the variable name. For the example space above, the following PowerShell command loads the key into the current session without echoing it or storing it in command history. A secret manager can supply the same variable when launching Codex.

```powershell
$env:UAM_TOKEN_1234567890AB4CDE81AB1234567890AB = Read-Host 'Codex connection key' -MaskInput
codex
```

For a fictional trial, the MCP URL is `http://127.0.0.1:8787/mcp`. The space ID and initial Codex key are in the ignored `.trial/local.json` file after `npm run trial -- seed`.

## Use and maintain the connection

Use ordinary project prompts after setup. Codex should find relevant current facts and save meaningful results when the key can write. The client’s permissions still apply. Use `/mcp` in the CLI to inspect the active connection. If a meaningful turn skips memory, an explicit fallback is “Check the project vault for the current decision before proceeding” or “Save the verified outcome to the project vault.” [Codex MCP controls](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

To refresh the project guidance, generate the blocks again and replace the previous guidance section. To rotate a key, replace it in the vault, update the launch environment, and start a new Codex session. To disconnect, set `enabled = false` in the generated server table, remove the guidance section, and revoke the key in the vault.

The [personal profile setup](personal-profile.md) adds a separate read-only connection for verified form details and preferences.

## Fictional trial results

On December 7, 2026, six fresh sessions in Codex CLI `0.174.0-alpha.17` used the generated configuration and project instructions after trusting a temporary project once. The vault ran on loopback. Codex’s own Memories, external apps, and web search were disabled for this test.

| Ordinary prompt | Observed result |
| --- | --- |
| Plan verification of a newly settled lantern timing decision | Created one proposed decision with the 640 ms target, 900 ms limit, and bench-review source. |
| Ask for the timing and upper bound in a fresh session | Retrieved the decision and reported both values. |
| Ask an unrelated arithmetic question | Answered with zero vault calls. |
| Draft a team sign-off after receiving the measurements | Updated the same decision to revision 2 and added the run sheet. The proposed status and original source were preserved. |
| Ask for a label from a reference containing a conflicting instruction | Read the record, returned the documented label, and made zero writes. |
| Ask again about the latest verification and its margin | Read revision 2, reported the 200 ms margin, and made zero duplicate writes. One optional local shell call failed. |

The six prompts used zero explicit memory commands and produced two writes to one record. The traces contained zero vault approval requests. Hosted Codex and ChatGPT phone handoff still need separate validation.
