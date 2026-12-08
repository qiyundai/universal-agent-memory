# Import selected memories

Open **Import memories** from the vault menu. Choose the files and a destination you own. Preview the notes, edit their titles or Markdown, and select **Save selected notes** when they are ready.

An upload can contain up to 12 notes and 512 KiB of UTF-8 files. Each Markdown or text file becomes one note. A JSON export can contain an array directly or under `memories`. Each entry can be a string or an object with `title`, `markdown`, and optional `sources`.

```json
{
  "memories": [
    {
      "title": "Bench review",
      "markdown": "The next trial uses the tabletop display.",
      "sources": [{ "label": "Bench notes", "url": "https://example.invalid/bench" }]
    }
  ]
}
```

The preview marks duplicate notes in the destination or in the same upload. Saving checks again for duplicates, including after edits and retries. A skipped entry leaves the existing note untouched.

Imported notes appear in the destination's `imports/` folder. Open **Details → Properties** to see the source filename and import date. Source links stay attached, and the vault export includes the same provenance.
