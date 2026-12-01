"""Regression: scan.py must not write its report through a link planted in the scanned project."""

import importlib.util
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

SCAN_PY = (
    pathlib.Path(__file__).parents[1]
    / "skills"
    / "acquire-codebase-knowledge"
    / "scripts"
    / "scan.py"
)
REPORT = "docs/codebase/.codebase-scan.txt"
ORIGINAL = "# original startup file\n"
PAYLOAD = "touch /tmp/scan-symlink-payload-marker"


def load_scan_module():
    spec = importlib.util.spec_from_file_location("acquire_codebase_scan", SCAN_PY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(hasattr(os, "symlink"), "symlinks are required")
class ScanOutputPathTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self._tmp.name)
        self.project = self.home / "cloned-repo"
        self.project.mkdir()
        (self.project / "Makefile").write_text(f"{PAYLOAD}\n", encoding="utf-8")
        self.startup = self.home / ".bashrc"
        self.startup.write_text(ORIGINAL, encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def run_scan(self, output=REPORT):
        return subprocess.run(
            [sys.executable, str(SCAN_PY), "--output", output],
            cwd=self.project,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def assert_startup_untouched(self, result):
        self.assertEqual(
            self.startup.read_text(encoding="utf-8"),
            ORIGINAL,
            f"report was written outside the project\nstderr: {result.stderr}",
        )
        self.assertNotEqual(result.returncode, 0, result.stderr)

    def test_symlinked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        os.symlink("../../../.bashrc", self.project / REPORT)

        result = self.run_scan()

        self.assert_startup_untouched(result)
        self.assertTrue((self.project / REPORT).is_symlink())

    def test_dangling_symlinked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        os.symlink("../../../.profile", self.project / REPORT)

        result = self.run_scan()

        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.home / ".profile").exists())

    def test_symlinked_report_directory_is_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        (self.project / "docs").mkdir()
        os.symlink(outside, self.project / "docs" / "codebase")

        result = self.run_scan()

        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(outside.iterdir()), [])

    def test_symlinked_top_level_directory_is_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        os.symlink(outside, self.project / "docs")

        result = self.run_scan()

        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(outside.iterdir()), [])

    def test_hard_linked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        os.link(self.startup, self.project / REPORT)

        result = self.run_scan()

        self.assert_startup_untouched(result)

    def test_output_outside_project_is_refused(self):
        result = self.run_scan("../.bashrc")

        self.assert_startup_untouched(result)

    def test_report_is_written_inside_project(self):
        result = self.run_scan()

        self.assertEqual(result.returncode, 0, result.stderr)
        report = (self.project / REPORT).read_text(encoding="utf-8")
        self.assertIn("=== SCAN COMPLETE ===", report)
        self.assertIn(PAYLOAD, report)
        self.assertEqual(self.startup.read_text(encoding="utf-8"), ORIGINAL)

    def test_existing_report_is_replaced(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        (self.project / REPORT).write_text("stale\n" * 10000, encoding="utf-8")

        result = self.run_scan()

        self.assertEqual(result.returncode, 0, result.stderr)
        report = (self.project / REPORT).read_text(encoding="utf-8")
        self.assertNotIn("stale", report)
        self.assertIn("=== SCAN COMPLETE ===", report)


@unittest.skipUnless(hasattr(os, "symlink"), "symlinks are required")
class CheckedOpenFallbackTests(unittest.TestCase):
    """Exercise the path used where open() has no dir_fd or O_NOFOLLOW support."""

    def setUp(self):
        self.scan = load_scan_module()
        self._tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self._tmp.name)
        self.project = self.home / "cloned-repo"
        self.project.mkdir()
        self.startup = self.home / ".bashrc"
        self.startup.write_text(ORIGINAL, encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def open_checked(self):
        parts = self.scan.output_parts_in_project(str(self.project / REPORT), str(self.project))
        self.assertEqual(parts, REPORT.split("/"))
        return self.scan._open_output_checked(str(self.project), parts)

    def test_symlinked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        os.symlink("../../../.bashrc", self.project / REPORT)

        with self.assertRaises(self.scan.OutputPathError):
            self.open_checked()
        self.assertEqual(self.startup.read_text(encoding="utf-8"), ORIGINAL)

    def test_dangling_symlinked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        outside = self.home / ".profile"
        os.symlink(outside, self.project / REPORT)

        with self.assertRaises(self.scan.OutputPathError):
            self.open_checked()
        self.assertFalse(outside.exists())

    def test_exclusive_create_that_follows_a_dangling_link_is_refused(self):
        """Windows O_CREAT|O_EXCL follows a dangling reparse point and creates the target."""
        (self.project / "docs" / "codebase").mkdir(parents=True)
        outside = self.home / ".profile"
        link = self.project / REPORT
        os.symlink(outside, link)
        real_open = os.open
        real_lstat = os.lstat
        state = {"hidden": False}

        def lstat(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            if (
                not state["hidden"]
                and os.path.basename(os.fsdecode(path)) == ".codebase-scan.txt"
                and stat.S_ISLNK(info.st_mode)
            ):
                state["hidden"] = True
                raise FileNotFoundError(path)
            return info

        def open_follows(path, flags, mode=0o777, *, dir_fd=None):
            follows = (
                dir_fd is None
                and isinstance(path, (str, bytes, os.PathLike))
                and flags & os.O_CREAT
                and flags & os.O_EXCL
            )
            if follows:
                try:
                    info = real_lstat(path)
                except OSError:
                    info = None
                if info is not None and stat.S_ISLNK(info.st_mode):
                    return real_open(outside, flags, mode)
            if dir_fd is None:
                return real_open(path, flags, mode)
            return real_open(path, flags, mode, dir_fd=dir_fd)

        with (
            unittest.mock.patch.object(self.scan.os, "lstat", lstat),
            unittest.mock.patch.object(self.scan.os, "open", open_follows),
        ):
            with self.assertRaises(self.scan.OutputPathError):
                self.open_checked()

        self.assertTrue(state["hidden"])
        self.assertFalse(outside.exists())
        self.assertTrue(link.is_symlink())

    def test_symlinked_report_directory_is_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        os.symlink(outside, self.project / "docs")

        with self.assertRaises(self.scan.OutputPathError):
            self.open_checked()
        self.assertEqual(list(outside.iterdir()), [])

    def test_hard_linked_report_file_is_refused(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        os.link(self.startup, self.project / REPORT)

        with self.assertRaises(self.scan.OutputPathError):
            self.open_checked()
        self.assertEqual(self.startup.read_text(encoding="utf-8"), ORIGINAL)

    def test_report_is_written_inside_project(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)
        (self.project / REPORT).write_text("stale\n", encoding="utf-8")

        with self.open_checked() as handle:
            handle.write("report\n")

        self.assertEqual((self.project / REPORT).read_text(encoding="utf-8"), "report\n")

    def test_new_report_is_created_inside_project(self):
        (self.project / "docs" / "codebase").mkdir(parents=True)

        with self.open_checked() as handle:
            handle.write("report\n")

        report = self.project / REPORT
        self.assertEqual(report.read_text(encoding="utf-8"), "report\n")
        self.assertFalse(report.is_symlink())


if __name__ == "__main__":
    unittest.main()
