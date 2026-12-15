"""Regression cases for the documentation gate; no network or live files."""
from pathlib import Path
import json
from tempfile import TemporaryDirectory
from unittest import TestCase, main

from check_documentation import GUIDES, check


class DocumentationTest(TestCase):
    def test_missing_link_anchor_png_and_landing_budget(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "docs").mkdir()
            for name in GUIDES:
                (root / "docs" / f"{name}.md").write_text("# Guide\n")
            (root / "screenshots").mkdir()
            (root / "frontend" / "e2e").mkdir(parents=True)
            (root / "frontend" / "e2e" / "screenshots.spec.ts").touch()
            manifest = root / "docs" / "workflow-screenshots.json"
            manifest.write_text(json.dumps({"screenshots.spec.ts": {"pngs": ["0.png"]}}))
            for n in range(7):
                (root / "screenshots" / f"{n}.png").write_bytes(b"\x89PNG\r\n\x1a\n")
            (root / "README.md").write_text(
                "[Guide](docs/equity.md#guide)\n![Image](screenshots/0.png)\n"
            )
            self.assertEqual(check(root), [])
            (root / "README.md").write_text("![Image](screenshots/0.png)\n" * 7)
            self.assertTrue(any("maximum" in error for error in check(root)))
            (root / "README.md").write_text(
                "[Bad anchor](docs/equity.md#not-there)\n"
                "[Missing](docs/missing.md)\n"
                + "\n".join(f"![Image](screenshots/{n}.png)" for n in range(7))
            )
            # Verify that new published captures cannot silently lack a generator.
            self.assertTrue(any("No screenshot generator mapping" in error for error in check(root)))
            manifest.write_text(json.dumps({"screenshots.spec.ts": {"pngs": [f"{n}.png" for n in range(7)]}}))
            errors = check(root)
            self.assertEqual(len(errors), 3)
            self.assertTrue(any("missing anchor" in error for error in errors))
            self.assertTrue(any("unresolved" in error for error in errors))
            self.assertTrue(any("maximum" in error for error in errors))


if __name__ == "__main__":
    main()
