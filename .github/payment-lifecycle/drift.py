# Vendored from the payment lifecycle spec by `psm vendor`. Do not edit here.
"""The drift check a source repo runs on a pull request. Standard library only.

Each source repo carries a copy of this file, `surface.py` and its own manifest under
`.github/payment-lifecycle/`, written there by `psm vendor`. The check re-reads the manifest's
surface and cited code from the pull request and fails when payment behaviour moved and the
spec did not:

  1. Surface (status enums, contract events and functions, webhook events). If the pull request
     changes it, the manifest must be refreshed in the same pull request, which takes a spec change.
  2. Cited code (every function a transition cites). If the pull request changes it, the
     description must carry a `Payment-Spec:` line naming the spec change, or saying
     `no-change` with the reason.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

try:
    from . import surface
except ImportError:  # run as a script by the drift-check action, outside the package
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import surface

# How a pull request names the spec change. `psm vendor --public` rewrites this line.
SPEC_REFERENCE = "<reference to the spec change>"
DECLARATION = re.compile(
    r"^Payment-Spec:\s*(?:no-change\b[\s(:—-]*(?P<reason>\S.{9,})|(?P<pr>(?!no-change)\S.{2,}))",
    re.MULTILINE | re.IGNORECASE,
)


def _read(checkout: Path, path: str, commit: str | None) -> str | None:
    if commit is None:
        file = checkout / path
        return file.read_text() if file.is_file() else None
    result = subprocess.run(
        ["git", "-C", str(checkout), "show", f"{commit}:{path}"], capture_output=True, text=True, check=False
    )
    return result.stdout if result.returncode == 0 else None


def surface_key(entry: dict) -> str:
    name = entry.get("name") or entry.get("contract") or entry.get("symbol") or ""
    return f"{entry['kind']} {entry['path']} {name}".strip()


def citation_key(citation: dict) -> str:
    return f"{citation['path']} {citation.get('symbol') or citation['anchor']}"


def read_surface(manifest: dict, checkout: Path, commit: str | None) -> dict[str, object]:
    """Each surface entry's current values, keyed the way the report names it."""
    found: dict[str, object] = {}
    for entry in manifest["surface"]:
        text = _read(checkout, entry["path"], commit)
        try:
            found[surface_key(entry)] = None if text is None else surface.extract_entry(entry, text)
        except surface.SurfaceError:
            found[surface_key(entry)] = None
    return found


def read_citations(manifest: dict, checkout: Path, commit: str | None) -> dict[str, str | None]:
    """Each cited symbol's body hash, or None where it no longer resolves."""
    found: dict[str, str | None] = {}
    for citation in manifest["citations"]:
        target = {k: citation[k] for k in ("symbol", "anchor") if k in citation}
        text = _read(checkout, citation["path"], commit)
        try:
            found[citation_key(citation)] = (
                None if text is None else surface.cite(text, citation["path"], **target)["sha256"]
            )
        except surface.SurfaceError:
            found[citation_key(citation)] = None
    return found


def _flatten(values: object) -> set[str]:
    if values is None:
        return {"<missing>"}
    if isinstance(values, dict):
        return {f"{group}.{value}" for group, members in values.items() for value in members}
    return set(values)


def surface_diff(before: dict[str, object], after: dict[str, object]) -> list[str]:
    lines = []
    for key in sorted(set(before) | set(after)):
        old, new = _flatten(before.get(key)), _flatten(after.get(key))
        lines += [f"+ {key}: {value}" for value in sorted(new - old)]
        lines += [f"- {key}: {value}" for value in sorted(old - new)]
    return lines


def check(manifest: dict, checkout: Path, base: str | None, description: str) -> tuple[bool, str]:
    """Whether the pull request may merge, and the report."""
    spec_surface = {surface_key(entry): entry["values"] for entry in manifest["surface"]}
    head_surface = read_surface(manifest, checkout, None)
    base_surface = read_surface(manifest, checkout, base) if base else spec_surface
    by_pull_request = surface_diff(base_surface, head_surface)
    against_spec = surface_diff(spec_surface, head_surface)

    head_cited = read_citations(manifest, checkout, None)
    base_cited = (
        read_citations(manifest, checkout, base)
        if base
        else {citation_key(c): c["sha256"] for c in manifest["citations"]}
    )
    changed = sorted(
        key for key in head_cited if head_cited[key] != base_cited.get(key) and head_cited[key] is not None
    )
    lost = sorted(key for key in head_cited if head_cited[key] is None and base_cited.get(key) is not None)
    declared = DECLARATION.search(description or "")

    out = ["## Payment lifecycle drift check", ""]
    ok = True
    if by_pull_request and against_spec:
        ok = False
        out += [
            "**Fail: this change moves the payment lifecycle surface and the spec does not describe it.**",
            "",
            "Change the payment lifecycle spec to describe it, then refresh `.github/payment-lifecycle/manifest.json`",
            "in this pull request with `psm vendor`, so the reviewer sees the surface change next to the code.",
            "",
            "```diff",
            *against_spec,
            "```",
            "",
        ]
    elif by_pull_request:
        out += ["Surface changed, and the spec already describes it.", ""]
    elif against_spec:
        out += [
            "Note: the spec's surface differs from this branch, but this change did not cause it.",
            "",
            "```diff",
            *against_spec,
            "```",
            "",
        ]
    if lost and not (declared and declared.group("pr")):
        ok = False
        out += [
            "**Fail: code the spec cites no longer exists under that name.**",
            "",
            *[f"- `{key}`" for key in lost],
            "",
            f"The spec's citations must move with it. Add `Payment-Spec: {SPEC_REFERENCE}` to the description.",
            "",
        ]
    if changed and not declared:
        ok = False
        out += [
            "**Fail: this change edits code that payment transitions cite, and the description does not say what it means for the spec.**",
            "",
            *[f"- `{key}`" for key in changed],
            "",
            "Add one line to the pull request description:",
            "",
            f"- `Payment-Spec: {SPEC_REFERENCE}` when a guard, actor, effect on funds, emitted event or timeout changed, or",
            "- `Payment-Spec: no-change (<why the lifecycle is the same>)` when it did not.",
            "",
        ]
    elif changed:
        out += [f"Cited code changed ({len(changed)} symbol(s)); declared: `{declared.group(0).strip()}`.", ""]
    if ok and not (by_pull_request or changed or lost):
        out += ["No payment lifecycle surface or cited code changed.", ""]
    return ok, "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--checkout", type=Path, default=Path.cwd())
    parser.add_argument("--base", help="commit the pull request branched from; omit to compare with the manifest")
    arguments = parser.parse_args()
    manifest = json.loads(arguments.manifest.read_text())
    ok, report = check(manifest, arguments.checkout, arguments.base, os.environ.get("PR_BODY", ""))
    print(report)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as handle:
            handle.write(report + "\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
