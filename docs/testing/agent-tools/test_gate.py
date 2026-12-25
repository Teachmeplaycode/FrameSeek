"""Simulated records to exercise the bookkeeping only. No product results are generated."""

import tempfile
import unittest
from pathlib import Path

from gate import catalog, check, create, read_rows, selected


class GateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cases = catalog()
        self.csv = self.root / "run.csv"
        create(self.csv, self.cases, "candidate", "trial")
        self.rows = list(read_rows(self.csv))
        (self.root / "test.txt").write_text("simulated", encoding="utf-8")

    def audit(self, stage="P0"):
        return check(self.cases, self.rows, stage, "candidate", "trial", self.root)

    def mark(self, stage):
        for row in self.rows:
            if selected(row, stage):
                row.update(状态="通过", 环境="模拟", 实际结果="测试占位", 证据索引="test.txt")

    def test_blank_and_no_overwrite(self):
        with self.assertRaises(FileExistsError):
            create(self.csv, self.cases, "other", "run")
        for stage in ("smoke", "P0", "P1", "P2"):
            counts, errors = self.audit(stage)
            self.assertGreater(counts["未执行"], 0)
            self.assertEqual(counts["未执行"], len(errors))

    def test_cumulative_stages_and_reordered_rows(self):
        self.rows.reverse()
        for stage, following in (("smoke", "P0"), ("P0", "P1"), ("P1", "P2")):
            self.mark(stage)
            self.assertFalse(self.audit(stage)[1])
            self.assertTrue(self.audit(following)[1])
        self.mark("P2")
        self.assertEqual(self.audit("P2")[0]["通过"], len(self.rows))
        self.rows[-1]["状态"] = "失败"
        self.assertTrue(self.audit("P2")[1])

    def test_missing_record_fields(self):
        self.mark("P0")
        for i, key in enumerate(("实际结果", "证据索引", "环境")):
            self.rows[i][key] = "  "
        self.assertEqual(self.audit()[0]["缺记录"], 3)

    def test_evidence_paths_and_empty_file(self):
        self.mark("P0")
        (self.root / "empty").touch()
        for i, path in enumerate(("missing", "empty", "../test.txt", ".", str(self.root / "test.txt"))):
            self.rows[i]["证据索引"] = path
        self.assertEqual(self.audit()[0]["缺记录"], 5)

    def test_failed_and_blocked_are_not_passes(self):
        self.mark("P0")
        self.rows[0]["状态"] = "阻塞"
        self.rows[1]["状态"] = "失败"
        self.assertEqual(len(self.audit()[1]), 2)

    def test_unknown_skipped_mixed_or_changed(self):
        for key, value in (("编号", "NEW-99"), ("状态", "跳过"), ("批次", "other"),
                           ("候选版本", "old"), ("阶段", "P1"), ("输入或操作", "different")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.rows = list(read_rows(self.csv))
                self.rows[0][key] = value
                self.audit()

    def test_missing_and_duplicate(self):
        removed = self.rows.pop()
        with self.assertRaisesRegex(ValueError, "缺失编号"):
            self.audit()
        self.rows.extend([removed, removed])
        with self.assertRaisesRegex(ValueError, "重复编号"):
            self.audit()


if __name__ == "__main__":
    unittest.main()
