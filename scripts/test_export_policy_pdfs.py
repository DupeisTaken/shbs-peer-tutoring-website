"""Unit tests for scripts/export-policy-pdfs.py without requiring ReportLab."""

import importlib.util
import io
from pathlib import Path
import re
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


SCRIPT_PATH = Path(__file__).resolve().parent / "export-policy-pdfs.py"


def build_fake_reportlab():
    """Return a minimal ReportLab module hierarchy plus a state recorder."""
    recorder = {
        "fonts": [],
        "families": [],
        "docs": [],
    }

    reportlab = types.ModuleType("reportlab")
    lib = types.ModuleType("reportlab.lib")
    colors = types.ModuleType("reportlab.lib.colors")
    colors.HexColor = lambda value: f"HexColor({value})"
    colors.white = "white"

    enums = types.ModuleType("reportlab.lib.enums")
    enums.TA_LEFT = 0

    pagesizes = types.ModuleType("reportlab.lib.pagesizes")
    pagesizes.A4 = (595.0, 842.0)

    styles = types.ModuleType("reportlab.lib.styles")

    class ParagraphStyle:
        def __init__(self, name, **kwargs):
            self.name = name
            self.kwargs = kwargs

    styles.ParagraphStyle = ParagraphStyle

    pdfbase = types.ModuleType("reportlab.pdfbase")
    pdfmetrics = types.ModuleType("reportlab.pdfbase.pdfmetrics")
    pdfmetrics.registerFont = lambda font: recorder["fonts"].append(font)
    pdfmetrics.registerFontFamily = lambda family, **kw: recorder["families"].append(
        (family, kw)
    )

    ttfonts = types.ModuleType("reportlab.pdfbase.ttfonts")

    class TTFont:
        def __init__(self, name, filename):
            self.name = name
            self.filename = filename

    ttfonts.TTFont = TTFont

    platypus = types.ModuleType("reportlab.platypus")

    class Frame:
        def __init__(self, x, y, width, height, **kwargs):
            self.x = x
            self.y = y
            self.width = width
            self.height = height
            self.kwargs = kwargs

    class PageTemplate:
        def __init__(self, id, frames, onPage=None):
            self.id = id
            self.frames = frames
            self.onPage = onPage

    class BaseDocTemplate:
        def __init__(
            self,
            filename,
            pagesize=pagesizes.A4,
            leftMargin=0,
            rightMargin=0,
            topMargin=0,
            bottomMargin=0,
            **kwargs,
        ):
            self.filename = filename
            self.pagesize = pagesize
            self.leftMargin = leftMargin
            self.rightMargin = rightMargin
            self.topMargin = topMargin
            self.bottomMargin = bottomMargin
            self.width = pagesize[0] - leftMargin - rightMargin
            self.height = pagesize[1] - topMargin - bottomMargin
            self.meta = kwargs
            self.page = 1
            self.templates = []
            self.story = None
            recorder["docs"].append(self)

        def addPageTemplates(self, template):
            self.templates.append(template)

        def build(self, story):
            self.story = list(story)

    class Paragraph:
        def __init__(self, text, style):
            self.text = text
            self.style = style

        def getPlainText(self):
            return re.sub(r"<[^>]+>", "", self.text)

    class Table:
        def __init__(self, data, colWidths=None, repeatRows=0, **kwargs):
            self.data = data
            self.colWidths = colWidths
            self.repeatRows = repeatRows
            self.kwargs = kwargs
            self.style = None

        def setStyle(self, style):
            self.style = style

    class TableStyle:
        def __init__(self, commands):
            self.commands = list(commands)

    class KeepTogether:
        def __init__(self, flowables):
            self.flowables = list(flowables)

    platypus.BaseDocTemplate = BaseDocTemplate
    platypus.Frame = Frame
    platypus.KeepTogether = KeepTogether
    platypus.PageTemplate = PageTemplate
    platypus.Paragraph = Paragraph
    platypus.Table = Table
    platypus.TableStyle = TableStyle

    lib.colors = colors
    modules = {
        "reportlab": reportlab,
        "reportlab.lib": lib,
        "reportlab.lib.colors": colors,
        "reportlab.lib.enums": enums,
        "reportlab.lib.pagesizes": pagesizes,
        "reportlab.lib.styles": styles,
        "reportlab.pdfbase": pdfbase,
        "reportlab.pdfbase.pdfmetrics": pdfmetrics,
        "reportlab.pdfbase.ttfonts": ttfonts,
        "reportlab.platypus": platypus,
    }
    return modules, recorder


