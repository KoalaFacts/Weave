from pathlib import Path
import tomllib
import unittest

import support  # noqa: F401 - imports the package from this checkout and skips without cryptography
from koalafacts_weave_cli import cli

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = PACKAGE_ROOT.parent.parent


class PackagingTests(unittest.TestCase):
    def test_pyproject_metadata_and_license(self) -> None:
        pyproject = tomllib.loads((PACKAGE_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        project = pyproject["project"]
        self.assertEqual(project["name"], "koalafacts-weave-cli")
        self.assertEqual(project["license"], "Apache-2.0")
        self.assertEqual(project["license-files"], ["LICENSE"])
        self.assertEqual(project["requires-python"], ">=3.12")
        self.assertIn("Typing :: Typed", project["classifiers"])
        self.assertIn("cli", project["keywords"])
        self.assertEqual(project["dependencies"], ["koalafacts-weave-sdk==0.1.0"])
        self.assertEqual(project["scripts"]["weave"], "koalafacts_weave_cli.cli:main")
        self.assertTrue(callable(cli.main))
        self.assertEqual(
            pyproject["tool"]["setuptools"]["package-data"]["koalafacts_weave_cli"],
            ["py.typed"],
        )
        self.assertTrue((PACKAGE_ROOT / "koalafacts_weave_cli" / "py.typed").is_file())
        self.assertTrue((PACKAGE_ROOT / "README.md").is_file())
        self.assertEqual(
            (PACKAGE_ROOT / "LICENSE").read_text(encoding="utf-8"),
            (REPO_ROOT / "LICENSE").read_text(encoding="utf-8"),
        )


if __name__ == "__main__":
    unittest.main()
