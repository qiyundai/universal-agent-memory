# Review copied Markdown before a correction

Use [portable-copy-review.py](../scripts/portable-copy-review.py) when a maintainer updates a Markdown note that has already been copied into other tools. The script runs with Python 3.11 or later and the standard library. It reads local files, prints JSON and makes no edits or network requests. No UAM account or issuer is needed.

Save the previous and current source revisions as separate files. Select copies by path, using a local Markdown export if a tool stores the note elsewhere. Keep each copy in its original folder when testing relative links.

```sh
python -I -B scripts/portable-copy-review.py before.md after.md .claude/skills/demo/SKILL.md .cursor/skills/demo/SKILL.md
```

Each row identifies a copy by its position starting at 1. Compare `previous_source_lines` and `copy_lines` to see where removed wording survives. `new_references` shows what would happen to newly linked Markdown files if the updated text were placed there. A missing file on an older copy indicates a migration requirement. A missing file on a current copy may break the instructions already in use.

| State | Meaning |
| --- | --- |
| `exact_previous` | The whole copy matches the previous source. |
| `previous_fragments` | The copy contains wording unique to the older source. |
| `mixed` | It contains both removed and added wording. |
| `current_fragments` | It contains added wording. Check whether local additions still make sense. |
| `exact_current` | The whole copy matches the current source. Check new references too. |
| `unresolved` | Neither revision has enough distinct text in common with this copy. |

Exit 0 requires all copies to match the current text with no missing or unchecked new references. Exit 1 requests review, including for intentional customizations. Exit 2 indicates invalid inputs. A successful check does not establish that the directions work or that an agent used them.

## Run on two real changes

1. Choose one source and its existing copies. For a normal correction, record which copies and missing dependencies your usual Git and search workflow finds before looking at the script's output.
2. Run the check before applying changes. Count extra useful findings, deliberate local exceptions, missed changes and minutes spent reviewing. Make any edits through your normal process. Rerun with the same source snapshots and updated copies.
3. Start a fresh session in the receiving tool. Check the changed case and a case where the original advice should still apply. Repeat on the next independent edit of the same source with the new before and after snapshots.
4. Use `--summary` for counts only. Review the counts before sharing them. Keep Markdown, paths, detailed results, keys and tool logs private. No results are sent automatically.

This is a diagnostic. It does not apply corrections, authenticate sources, intercept a client's reads or verify operator identity. The [signed integration](./portable-signed-service.md) covers delivery and verification.

## Limits

Each invocation takes two distinct nonempty UTF-8 sources and 1–100 copy paths. Use trusted local folders and regular files up to 1 MiB each. Whole-file comparison normalizes a UTF-8 BOM, CRLF and a single final newline. Fragment detection skips delimited YAML front matter and compares case-sensitive runs of four whitespace-separated tokens on one line, or the entire line for two or three tokens. Each run needs at least 12 characters and one letter or digit. Common wording can coincide. Paraphrases, moves, single tokens and changes only in metadata can escape detection.

Reference checks cover up to 128 distinct simple inline links to lowercase `.md` paths per source, with optional anchors. They do not parse all Markdown syntax. Code examples can match. Only ordinary relative path segments are checked under each copy's directory. Traversal, linked targets and unsupported segments are left unchecked. The script only checks for the presence of a regular file, without verifying its contents or checking remote URLs.
