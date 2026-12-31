import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import official_data as sources


class StartupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        overrides = patch.multiple(sources, DATA=root, DB=root/"roadinsight.db",
                                   CACHE=root/"official", MANIFEST=root/"official/manifest.json",
                                   STATUS=root/"status.json")
        overrides.start()
        self.addCleanup(overrides.stop)

    def cache(self):
        manifest = {}
        for name, path in [("NPA_TMA1_JSON.json", "A1/example.json"),
                           ("115_NPA_TMA2_JSON_01.zip", "A2/example.zip")]:
            file = sources.CACHE / path
            file.parent.mkdir(parents=True)
            file.write_bytes(name.encode())
            manifest[name] = dict(file=path, hash=hashlib.sha256(name.encode()).hexdigest())
        sources.save(sources.MANIFEST, manifest)
        return manifest

    def test_existing_db_skips_cache_and_network(self):
        sources.DB.write_bytes(b"existing")
        with patch.object(sources, "load") as load, patch.object(sources, "update") as update:
            sources.ensure_database()
            load.assert_not_called()
            update.assert_not_called()

    def test_missing_db_restores_offline(self):
        manifest = self.cache()
        with patch.object(sources, "prepare", return_value=[]) as prepare, patch.object(sources, "update") as update:
            sources.ensure_database()
            self.assertEqual(prepare.call_args.args[:2], (manifest, manifest))
            update.assert_not_called()

    def test_missing_or_damaged_cache_forces_download(self):
        with patch.object(sources, "update") as update:
            sources.ensure_database()
            update.assert_called_once_with(force=True)
            update.reset_mock()
            self.cache()
            (sources.CACHE/"A2/example.zip").write_bytes(b"bad")
            sources.ensure_database()
            update.assert_called_once_with(force=True)

    def test_cache_cannot_escape(self):
        with self.assertRaises(ValueError):
            sources.cache_path({"file": "../other.json"})
