# Hosted Free tier

Free is a $0 UAM product tier. One vault includes up to 5,000 active notes, 3 spaces (including Personal), 1.5 GB of attachments, 30 days of browsable revision history, and 3,000 searches per UTC calendar month. Evidence search combines keyword and semantic results when vectors are ready and capacity is available. The knowledge graph and revocable space-scoped agent connections are included. Connections share the vault’s usage limits.

Each Free vault can retain up to 64 MiB of logical note data, 7,500 total notes including archived and superseded notes, and 25,000 saved revisions. Logical usage includes current notes, revision snapshots, staged import notes, and an allowance for change-log rows. It does not measure SQLite pages, FTS indexes, or every auxiliary table. Entries already above a limit remain readable and available to export. A write that grows the affected usage can be refused. The 30-day browsing window does not purge history. Owner backups still include retained revisions.

## Stage an invited cohort

Use a dedicated Worker, D1 database, private R2 Standard bucket, OAuth KV namespace, and cosine Vectorize index with 1,024 dimensions. Storage and operation counters assume each R2 bucket and Vectorize index has one owning D1 ledger. Verify public access is disabled for R2 and inventory any existing objects or vectors that lack matching rows before enabling a managed cohort. Keep Stripe in test mode on synthetic staging and omit it for the hosted Free rollout.

