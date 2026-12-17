import argparse
import json
import os
import re
import stat
import sys
from collections import Counter, defaultdict
from pathlib import Path


MAX_BYTES = 1_048_576
MAX_LINKS = 128
MAX_COPIES = 100
LINK = re.compile(r"\]\(([^()\s]{1,512})\)")
SEGMENT = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*")
DEVICE = re.compile(r"(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", re.I)


def plain_file(info):
    return not stat.S_ISLNK(info.st_mode) and not getattr(info, "st_reparse_tag", 0)


def read_note(path):
    info = path.lstat()
    if not plain_file(info) or not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
        raise ValueError
    with path.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES or b"\x00" in data:
        raise ValueError
    text = data.decode("utf-8-sig").replace("\r\n", "\n").removesuffix("\n")
    if not text.strip():
        raise ValueError
    return text


def phrases(text):
    result = defaultdict(set)
    lines = text.splitlines()
    offset = 0
    if lines and lines[0] == "---":
        offset = next((i + 1 for i, line in enumerate(lines[1:], 1) if line in {"---", "..."}), 0)
    for number, line in enumerate(lines[offset:], offset + 1):
        tokens = line.split()
        if len(tokens) < 2:
            continue
        for start in range(max(1, len(tokens) - 3)):
            phrase = " ".join(tokens[start:start + 4])
            if len(phrase) >= 12 and any(ch.isalnum() for ch in phrase):
                result[phrase].add(number)
    return result


def local_links(text):
    result = set()
    for link in LINK.findall(text):
        target = link.partition("#")[0].removeprefix("./")
        if target.endswith(".md") and "://" not in target:
            result.add(target)
        if len(result) > MAX_LINKS:
            raise ValueError
    return result


def availability(folder, target):
    parts = target.split("/")
    if len(parts) > 16 or any(not SEGMENT.fullmatch(part) or part.endswith(".")
                              or DEVICE.fullmatch(part) for part in parts):
        return "unchecked"
    path = folder
    try:
        for index, part in enumerate(parts):
            path = path / part
            info = path.lstat()
            if not plain_file(info):
                return "unchecked"
            if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
                return "missing"
        return "present" if stat.S_ISREG(info.st_mode) else "missing"
    except (FileNotFoundError, NotADirectoryError):
        return "missing"
    except OSError:
        return "unchecked"


def evidence(index, keys):
    return sorted({line for key in keys for line in index[key]})


def compare(old, new, copies):
    if old == new:
        raise ValueError
    previous, current = phrases(old), phrases(new)
    removed = previous.keys() - current.keys()
    added = current.keys() - previous.keys()
    links = sorted(local_links(new) - local_links(old))
    results = []
    for index, path in enumerate(copies, 1):
        text = read_note(path)
        observed = phrases(text)
        stale = removed.intersection(observed)
        updated = added.intersection(observed)
        if text == new:
            state = "exact_current"
        elif text == old:
            state = "exact_previous"
        elif stale:
            state = "mixed" if updated else "previous_fragments"
        elif updated:
            state = "current_fragments"
        else:
            state = "unresolved"
        resources = [{"target": link, "status": availability(path.parent, link)} for link in links]
        results.append({"copy": index, "state": state, "previous_source_lines": evidence(previous, stale),
                        "copy_lines": evidence(observed, stale), "new_references": resources})
    return results


def summarize(results):
    counts = Counter(row["state"] for row in results)
    statuses = [{ref["status"] for ref in row["new_references"]} for row in results]
    return {"copies": len(results), "states": dict(counts),
            "copies_missing_new_references": sum("missing" in s for s in statuses),
            "copies_with_unchecked_references": sum("unchecked" in s for s in statuses),
            "copies_needing_review": sum(row["state"] != "exact_current" or bool(s - {"present"})
                                         for row, s in zip(results, statuses))}


def main():
    parser = argparse.ArgumentParser(description="Compare two source revisions with explicitly selected local Markdown copies.")
    parser.add_argument("previous", type=Path)
    parser.add_argument("current", type=Path)
    parser.add_argument("copies", nargs="+", type=Path)
    parser.add_argument("--summary", action="store_true", help="Emit counts only.")
    args = parser.parse_args()
    try:
        if len(args.copies) > MAX_COPIES or len(set(map(os.path.abspath, args.copies))) != len(args.copies):
            raise ValueError
        results = compare(read_note(args.previous), read_note(args.current), args.copies)
    except (OSError, ValueError):
        print("Check the two distinct revisions, local file types, UTF-8 encoding and input limits.", file=sys.stderr)
        return 2
    report = summarize(results)
    if not args.summary:
        report["details"] = results
    print(json.dumps(report, indent=2))
    return int(report["copies_needing_review"] > 0)


if __name__ == "__main__":
    sys.exit(main())
