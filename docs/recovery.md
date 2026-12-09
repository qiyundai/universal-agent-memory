# Back up and recover a vault

The recovery tool encrypts a logical D1 export with AES-256-GCM. It authenticates the source database ID, capture time, and migration history. Email sessions, sign-in challenges, and signup invites are excluded, and the tool never copies the OAuth KV namespace. Keep the archive and the random 32-byte recovery key in separate private storage.

## Capture

Use an operator-only encrypted volume for both the archive and temporary files. Wrangler writes a temporary plaintext SQL export beside the archive, and the tool removes it when it finishes. Check that location after an interrupted capture. The tool supports data exports up to 64 MiB. [D1 export documentation](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Use PowerShell 7 and the database’s exact name from its Wrangler configuration. Use `--mode local` for a fictional local rehearsal with a fixture owner email and project grant. Use `--mode remote` to capture a hosted source you administer.

```powershell
$env:UAM_RECOVERY_KEY = Read-Host -MaskInput '32-byte recovery key in hexadecimal'
$uamConfig = Read-Host 'Path to the source Wrangler configuration'
$uamSource = Read-Host 'Exact source database name'
$uamArchive = Read-Host 'Absolute path for the new archive'
npm run recovery -- snapshot --config $uamConfig --database $uamSource --mode local --output $uamArchive
Remove-Item Env:UAM_RECOVERY_KEY
```

## Rehearse in isolation

1. Pause source writes. Capture a second archive from the same source database and mode after the backup. The tool requires a newer, trusted capture. If current ownership and deletions cannot be established, keep the archives isolated.
2. Create a distinct, empty D1 database for the rehearsal and note its UUID. Prepare the SQL. Review the printed target UUID and migration before using the output.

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
