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

Use `--full-question --system uam-dialogue-graph --system uam-second-pass-graph` to compare the two transcript strategies at the same ten-excerpt limit. Each starts with five primary slots. The second pass can spend the remaining slots on either speaker, including a different part of a long turn. Both arms use lexical retrieval with related evidence enabled. Compare paired gains and losses and check how often the rendered evidence actually changed.

Add `--system uam-protected-graph` to test user statement protection under the same limit. Track whether previously lost user statements reappear, which earlier regressions recover and which earlier gains on assistant replies survive. Report any new regressions across the entire set as well.

Use `--full-question --system uam-protected-graph --system uam-broader-graph` to compare protected retrieval with broader lexical eligibility, note-aware ranking and additional user sources. Both allow ten excerpts at the same byte budgets. Track labeled conversation coverage, complete marked user statements, paired gains and losses, and verdict changes on identical prompts. This comparison measures the combined change.

Add `--system uam-selective-graph` to test choosing between those policies before fusion and excerpt selection. Compare each result against both controls with the same question and budget. Check that the selected policy reproduces its control's text and offsets. Report earlier gains retained, earlier regressions recovered and new losses. Distinguish fresh answers from a replay that uses the archived grades of the chosen policy.

### Offline LongMemEval-S stage audit

Run the 500-question experiment locally without a reader, judge, network service or embedding model.

```bash
node scripts/evaluation/stages.mjs --dataset path/to/longmemeval_s_cleaned.json --out .generated/longmem-stages
```

For a paired comparison, append `--baseline .generated/longmem-broader --oracle .generated/longmem-oracle` when those local archives are available. Each archive uses an `order.json` mapping run positions to one-based dataset positions and `retrieval/<position>.json` evidence files. The oracle archive also has a `subset.json` listing the 113 shared misses. The audit checks each archived case's identity, date, question, text and source offsets. It verifies that newly built oracle evidence matches each archived oracle excerpt exactly. Neither archive supplies ranking features.

The experiment scores all chronological transcripts in memory. It uses the original session and speaker boundaries, bypassing the production full-text index, graph and note-level candidate limits. Only the question and unlabeled history enter retrieval. It combines lexical frequency weights across turns and conversations, simple English suffix matching, adjacent query pairs, a user-turn boost and support from neighboring turns. Ten conversations advance. The main arm retains three turns per conversation. A greedy packer rewards query terms still missing, discounts repeated sources and longer text, and skips turns that cannot fit whole. Evidence is presented chronologically. The one-turn, five-turn and unrestricted variants change only the per-conversation cutoff. The final cap stays at ten excerpts, 6,144 bytes of serialized quotes with 36-character record IDs and 8,192 bytes of rendered evidence.

The audit measures intermediate shortlists before packing and compares budgeted final outputs. It also substitutes the correct conversations for stage one and the labeled turns from the retrieved conversations for stage two. The full oracle includes every marked turn from either speaker. For required conversations without a marked turn it adds complete user statements in descending query-word overlap, round-robin across conversations. Such statements do not count as marked. Abstention cases are packed but excluded from positive recall denominators. Full turn coverage requires the exact source range including the speaker label. A shorter quote can still be sufficient to answer.

Use `report.md`, `summary.json` and `cases.csv` for results. The case-level `cases.jsonl` contains privileged annotations and oracle text. Only `reader-top3.jsonl` and `reader-all-turns.jsonl` are intended for a later reader comparison. Each line has a case index for joining results plus the original date, question and rendered evidence. Keep the index out of the prompt.

V1 traces include `sessionCoverage` for answerable questions. Compare `matched` with `required` to count distinct source conversations after applying the evidence budget. Several notes from one conversation count once. The stricter `fullUserTurns` check requires at least one complete marked user message in a single excerpt from each required conversation. It compares the original text with outer whitespace removed. A useful partial quote or paraphrase may fail this check. Exclude null values from the corresponding denominator. The whole metric is null for unanswerable questions, and `fullUserTurns` is null when any required conversation lacks a marked user message. The V1 adapter keeps these annotations out of the ingested notes and reader input.

