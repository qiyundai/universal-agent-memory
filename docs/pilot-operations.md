# Measure and operate the hosted pilot

## Limits and owner visibility

Each vault starts with 8 MiB for UTF-8 note and profile revisions. That includes earlier revisions, titles, paths, tags, provenance, and structured review fields. The fictional export test produced a 4.7 MiB ZIP for 322 notes. Use the 8 MiB limit for the fictional pilot and adjust after measuring real hosted storage. The counter tracks vault content. Cloudflare also bills for database storage used by indexes and other internal data.

Authenticated file, MCP, and source requests share a provisional limit of 120 per UTC minute. One D1 update reserves each request against the vault's counter. Over-limit requests receive HTTP 429 and a retry hint. Writes that exceed the storage cap fail without committing. Owners can inspect both counters in **Vault data**, even when the vault request limit is full. The IP-based limit continues to cover unauthenticated traffic.

In a local Worker test, four of twelve concurrent searches passed when the test limit was four. One of three concurrent writes fit a 2,000-byte allowance. The accepted revision consumed 1,715 bytes. Deleting that record returned those bytes to the vault's allowance.

## Measure the fictional hosted run

Use the dedicated D1 database, the same Worker version throughout the run, and its fictional vaults. Record start and end timestamps. Open a note, search, write several revisions, refresh a note source, complete one checkup, download a ZIP, and run the encrypted backup and restore procedure. Repeat with a second owner to capture expected usage for each scope.

Read these counters before and after the run. Keep the results in the private pilot evidence. The query returns opaque IDs and numbers.

```sql
SELECT u.vault_id, u.content_bytes, u.content_limit_bytes, coalesce(s.revisions, 0) AS revisions,
       u.requests, u.searches, u.syncs, u.checkups, u.exports
FROM vault_usage u LEFT JOIN vault_revision_storage s USING (vault_id)
ORDER BY u.vault_id;
```

Request-class counters record admitted attempts. For completed checkups and successful refreshes, verify the owner-visible status during the run. Record archive bytes and timings from the recovery command. [Recovery procedure](recovery.md)

In Cloudflare's dashboard, record Worker requests and CPU milliseconds and D1 rows read, rows written, and stored bytes for that interval. Track encrypted backup storage separately. For per-account cost, measure each workload in isolation and record the associated change in usage. Apply current unit rates and included usage, then allocate shared fixed costs separately. Cross-check against the billing dashboard before selecting paid limits. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 pricing and usage metrics](https://developers.cloudflare.com/d1/platform/pricing/)

The hosted Worker uses D1 and a rate-limit binding. It uses full-text search and stored graph edges, with no model or vector binding. Verify the deployed version's bindings and outbound calls during the fictional run. Model subscriptions and calls inside users' assistant clients stay separate from the vault bill.

## Monitor health and errors

Set an uptime alert for `GET /health` against the fictional Worker. The endpoint checks D1 readiness and returns only a status. Confirm the alert reaches the authorized operator when the isolated test target returns HTTP 503. Cloudflare's Health Checks notifications are one option when the account plan supports them. [Cloudflare health notifications](https://developers.cloudflare.com/health-checks/how-to/health-checks-notifications/)

The hosted configuration opts into Cloudflare Workers Issues and application logs with query strings redacted, invocation logging disabled, and tracing disabled. The application logs fixed error events and error types. In Cloudflare, set an occurrence alert for the pilot Worker and choose the owner's private operational destination. Inspect a fictional alert before routing it. The alert must contain only the service, status or error type, count, and time. Keep any richer diagnostic context in the private Cloudflare account. [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/) · [Issue alert setup](https://developers.cloudflare.com/workers/observability/issues/automations/)

Record the observed hosted cost, final limits, and alert delivery in the pilot evidence before paid onboarding.
