# Back up and recover the hosted vault

## Schedule and access

Cloudflare D1 Time Travel keeps automatic minute-level history for 7 days on Free and 30 days on Paid. Use it to identify a recovery point. Its in-place restore can bring back deleted data and revoked access, so recover to an isolated database with the procedure below before reopening access. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

The pilot operator captures an encrypted logical backup daily and before applying migrations. Keep rolling logical backups for 7 days in owner-approved private storage with expiry enabled. Verify each day's latest archive timestamp and investigate a missed run before accepting additional data. D1 encrypts stored data and network traffic. The recovery command also encrypts the logical archive with AES-256-GCM and authenticates its database ID, timestamp, and schema. [D1 data security](https://developers.cloudflare.com/d1/reference/data-security/)

Limit D1 export and recovery access to authorized pilot operators. Store the randomly generated 32-byte recovery key separately in the owner's credential manager. Keep the checkout and each archive's migration revision together in the recovery log. Run on an encrypted volume in a directory accessible only to the operator. Wrangler briefly writes a plaintext dump there and the tool removes it upon exit. The prepared restore is also plaintext and must stay on that volume until it is removed.

## Capture a backup

Use PowerShell 7 from the repository root. Read the recovery key as 64 hexadecimal characters from credential storage. Set the output to a new file in your protected backup directory. The command prints the database UUID, capture time, schema hash, and encrypted size.

```powershell
$env:UAM_RECOVERY_KEY = Read-Host -MaskInput 'Recovery key'
$uamBackup = Read-Host 'Absolute path for the new archive'
npm run recovery '--' snapshot --config wrangler.trial.jsonc --database universal-agent-memory-pilot --mode remote --output $uamBackup
Remove-Item Env:UAM_RECOVERY_KEY
```

For a local drill, use an isolated Wrangler checkout, a generated fixture database, and `--mode local`. The recovery tool accepts logical exports up to 64 MiB. Test backup size against that limit before expanding the pilot. It backs up the vault's data tables and rebuilds the full-text search index on restore. [D1 export options](https://developers.cloudflare.com/d1/wrangler-commands/#d1-export)

## Restore into an isolated database

1. Pause writes and refresh jobs. Record the incident time and choose a backup taken before the problem. Capture the source again to record current account membership, revocations, and deletions. Use a trusted capture of the same database from after the backup. Keep the recovered system isolated if current controls are unavailable or their integrity is uncertain.
2. Make the plan from the current checkout using the same recovery key for both captures. The tool can read an earlier backup from that checkout's migration history. It first applies the intervening migrations in memory, then reconciles the result against the newer capture from the current schema. The older archive supplies the recovered content. The newer capture controls which accounts, records, and grants survive. The plan invalidates existing agent and note-source keys and discards pending invitations.

   ```powershell
   $env:UAM_RECOVERY_KEY = Read-Host -MaskInput 'Recovery key'
   $uamCurrent = Read-Host 'Path to the newer archive from the same database'
   $uamRestore = Read-Host 'Absolute path for the temporary restore SQL'
   npm run recovery '--' prepare --backup $uamBackup --current $uamCurrent --output $uamRestore
   Remove-Item Env:UAM_RECOVERY_KEY
   ```

3. Create a fresh D1 database and copy the hosted Wrangler configuration into a separate file. Set its Worker name and D1 name and UUID to the isolated resources. Verify the target UUID and keep public access closed. Apply the migrations through the `targetMigration` printed by the plan, then import the prepared file into the empty database.

   ```powershell
   $uamRecoveryConfig = Read-Host 'Path to the isolated Worker configuration'
   $uamRecoveryDatabase = Read-Host 'Exact name of the empty target database'
   npx wrangler d1 info $uamRecoveryDatabase --config $uamRecoveryConfig
   npx wrangler d1 migrations apply $uamRecoveryDatabase --remote --config $uamRecoveryConfig
   npx wrangler d1 execute $uamRecoveryDatabase --remote --config $uamRecoveryConfig --file $uamRestore
   ```

4. Check that an authorized owner sees the expected record IDs, revision history, connected-note links, and paused checkup. Check search and review settings. Confirm a second owner's account is isolated, old keys fail, and deleted or withdrawn content is absent from search, history, and export. Rotate only the source and agent keys the owner still authorizes.
5. Log preparation time, import time, and time from declaring a restore to the first successful owner and agent checks. Log the gap between snapshots and compare against any writes after the newer capture. The tool's `newerRecordedChanges` counts change-log entries after the backup watermark. This is one measure of potential data loss and does not count every account setting or connection change. Remove the temporary SQL and retain only the encrypted captures and the content-free drill log.

Use this procedure with fictional data through Cloudflare Access and MCP before onboarding private data. Use the same checks before connecting a recovered database to the hosted pilot.
