"""Convert binary office / PDF documents into provenance-stamped plain text.

Word (.docx), Excel (.xlsx/.xlsm), PowerPoint (.pptx), PDF (.pdf), CSV/TSV,
HTML and plain text / Markdown are supported. The output is UTF-8 text with a
``[SOURCE: ...]`` header on the first line, ready for the wiki extraction
pipeline. Scanned PDFs without a text layer are rejected with a clear message
(OCR is out of scope).
"""

from __future__ import annotations

import csv
import io
import re
from datetime import date
from html.parser import HTMLParser
from pathlib import Path

SUPPORTED = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".html", ".htm",
    ".docx", ".xlsx", ".xlsm", ".pptx", ".pdf",
}

MAX_COLS = 80
MAX_ROWS = 4000
MAX_UPLOAD_BYTES = 40 * 1024 * 1024

_HEADER_RE = re.compile(r"^\s*\[SOURCE:", re.I)


class ConversionError(Exception):
    pass


def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    text = str(value).replace("\r", " ").replace("\n", " ").strip()
    return re.sub(r"\s+", " ", text)


def _pipe_row(cells: list[str]) -> str:
    while cells and not cells[-1]:
        cells.pop()
    if not any(cells):
        return ""
    return "| " + " | ".join(cells) + " |"


# --------------------------------------------------------------------------- docx


def _convert_docx(data: bytes) -> str:
    from docx import Document
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    try:
        doc = Document(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001
        raise ConversionError(f"Word 文档无法解析（仅支持 .docx）：{exc}")

    out: list[str] = []
    for child in doc.element.body.iterchildren():
        if child.tag == qn("w:p"):
            text = Paragraph(child, doc).text.strip()
            if text:
                out.append(text)
        elif child.tag == qn("w:tbl"):
            table = Table(child, doc)
            rows: list[str] = []
            for row in table.rows:
                cells = [_cell(c.text) for c in row.cells]
                line = _pipe_row(cells[:MAX_COLS])
                if line:
                    rows.append(line)
            if rows:
                if out and out[-1] != "":
                    out.append("")
                out.extend(rows)
                out.append("")
    text = "\n".join(out).strip()
    if not text:
        raise ConversionError("Word 文档中没有可提取的文字")
    return text


# --------------------------------------------------------------------------- xlsx


def _convert_xlsx(data: bytes) -> str:
    import openpyxl

    try:
        wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=False)
    except Exception as exc:  # noqa: BLE001
        raise ConversionError(f"Excel 工作簿無法解析（仅支持 .xlsx/.xlsm，旧 .xls 请先另存为 .xlsx）：{exc}")

    out: list[str] = []
    for ws in wb.worksheets:
        rows: list[str] = []
        truncated = False
        for i, row in enumerate(ws.iter_rows(values_only=True), 1):
            if i > MAX_ROWS:
                truncated = True
                break
            cells = [_cell(v) for v in list(row)[:MAX_COLS]]
            line = _pipe_row(cells)
            if line:
                rows.append(line)
        if rows:
            out.append(f"## 工作表：{ws.title}")
            out.extend(rows)
            if truncated:
                out.append(f"（工作表超过 {MAX_ROWS} 行，后续内容已截断）")
            out.append("")
    text = "\n".join(out).strip()
    if not text:
        raise ConversionError("Excel 工作簿中没有可提取的数据")
    return text


# --------------------------------------------------------------------------- pptx


