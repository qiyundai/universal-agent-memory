# Competitive evaluation

The evaluation measures how well a system brings current evidence to the same reader. The local fixture follows a fictional organization through two dated snapshots. It includes revised decisions, a private lookalike from another account, an unapproved claim, French and Spanish evidence, and a question that needs two linked notes.

## Local run

Use the repository's Node version. Build each Worker with its corresponding dependency lockfile and migrations. The CI workflow uses the same pinned stable revision as the local runner.

```bash
npm ci
npm run build
stable=.generated/evaluation/stable
revision="$(node scripts/evaluation.mjs baseline-revision)"
mkdir -p "$stable"
git archive "$revision" | tar -x -C "$stable"
printf '%s\n' "$revision" > "$stable/.revision"
(cd "$stable" && npm ci && npm run build)
node scripts/evaluation.mjs ci
node scripts/evaluation.mjs local
```

`ci` compares the stable and candidate Workers across the same 512-token estimated evidence budget. It checks exact lookup, evidence recall, dated revisions, abstention, unauthorized reads and writes, and the new two-hop and cross-language paths. A fixture vector index exercises candidate hybrid retrieval through the production Worker and scheduled indexer. The fixture answer checker measures evidence sufficiency. The reported scores describe the synthetic regression fixture. Latency is observational.

`local` runs four evidence budgets and also includes Markdown search, full history when it fits, no memory, and oracle evidence. Use `--repeats 3` for repeated measurements. For matched local model answers, pass `--reader-url http://127.0.0.1:PORT/v1/chat/completions --reader-model MODEL`. To replace fixture embeddings, pass `--embedding-url http://127.0.0.1:PORT/v1/embeddings --embedding-model MODEL` with a local model that returns 1,024 dimensions, such as BGE-M3. Use fixed models and record their artifacts and settings alongside the report.

The runner writes its manifest, case traces, and summary under `.generated/evaluation/`. Compare matching cases, budgets, model versions, and corpus revisions. The budget uses estimated evidence tokens. Model token counts, when reported, include cached and reasoning tokens in their parent totals. Coverage and priced usage are distinct from those estimates. If the reader exposes incomplete usage, tokens per correct answer remains blank.

## Public datasets

Use the cleaned LongMemEval release and the official LongMemEval-V2 files for both domains. Download fixture files at a fixed upstream commit, verify the dataset checksums, and pass the commit as `--dataset-revision`. The V1 adapter streams case objects, preserves chronological sessions and removes evidence labels from ingested notes. V2 uses the official small or medium haystack and records screenshot-dependent questions as skipped in text-only runs. The V2 result describes an accessibility-tree ablation. [LongMemEval data](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) · [LongMemEval-V2 data](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2)

```bash
node scripts/evaluation.mjs longmemeval --dataset path/to/longmemeval_s_cleaned.json --dataset-revision SHA --reader-url http://127.0.0.1:8080/v1/chat/completions --reader-model MODEL --case-limit 5
node scripts/evaluation.mjs longmemeval-v2 --dataset path/to/longmemeval-v2 --dataset-revision SHA --tier small --reader-url http://127.0.0.1:8080/v1/chat/completions --reader-model MODEL --case-limit 5
```

Public runs use up to 12 keywords by default. Pass `--full-question --system uam-graph` to search using the original question up to 400 characters. Including a stable arm lowers the shared limit to 200 for every arm. Longer questions fall back to keywords. The manifest records `fullQuestionLimit` (zero for keywords only) and each trace records `queryMode`. The reader always receives the original question.

For a V1 transcript comparison, use `--full-question --system uam-graph --system uam-dialogue-graph`. Both use the same byte budgets. The first allows five excerpts. The second allows ten and reserves five slots for additional user statements from the selected notes when the primary results include a labeled transcript. Report both limits alongside results.