Set the email sign-in bindings described in the [deployment guide](../README.md#sign-in-by-email-for-an-invited-test). Apply migrations before activating the Worker. Run `node scripts/check-free-tier-config.mjs <wrangler.json>` against the deployment config. Add expiring `signup_invites` for approved addresses only. The browser signup and OAuth approval use the same database transaction to reserve a slot, create the vault and its Free plan, and redeem the invite. Existing private Personal plans retain a slot for a future downgrade. Existing legacy vaults can continue signing in. `UAM_SIGNUP_LIMIT` still limits total private vaults when configured.

| Worker variable | Example for a five-vault trial on Workers Paid | Enforcement |
| --- | ---: | --- |
| `UAM_FREE_VAULT_LIMIT` | `5` | Shared admission ceiling. Set `0` to pause new Free admission. |
| `UAM_FREE_REQUESTS_PER_DAY` | `8000` | Shared authenticated Free vault activity per UTC day. MCP batches are charged per message. |
| `UAM_FREE_REQUESTS_PER_VAULT_PER_DAY` | `800` | Per-vault ceiling within the same activity pool. |
| `UAM_FREE_SEARCHES_PER_DAY` | `500` | Shared daily capacity across MCP keyword and evidence searches and vault searches. A full daily pool does not consume the vault’s monthly search allowance. |
| `UAM_FREE_ATTACHMENT_POOL_BYTES` | `8000000000` | Shared bytes for published attachments, staging, and objects pending physical deletion. |
| `UAM_FREE_ATTACHMENT_POOL_OBJECTS` | `10000` | Shared R2 object reservations. |
| `UAM_FREE_R2_PUTS_PER_MONTH` | `10000` | Shared R2 upload attempts per UTC month. |
| `UAM_FREE_R2_READS_PER_MONTH` | `50000` | Shared R2 download and export reads per UTC month. |
| `UAM_EMBEDDING_BYTES_PER_DAY` | `3000000` | Shared UTF-8 input budget across indexing and hybrid search per UTC day. Reconcile with Workers AI neurons. |
| `UAM_VECTOR_PASSAGE_LIMIT` | `25000` | Reserved and materialized passages in the dedicated index. Keyword evidence remains available when a new revision is waiting for capacity. |
| `UAM_VECTOR_QUERIES_PER_MONTH` | `10000` | Shared index query attempts per UTC month. Reconcile with queried dimensions. |
| `UAM_INDEX_JOBS_PER_TICK` | `4` | Conservative index concurrency with a once-per-minute cron. |

The example reserves 7.5 GB for five full attachment allowances and leaves 0.5 GB in the bucket pool for concurrent staging. The 25,000-passage index and 10,000 searches correspond to approximately 35.84 million queried dimensions under Cloudflare’s published formula. Long notes may require multiple passages, so count indexed passages and pending jobs before raising the cohort size. On Workers Free, Vectorize’s storage allowance fits only 4,882 vectors at 1,024 dimensions and one D1 database is limited to 500 MB. D1 charges for scanned rows and indexed writes, including operations that return few results. Use the example as a staging configuration and size production from observed traffic and the account’s other workloads. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/) · [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

## Verify capacity before expanding

1. Admit competing invites at the last slot by browser and OAuth. Confirm one enrollment and one redeemed invite, with the losing invite preserved. Verify an existing owner can still sign in at the cap.
2. Fill a disposable vault to 5,000 notes across three spaces, import attachments concurrently, and edit and archive notes while indexing. Exercise concurrent searches for common keywords, rare terms, and graph relationships. Check lexical fallback during index delay and after exhausting the semantic budget. Test data access, export, and revocation with scoped credentials.
3. Run `node scripts/pilot-load.mjs free` after building the Worker. Record hosted D1 rows read and written, database size, p95 request latency, R2 bytes and operations, Workers AI neurons, Vectorize dimensions, index queue age, and 429 and 503 rates. Keep D1 Time Travel bookmarks and rehearse [encrypted recovery](recovery.md) into an isolated target. Use `--encrypted-scratch` when a full export exceeds the default 64 MiB input limit, and verify every retained attachment’s hash before switching traffic.
4. Set account budget alerts and inspect usage by product. Protect anonymous endpoints with appropriate Cloudflare rate limiting and keep exponential client backoff. Worker requests and authentication work can reach Cloudflare before the authenticated UAM counters. Background jobs, legacy traffic, and other applications also draw on account usage. Cloudflare account budget alerts notify operators and product-level enforcement varies. [Cloudflare spend management](https://developers.cloudflare.com/billing/manage/spend-management/)

These queries report counts without printing vault content or email addresses. Compare `hosted_usage` with Cloudflare metrics because reservations charge attempts before calling the provider.

```sql
SELECT plan, count(*) AS vaults FROM vault_entitlements GROUP BY plan;
SELECT sum(content_bytes + change_bytes) AS logical_bytes, max(content_bytes + change_bytes) AS max_vault_bytes
  FROM free_vault_storage;
SELECT count(*) AS objects, sum(byte_size) AS reserved_bytes FROM portability_assets;
SELECT count(*) AS passages, sum(materialized_at IS NULL) AS pending FROM evidence_passages;
SELECT resource, period, used FROM hosted_usage
  WHERE resource NOT LIKE 'free_requests:%' ORDER BY period DESC, resource;
```

## Hosted staging rehearsal

| Synthetic cohort | Stored data | HTTP results |
| --- | --- | --- |
| 100 representative vaults | 50,000 notes and 5 GB of private attachments | 512 checks passed. Steady traffic offered at 8 requests/sec had 1.34 s p95. The 100-request burst ran with up to 25 requests in flight and had 1.63 s p95. |
| Five vaults at the advertised limits | 5,000 active notes, three spaces, and 1.5 GB of private attachments per vault | After the search fixes, all 100 steady requests and 50 burst requests passed. p95 was 1.76 s at 8 requests/sec offered and 1.37 s in the burst with up to 20 in flight. |

The first full-vault search runs hit D1’s resource protection and returned 503s. The follow-up forced SQLite to match the text index before ranking candidate records. Evidence hydration now fetches selected matches by primary key instead of scanning an entire space. An independent search-only replay passed 24 of 24 at 8 requests/sec offered, with 1.03 s p95. All five full vaults rejected a 5,001st note, a fourth space, and an attachment beyond the storage limit. Each still accepted a note edit and returned an existing attachment to its owner. The staging metrics are end-to-end and depend on note size, search terms, index coverage, geography, and concurrency. [D1 resource errors](https://developers.cloudflare.com/d1/observability/debug-d1/)

The 100-vault HTTP workload ran while evidence retrieval used keyword fallback. A separate hosted hybrid check ran after vectors materialized. All 12 sampled records returned hybrid evidence with quotations that matched the current revisions at the reported offsets.

The 100-vault recovery test restored about 666 MB of D1 data into a separate database. The provider import took 57 seconds end to end and returned 50,048 notes. Copying and verifying the 500 private R2 objects took 97 seconds. The restored Worker accepted a fresh, scoped credential, rejected an old bearer, and returned an attachment with the expected SHA-256. The rehearsal also checked that a revoked space, deleted records, and old email sessions stayed absent and that a surviving owner retained the newer read-only grant.

## Pause and recover

Set `UAM_FREE_VAULT_LIMIT=0` and deploy the current Worker config to halt admission while keeping quotas for enrolled vaults. Keep D1, OAuth KV, and the private R2 bucket during rollbacks. Set the semantic budgets to `0` to pause new semantic work while leaving keyword search available. If an expired staging upload still has object reservations, drain the Worker and confirm the upload can no longer write to R2 before marking it expired. The cleanup job frees the reservations after deleting the objects. Inspect account usage and application counters before reopening enrollment.
