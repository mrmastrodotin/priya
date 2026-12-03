"""Test fixtures for the MarkItDown bridge. Writes only inside FIXTURE_DIR."""

import zipfile
from pathlib import Path

FIXTURE_DIR = Path(r"D:\priya\.auto\fixtures").resolve()
FIXTURE_DIR.mkdir(parents=True, exist_ok=True)


def safe_path(name: str) -> Path:
    """Resolve inside FIXTURE_DIR only — no traversal, no absolute escapes."""
    p = (FIXTURE_DIR / name).resolve()
    if not str(p).startswith(str(FIXTURE_DIR) + os.sep):
        raise ValueError(f"path escapes fixture dir: {name}")
    return p


import os  # noqa: E402

# minimal .docx (hand-built OOXML zip)
doc = (
    '<?xml version="1.0"?>'
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    "<w:body>"
    "<w:p><w:r><w:t>Priya is an offline personal AI companion.</w:t></w:r></w:p>"
    "<w:p><w:r><w:t>She keeps every uploaded document as long-term knowledge.</w:t></w:r></w:p>"
    "</w:body></w:document>"
)
ct = (
    '<?xml version="1.0"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    "</Types>"
)
rels = (
    '<?xml version="1.0"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    "</Relationships>"
)
with zipfile.ZipFile(safe_path("sample.docx"), "w") as z:
    z.writestr("[Content_Types].xml", ct)
    z.writestr("_rels/.rels", rels)
    z.writestr("word/document.xml", doc)

# .xlsx via openpyxl
from openpyxl import Workbook  # noqa: E402

wb = Workbook()
ws = wb.active
ws.title = "Revenue"
ws.append(["Month", "Revenue"])
ws.append(["Jan", 1200])
ws.append(["Feb", 1450])
wb.save(safe_path("sample.xlsx"))

# .html
safe_path("sample.html").write_text(
    "<html><body><h1>Study Notes</h1><p>Subnet /26 gives 62 usable hosts.</p></body></html>",
    encoding="utf-8",
)

# image with text (for the OCR path)
from PIL import Image, ImageDraw, ImageFont  # noqa: E402

img = Image.new("RGB", (480, 160), "white")
d = ImageDraw.Draw(img)
try:
    font = ImageFont.truetype("arial.ttf", 42)
except Exception:
    font = None
d.text((30, 55), "HELLO PRIYA 42", fill="black", font=font)
img.save(safe_path("scan_test.png"))
print("fixtures written to", FIXTURE_DIR)
