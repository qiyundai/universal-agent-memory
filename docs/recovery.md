# Back up and recover a vault

The recovery tool encrypts a logical D1 export with AES-256-GCM. It authenticates the source database ID, capture time, and migration history. Email sessions, sign-in challenges, and signup invites are excluded, and the tool never copies the OAuth KV namespace. Keep the archive and the random 32-byte recovery key in separate private storage.

## Capture

Use an operator-only encrypted volume for temporary files. By default, Wrangler writes a temporary SQL export beside the archive and the tool reads up to 64 MiB into memory. Check that location after an interrupted capture. Use an encrypted scratch directory for larger exports. [D1 export documentation](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Use PowerShell 7 and the database’s exact name from its Wrangler configuration. Use `--mode local` for a fictional local rehearsal with a fixture owner email and project grant. Use `--mode remote` to capture a hosted source you administer.

```powershell
$env:UAM_RECOVERY_KEY = Read-Host -MaskInput '32-byte recovery key in hexadecimal'
$uamConfig = Read-Host 'Path to the source Wrangler configuration'
$uamSource = Read-Host 'Exact source database name'
$uamArchive = Read-Host 'Absolute path for the new archive'
npm run recovery -- snapshot --config $uamConfig --database $uamSource --mode local --output $uamArchive
Remove-Item Env:UAM_RECOVERY_KEY
```

## Larger databases

Pass `--encrypted-scratch` to both `snapshot` and `prepare` to use disk-backed recovery. Choose an existing, operator-only directory on a volume protected by your operating system. Allow space for the export, both SQLite copies and their journals, and the prepared SQL. The tool removes temporary working files when it finishes. Check for an abandoned `uam-recovery-*` directory after an interruption and remove it before reusing the volume.

Use the same archive format and recovery key for both captures. The disk-backed path authenticates each archive before SQLite loads it. It checks the size of the input and prepared files against D1’s 5 GiB bulk-import limit and rejects SQL statements above 100 KB. If a file or statement exceeds those bounds, use a separate reviewed D1 restore procedure. [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

For a hosted capture, use the exact database name from the Wrangler configuration. A running export blocks requests to that D1 database, so schedule the captures during an appropriate maintenance window. [D1 export API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/)

```powershell
$env:UAM_RECOVERY_KEY = Read-Host -MaskInput '32-byte recovery key in hexadecimal'
$uamConfig = Read-Host 'Path to the source Wrangler configuration'
$uamSource = Read-Host 'Exact source database name'
$uamScratch = Read-Host 'Path to an existing operator-only encrypted directory'
$uamArchive = Read-Host 'Absolute path for the new archive'
npm run recovery -- snapshot --config $uamConfig --database $uamSource --mode remote --output $uamArchive --encrypted-scratch $uamScratch
Remove-Item Env:UAM_RECOVERY_KEY
```

After capturing the newer controls, prepare both archives and put the plaintext output and attachment manifest inside the encrypted directory.

```powershell
$env:UAM_RECOVERY_KEY = Read-Host -MaskInput '32-byte recovery key in hexadecimal'
$uamBackup = Read-Host 'Path to the older archive'
$uamCurrent = Read-Host 'Path to the newer archive'
$uamTargetId = Read-Host 'UUID of the empty target D1 database'
$uamRestore = Join-Path $uamScratch 'restore.sql'
$uamManifest = Join-Path $uamScratch 'attachments.json'
npm run recovery -- prepare --backup $uamBackup --current $uamCurrent --target-database-id $uamTargetId --output $uamRestore --attachment-manifest $uamManifest --encrypted-scratch $uamScratch
Remove-Item Env:UAM_RECOVERY_KEY
```

## Rehearse in isolation

1. Pause source writes. Capture a second archive from the same source database and mode after the backup. The tool requires a newer, trusted capture. If current ownership and deletions cannot be established, keep the archives isolated.
2. Create a distinct, empty D1 database for the rehearsal and note its UUID. Prepare the SQL. Review the printed target UUID and migration before using the output. Add `--encrypted-scratch` as shown above if either archive exceeds 64 MiB.

   ```powershell
   $env:UAM_RECOVERY_KEY = Read-Host -MaskInput '32-byte recovery key in hexadecimal'
   $uamBackup = Read-Host 'Path to the older archive'
   $uamCurrent = Read-Host 'Path to the newer archive'
   $uamTargetId = Read-Host 'UUID of the empty target D1 database'
   $uamRestore = Read-Host 'Path for the new temporary SQL on the protected volume'
   npm run recovery -- prepare --backup $uamBackup --current $uamCurrent --target-database-id $uamTargetId --output $uamRestore
   Remove-Item Env:UAM_RECOVERY_KEY
   ```

3. Point a separate, private Worker configuration at the empty D1 database. Give it a fresh OAuth KV namespace for each enabled issuer and use a fresh email sign-in secret if email login is enabled. Verify the target UUID, apply migrations through `targetMigration` in the report, and import the prepared SQL into that isolated database. The SQL checks that application tables are empty. Discard the isolated target and start over if any import statement fails.
4. Verify that a retained owner signs in again, sees only currently authorized projects, and can open earlier revisions and search restored notes. Check that deleted notes and revoked owners stay absent, and that old sessions and connection credentials fail. Create fresh grants only after owner approval. Remove temporary plaintext SQL after the rehearsal.

The backup supplies earlier revisions of surviving notes. The newer capture controls which vaults, projects, owners, and notes survive. If a note is absent from the newer capture, recovery omits it even if the older archive contains it. Newly created notes after the backup are outside that backup; the report counts newer recorded changes so operators can see which interval requires review. The target rebuilds its search index from retained notes. Recovery does not run migrations against the source, apply SQL automatically, or switch traffic to the rehearsal database.

Team recovery keeps the intersection of membership and space grants in the backup and the newer capture, at the more restrictive role. Existing team data requires at least one retained owner. If ownership changed since the backup and no owner survives both captures, take a newer backup. The restored vault requires new agent credentials.

When the backup contains retained attachments, add `--attachment-manifest` with a new path on the protected volume. The manifest lists the required R2 object keys, expected sizes and SHA-256 checksums. Restore those objects to a separate private R2 bucket and verify each size and checksum before making the rehearsal Worker available. D1 holds the attachment references, and the R2 objects need their own backup.
