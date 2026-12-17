import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "portable-copy-review.py"
MODULE = runpy.run_path(str(SCRIPT))
BEFORE = "For version 14 call cookies synchronously.\nRead the latest rules online before each review.\n"
AFTER = "For version 14 call cookies synchronously.\nRead [the rules](references/rules.md) from disk.\n"


class CopyReviewTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.old = self.note("old.md", BEFORE)
        self.new = self.note("new.md", AFTER)

    def note(self, name, text):
        path = self.folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))
        return path

    def run_cli(self, *args, code):
        result = subprocess.run([sys.executable, "-B", SCRIPT, *args], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, code, result.stderr)
        return result

    def test_changed_wording_survives_among_local_additions_and_reformatting(self):
        copies = [self.note("original.md", "\ufeff" + BEFORE.replace("\n", "\r\n")),
                  self.note("local.md", "Private preference.\nPlease read the latest   rules online first.\n"),
                  self.note("mixed.md", AFTER + BEFORE),
                  self.note("unrelated.md", BEFORE.splitlines()[0]),
                  self.note("current.md", AFTER + "Keep my local policy.\n")]
        before = {p: p.read_bytes() for p in self.folder.iterdir()}
        result = self.run_cli(self.old, self.new, *copies, code=1)
        report = json.loads(result.stdout)
        self.assertEqual([x["state"] for x in report["details"]],
                         ["exact_previous", "previous_fragments", "mixed", "unresolved", "current_fragments"])
        self.assertEqual(report["details"][1]["copy_lines"], [2])
        self.assertEqual(report["details"][1]["previous_source_lines"], [2])
        self.assertEqual(before, {p: p.read_bytes() for p in self.folder.iterdir()})

    def test_matching_current_text_with_missing_new_reference_still_requires_review(self):
        path = self.note("site/skill.md", AFTER)
        incomplete = json.loads(self.run_cli(self.old, self.new, path, code=1).stdout)
        self.assertEqual(incomplete["copies_missing_new_references"], 1)
        self.note("site/references/rules.md", "Check labels.")
        complete = json.loads(self.run_cli(self.old, self.new, path, code=0).stdout)
        self.assertEqual(complete["copies_needing_review"], 0)

    def test_two_real_file_edits_recheck_both_copies_and_keep_local_exceptions_visible(self):
        first = self.note("source-v1.md", "For v1, use the original export field.\n")
        second = self.note("source-v2.md", first.read_text() + "For v2, use the replacement field.\n")
        third = self.note("source-v3.md", first.read_text() + "For v2, the original field works again.\n")
        paths = [self.note(folder + "/copy.md", first.read_text()) for folder in ("a", "b")]
        for old, current in [(first, second), (second, third)]:
            stale = self.run_cli(old, current, *paths, "--summary", code=1)
            self.assertEqual(json.loads(stale.stdout)["states"], {"exact_previous": 2})
            paths[0].write_bytes(current.read_bytes())
            local = self.run_cli(old, current, *paths, "--summary", code=1)
            self.assertEqual(json.loads(local.stdout)["copies_needing_review"], 1)
            paths[1].write_bytes(current.read_bytes())
            self.run_cli(old, current, *paths, code=0)
        paths[1].write_bytes(third.read_bytes() + b"Local exception.\n")
        self.run_cli(second, third, *paths, code=1)

    def test_duplicate_version_and_moved_instructions_do_not_imply_a_stale_copy(self):
        header = "---\nversion: 1.0.0\n---\n"
        rows = MODULE["compare"](header + BEFORE, AFTER,
                                 [self.note("other.md", header + "Unrelated instructions.\n")])
        self.assertEqual(rows[0]["state"], "unresolved")
        self.assertEqual(rows[0]["copy_lines"], [])

    def test_only_new_local_markdown_references_count_and_parent_paths_are_unchecked(self):
        previous = "[site](https://example.com/page.md) [unchanged](rules.md)"
        current = previous + " [new](./help.md#intro) [other](../private.md) [local](help.md)"
        rows = MODULE["compare"](previous, current, [self.note("subdir/current.md", current)])
        self.assertEqual(rows[0]["new_references"], [{"target": "../private.md", "status": "unchecked"},
                                                    {"target": "help.md", "status": "missing"}])
        for path in ["/etc/test.md", "D:/other/file.md", "con.md", "x/../../other.md", "bad./file.md"]:
            self.assertEqual(MODULE["availability"](self.folder, path), "unchecked")

    def test_linked_directory_is_not_followed(self):
        folder = self.folder / "linked"
        self.note("elsewhere/file.md", "local notes")
        try:
            folder.symlink_to(self.folder / "elsewhere", target_is_directory=True)
        except OSError:
            self.skipTest("Directory symlinks are unavailable")
        self.assertEqual(MODULE["availability"](self.folder, "linked/file.md"), "unchecked")

    def test_counts_are_independent_of_names_and_content_and_never_include_paths(self):
        private = self.note("private-sentinel.md", BEFORE + "Private name.")
        output = self.run_cli(self.old, self.new, private, "--summary", code=1)
        self.assertEqual(json.loads(output.stdout), {"copies": 1, "states": {"previous_fragments": 1},
                        "copies_needing_review": 1, "copies_missing_new_references": 1,
                        "copies_with_unchecked_references": 0})
        self.assertFalse(output.stderr)

    def test_malformed_partial_or_duplicate_inputs_never_emit_success_counts(self):
        invalid = self.note("bad.md", "\x00")
        for paths in [(self.old, self.new, self.old, invalid), (self.old, self.old, self.new),
                      (self.old, self.new, self.old, self.old), (self.old, self.new, self.folder / "missing.md")]:
            result = self.run_cli(*paths, "--summary", code=2)
            self.assertFalse(result.stdout)
            self.assertNotIn(str(self.folder), result.stderr)


if __name__ == "__main__":
    unittest.main()