Omit `--case-limit` for the full eligible run. Predictions and usage traces are separate from grading. V1 emits the `question_id` and `hypothesis` format accepted by its scorer. V2 emits the question ID and answer for adjudication against its upstream evaluator specification. Keep model-based judging and blinded review separate from interactive token totals. Report incomplete cases and withheld scores alongside paired uncertainty intervals. [LongMemEval scorer](https://github.com/xiaowu0162/LongMemEval) · [LongMemEval-V2 evaluator](https://github.com/xiaowu0162/LongMemEval-V2/tree/main/evaluation)

### Indexed conversation retrieval

Use Node 24.15 or later with built-in SQLite. The first command builds three local retrieval runs. The second independently scans the same transcripts and requires identical candidate ordering, source offsets, quotes and rendered text for all 1,500 searches. Use a new output prefix for each run.

```bash
node scripts/evaluation/indexed.mjs path/to/longmemeval_s_cleaned.json - .generated/turn-index-
node scripts/evaluation/indexed.mjs path/to/longmemeval_s_cleaned.json - .generated/turn-index- --verify-scan
node scripts/evaluation/index-profile.mjs path/to/longmemeval_s_cleaned.json .generated/turn-profile
node --max-old-space-size=64 --max-semi-space-size=4 scripts/evaluation/index-profile.mjs path/to/longmemeval_s_cleaned.json .generated/turn-profile constrained 5048
```

Replace `-` in both retrieval commands with an archived unrestricted reader directory to use its `order.json` and enforce matching original evidence. Otherwise the harness uses dataset order. Each output directory has a `manifest.json`, one JSON file per search under `retrieval/`, and a `scan.json` after verification. Only send the question, date and rendered text to a reader. Retrieval files also include evaluation labels.

The original tier uses each question's own history. Growth tiers add 200 and 1,000 distinct background sessions in nested sets. The pool contains only ShareGPT and UltraChat distractors, ordered by SHA-256 of speaker and text. It excludes answer sessions, annotated turns and exact duplicates of the history. Added conversations have synthetic dates before all benchmark histories and separate source identifiers. These are stress tests with easier time separation than interleaved real memories. Keep scores separate from standard LongMemEval-S.

`TurnIndex` in `scripts/evaluation/turn-index.mjs` accepts a SQLite file path or uses an in-memory database. Feed `update` chronological conversations with integer sequences and ordered turns as returned by `prepareHistory`. Reusing a sequence replaces its postings and snippets atomically. The optional second argument lists deleted sequences. Search with `searchIndex(question, [{ index }])`, then call `index.close()`. Use disjoint sequence ranges when combining shards. The index stores positions, surface words, role, length and source snippets. It reads matching postings, scores conversations individually and loads full snippets for at most ten candidates. Common words can still match most conversations. There are no embedding or model calls in this path.

The profile uses fresh processes for file-backed builds, searches and full scans. It runs all 500 queries on fixed nested background corpora of 48, 248, 1,048 and 5,048 sessions. These corpora measure resources only. Timings include rendering evidence and exclude reader, judge and network time. The scan checks every twentieth query against the indexed digest. Database size includes stored quotes. Peak RSS includes Node and SQLite. The optional constrained run verifies all 500 digests against the default process at the chosen size. V8 heap flags do not cap total RSS.

The benchmark uses local SQLite and original conversation boundaries. Production access control, D1 round trips, concurrent writes, arbitrary note segmentation and hosted resource limits require separate validation.

#### Adaptive evidence allocation

Append `--adaptive` to both indexed retrieval commands and use a fresh output prefix. The default remains global packing. The adaptive run reuses the reader archive for question order and identity. Evidence can change at all three sizes. In the output, `same` compares the selected text with the original-size result under the same policy. For a policy comparison, join the separate runs by question ID and number of added sessions, verify their candidate lists match, then compare text and verdicts directly.

The opt-in selector keeps the ten highest-scoring conversations and changes how their turns compete for the shared evidence budget. Each turn's priority is multiplied by the square root of its conversation score. For English questions containing first-person pronouns, each conversation gets a further multiplier of `sqrt(1 + log(1 + k))`, where `k` counts matching user turns containing a first-person pronoun. Such user turns receive a 1.5 multiplier even when they provide context without a direct query match. The existing query coverage bonus, size cost and diminishing priority for repeated sources still apply. The rule uses no answer labels, dates or background-session flags. It can only help if useful evidence reaches the shortlist.

For this exploratory comparison, every fifth question in one-based dataset order was used to compare candidate rules on evidence coverage at all three sizes. Report those 100 questions and the remaining 400 separately. The remaining questions have appeared in earlier retrieval experiments, so they do not constitute an independent benchmark. For each corpus size, compare against the corresponding indexed run and separately count reversals of earlier growth-related losses. The difference between the two policies' accuracy drops from original to expanded histories measures whether allocation specifically improved resilience to corpus growth.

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