def _convert_pptx(data: bytes) -> str:
    from pptx import Presentation

    try:
        prs = Presentation(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001
        raise ConversionError(f"PowerPoint 文件无法解析（仅支持 .pptx）：{exc}")

    out: list[str] = []
    for idx, slide in enumerate(prs.slides, 1):
        lines: list[str] = []
        for shape in slide.shapes:
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    cells = [_cell(c.text) for c in row.cells]
                    line = _pipe_row(cells[:MAX_COLS])
                    if line:
                        lines.append(line)
                continue
            if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    text = para.text.strip()
                    if text:
                        lines.append(text)
        if lines:
            out.append(f"## 幻灯片 {idx}")
            out.extend(lines)
            out.append("")
    text = "\n".join(out).strip()
    if not text:
        raise ConversionError("PowerPoint 文件中没有可提取的文字")
    return text


# --------------------------------------------------------------------------- pdf


def _convert_pdf(data: bytes) -> str:
    try:
        import pymupdf
    except Exception:  # pragma: no cover - fallback for older installs
        import fitz as pymupdf  # type: ignore

    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as exc:  # noqa: BLE001
        raise ConversionError(f"PDF 文件无法解析：{exc}")

    parts: list[str] = []
    total = 0
    for i, page in enumerate(doc, 1):
        text = page.get_text("text").strip()
        if text:
            total += len(text)
            parts.append(f"## 第 {i} 页\n{text}")
    if total < 30:
        raise ConversionError("PDF 未提取到可用文本（可能是扫描件），请先做 OCR 再导入")
    return "\n\n".join(parts)


# --------------------------------------------------------------------------- csv / html / text


def _convert_csv(data: bytes, delimiter: str = ",") -> str:
    text = _decode(data)
    rows = list(csv.reader(io.StringIO(text), delimiter=delimiter))
    out: list[str] = []
    for i, row in enumerate(rows):
        if i >= MAX_ROWS:
            out.append(f"（超过 {MAX_ROWS} 行，后续内容已截断）")
            break
        line = _pipe_row([_cell(c) for c in row[:MAX_COLS]])
        if line:
            out.append(line)
    if not out:
        raise ConversionError("表格文件中没有可提取的数据")
    return "\n".join(out)


class _HTMLText(HTMLParser):
    _SKIP = {"script", "style", "noscript", "template", "svg"}
    _BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6",
              "section", "article", "header", "footer", "table", "ul", "ol", "pre", "blockquote"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self._SKIP:
            self._skip += 1
        elif tag in self._BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self._SKIP and self._skip:
            self._skip -= 1
        elif tag in ("td", "th"):
            self.parts.append(" | ")

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def _convert_html(data: bytes) -> str:
    parser = _HTMLText()
    parser.feed(_decode(data))
    lines = [re.sub(r"\s+", " ", line).strip() for line in "".join(parser.parts).splitlines()]
    lines = [line for line in lines if line]
    if not lines:
        raise ConversionError("HTML 文件中没有可提取的文字")
    return "\n".join(lines)


# --------------------------------------------------------------------------- entry


def convert_file(filename: str, data: bytes) -> tuple[str, str, str]:
    """Convert one uploaded file.

    Returns ``(converted_filename, text, format_label)`` where ``text`` starts
    with a ``[SOURCE: ...]`` provenance header. Raises ``ConversionError`` with
    a user-facing Chinese message on failure.
    """
    if len(data) > MAX_UPLOAD_BYTES:
        raise ConversionError(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB 上限")
    name = Path((filename or "").replace("\\", "/")).name
    if not name:
        raise ConversionError("文件名为空")
    ext = Path(name).suffix.lower()
    if ext not in SUPPORTED:
        raise ConversionError(f"不支持的文件类型：{ext or '（无扩展名）'}")
    if not data:
        raise ConversionError("文件内容为空")

    if ext == ".docx":
        body = _convert_docx(data)
    elif ext in (".xlsx", ".xlsm"):
        body = _convert_xlsx(data)
    elif ext == ".pptx":
        body = _convert_pptx(data)
    elif ext == ".pdf":
        body = _convert_pdf(data)
    elif ext == ".csv":
        body = _convert_csv(data, ",")
    elif ext == ".tsv":
        body = _convert_csv(data, "\t")
    elif ext in (".html", ".htm"):
        body = _convert_html(data)
    else:  # txt / md / markdown
        body = _decode(data).strip()
        if not body:
            raise ConversionError("文本文件内容为空")

    converted = Path(name).stem + ".txt"
    if _HEADER_RE.match(body):
        # plain text that already carries its own provenance header
        return converted, body.rstrip() + "\n", ext.lstrip(".")
    fmt = ext.lstrip(".")
    header = f"[SOURCE: {name} | format: {fmt} | converted: {date.today().isoformat()}]"
    return converted, f"{header}\n\n{body.strip()}\n", fmt
