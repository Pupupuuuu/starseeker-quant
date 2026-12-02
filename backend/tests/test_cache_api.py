from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from app.api.cache import clear_detail_cache, detail_cache_info, open_detail_cache_directory
from app.services.detail_snapshot import DetailSnapshotError


class DetailCacheApiTest(unittest.TestCase):
    def test_inspect_and_clear_use_only_the_detail_cache(self) -> None:
        with patch("app.api.cache.detail_snapshot_cache") as cache:
            cache.info.return_value = {"memory_symbols": ["000001.SZ"]}
            cache.clear.return_value = {"memory_symbols": []}
            self.assertEqual(detail_cache_info()["memory_symbols"], ["000001.SZ"])
            self.assertEqual(clear_detail_cache()["memory_symbols"], [])
            cache.get.assert_not_called()

    def test_expected_cache_errors_are_service_unavailable(self) -> None:
        with patch("app.api.cache.detail_snapshot_cache") as cache:
            for action, method in ((detail_cache_info, cache.info), (clear_detail_cache, cache.clear)):
                method.side_effect = DetailSnapshotError("缓存文件不可读")
                with self.assertRaises(HTTPException) as result:
                    action()
                self.assertEqual(result.exception.status_code, 503)
                self.assertIn("缓存文件不可读", result.exception.detail)

    def test_open_creates_only_the_configured_directory(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "detail"
            with patch("app.api.cache.detail_cache_path", return_value=directory), patch(
                "app.api.cache.os.startfile", create=True,
            ) as startfile:
                result = open_detail_cache_directory()
            self.assertTrue(directory.is_dir())
            self.assertEqual(result["directory"], str(directory.resolve()))
            startfile.assert_called_once_with(str(directory.resolve()))

    def test_open_failure_is_visible(self) -> None:
        with tempfile.TemporaryDirectory() as temporary, patch(
            "app.api.cache.detail_cache_path", return_value=Path(temporary),
        ), patch("app.api.cache.os.startfile", side_effect=OSError("无法打开目录"), create=True):
            with self.assertRaises(HTTPException) as result:
                open_detail_cache_directory()
            self.assertEqual(result.exception.status_code, 503)
            self.assertIn("无法打开目录", result.exception.detail)
