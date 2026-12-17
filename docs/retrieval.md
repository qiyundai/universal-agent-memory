# Retrieval evaluation

The benchmark uses 16 fictional notes and 26 labeled queries, split into development and held-out sets. It runs through MCP on a local Worker and D1. It repeats the searches after adding equivalent records to a second space and checks that the results and ranking are unchanged.

## How recall handles incomplete matches

The MCP `search_memory` tool first tries to match all of the first 12 distinct query words. Put the subject at the start of a query. For a three-word query, the first word must survive a one-word omission. For longer queries, the partial search keeps the first two words. Recall keeps numeric terms, including terms such as `v2`. These one-word omissions are marked `partial`.

When that search misses, a query with at least four distinct terms can return one `topic` candidate. A four-term query requires its first two words together in the title. Longer queries require the first word in the title, the second in the title or body, and all but two of the remaining terms. A missing second word is allowed only when every other word appears in the title. A shorter form of the first word can qualify if it is immediately followed by the second word in the title. For this variation the leading query word must contain 6 to 20 ASCII letters. The title must use a prefix of at least five letters as a whole word. Only one other query word may be missing. Two qualifying records make this fallback abstain even when the caller requests a single result.

Read the current note before using an incomplete match. Neither fallback expands graph links. The broader topic search applies only to recall. Duplicate checks for writes and evidence expansion retain their previous matching rules. A one-word query can still return several notes on the same subject.

## Missing evidence

A word search that finds no records returns empty arrays, `match_mode` set to `no_match` and guidance for the caller. This describes a single query. The caller can retry using another phrasing for the same subject. If a value is still unsupported, ask for it or use a placeholder. Keep the original subject and purpose when checking a related note. A setting for a narrower task only applies when that task is in scope.

The marker applies to MCP recall. Empty queries retain their listing behavior. Authorization failures and quota errors keep their own responses. Clients can still browse authorized files independently, so UAM cannot enforce what a client ultimately writes in its answer.

## Passage ranking for search_evidence

All connections can request lexical evidence in spaces they can read. Evidence and ordinary search share the same search quota. Hybrid search uses embeddings only in approved pilot vaults with the required bindings and a ready index. Other requests return lexical results.

In lexical mode, `search_evidence` uses the space's full-text indexes to select candidate notes. The Worker calculates BM25 scores over their passages, using the title and body. Frequencies come from the authorized candidate notes for that request. A query usually needs two distinct matching words, or one for a single-word query. An exact title or path also qualifies. A word at least four characters long that occurs in at most 2% of candidate passages can qualify on its own. Such a hit can be incomplete.

The lexical ranking puts the best passage from each note before additional passages from the same note. Links can supply related evidence when enabled. The Worker then uses spare bytes to include text around selected passages, checking the serialized response size and retaining original source offsets. A long conversation may occupy multiple notes. Several results can therefore still refer to the same conversation.

Send the full question to `search_evidence` when it fits its 400-character limit. The search removes common English words and keeps up to 24 distinct terms. For longer queries it takes the first 12 and the last 12 so that closing details can affect the ranking.

In transcripts with line-leading `user: ` and `assistant: ` labels, lexical passages start and end within speaker turns. The ranker multiplies the lexical score of a user passage by 1.5. When a selected excerpt starts with a user label, extra context extends forward to include the reply, stopping before the next user label. A long turn can still span several passages. Labels are formatting hints and provide no proof of authorship.

The optional `supporting_turns` setting reserves half the result slots, rounded down, for additional user statements from the same notes. Each primary hit can supply one extra statement of at most 540 UTF-16 code units before context expansion. Candidates must match at least one search term. More distinct matching terms rank higher, with distance from the primary hit breaking ties. The whole statement must fit the remaining budget. Reserved slots may stay empty. With no labeled transcript among the primary hits, search continues down the ordinary ranking. The default is off.

The experimental `second_pass` setting uses the same slot reservation and plain-note fallback. It takes precedence over `supporting_turns` and defaults to off. Within each selected transcript note, it considers windows from either speaker, excludes the primary text and requires at least one matching term outside the speaker label. A distinct matching term counts once, plus half a point if earlier excerpts from this note have yet to cover it. The score gets a 1.5 multiplier for user text and is divided by one plus the number of windows already proposed from that note. Ties favor the earlier primary note and then the closer window. Each accepted result, including each primary hit, allows two more proposals. Proposed windows cannot overlap each other. Only complete windows that fit the shared budget are added before context expansion.

Set `second_pass` to `"protected"` to prioritize complete user statements within the same budget. When there are free slots, a primary excerpt starting at a user label can extend to the end of that statement if it fits, spans at most 810 UTF-16 code units and does not overlap another hit. For primary hits starting at user labels, the search then uses the `supporting_turns` ranking to fill up to half the reserved slots, rounded down, with complete user statements. Either speaker can fill all remaining slots. For example, a limit of ten gives five primary slots, up to two protected statements and at least three slots open to either speaker, subject to the byte budget.

The experimental `broaden_sources` option changes lexical passage ranking within the existing full-text candidates. It averages inverse document frequency across passages and across notes, so a term repeated in one note can outweigh an equally frequent term spread across many notes. A labeled user passage can qualify with a single matching body term of at least three UTF-16 code units, excluding the word `user`. The ordinary filter still applies to assistant passages, title-only matches and plain notes. The option defaults to off.

With `second_pass: "protected"` and `broaden_sources: true`, the search also considers additional notes after protecting user statements if a majority of primary excerpts start at user labels. It takes complete user turns in lexical rank order from notes still absent, requiring a score at least one third of the strongest lexical passage. At most half the reserved slots, rounded down, can go to these extra sources. With a ten-excerpt limit this allows up to two extra notes. Remaining space is available for complementary windows from the original primary notes.

Set `broaden_sources` to `"selective"` to compare both lexical rankings over the same loaded notes before hybrid fusion, link expansion and excerpt fitting. The response field `expanded_sources` indicates whether the broader policy was selected. The result can still contain the same sources or text after fitting.

If the ordinary ranking is empty, the search takes any available broader results. Otherwise it keeps the ordinary ranking for an exact title or path match, or if the top ordinary note would fall outside the broader primary slots. It looks for a user passage from a note absent from the ordinary primary results. Such a passage can justify expansion if it fills a vacant distinct primary slot. Otherwise it must score at least one third of the strongest broader match and either cover a query term missing from the ordinary primary texts or match at least two distinct terms. This check ignores terms shorter than three UTF-16 code units and the word `user`. It examines the broader primary slots and, for a protected pass with a majority of user hits, as many additional ranks as there are extra source slots.

These options use the text already loaded for lexical retrieval. Lexical mode requires no model or embedding service. Hybrid mode can still use configured embeddings. The separate `search_memory` tool keeps its existing matching rules.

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
