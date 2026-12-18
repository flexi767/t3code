import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import maintain
import collect


class StorageTests(unittest.TestCase):
    def test_limit_protects_recent_and_linked_files(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t).resolve()
            old, hot, link = (d/name for name in ("old", "hot", "link"))
            old.write_text("a")
            os.utime(old, (10, 10))
            hot.write_text("b")
            link.symlink_to(hot)
            files = [(old,10), (hot,10), (link,10)]
            self.assertEqual(maintain.trim(files, 30, 20, True), 0)
            self.assertEqual(maintain.trim(files, 0, 20, False), 10)
            self.assertTrue(old.exists())
            self.assertEqual(maintain.trim(files, 0, 20, True), 10)
            self.assertTrue(link.is_symlink() and hot.exists() and not old.exists())

    def test_playwright_keeps_linked_and_platform_revisions(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t).resolve()
            (d/".links").mkdir()
            (d/".links"/"ref").write_text(str(d))
            (d/"browsers.json").write_text('{"browsers":[{"revision":"1","revisionOverrides":{"mac":"2"}}]}')
            for n in "123":
                b = d/("chromium-"+n)
                b.mkdir()
                (b/"INSTALLATION_COMPLETE").touch()
                os.utime(b,(10,10))
            with patch.object(maintain,"PLAYWRIGHT",d), patch("subprocess.run") as probe:
                probe.return_value = maintain.subprocess.CompletedProcess([],1,b"",b"")
                self.assertEqual(maintain.browsers(10**9,True), ["chromium-3"])

    def test_report_flags_staleness_and_preserves_signed_growth(self):
        lines = collect.metrics("r", dict(reportedAt=1000, lowDisk=True, freeBytes=1,
            totalBytes=50, errors={}, cacheBytes={"graph":1}, growthBytes={"graph":-10}), 200000)
        self.assertIn('t3_storage_stale{host="r"} 1', lines)
        self.assertIn('t3_storage_cache_growth_bytes{host="r",cache="graph"} -10', lines)
