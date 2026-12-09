# UAM competitive pilot

Use a staging Worker with disposable test accounts, a separate D1 database, and a private R2 bucket. Apply migrations before starting verification. The production workflow applies migrations and deploys on merges to the default branch. Review this pilot in draft and enable features in staging first.

## Staging

| Configuration | Purpose |
| --- | --- |
| `UAM_TEAMS=enabled` and `UAM_TEAM_STAFF` | Enable team routes and credentials for the comma-separated verified staff email addresses. |
| `UAM_PILOT_VAULTS` | Comma-separated private or organization vault UUIDs approved for entity claims and hybrid indexing. Private vault owners on this list can open `/vault/billing`. |
| `UAM_EMBEDDINGS` and `UAM_VECTORS` | Bind Workers AI and a cosine Vectorize index with 1,024 dimensions. Enable a once-per-minute scheduled event for the durable D1 index queue. |
| `UAM_INDEX_JOBS_PER_TICK` | Optional integer between 1 and 64. Start at the default of 8 and raise it in staging after checking Worker and provider limits. |
| `PORTABILITY_BUCKET` | Bind a private R2 bucket for staged migration uploads and published attachments. |
| `UAM_BILLING=test` | Enable test-mode Checkout and `POST /billing/stripe-test-webhook`. Configure `STRIPE_TEST_SECRET`, `STRIPE_TEST_WEBHOOK_SECRET`, `STRIPE_TEST_MONTHLY_PRICE`, and `STRIPE_TEST_YEARLY_PRICE` using staging secrets and test prices. |

Create two isolated individual vaults and one team with two spaces. Add the intended staff users, then exercise agent OAuth and bearer connections from each space. Downgrade and remove a member while an OAuth access and refresh token exist. Verify that workspace listing, evidence, attachment downloads, reviews, and exports obey the current grants. Confirm the private vaults are absent from team exports.

Open **Teams** from the vault menu. Each invited user needs an existing staff account. Send the one-time invitation link to the verified address. It expires in seven days and starts with read access to the selected space. Team administrators manage membership and space grants. Reading and editing content requires a separate space grant, and managers can review changes, approve decisions, and export the spaces they manage. Team removal also revokes the member’s team connectors.

Open **Pilot plans** at `/vault/billing` to activate the Free pilot for an eligible private vault. Personal checkout and webhook reconciliation use Stripe test mode. One checkout reservation per vault prevents concurrent monthly and annual checkout. Team caps are set explicitly by staff in `vault_entitlements`. Keep quota rows during rollback unless reverting quota enforcement is the goal. The history window limits browsing and portable history. The original owner-authorized backup export retains stored revisions for data recovery.

The search evidence tool accepts `space_id`, `query`, optional `limit`, `include_related`, `mode`, and `token_budget`. Each quotation identifies the precise record revision and UTF-16 offsets. The budget estimates the evidence array from UTF-8 size. Use model-provider usage for billed comparisons. Hybrid requests combine eligible current vectors with lexical results during backfill, and fall back to lexical results when current vectors or the service are unavailable. Review agent-proposed entity claims at `/vault/entities?space=<space-id>`.

## Verification and rollback

Run `npm run check` and the Windows onboarding logic test. Run `node scripts/pilot-load.mjs` after building the Worker for lexical search at the proposed note counts. Record actual D1 reads and writes, R2 bytes and request counts, vector dimensions and queries, embedding usage, queue age, error counts, and cold and warm search latency in staging. Report local latency and bytes separately from hosted measurements and price inputs. Load-test hosted attachment storage and vector capacity against real staging limits before public enrollment.

Apply a fixture change during index backfill, then verify returned quotes contain only current revisions. The index job stores `submitted_at` when Vectorize accepts the write. D1 publishes `materialized_at` for the revision's passages together after Vectorize returns every expected ID. Scheduled jobs poll without embedding again and retry missing IDs after 15 minutes. Existing passages are rechecked on upgrade. Compare the record's `updated_at` with `materialized_at` for index latency, and run a hybrid query with different wording to measure end-to-end retrieval.

Unset the pilot vault list to disable further embedding jobs and the pilot retrieval and billing surfaces. Unset the team flag to disable team routes and agent authorization. Keep the database and attachment bucket during rollback. Test restore against the current membership and revocation state before enabling the restored Worker.
