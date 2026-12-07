# Import selected memories

Open **Import memories** from the workspace menu. Choose the files and select a destination you own, such as Personal or a project. The preview shows each note so you can edit its title and Markdown or leave it unchecked. **Save selected notes** commits the entries you chose.

The importer accepts up to 12 entries in one UTF-8 upload, with a 512 KiB upload limit and up to 24,000 characters per note. Each Markdown (`.md`, `.markdown`) or text (`.txt`) file becomes one note. A JSON memory export can supply an array directly or under `memories`. Each entry can be a string or an object with `title`, `markdown`, and optional `sources`.

```json
{
  "memories": [
    {
      "title": "Bench review",
      "markdown": "The next Harbor Sketch trial uses the tabletop display.",
      "sources": [{ "label": "Fictional bench notes", "url": "https://example.invalid/bench" }]
    }
  ]
}
```

The preview flags existing and repeated notes in the selected destination. A commit checks again for notes with the same origin or content. Resending the same approved selection keeps one record per entry in that space.

Imported files appear in the destination’s `imports/` folder. **Details → Properties** shows the original filename and import time. Existing source links remain attached, and the export manifest includes the same provenance. An authorized memory key can retrieve the imported notes from their destination.
