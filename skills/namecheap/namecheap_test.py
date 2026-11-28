#!/usr/bin/env python3
"""Regression tests for Namecheap credential storage."""

import importlib.util
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path


def _load_module():
    path = Path(__file__).with_name("namecheap.py")
    spec = importlib.util.spec_from_file_location("namecheap_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class CredentialStorageTest(unittest.TestCase):
    def setUp(self):
        self.mod = _load_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.mod.CONFIG_FILE = os.path.join(self.tmp.name, ".namecheap-api")
        self.env = {}
        for name in ("NAMECHEAP_API_USER", "NAMECHEAP_API_KEY"):
            self.env[name] = os.environ.pop(name, None)
        self.secrets = {}
        self.real_store = self.mod._store_secret

        self.real_load = self.mod._load_secret

        def store(account, secret):
            self.secrets[account] = secret
            return self.mod.SOURCE_SECRET_TOOL

        def load(account, source=None):
            return self.secrets.get(account)

        self.mod._store_secret = store
        self.mod._load_secret = load

    def tearDown(self):
        for name, value in self.env.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def test_setup_does_not_write_the_api_key(self):
        secret = "super-secret-value"
        old_umask = os.umask(0)
        try:
            self.assertTrue(self.mod.save_config("alice", secret))
        finally:
            os.umask(old_umask)
        text = Path(self.mod.CONFIG_FILE).read_text(encoding="utf-8")
        self.assertNotIn(secret, text)
        self.assertIn('NAMECHEAP_API_USER="alice"', text)
        self.assertIn('NAMECHEAP_API_KEY_SOURCE="secret-tool"', text)
        mode = stat.S_IMODE(os.stat(self.mod.CONFIG_FILE).st_mode)
        self.assertEqual(mode, 0o600)
        self.assertEqual(self.secrets["alice"], secret)
        self.assertEqual(self.mod.load_config(), ("alice", secret))

    def test_failed_config_replace_keeps_the_legacy_file(self):
        path = Path(self.mod.CONFIG_FILE)
        original = 'NAMECHEAP_API_USER="bob"\nNAMECHEAP_API_KEY="legacy-key"\n'
        path.write_text(original, encoding="utf-8")
        replace = self.mod.os.replace

        def boom(src, dst):
            raise OSError("replace failed")

        self.mod.os.replace = boom
        try:
            self.assertFalse(self.mod.save_config("alice", "new-key"))
        finally:
            self.mod.os.replace = replace
        self.assertEqual(path.read_text(encoding="utf-8"), original)
        self.assertFalse(path.is_symlink())

    def test_symlink_config_target_is_not_truncated(self):
        real = Path(self.tmp.name) / "real-config"
        original = 'NAMECHEAP_API_USER="bob"\nNAMECHEAP_API_KEY="legacy-key"\n'
        real.write_text(original, encoding="utf-8")
        link = Path(self.mod.CONFIG_FILE)
        try:
            link.symlink_to(real)
        except OSError:
            self.skipTest("symlinks are not available")
        self.assertTrue(self.mod.save_config("alice", "new-key"))
        self.assertEqual(real.read_text(encoding="utf-8"), original)
        self.assertFalse(link.is_symlink())
        self.assertNotIn("new-key", real.read_text(encoding="utf-8"))

    def test_legacy_file_still_loads_and_failed_store_keeps_it(self):
        path = Path(self.mod.CONFIG_FILE)
        path.write_text(
            'NAMECHEAP_API_USER="bob"\nNAMECHEAP_API_KEY="legacy-key"\n',
            encoding="utf-8",
        )
        os.chmod(path, 0o600)
        self.assertEqual(self.mod.load_config(), ("bob", "legacy-key"))

        self.mod._store_secret = lambda account, secret: False
        self.assertFalse(self.mod.save_config("alice", "new-secret"))
        text = path.read_text(encoding="utf-8")
        self.assertIn("legacy-key", text)
        self.assertNotIn("new-secret", text)

    def test_environment_overrides_file_and_keyring(self):
        Path(self.mod.CONFIG_FILE).write_text(
            'NAMECHEAP_API_USER="file-user"\nNAMECHEAP_API_KEY="file-key"\n',
            encoding="utf-8",
        )
        self.secrets["file-user"] = "ring-key"
        os.environ["NAMECHEAP_API_USER"] = "env-user"
        os.environ["NAMECHEAP_API_KEY"] = "env-key"
        self.assertEqual(self.mod.load_config(), ("env-user", "env-key"))

    def test_secret_tool_missing_does_not_store(self):
        original_which = self.mod.shutil.which
        self.mod.shutil.which = lambda name: None
        try:
            self.assertFalse(self.mod._linux_store("alice", "secret"))
            self.assertIsNone(self.mod._linux_load("alice"))
        finally:
            self.mod.shutil.which = original_which

    def test_secret_tool_gets_the_key_on_stdin_not_argv(self):
        calls = []

        def fake_run(args, **kwargs):
            calls.append((list(args), kwargs))

            class Proc:
                returncode = 0
                stdout = b""

            return Proc()

        original_which = self.mod.shutil.which
        original_run = self.mod.subprocess.run
        self.mod.shutil.which = lambda name: "/usr/bin/secret-tool"
        self.mod.subprocess.run = fake_run
        try:
            self.assertTrue(self.mod._linux_store("alice", "hidden-key"))
        finally:
            self.mod.shutil.which = original_which
            self.mod.subprocess.run = original_run
        self.assertEqual([args[1] for args, _kwargs in calls], ["store"])
        for args, kwargs in calls:
            self.assertNotIn("hidden-key", " ".join(args))
            self.assertNotIn("clear", args)
        self.assertEqual(calls[-1][1]["input"], b"hidden-key")

    def test_secret_tool_failure_does_not_clear_the_previous_key(self):
        calls = []

        def fake_run(args, **kwargs):
            calls.append(list(args))

            class Proc:
                returncode = 1
                stdout = b""

            return Proc()

        original_which = self.mod.shutil.which
        original_run = self.mod.subprocess.run
        self.mod.shutil.which = lambda name: "/usr/bin/secret-tool"
        self.mod.subprocess.run = fake_run
        try:
            self.assertFalse(self.mod._linux_store("alice", "hidden-key"))
        finally:
            self.mod.shutil.which = original_which
            self.mod.subprocess.run = original_run
        self.assertEqual([args[1] for args in calls], ["store"])

    def test_keyring_module_failure_uses_the_platform_backend(self):
        def boom(account, secret):
            raise RuntimeError("no keyring backend")

        seen = []

        def backend(account, secret):
            seen.append((account, secret))
            return True

        self.mod._keyring_module_store = boom
        if sys.platform == "darwin":
            self.mod._macos_store = backend
        elif sys.platform == "win32":
            self.mod._windows_store = backend
        else:
            self.mod._linux_store = backend
        self.assertEqual(self.real_store("alice", "hidden-key"), self.mod._platform_source())
        self.assertEqual(seen, [("alice", "hidden-key")])

    def test_plaintext_keyring_backend_is_rejected(self):
        class PlaintextKeyring:
            def set_password(self, service, username, password):
                raise AssertionError("plaintext backend was used")

        class SecretServiceKeyring:
            pass

        PlaintextKeyring.__module__ = "keyrings.alt.file"
        SecretServiceKeyring.__module__ = "keyring.backends.SecretService"
        plain = PlaintextKeyring()
        trusted = SecretServiceKeyring()
        self.assertFalse(self.mod._keyring_backend_is_trusted(plain))
        self.assertTrue(self.mod._keyring_backend_is_trusted(trusted))

        class Chainer:
            backends = [plain, trusted]

        self.assertIs(self.mod._select_trusted_keyring_backend(Chainer()), trusted)
        self.assertIsNone(self.mod._select_trusted_keyring_backend(plain))

        self.mod._trusted_keyring_backend = lambda: None
        seen = []

        def backend(account, secret):
            seen.append(secret)
            return True

        if sys.platform == "darwin":
            self.mod._macos_store = backend
        elif sys.platform == "win32":
            self.mod._windows_store = backend
        else:
            self.mod._linux_store = backend
        self.assertEqual(self.real_store("alice", "hidden-key"), self.mod._platform_source())
        self.assertEqual(seen, ["hidden-key"])

    def test_null_keyring_write_is_not_success_and_keeps_a_legacy_key(self):
        class NullKeyring:
            def set_password(self, service, username, password):
                return None

            def get_password(self, service, username):
                return None

        NullKeyring.__module__ = "keyring.backends.null"
        self.assertFalse(self.mod._keyring_backend_is_trusted(NullKeyring()))

        class NoopTrusted:
            def set_password(self, service, username, password):
                return None

            def get_password(self, service, username):
                return None

        NoopTrusted.__module__ = "keyring.backends.SecretService"
        self.mod._trusted_keyring_backend = lambda: NoopTrusted()
        self.mod._linux_store = lambda account, secret: False
        self.mod._macos_store = lambda account, secret: False
        self.mod._windows_store = lambda account, secret: False
        self.mod._store_secret = self.real_store
        path = Path(self.mod.CONFIG_FILE)
        path.write_text(
            'NAMECHEAP_API_USER="bob"\nNAMECHEAP_API_KEY="legacy-key"\n',
            encoding="utf-8",
        )
        self.assertFalse(self.mod.save_config("bob", "new-key"))
        text = path.read_text(encoding="utf-8")
        self.assertIn("legacy-key", text)
        self.assertNotIn("new-key", text)

    def test_verified_keyring_write_is_accepted(self):
        class MemoryKeyring:
            def __init__(self):
                self.data = {}

            def set_password(self, service, username, password):
                self.data[(service, username)] = password

            def get_password(self, service, username):
                return self.data.get((service, username))

        MemoryKeyring.__module__ = "keyring.backends.SecretService"
        self.mod._trusted_keyring_backend = lambda: MemoryKeyring()
        self.mod._linux_store = lambda account, secret: (_ for _ in ()).throw(
            AssertionError("platform store should not run after a verified write")
        )
        self.assertEqual(self.real_store("alice", "hidden-key"), self.mod.SOURCE_KEYRING_MODULE)

    def test_load_uses_the_backend_that_accepted_the_write(self):
        calls = []

        def module_load(account):
            calls.append("module")
            return "stale-module-key"

        def linux_load(account):
            calls.append("linux")
            return "native-key"

        self.mod._keyring_module_load = module_load
        self.mod._linux_load = linux_load
        self.assertEqual(
            self.real_load("alice", self.mod.SOURCE_SECRET_TOOL),
            "native-key",
        )
        self.assertEqual(calls, ["linux"])

    def test_macos_update_keeps_the_existing_item(self):
        calls = []

        class Security:
            def SecKeychainItemModifyAttributesAndData(self, item, attrs, length, data):
                calls.append(("modify", item, data))
                return 1

            def SecKeychainAddGenericPassword(self, *args):
                calls.append(("add", args))
                return 0

            def SecKeychainItemDelete(self, item):
                calls.append(("delete", item))
                return 0

        released = []
        updated = self.mod._macos_write(
            Security(), "alice", "new-key", "existing-item", released.append,
        )
        self.assertFalse(updated)
        self.assertEqual([name for name, *_rest in calls], ["modify"])
        self.assertEqual(released, ["existing-item"])
        added = self.mod._macos_write(
            Security(), "alice", "new-key", None, released.append,
        )
        self.assertTrue(added)
        self.assertEqual([name for name, *_rest in calls], ["modify", "add"])

    def test_empty_credentials_are_not_stored(self):
        real_store = _load_module()._store_secret
        self.assertFalse(real_store("", "secret"))
        self.assertFalse(real_store("alice", ""))


if __name__ == "__main__":
    unittest.main()
