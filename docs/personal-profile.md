# Reuse verified details across projects

Open **Personal profile** in the vault’s workspace menu. Each field has a stable key, label, and value. You can add a source label and link, for example the registry page that supports a registration number.

Save the field, review the saved value, and select **Verify saved value** when it is ready for an assistant. A correction saves a private revision. Verify that revision to make it available again. **Make private** withdraws the current value from profile lookups. Previous revisions remain visible to the owner.

## Connect an assistant

Under **Manage profile keys**, create a key for the assistant you want to authorize. The key can retrieve verified profile fields one request at a time. Project connections use their own keys. Replace or revoke a profile key from the same screen.

For Codex, use the Personal space ID from the vault URL and generate the configuration and guidance blocks. Use the same profile key in each project where you want that profile available.

```powershell
npm run --silent codex:setup -- --profile --url https://vault.example.com/mcp --space 12345678-90ab-4cde-81ab-1234567890ab
```

Add the configuration and guidance alongside any existing project connection. Set the generated `UAM_PROFILE_TOKEN_…` variable in the Codex launch environment with the profile key. See [Codex setup](codex-setup.md) for the credential and trusted project steps.

In ordinary form work, ask for the fields you want entered. The client retrieves the selected values and sources when needed. `read_profile_fields` accepts up to eight keys. `find_profile_fields` finds specific verified labels or keys for custom preferences and returns only their names.

## Export

An owner export that includes the Personal space includes the current fields as Markdown and lists their source links, revisions, and verification times in the manifest.

## Fictional trial results

On December 7, 2026, fresh signed-in Codex sessions completed two local Markdown form previews. Each temporary project had its own project key and shared a separate read-only key for the fictional profile.

| Ordinary request | Observed result |
| --- | --- |
| Complete a vendor registration preview | Requested only `full_name` and `business_registration_number`. The saved preview included the registration source. |
| Complete a mailing contact preview | Requested only `mailing_address` and `phone`. The saved preview contained both fields. |
| Answer an unrelated arithmetic question | Made zero profile calls. |

Neither form session wrote profile values to project memory. The local suite also exercised draft exclusion, re-verification after edits, separate tenant access, key revocation, and Personal-space export.
