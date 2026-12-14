# Retrieval evaluation

The benchmark uses 16 fictional notes and 26 labeled queries, split into development and held-out sets. It runs through MCP on a local Worker and D1. It repeats the searches after adding equivalent records to a second space and checks that the results and ranking are unchanged.

## Passage ranking for search_evidence

In lexical mode, `search_evidence` uses the space's full-text indexes to select candidate notes. The Worker calculates BM25 scores over their passages, using the title and body. Frequencies come from the authorized candidate notes for that request. A query usually needs two distinct matching words, or one for a single-word query. An exact title or path also qualifies. A word at least four characters long that occurs in at most 2% of candidate passages can qualify on its own. Such a hit can be incomplete.

The lexical ranking puts the best passage from each note before additional passages from the same note. Links can supply related evidence when enabled. The Worker then uses spare bytes to include text around selected passages, checking the serialized response size and retaining original source offsets. A long conversation may occupy multiple notes. Several results can therefore still refer to the same conversation.

Send the full question to `search_evidence` when it fits its 400-character limit. The search removes common English words and keeps up to 24 distinct terms. For longer queries it takes the first 12 and the last 12 so that closing details can affect the ranking.

In transcripts with line-leading `user: ` and `assistant: ` labels, lexical passages start and end within speaker turns. The ranker multiplies the lexical score of a user passage by 1.5. When a selected excerpt starts with a user label, extra context extends forward to include the reply, stopping before the next user label. A long turn can still span several passages. Labels are formatting hints and provide no proof of authorship.

The optional `supporting_turns` setting reserves half the result slots, rounded down, for additional user statements from the same notes. Each primary hit can supply one extra statement of at most 540 UTF-16 code units before context expansion. Candidates must match at least one search term. More distinct matching terms rank higher, with distance from the primary hit breaking ties. The whole statement must fit the remaining budget. Reserved slots may stay empty. With no labeled transcript among the primary hits, search continues down the ordinary ranking. The default is off.

This path requires no model or embedding service. Hybrid mode can still use configured embeddings. The separate `search_memory` tool keeps its existing matching rules.

## Search results

The baseline bundle came from `e6e089dc446dc1540babbe24780a4d4fde6b3734`. Each mode uses three warm samples per query. Latency describes this local run.

| Measure | Baseline | Ranked search |
| --- | ---: | ---: |
| Positive queries in the top three | 10/20 | 14/20 |
| Exact queries first | 7/7 | 7/7 |
| Paraphrases in the top three | 0/10 | 4/10 |
| Negative queries with results | 0/6 | 2/6 |
| Useful graph neighbors returned | 2/2 | 2/2 |
| Distracting graph neighbors returned | 2/2 | 0/2 |
| Lexical latency p50 / p95 | 7.02 / 9.08 ms | 8.45 / 11.57 ms |
| Search with graph latency p50 / p95 | 7.40 / 9.74 ms | 8.89 / 11.03 ms |

Both negative queries that returned a result used the one-word fallback and were labeled `match_mode: "partial"`. Graph expansion requires a full match as its starting point. Related results include `matched_passage` with the text that supported expansion. `get_related_memory` still lets callers follow forward links and backlinks directly.

## Offline semantic prototype

The optional evaluator uses quantized MiniLM on the local CPU. It compares vector-only search and hybrid ranking against ranked lexical search. A similarity cutoff is chosen on the development set. The model receives fictional passages and queries from the fixture, and evaluation loads the checksum-verified assets from disk.

| Held-out measure | Ranked lexical | Vector only | Hybrid |
| --- | ---: | ---: | ---: |
| Paraphrases in the top three | 2/6 | 4/6 | 4/6 |
| Exact queries first | 4/4 | 4/4 | 4/4 |
| Negative queries with results | 1/3 | 0/3 | 1/3 |

Hybrid meets the agreed threshold for evaluating a separate rollout. Local vector and fusion work added 1.88 ms p50 and 2.53 ms p95. Model load took 304 ms and embedding the 38 passages took 142 ms. The Worker continues to use lexical and graph search.

## Reproduce

Use the repository's Node version. To compare against a baseline, pass its dry-run Worker build directory as the first argument to `retrieval-benchmark.mjs`.

```powershell
npm run build
node scripts/retrieval-benchmark.mjs > .generated/retrieval-current.json
npm ci --prefix scripts/semantic
node scripts/retrieval-semantic.mjs bootstrap
node scripts/retrieval-semantic.mjs evaluate .generated/retrieval-current.json
```

The bootstrap command downloads and verifies the pinned public model. Subsequent evaluations can run offline. The script reports per-query results, aggregate metrics, and warm local latency separately from model load and corpus embedding time.

The [competitive evaluation](competitive-evaluation.md) extends the retrieval checks with dated changes, permission cases, a stable-release comparison, and matched reader and competitor adapters.
