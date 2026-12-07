# Connect notes to a project

Choose the project in the vault, then open **Note sources**. The project’s agent keys can read its connected notes and follow their links. Owners manage the source and its refresh key. Personal profile keys have separate access.

## Notion

1. Create an internal Notion connection with **Read content** capability and share the pages you want to use. The pilot selection lists individual pages, including pages in a database. [Notion connection setup](https://developers.notion.com/guides/connections-and-tokens/internal-connections)
2. In **Connect Notion**, name the source and enter the selected page links or IDs. Copy the refresh key shown once.
3. From the app checkout on the computer that will refresh the source, enter the two keys and run the command shown in the vault.

```powershell
$env:UAM_NOTION_TOKEN = Read-Host -MaskInput 'Notion connection token'
$env:UAM_SOURCE_KEY = Read-Host -MaskInput 'Vault refresh key'
npm run notes:sync -- --vault https://vault.example.invalid --source YOUR_SOURCE_ID
```

The refresh tool reads metadata and Markdown for the selected pages. The Notion token goes to Notion. The vault gets the selected Markdown, page IDs, source URLs, and edit timestamps. A rename or move keeps the same vault record. Pages with unavailable or incomplete content leave the searchable vault on refresh. [Notion Markdown API](https://developers.notion.com/reference/retrieve-page-markdown)

## Obsidian

1. In **Connect Obsidian**, name the source and copy the refresh key shown once.
2. Run the refresh command in the app checkout with your chosen note folder. The reader opens Markdown files in that folder and its subfolders. It skips hidden folders and directory links.

```powershell
$env:UAM_SOURCE_KEY = Read-Host -MaskInput 'Vault refresh key'
npm run notes:sync -- --vault https://vault.example.invalid --source YOUR_SOURCE_ID --folder 'C:\Notes\Harbor Sketch'
```

The vault records each note’s relative path and edit time. It uses titles, aliases, and tags from YAML frontmatter and resolves wikilinks and relative Markdown links within the selected folder. A refresh carries forward the record ID for recognized moves and removes files that have disappeared from the folder. [Obsidian links](https://obsidian.md/help/links) · [Obsidian properties](https://obsidian.md/help/properties)

## Refresh and disconnect

Run the same command again after changes, or invoke it from a local scheduler configured with the keys in its environment. Use the original folder for an Obsidian refresh. The pilot supports up to 80 notes per source, 24,000 characters per note, and a 2.5 MB refresh payload.

**Note sources** shows the latest refresh status. A failed fetch keeps the last usable copies except for any confirmed withdrawals. Disconnecting removes the copies, their revisions, and their graph edges immediately. Links from other notes become unresolved.

Source keys expire after 30 days. Use **Replace refresh key** in the vault, then update the refresh computer’s environment.
