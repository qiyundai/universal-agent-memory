# Move knowledge into or out of UAM

Open **Import memories** and select the destination space. For Notion, export as **Markdown & CSV** with subpages and files included. For Obsidian, choose the vault folder or ZIP it and upload the archive. The Markdown option takes the same folder or ZIP structure. Review the proposed paths, attachments, and unresolved links before importing the selected notes. Pending reviews remain available for 24 hours. [Notion export instructions](https://www.notion.com/help/export-your-content)

An upload accepts up to 24 MiB, 32 MiB expanded, 2,000 archive entries, and 12 MiB per file. Split larger archives into coherent folders so relative links stay together. Notion CSV is retained as fenced Markdown. Obsidian YAML frontmatter remains in the note. Import review reports notes over 24,000 characters, unsupported encodings, and links it could not resolve. Plugin settings, Notion formulas, database views, and proprietary revision history are outside these knowledge exports.

Under **Export options**, download a portable archive of one space, optionally with its retained revision history. Most downloads are ZIP. Large downloads use TAR. Extract the files and open the folder as an Obsidian vault. The `.uam` directory carries the record, attachment, relationship, and history metadata. For larger vaults, `manifest.json` lists the files containing this metadata. A fresh import rebuilds the note graph from Markdown links. The metadata also preserves typed relationships and revisions for inspection.

## Verify copies kept by another store

A receiving store can keep copies of Markdown records and verify them with the publisher before including them in recall. Store each copy with its publisher endpoint, space ID, record ID, and revision. The receiver needs a credential with read access to that space.

Call `check_memory_revisions` over MCP with `space_id` and up to 100 `record_ids`. Supply an empty `known_revisions` array to fetch initial copies, or populate it with `{ "record_id": "…", "revision": 1 }` entries for copies you already hold. The result contains one row per distinct requested ID. An available row has `status: "available"` and the current `revision`. Its `record` contains `id`, `space_id`, `path`, `title`, `markdown`, `revision`, and the `active` or `approved` status when the source revision is newer than the one supplied or the request supplies no revision for that ID. Omitting the entire `known_revisions` field requests revision metadata only.

Before using an available copy, match the source space, record ID, and revision. Apply a newer body atomically and keep any newer revision already committed by a concurrent refresh. A row with `status: "unavailable"`, an invalid reply, a lower source revision, or a failed request means the receiver should withhold the copy. Keep credentials separate from persisted note data.

The local [portable correction trial](../scripts/portable-correction-trial.mjs) exercises an import, a source edit, and recall from two fresh MCP clients.

### Refresh local search from changes

Call `read_memory_changes` with `space_id` to capture a checkpoint before importing copies. Pass that checkpoint as `after` to read change notices. Pass an explicit `null` to start at the beginning of the retained journal. A page contains `changes`, `cursor`, `through`, and `has_more`. When `has_more` is true, continue with the returned `cursor` as `after` and the same `through`. Treat cursor values as opaque. Each notice gives the `record_id` and `revision` of an event in the authorized space. A record may appear more than once. The feed includes metadata for archives and deletions.

Check the current revisions for changed IDs that the receiver has copied. Set `include_cursor: true` to get a cursor from the same publisher snapshot as the revision results and changed bodies. Pass that cursor as `witness` on subsequent checks and feed pages to confirm that the publisher still recognizes the state used for those copies. Commit each applied page together with its local search updates and checkpoint. Withhold local search results when access, continuity, or coverage through the verified cursor cannot be established. A `cursor_reset_required` error calls for fresh verification of the selected copies against the restored source. Resetting a cursor alone cannot verify existing copies.

The reference receiver's `beginFollowing()` captures the checkpoint. Its `searchCopiedNotes(query)` returns `complete` with the results. When enabled on an existing receiver, it revalidates the previously copied IDs before serving search results. The incremental path fetches bodies only for changed copies. The publisher provides space-wide change metadata to readers of that space, and the receiver keeps its explicitly imported set.

## Pilot configuration and recovery

Bind a private Cloudflare R2 bucket as `PORTABILITY_BUCKET` on each environment that enables archive import and export. Keep the bucket private. Archive uploads in hosted environments are restricted to vaults or organizations in `UAM_PILOT_VAULTS`. Users download through the authenticated vault route, and a space manager can remove attachments under **Import memories → Manage attachments**. Configure a periodic Worker cleanup invocation for expired previews and unpublished objects. The application also cleans up when imports are staged or discarded.

The D1 recovery snapshot records published attachment object keys, lengths, and SHA-256 hashes. Keep a corresponding authenticated backup of those private R2 objects. Rehearse recovery in a separate private bucket with the same object keys. Compare the size and SHA-256 of each restored object against its published D1 row before attaching the bucket, then verify a download and space permissions on the isolated Worker. Derived indexes can be rebuilt separately from the restored Markdown. [Restore drill](./recovery.md)
