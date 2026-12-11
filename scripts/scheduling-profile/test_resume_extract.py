"""Unit tests for scripts/scheduling-profile/resume-extract.py."""

import importlib.util
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile


SCRIPT_PATH = Path(__file__).resolve().parent / "resume-extract.py"


def load_module():
    spec = importlib.util.spec_from_file_location("resume_extract", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_zip(path: Path, entries):
    """entries: iterable of (name_or_ZipInfo, payload_bytes, compress_type)."""
    with zipfile.ZipFile(path, mode="w") as archive:
        for item, payload, compress_type in entries:
            if isinstance(item, zipfile.ZipInfo):
                archive.writestr(item, payload, compress_type=compress_type)
            else:
                info = zipfile.ZipInfo(item)
                archive.writestr(info, payload, compress_type=compress_type)


class ResumeExtractTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()

    def test_extracts_valid_stored_and_deflated_flat_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "artifact.zip"
            dest = root / "out"
            dest.mkdir()
            make_zip(
                archive,
                [
                    ("metrics.json", b'{"ok":true}', zipfile.ZIP_STORED),
                    ("trace_01.log", b"line1\nline2\n" * 20, zipfile.ZIP_DEFLATED),
                ],
            )
            total = self.mod.extract(str(archive), str(dest), 1024 * 1024)
            self.assertEqual(total, len(b'{"ok":true}') + len(b"line1\nline2\n" * 20))
            self.assertEqual((dest / "metrics.json").read_bytes(), b'{"ok":true}')
            self.assertEqual(
                (dest / "trace_01.log").read_bytes(),
                b"line1\nline2\n" * 20,
            )

    def test_rejects_invalid_budget_and_non_empty_or_symlink_destination(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "a.zip"
            make_zip(archive, [("ok.txt", b"hi", zipfile.ZIP_STORED)])

            dest = root / "empty"
            dest.mkdir()
            for bad_budget in (-1, 10 * 1024 * 1024 * 1024 + 1):
                with self.subTest(budget=bad_budget):
                    with self.assertRaisesRegex(ValueError, "extraction budget"):
                        self.mod.extract(str(archive), str(dest), bad_budget)

            # Non-existent destination
            with self.assertRaisesRegex(ValueError, "empty real directory"):
                self.mod.extract(str(archive), str(root / "missing"), 1024)

            # Non-empty destination
            (dest / "existing.txt").write_bytes(b"x")
            with self.assertRaisesRegex(ValueError, "empty real directory"):
                self.mod.extract(str(archive), str(dest), 1024)

            # Symlinked destination
            clean_dest = root / "clean"
            clean_dest.mkdir()
            with patch.object(Path, "is_symlink", return_value=True):
                with self.assertRaisesRegex(ValueError, "empty real directory"):
                    self.mod.extract(str(archive), str(clean_dest), 1024)

    def test_rejects_oversized_archive_empty_archive_and_too_many_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = root / "out"
            dest.mkdir()

            # Oversized archive
            big = root / "big.zip"
            make_zip(big, [("a.txt", b"0123456789", zipfile.ZIP_STORED)])
            with patch.object(self.mod, "MAX_ARCHIVE", 1):
                with self.assertRaisesRegex(ValueError, "Archive size limit exceeded"):
                    self.mod.extract(str(big), str(dest), 1024)

            # Empty archive (0 entries)
            empty = root / "empty.zip"
            with zipfile.ZipFile(empty, mode="w"):
                pass
            with self.assertRaisesRegex(ValueError, "Archive entry limit exceeded"):
                self.mod.extract(str(empty), str(dest), 1024)

            # Too many entries
            many = root / "many.zip"
            make_zip(
                many,
                [(f"f{i}.txt", b"x", zipfile.ZIP_STORED) for i in range(4)],
            )
            with patch.object(self.mod, "MAX_ENTRIES", 3):
                with self.assertRaisesRegex(ValueError, "Archive entry limit exceeded"):
                    self.mod.extract(str(many), str(dest), 1024)
            self.assertEqual(list(dest.iterdir()), [])

    def test_rejects_unsafe_member_names_directories_and_windows_reserved_names_atomically(self):
        unsafe_names = [
            "../escape.txt",
            "sub/file.txt",
            "/abs.txt",
            ".hidden",
            "-flag.txt",
            "trailing.",
            "trailing ",
            "CON",
            "prn.json",
            "aux",
            "NUL.log",
            "COM1.txt",
            "lpt9",
            "nested/",
            "a" * 256,
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for idx, bad_name in enumerate(unsafe_names):
                with self.subTest(bad_name=bad_name):
                    archive = root / f"unsafe_{idx}.zip"
                    dest = root / f"dest_{idx}"
                    dest.mkdir()
                    # Put a valid file first to prove validation rejects before writing anything.
                    make_zip(
                        archive,
                        [
                            ("valid.txt", b"safe", zipfile.ZIP_STORED),
                            (bad_name, b"bad", zipfile.ZIP_STORED),
                        ],
                    )
                    with self.assertRaisesRegex(ValueError, "Unsafe artifact member"):
                        self.mod.extract(str(archive), str(dest), 1024)
                    self.assertEqual(list(dest.iterdir()), [])

    def test_rejects_symlinks_special_files_encrypted_entries_and_unsupported_compression(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # POSIX symlink mode
            link_info = zipfile.ZipInfo("link.txt")
            link_info.external_attr = (stat.S_IFLNK | 0o777) << 16
            link_zip = root / "link.zip"
            make_zip(link_zip, [(link_info, b"target", zipfile.ZIP_STORED)])
            dest1 = root / "d1"
            dest1.mkdir()
            with self.assertRaisesRegex(ValueError, "Links, special files and encryption"):
                self.mod.extract(str(link_zip), str(dest1), 1024)

            # POSIX FIFO special file
            fifo_info = zipfile.ZipInfo("pipe.txt")
            fifo_info.external_attr = (stat.S_IFIFO | 0o600) << 16
            fifo_zip = root / "fifo.zip"
            make_zip(fifo_zip, [(fifo_info, b"", zipfile.ZIP_STORED)])
            dest2 = root / "d2"
            dest2.mkdir()
            with self.assertRaisesRegex(ValueError, "Links, special files and encryption"):
                self.mod.extract(str(fifo_zip), str(dest2), 1024)

            # Encrypted entry (set bit 0 in both local & central directory headers,
            # since zipfile.writestr() clears flag_bits bit 0 when writing unencrypted bytes)
            enc_zip = root / "enc.zip"
            make_zip(enc_zip, [("secret.txt", b"cipher", zipfile.ZIP_STORED)])
            raw = bytearray(enc_zip.read_bytes())
            lfh = raw.index(b"PK\x03\x04")
            cdh = raw.index(b"PK\x01\x02")
            raw[lfh + 6] |= 0x01
            raw[cdh + 8] |= 0x01
            enc_zip.write_bytes(bytes(raw))
            dest_enc = root / "d_enc"
            dest_enc.mkdir()
            with self.assertRaisesRegex(ValueError, "Links, special files and encryption"):
                self.mod.extract(str(enc_zip), str(dest_enc), 1024)

            # Unsupported compression (BZIP2)
            bzip_zip = root / "bzip.zip"
            make_zip(bzip_zip, [("data.txt", b"hello" * 10, zipfile.ZIP_BZIP2)])
            dest3 = root / "d3"
            dest3.mkdir()
            with self.assertRaisesRegex(ValueError, "Unsupported ZIP compression"):
                self.mod.extract(str(bzip_zip), str(dest3), 1024)

    def test_rejects_case_insensitive_duplicates_and_size_budget_overflows(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # Case-insensitive duplicate member
            dup_zip = root / "dup.zip"
            make_zip(
                dup_zip,
                [
                    ("Report.json", b"1", zipfile.ZIP_STORED),
                    ("report.json", b"2", zipfile.ZIP_STORED),
                ],
            )
            dest1 = root / "d1"
            dest1.mkdir()
            with self.assertRaisesRegex(ValueError, "Duplicate artifact member"):
                self.mod.extract(str(dup_zip), str(dest1), 1024)
            self.assertEqual(list(dest1.iterdir()), [])

            # Per-file limit exceeded
            file_limit_zip = root / "file_limit.zip"
            make_zip(file_limit_zip, [("big.bin", b"a" * 20, zipfile.ZIP_STORED)])
            dest2 = root / "d2"
            dest2.mkdir()
            with patch.object(self.mod, "MAX_FILE", 10):
                with self.assertRaisesRegex(ValueError, "Artifact member limit exceeded"):
                    self.mod.extract(str(file_limit_zip), str(dest2), 1024)

            # Remaining budget exceeded across multiple entries
            budget_zip = root / "budget.zip"
            make_zip(
                budget_zip,
                [
                    ("part1.bin", b"a" * 6, zipfile.ZIP_STORED),
                    ("part2.bin", b"b" * 6, zipfile.ZIP_STORED),
                ],
            )
            dest3 = root / "d3"
            dest3.mkdir()
            with self.assertRaisesRegex(ValueError, "Expanded archive limit exceeded"):
                self.mod.extract(str(budget_zip), str(dest3), 10)
            self.assertEqual(list(dest3.iterdir()), [])

    def test_cli_prints_byte_count_on_success_and_redacts_details_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "ok.zip"
            dest = root / "dest"
            dest.mkdir()
            make_zip(archive, [("result.json", b"12345", zipfile.ZIP_STORED)])

            ok = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(archive), str(dest), "100"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(ok.returncode, 0)
            self.assertEqual(ok.stdout.strip(), "5")

            # Missing args / unsafe archive must fail with generic redacted diagnostic.
            bad = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(archive)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn(
                "Artifact ZIP extraction failed safety or integrity validation",
                bad.stderr,
            )
            self.assertNotIn(str(archive), bad.stderr)


if __name__ == "__main__":
    unittest.main()
