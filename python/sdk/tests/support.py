"""Shared test set-up: imports the SDK from this checkout and skips when `cryptography` is absent.

With WEAVE_REQUIRE_CRYPTOGRAPHY=1 (set by CI) a missing `cryptography` is a failed prerequisite instead of a skip."""
import os
import sys
import unittest
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

try:
    import cryptography  # noqa: F401
except ImportError:
    if os.environ.get('WEAVE_REQUIRE_CRYPTOGRAPHY') == '1':
        raise
    raise unittest.SkipTest(
        'cryptography is not installed; run `pip install -r python/sdk/requirements.txt` to test koalafacts-weave-sdk')

POSIX_ONLY = 'POSIX file modes are not enforced on Windows; this runs on Linux/macOS CI'
