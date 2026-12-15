"""Check relative links and published screenshots in the curated README guides."""
from pathlib import Path
import json
import re
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
GUIDES = (
    "getting-started",
    "equity",
    "retirement-and-compensation",
    "account-and-privacy",
    "connecting-ai",
    "administration",
    "development-and-operations",
)
MAX_README_SCREENSHOTS = 6
LINK = re.compile(r"\]\(([^)\s]+)\)")
HEADING = re.compile(r"^#{1,6} +(.+?)\s*$", re.M)


def markdown_text(path):
    # Do not interpret examples within fenced code blocks as real links/headings.
    return re.sub(r"^\s*```[^\n]*\n.*?^\s*```\s*$", "", path.read_text(), flags=re.M | re.S)


def anchors(path):
    seen = {}
    result = set()
    for title in HEADING.findall(markdown_text(path)):
        base = re.sub(r"[^\w -]", "", title.lower()).replace(" ", "-")
        index = seen.get(base, 0)
        seen[base] = index + 1
        result.add(f"{base}-{index}" if index else base)
    return result


def check(root=ROOT):
    errors = []
    published = set()
    landing_count = 0
    for doc in [root / "README.md", *(root / "docs" / f"{name}.md" for name in GUIDES)]:
        if not doc.is_file():
            errors.append(f"Missing guide: {doc.relative_to(root)}")
            continue
        for target in LINK.findall(markdown_text(doc)):
            url = urlsplit(target)
            if url.scheme or url.netloc or target.startswith("/"):
                continue
            file = (doc.parent / unquote(url.path)).resolve() if url.path else doc
            if not file.is_relative_to(root.resolve()) or not file.exists():
                errors.append(f"{doc.relative_to(root)}: unresolved {target}")
                continue
            if url.fragment and file.suffix == ".md" and url.fragment not in anchors(file):
                errors.append(f"{doc.relative_to(root)}: missing anchor {target}")
            if file.suffix.lower() == ".png":
                published.add(file)
                if doc.name == "README.md":
                    landing_count += 1
                if not file.is_file() or file.read_bytes()[:8] != b"\x89PNG\r\n\x1a\n":
                    errors.append(f"{doc.relative_to(root)}: invalid PNG {target}")
    if landing_count > MAX_README_SCREENSHOTS:
        errors.append(f"README contains {landing_count} screenshots; maximum {MAX_README_SCREENSHOTS}. Move detailed flows to a linked guide.")
    manifest = root / "docs" / "workflow-screenshots.json"
    if not manifest.is_file():
        errors.append("Missing workflow screenshot generator manifest")
    else:
        try:
            groups = json.loads(manifest.read_text())
            mapped = set()
            for spec, group in groups.items():
                if not (root / "frontend" / "e2e" / spec).is_file():
                    errors.append(f"Missing screenshot generator: {spec}")
                for name in group["pngs"]:
                    file = (root / "screenshots" / name).resolve()
                    if file in mapped:
                        errors.append(f"Duplicate screenshot mapping: {name}")
                    mapped.add(file)
            for file in sorted(published - mapped):
                errors.append(f"No screenshot generator mapping: {file.name}")
            for file in sorted(mapped - published):
                errors.append(f"Unpublished screenshot mapping: {file.name}")
        except (ValueError, KeyError, TypeError) as exc:
            errors.append(f"Invalid workflow screenshot manifest: {exc}")
    print(f"Documentation: {landing_count} landing-page screenshots, {len(published)} unique published PNGs, {len(GUIDES)} topic guides.")
    return errors


if __name__ == "__main__":
    issues = check()
    for issue in issues:
        print(issue, file=sys.stderr)
    sys.exit(bool(issues))