V1 traces include `sessionCoverage` for answerable questions. Compare `matched` with `required` to count distinct source conversations after applying the evidence budget. Several notes from one conversation count once. The stricter `fullUserTurns` check requires at least one complete marked user message in a single excerpt from each required conversation. It compares the original text with outer whitespace removed. A useful partial quote or paraphrase may fail this check. Exclude null values from the corresponding denominator. The whole metric is null for unanswerable questions, and `fullUserTurns` is null when any required conversation lacks a marked user message. The V1 adapter keeps these annotations out of the ingested notes and reader input.

Omit `--case-limit` for the full eligible run. Predictions and usage traces are separate from grading. V1 emits the `question_id` and `hypothesis` format accepted by its scorer. V2 emits the question ID and answer for adjudication against its upstream evaluator specification. Keep model-based judging and blinded review separate from interactive token totals. Report incomplete cases and withheld scores alongside paired uncertainty intervals. [LongMemEval scorer](https://github.com/xiaowu0162/LongMemEval) · [LongMemEval-V2 evaluator](https://github.com/xiaowu0162/LongMemEval-V2/tree/main/evaluation)

## Competitor and agent trials

Provide an ignored `.generated/evaluation/external.json` only after configuring disposable fixture-only accounts with a run budget. It takes `testAccountsOnly: true`, `maxUsd`, `maxCalls`, and `systems` keyed by adapter ID. Record the plan or version as `tier`. Give each external service an upper-bound `usdPerCall` and a `tokenEnv` name when it uses credentials. Keep actual credentials in the environment. For each dated `snapshots` entry, point the adapter at the corresponding isolated corpus. Run `local --external-config .generated/evaluation/external.json` with the same reader as the UAM arms. The call ledger reserves each request's ceiling before issuing it. It does not measure providers' opaque internal spend.

| Adapter | Fixture setup |
| --- | --- |
| `google-drive` | Agentic OAuth for the test account. Supply `folder` and `sources` mapping Drive IDs to fixture Markdown paths. Uses native MCP search and content reads. |
| `notion-mcp` | Use native MCP OAuth, supply `page` and `sources` with fixture page IDs or URLs. Record tier, AI access and enabled connectors. |
| `notion-ai` | Test account PAT and a prepared Notion personal agent. Each question starts a new official session and records the visible outcome on the native-product track. |
| `obsidian` | Supply local CLI `binary` if needed, an isolated open `uam-eval-*` vault, and a `sources` mapping from paths to fixture Markdown paths. The fixed reader receives native CLI search results. |
| `managed-mem0` | Supply an unused `uam-eval-*` `user` per snapshot. `ingest: true` imports current fixture notes verbatim in the approved test project before search. |
| `graphiti` | Supply the reference MCP `url` on loopback and a seeded `uam-eval-*` `group`. Map source episodes back to fixture paths with `sources`. Use separate graph groups for the two snapshots. |
| `native-chatgpt`, `native-claude` | Supply a `trace` JSON path for an isolated product trial. Include `testAccountOnly: true`, `fixtureSha256`, `model`, `nativeMemory` (`on` or `off`), and `runs` with `caseId`, distinct `session`, `answer`, and optional `elapsedMs`. |

The native-product runs use fresh chats and show observed answers. Token usage and internal evidence remain unavailable unless a provider exposes them. Keep the autonomous write/read trial in [feasibility evidence](feasibility.md) separate from matched retrieval. It verifies an actual revision through a different connection and checks an unrelated prompt. Compare only arms with matched context and observable measurements. The roadmap study targets at least 30% fewer measured tokens within a two-point accuracy margin or at least five percentage points more accuracy at equal spend. The local gate alone cannot establish either target.

Provider interfaces: [Drive MCP tools](https://developers.google.com/workspace/guides/mcp-server-tools) · [Notion MCP search](https://developers.notion.com/guides/mcp/tools-search-reference.md) · [Notion Agent API](https://developers.notion.com/guides/notion-agent-apis/overview.md) · [Obsidian CLI](https://obsidian.md/help/cli) · [Managed Mem0](https://docs.mem0.ai/platform/quickstart) · [Graphiti MCP](https://github.com/getzep/graphiti/tree/main/mcp_server)
