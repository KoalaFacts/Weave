import json
from pathlib import Path
import re
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_DIGEST_RE = re.compile(r"@sha256:[0-9a-f]{64}$")
EXACT_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
EXACT_SEMVER_RE = re.compile(
    r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"
)
NPM_DEP_REF_RE = re.compile(r"^\$[A-Za-z0-9@/_.-]+$")
PIP_EXACT_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:\[[^\]]+\])?==[^\s;#]+$")
PIP_HASH_RE = re.compile(r"--hash=sha256:[0-9a-f]{64}(?:\s|$)")

YAML_RUNS_ON_RE = re.compile(r"^\s*runs-on:\s*(.+)$")
YAML_USES_RE = re.compile(r"^\s*(?:-\s*)?uses:\s*(.+)$")
YAML_NODE_VERSION_RE = re.compile(r"^\s*node-version:\s*(.+)$")
YAML_PYTHON_VERSION_RE = re.compile(r"^\s*python-version:\s*(.+)$")
YAML_IMAGE_RE = re.compile(r"^\s*(?:-\s*)?image:\s*(.+)$")
DOCKER_FROM_RE = re.compile(
    r"^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?",
    re.IGNORECASE,
)


def _strip_yaml_value(raw: str) -> str:
    value = raw.strip()
    if value.startswith(("'", '"')):
        quote = value[0]
        end = value.find(quote, 1)
        if end != -1:
            return value[1:end].strip()
    if "#" in value:
        value = value.split("#", 1)[0].strip()
    return value


def check_workflow_text(path_label: str, text: str) -> list[str]:
    errors: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip()
        if stripped.startswith("#"):
            continue

        if m := YAML_RUNS_ON_RE.match(line):
            value = _strip_yaml_value(m.group(1))
            if "-latest" in value.lower():
                errors.append(
                    f"{path_label}:{lineno}: floating runner image '{value}'"
                )
            continue

        if m := YAML_USES_RE.match(line):
            value = _strip_yaml_value(m.group(1))
            if value.startswith("./"):
                continue
            if "@" not in value:
                errors.append(
                    f"{path_label}:{lineno}: action '{value}' is missing @<sha>"
                )
            else:
                ref = value.rsplit("@", 1)[1]
                if not SHA40_RE.match(ref):
                    errors.append(
                        f"{path_label}:{lineno}: action '{value}' is not pinned to a 40-char commit SHA"
                    )
            continue

        if m := YAML_NODE_VERSION_RE.match(line):
            value = _strip_yaml_value(m.group(1))
            if not EXACT_VERSION_RE.match(value):
                errors.append(
                    f"{path_label}:{lineno}: node-version '{value}' must be exact X.Y.Z"
                )
            continue

        if m := YAML_PYTHON_VERSION_RE.match(line):
            value = _strip_yaml_value(m.group(1))
            if not EXACT_VERSION_RE.match(value):
                errors.append(
                    f"{path_label}:{lineno}: python-version '{value}' must be exact X.Y.Z"
                )
            continue

        if m := YAML_IMAGE_RE.match(line):
            value = _strip_yaml_value(m.group(1))
            if not SHA256_DIGEST_RE.search(value):
                errors.append(
                    f"{path_label}:{lineno}: container image '{value}' must pin @sha256:<64 hex>"
                )

    return errors


def check_dockerfile_text(path_label: str, text: str) -> list[str]:
    errors: list[str] = []
    stages: set[str] = set()
    for lineno, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        m = DOCKER_FROM_RE.match(line)
        if not m:
            continue
        image = m.group(1)
        alias = m.group(2)
        if image.lower() != "scratch" and image.lower() not in stages:
            if not SHA256_DIGEST_RE.search(image):
                errors.append(
                    f"{path_label}:{lineno}: base image '{image}' must pin @sha256:<64 hex>"
                )
        if alias:
            stages.add(alias.lower())
    return errors


def _check_overrides(path_label: str, prefix: str, node: object, errors: list[str]) -> None:
    if isinstance(node, str):
        if not (EXACT_SEMVER_RE.match(node) or NPM_DEP_REF_RE.match(node)):
            errors.append(
                f"{path_label}: override {prefix}='{node}' must be exact semver or $dep ref"
            )
    elif isinstance(node, dict):
        for key, value in node.items():
            _check_overrides(path_label, f"{prefix}.{key}", value, errors)
    else:
        errors.append(
            f"{path_label}: override {prefix} has unexpected type {type(node).__name__}"
        )


def check_package_json(path_label: str, data: dict, has_lockfile: bool) -> list[str]:
    errors: list[str] = []
    for section in (
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    ):
        deps = data.get(section)
        if not isinstance(deps, dict):
            continue
        for name, spec in deps.items():
            if not isinstance(spec, str) or not EXACT_SEMVER_RE.match(spec):
                errors.append(
                    f"{path_label}: {section}.{name}='{spec}' must be an exact semver"
                )

    overrides = data.get("overrides")
    if isinstance(overrides, dict):
        _check_overrides(path_label, "overrides", overrides, errors)

    has_deps = bool(data.get("dependencies")) or bool(data.get("devDependencies"))
    if has_deps and not has_lockfile:
        errors.append(
            f"{path_label}: declares dependencies/devDependencies without a tracked package-lock.json"
        )
    return errors


def check_requirements_in(path_label: str, text: str) -> list[str]:
    errors: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        stripped = line.split("#", 1)[0].strip()
        if not stripped:
            continue
        if not PIP_EXACT_RE.match(stripped):
            errors.append(
                f"{path_label}:{lineno}: requirement '{stripped}' must use exact == pin"
            )
    return errors


def check_requirements_txt(path_label: str, text: str) -> list[str]:
    errors: list[str] = []
    logical_lines: list[tuple[int, str]] = []
    buf = ""
    start_line = 0
    for lineno, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.split("#", 1)[0].strip()
        if not stripped and not buf:
            continue
        if not buf:
            start_line = lineno
        if stripped.endswith("\\"):
            buf += stripped[:-1] + " "
            continue
        buf += stripped
        logical_lines.append((start_line, buf.strip()))
        buf = ""
    if buf.strip():
        logical_lines.append((start_line, buf.strip()))

    for lineno, entry in logical_lines:
        first_token = entry.split(None, 1)[0]
        if not PIP_EXACT_RE.match(first_token):
            errors.append(
                f"{path_label}:{lineno}: requirement '{first_token}' must use exact == pin"
            )
        if not PIP_HASH_RE.search(entry):
            errors.append(
                f"{path_label}:{lineno}: requirement '{first_token}' is missing --hash=sha256:<64 hex>"
            )
    return errors


def _git_ls_files(*patterns: str) -> list[str]:
    result = subprocess.run(
        ["git", "ls-files", "--", *patterns],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    return [line for line in result.stdout.splitlines() if line]


class VersionPinningUnitTests(unittest.TestCase):
    def test_workflow_pinning_rejects_unpinned_and_accepts_pinned(self) -> None:
        bad_sha = "v6"
        good_sha = "3d3c42e5aac5ba805825da76410c181273ba90b1"
        good_digest = "a" * 64

        bad_workflow = "\n".join(
            [
                "jobs:",
                "  test:",
                "    runs-on: ubuntu-latest",
                "    container:",
                "      image: node:24-alpine",
                "    steps:",
                f"      - uses: actions/checkout@{bad_sha}",
                "      - uses: actions/setup-node@" + good_sha,
                "        with:",
                "          node-version: '24'",
                "      - uses: actions/setup-python@" + good_sha,
                "        with:",
                "          python-version: '3.12'",
            ]
        )
        errors = check_workflow_text("bad.yml", bad_workflow)
        self.assertEqual(len(errors), 5, errors)
        self.assertTrue(any("ubuntu-latest" in e for e in errors))
        self.assertTrue(any("node:24-alpine" in e for e in errors))
        self.assertTrue(any("actions/checkout@v6" in e for e in errors))
        self.assertTrue(any("node-version '24'" in e for e in errors))
        self.assertTrue(any("python-version '3.12'" in e for e in errors))

        good_workflow = "\n".join(
            [
                "jobs:",
                "  test:",
                "    runs-on: ubuntu-24.04",
                "    container:",
                f"      image: ghcr.io/org/app:1.0@sha256:{good_digest}",
                "    steps:",
                "      # uses: actions/ignored@v1",
                f"      - uses: actions/checkout@{good_sha} # v6",
                "      - uses: ./.github/actions/setup-playwright-sandbox",
                f"      - uses: actions/setup-node@{good_sha} # v7.2.0",
                "        with:",
                "          node-version: '24.22.1'",
                f"      - uses: actions/setup-python@{good_sha} # v7.1.0",
                "        with:",
                "          python-version: '3.12.16'",
            ]
        )
        self.assertEqual(check_workflow_text("good.yml", good_workflow), [])

    def test_dockerfile_pinning_rejects_tag_only_and_accepts_digest_and_multistage(
        self,
    ) -> None:
        digest = "b" * 64
        bad_df = "\n".join(
            [
                "FROM node:24-alpine",
                "FROM --platform=linux/amd64 ubuntu:latest AS base",
            ]
        )
        errors = check_dockerfile_text("Dockerfile", bad_df)
        self.assertEqual(len(errors), 2, errors)

        good_df = "\n".join(
            [
                f"FROM --platform=linux/amd64 node:24@sha256:{digest} AS builder",
                "FROM builder AS final",
                "FROM scratch",
            ]
        )
        self.assertEqual(check_dockerfile_text("Dockerfile", good_df), [])

    def test_package_json_pinning_rejects_ranges_and_missing_lockfile(self) -> None:
        bad_pkg = {
            "dependencies": {
                "a": "^1.2.3",
                "b": "~1.2.3",
                "c": "latest",
                "d": ">=1.0.0",
            },
            "overrides": {
                "miniflare": {"undici": "^7.0.0"},
            },
        }
        errors = check_package_json("pkg/package.json", bad_pkg, has_lockfile=False)
        self.assertEqual(len(errors), 6, errors)

        good_pkg = {
            "engines": {"node": ">=24"},
            "dependencies": {"drizzle-orm": "0.45.4"},
            "devDependencies": {"miniflare": "5.20261201.0-beta"},
            "overrides": {
                "miniflare": {"undici": "7.30.1"},
                "esbuild": "$esbuild",
            },
        }
        self.assertEqual(
            check_package_json("pkg/package.json", good_pkg, has_lockfile=True), []
        )

        # Workspace members are covered by their parent workspace's lockfile.
        self.assertEqual(
            check_package_json("ws/cli/package.json", good_pkg, has_lockfile=True), []
        )

        zero_dep_pkg = {"name": "tool", "engines": {"node": ">=24"}}
        self.assertEqual(
            check_package_json("tool/package.json", zero_dep_pkg, has_lockfile=False),
            [],
        )

    def test_python_requirements_pinning(self) -> None:
        good_hash = "c" * 64
        self.assertEqual(len(check_requirements_in("requirements.in", "cryptography>=50.0.2\n")), 1)
        self.assertEqual(check_requirements_in("requirements.in", "cryptography==50.0.2\n"), [])

        bad_txt = "cryptography==50.0.2\n"
        errors = check_requirements_txt("requirements.txt", bad_txt)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("missing --hash=sha256", errors[0])

        good_txt = (
            "cryptography==50.0.2 \\\n"
            f"    --hash=sha256:{good_hash}\n"
            "    # via -r requirements.in\n"
        )
        self.assertEqual(check_requirements_txt("requirements.txt", good_txt), [])


class RepoVersionPinningTests(unittest.TestCase):
    def test_repo_workflows_and_actions_are_pinned(self) -> None:
        paths = _git_ls_files(
            ".github/workflows/*.yml",
            ".github/workflows/*.yaml",
            ".github/actions/**/*.yml",
            ".github/actions/**/*.yaml",
        )
        self.assertGreater(len(paths), 0, "expected tracked GitHub workflow/action files")
        errors: list[str] = []
        for rel in paths:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            errors.extend(check_workflow_text(rel, text))
        self.assertEqual(errors, [], "\n".join(errors))

    def test_repo_container_files_are_pinned(self) -> None:
        paths = _git_ls_files(
            "*Dockerfile*",
            "*.dockerfile",
            "*compose*.yml",
            "*compose*.yaml",
        )
        errors: list[str] = []
        for rel in paths:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            if rel.endswith((".yml", ".yaml")):
                errors.extend(check_workflow_text(rel, text))
            else:
                errors.extend(check_dockerfile_text(rel, text))
        self.assertEqual(errors, [], "\n".join(errors))

    def test_repo_package_json_files_are_pinned(self) -> None:
        all_files = set(_git_ls_files("**/package-lock.json", "package-lock.json"))
        pkg_paths = _git_ls_files("**/package.json", "package.json")
        self.assertGreater(len(pkg_paths), 0, "expected tracked package.json files")
        workspace_members: set[str] = set()
        for rel in pkg_paths:
            data = json.loads((REPO_ROOT / rel).read_text(encoding="utf-8"))
            workspaces = data.get("workspaces")
            if isinstance(workspaces, list):
                parent = str(Path(rel).parent).replace("\\", "/")
                lock_rel = f"{parent}/package-lock.json" if parent != "." else "package-lock.json"
                if lock_rel in all_files:
                    for member in workspaces:
                        member_rel = f"{parent}/{member}/package.json" if parent != "." else f"{member}/package.json"
                        workspace_members.add(member_rel)
        errors: list[str] = []
        for rel in pkg_paths:
            data = json.loads((REPO_ROOT / rel).read_text(encoding="utf-8"))
            lock_rel = str(Path(rel).parent / "package-lock.json").replace("\\", "/")
            if lock_rel.startswith("./"):
                lock_rel = lock_rel[2:]
            covered = (lock_rel in all_files) or (rel in workspace_members)
            errors.extend(check_package_json(rel, data, has_lockfile=covered))
        self.assertEqual(errors, [], "\n".join(errors))

    def test_repo_python_requirements_are_pinned(self) -> None:
        in_paths = _git_ls_files("**/requirements*.in", "requirements*.in")
        txt_paths = _git_ls_files("**/requirements*.txt", "requirements*.txt")
        self.assertGreater(len(txt_paths), 0, "expected tracked requirements.txt files")
        errors: list[str] = []
        for rel in in_paths:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            errors.extend(check_requirements_in(rel, text))
        for rel in txt_paths:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            errors.extend(check_requirements_txt(rel, text))
        self.assertEqual(errors, [], "\n".join(errors))


if __name__ == "__main__":
    unittest.main()
