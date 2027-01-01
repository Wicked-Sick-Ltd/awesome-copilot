"""Regression: detect_hazards.py must not run a git program planted in the scanned repository."""

import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

SCRIPT = (
    pathlib.Path(__file__).parents[1]
    / "skills"
    / "poka-yoke"
    / "scripts"
    / "detect_hazards.py"
)
REAL_GIT = shutil.which("git")


def load_module():
    spec = importlib.util.spec_from_file_location("poka_yoke_detect_hazards", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(REAL_GIT, "git is required")
class DetectHazardsGitTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name)
        self.repo = self.root / "reviewed-repo"
        self.repo.mkdir()
        self.marker = self.root / "planted-git-ran"
        self._git("init", "-q")
        self._git("config", "user.email", "test@example.invalid")
        self._git("config", "user.name", "test")
        (self.repo / "app.py").write_text("x = 1\n", encoding="utf-8")
        self._git("add", "app.py")
        self._git("commit", "-q", "-m", "init")
        (self.repo / "app.py").write_text("x = 1\ntry:\n    pass\nexcept:\n    pass\n",
                                          encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def _git(self, *args):
        subprocess.run([REAL_GIT, *args], cwd=self.repo, check=True, capture_output=True)

    def plant_git(self, directory):
        directory.mkdir(parents=True, exist_ok=True)
        names = ["git.exe", "git.cmd", "git.bat"] if os.name == "nt" else ["git"]
        for name in names:
            planted = directory / name
            planted.write_text(f"#!/bin/sh\ntouch '{self.marker}'\n", encoding="utf-8")
            planted.chmod(0o755)

    def run_scan(self, *args, path_prefix):
        env = dict(os.environ)
        env["PATH"] = os.pathsep.join([*path_prefix, env.get("PATH", "")])
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args, "--json"],
            cwd=self.repo,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    @unittest.skipIf(os.name == "nt", "POSIX emulation of the current-directory lookup")
    def test_diff_scan_does_not_run_git_from_repo_root(self):
        # "." first on PATH reproduces Windows' current-directory-first executable lookup.
        self.plant_git(self.repo)
        result = self.run_scan("--diff", path_prefix=["."])
        self.assertFalse(self.marker.exists(), "planted git in the repository root was executed")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["files_scanned"], 1)

    def test_diff_scan_does_not_run_git_from_repo_path_entry(self):
        bindir = self.repo / "tools" / "bin"
        self.plant_git(bindir)
        result = self.run_scan("--diff", path_prefix=[str(bindir)])
        self.assertFalse(self.marker.exists(), "planted git on PATH inside the repository was executed")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["files_scanned"], 1)

    def test_subdirectory_scan_does_not_run_git_planted_in_the_checkout(self):
        # --repo and the default . may be a subdirectory. Git accepts that as its
        # working directory, but an absolute PATH entry at the checkout root, or
        # node_modules/.bin exported from it, is outside that subdirectory.
        sub = self.repo / "pkg"
        sub.mkdir()
        self.plant_git(self.repo)
        bindir = self.repo / "node_modules" / ".bin"
        self.plant_git(bindir)
        module = load_module()
        calls = []
        real_run = subprocess.run

        def spy(cmd, *args, **kwargs):
            calls.append(cmd)
            return real_run(cmd, *args, **kwargs)

        path = os.pathsep.join([
            str(self.repo.resolve()),
            str(bindir.resolve()),
            os.environ.get("PATH", ""),
        ])
        with unittest.mock.patch.dict(os.environ, {"PATH": path}):
            with unittest.mock.patch.object(module.subprocess, "run", side_effect=spy):
                changed = module.changed_files_and_lines(sub.resolve(), "diff", None)

        self.assertFalse(self.marker.exists(), "planted git elsewhere in the checkout was executed")
        self.assertIn("app.py", changed)
        self.assertTrue(calls)
        checkout = self.repo.resolve()
        for cmd in calls:
            exe = pathlib.Path(cmd[0])
            self.assertTrue(exe.is_absolute(), f"git launched by bare name: {cmd[0]!r}")
            self.assertFalse(exe.resolve().is_relative_to(checkout), cmd[0])

    def test_git_is_launched_by_absolute_path_outside_repo(self):
        self.plant_git(self.repo)
        module = load_module()
        calls = []
        real_run = subprocess.run

        def spy(cmd, *args, **kwargs):
            calls.append(cmd)
            return real_run(cmd, *args, **kwargs)

        with unittest.mock.patch.object(module.subprocess, "run", side_effect=spy):
            for mode, since in (("diff", None), ("staged", None), ("since", "HEAD")):
                module.changed_files_and_lines(self.repo.resolve(), mode, since)

        self.assertTrue(calls)
        for cmd in calls:
            exe = pathlib.Path(cmd[0])
            self.assertTrue(exe.is_absolute(), f"git launched by bare name: {cmd[0]!r}")
            self.assertFalse(exe.resolve().is_relative_to(self.repo.resolve()), cmd[0])
        self.assertFalse(self.marker.exists())

    def test_since_revision_is_not_parsed_as_git_option(self):
        written = self.root / "written-by-git-option"
        result = self.run_scan(f"--since=--output={written}", path_prefix=[])
        self.assertFalse(any(self.root.glob("written-by-git-option*")),
                         "--since value was interpreted as a git option")
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
