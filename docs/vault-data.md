# Export and delete your vault

Open **Vault data** from the explorer's space menu. Choose **Entire vault** or the current space, then download the ZIP. Choose **Include revision history** to keep earlier versions alongside the current files. Extract the ZIP with your operating system and open the Markdown files in any editor. The archive contains your notes and, if you include your Personal space, your profile fields.

| Archive entry | Contents |
| --- | --- |
| `spaces/<space-id>/<path>` | Current Markdown at its original relative path |
| `profile/<space-id>/field-<field-key>.md` | Current profile fields |
| `manifest.json` | Record IDs, versions, paths, source references, and graph edges, with a filename for each item |
| `history/spaces/<space-id>/<record-id>/revision-<number>.md` | Earlier note versions, with original paths and source references in `manifest.json` |
| `history/profile/<space-id>/<field-key>/revision-<number>.md` | Earlier profile field versions |

The archive opens without a vault login. Links to other exported notes can be resolved from the file paths or the manifest. Web links still go to their original sites. Keep the ZIP in private storage if it includes personal fields or other sensitive material.

## Delete the vault

Download any copy you wish to keep. In **Vault data**, type `DELETE` and select **Delete vault**. This removes the live vault and its spaces, checkup evidence, mirrored notes, and search entries. Existing agent and source keys immediately lose access. The owner needs a fresh invitation to create another vault. Use Notion and Obsidian to manage the original source files.

Encrypted logical backups expire after 7 days. Cloudflare D1 recovery history expires after 7 days on Free or 30 days on Paid. A recovery imports into an isolated database and reconciles with a newer trusted capture that excludes deleted vaults. The operator verifies the deleted owner and old keys remain unable to sign in before reopening. [Recovery runbook](recovery.md) · [D1 retention](https://developers.cloudflare.com/d1/reference/time-travel/)