def load_exporter():
    modules, recorder = build_fake_reportlab()
    with patch.dict(sys.modules, modules):
        spec = importlib.util.spec_from_file_location("export_policy_pdfs", SCRIPT_PATH)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module, recorder


class FakeCanvas:
    def __init__(self):
        self.calls = []

    def saveState(self):
        self.calls.append(("saveState",))

    def restoreState(self):
        self.calls.append(("restoreState",))

    def setStrokeColor(self, color):
        self.calls.append(("setStrokeColor", color))

    def setLineWidth(self, width):
        self.calls.append(("setLineWidth", width))

    def line(self, *coords):
        self.calls.append(("line", coords))

    def setFont(self, name, size):
        self.calls.append(("setFont", name, size))

    def setFillColor(self, color):
        self.calls.append(("setFillColor", color))

    def drawString(self, x, y, text):
        self.calls.append(("drawString", text))

    def drawRightString(self, x, y, text):
        self.calls.append(("drawRightString", text))

    def bookmarkPage(self, key):
        self.calls.append(("bookmarkPage", key))

    def addOutlineEntry(self, title, key, level=0):
        self.calls.append(("addOutlineEntry", title, key, level))


class ExportPolicyPdfsTests(unittest.TestCase):
    def setUp(self):
        self.mod, self.recorder = load_exporter()

    def test_inline_escapes_html_normalizes_dashes_and_formats_bold(self):
        raw = "**Rule A & B** — 10–12 min <strict> → **中文**"
        rendered = self.mod.inline(raw)
        self.assertEqual(
            rendered,
            "<b>Rule A &amp; B</b> - 10-12 min &lt;strict&gt; → <b>中文</b>",
        )

    def test_policy_document_adds_outline_only_for_section_headings(self):
        doc = self.mod.PolicyDocument("out.pdf")
        doc.canv = FakeCanvas()

        class Seq:
            def __init__(self):
                self.count = 0

            def nextf(self, _name):
                self.count += 1
                return self.count

        doc.seq = Seq()
        section = self.mod.Paragraph("<b>Attendance</b>", self.mod.ParagraphStyle("section"))
        body = self.mod.Paragraph("Body text", self.mod.ParagraphStyle("body"))
        doc.afterFlowable(section)
        doc.afterFlowable(body)

        self.assertEqual(
            doc.canv.calls,
            [
                ("bookmarkPage", "section-1"),
                ("addOutlineEntry", "Attendance", "section-1", 0),
            ],
        )

    def test_export_parses_headings_meta_wrapped_paragraphs_tables_and_page_furniture(self):
        md = "\n".join([
            "# Tutor Policy",
            "",
            "**Revision: 2026.04.10**",
            "",
            "## Attendance Rules",
            "First line of paragraph",
            "second wrapped line.",
            "",
            "### Late Notice",
            "",
            "| Rule | Detail |",
            "| --- | :--- |",
            "| **Missed** | Notify 24h prior |",
        ])
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "tutor-policy.en.md"
            dst = Path(tmp) / "tutor-policy.en.pdf"
            src.write_text(md, encoding="utf-8")
            with patch("sys.stdout", new=io.StringIO()) as out:
                self.mod.export(src, dst, "en")
            self.assertIn("Created tutor-policy.en.pdf", out.getvalue())

        self.assertEqual(len(self.recorder["docs"]), 1)
        doc = self.recorder["docs"][0]
        self.assertEqual(doc.meta["title"], "Tutor Policy")
        self.assertEqual(doc.meta["subject"], "Review draft 2026.04.10")

        story = doc.story
        self.assertEqual(len(story), 6)
        self.assertEqual(story[0].style.name, "title")
        self.assertEqual(story[1].style.name, "meta")
        self.assertEqual(story[2].style.name, "section")
        self.assertEqual(story[3].style.name, "body")
        self.assertEqual(story[3].text, "First line of paragraph second wrapped line.")
        self.assertEqual(story[4].style.name, "subsection")
        self.assertIsInstance(story[5], self.mod.KeepTogether)
        table = story[5].flowables[0]
        self.assertIsInstance(table, self.mod.Table)
        # Header + 1 data row; Markdown alignment separator row must be omitted.
        self.assertEqual(len(table.data), 2)
        self.assertEqual(table.data[1][0].text, "<b>Missed</b>")

        canvas = FakeCanvas()
        doc.templates[0].onPage(canvas, doc)
        drawn_strings = [call[1] for call in canvas.calls if call[0] in ("drawString", "drawRightString")]
        self.assertIn("TUTOR POLICY / EN", drawn_strings)
        self.assertIn("DRAFT FOR SCHOOL REVIEW  |  2026.04.10", drawn_strings)

    def test_export_zh_locale_uses_cjk_styles_and_chinese_meta_and_footer(self):
        md = "\n".join([
            "# 学生制度",
            "",
            "**修订版：2026.05.01**",
            "",
            "## 总则",
            "正文说明。",
        ])
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "tutee-policy.zh.md"
            dst = Path(tmp) / "tutee-policy.zh.pdf"
            src.write_text(md, encoding="utf-8")
            with patch("sys.stdout", new=io.StringIO()):
                self.mod.export(src, dst, "zh")

        doc = self.recorder["docs"][0]
        self.assertEqual(doc.story[1].style.name, "meta")
        self.assertEqual(doc.story[3].style.kwargs["fontName"], "PolicyZH")
        self.assertEqual(doc.story[3].style.kwargs["wordWrap"], "CJK")

        canvas = FakeCanvas()
        doc.templates[0].onPage(canvas, doc)
        drawn = [call[1] for call in canvas.calls if call[0] in ("drawString", "drawRightString")]
        self.assertIn("TUTEE POLICY / ZH", drawn)
        self.assertIn("待校方审核草案  |  2026.05.01", drawn)

    def test_export_fails_closed_on_unsupported_markdown(self):
        unsupported_samples = [
            "#### Level 4 heading",
            "- bullet list item",
            "* asterisk bullet item",
            "1. numbered list item",
            "> blockquote line",
            "```python",
            "See [link](https://example.test) for details",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for idx, bad_line in enumerate(unsupported_samples):
                with self.subTest(bad_line=bad_line):
                    src = Path(tmp) / f"tutor-bad-{idx}.en.md"
                    dst = Path(tmp) / f"tutor-bad-{idx}.en.pdf"
                    src.write_text(
                        f"# Policy\n\n**Revision: 2026.04.10**\n\n{bad_line}\n",
                        encoding="utf-8",
                    )
                    with self.assertRaisesRegex(ValueError, "Unsupported Markdown"):
                        self.mod.export(src, dst, "en")

    def test_cli_validates_missing_fonts_and_exports_all_four_documents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing_font = root / "missing.ttf"
            with patch.object(
                sys,
                "argv",
                [
                    "export-policy-pdfs.py",
                    "--output",
                    str(root / "out"),
                    "--font-en",
                    str(missing_font),
                ],
            ), patch("sys.stderr", new=io.StringIO()) as err:
                with self.assertRaises(SystemExit) as ctx:
                    self.mod.main()
            self.assertEqual(ctx.exception.code, 2)
            self.assertIn("Font missing", err.getvalue())

            # Create fake font files and all four source Markdown files.
            fonts = {}
            for key in ("en", "en-bold", "zh", "zh-bold"):
                font_path = root / f"{key}.ttf"
                font_path.write_bytes(b"fake-font")
                fonts[key] = font_path

            policies_dir = root / "prisma" / "policies"
            policies_dir.mkdir(parents=True)
            for audience in ("tutor", "tutee"):
                for locale in ("en", "zh"):
                    (policies_dir / f"{audience}-policy.{locale}.md").write_text(
                        f"# {audience} {locale}\n\n**Revision: 2026.06.01**\n\nBody.\n",
                        encoding="utf-8",
                    )

            out_dir = root / "rendered"
            with patch.object(self.mod, "ROOT", root), patch.object(
                sys,
                "argv",
                [
                    "export-policy-pdfs.py",
                    "--output",
                    str(out_dir),
                    "--font-en",
                    str(fonts["en"]),
                    "--font-en-bold",
                    str(fonts["en-bold"]),
                    "--font-zh",
                    str(fonts["zh"]),
                    "--font-zh-bold",
                    str(fonts["zh-bold"]),
                ],
            ), patch("sys.stdout", new=io.StringIO()):
                self.mod.main()

            self.assertTrue(out_dir.is_dir())
            self.assertEqual(
                [font.name for font in self.recorder["fonts"]],
                ["PolicyEN", "PolicyEN-Bold", "PolicyZH", "PolicyZH-Bold"],
            )
            self.assertEqual(
                [name for name, _ in self.recorder["families"]],
                ["PolicyEN", "PolicyZH"],
            )
            self.assertEqual(
                [Path(doc.filename).name for doc in self.recorder["docs"]],
                [
                    "tutor-policy.en.pdf",
                    "tutor-policy.zh.pdf",
                    "tutee-policy.en.pdf",
                    "tutee-policy.zh.pdf",
                ],
            )


if __name__ == "__main__":
    unittest.main()
