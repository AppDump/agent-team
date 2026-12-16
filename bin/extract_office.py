"""Convert a Word (.docx) or Excel (.xlsx) file to Markdown so the agents can read it.
Usage: python extract_office.py <input> <output.md>
Needs python-docx (Word) or openpyxl (Excel)."""
import sys
from pathlib import Path

MAX_ROWS = 2000  # per sheet; the original file is still there for full analysis


def cell(v):
    if v is None:
        return ""
    return str(v).replace("|", "\\|").replace("\n", " ").strip()


def table_md(rows):
    rows = [r for r in rows if any(c != "" for c in r)]
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    rows = [r + [""] * (width - len(r)) for r in rows]
    out = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * width]
    out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
    return "\n".join(out)


def word(path):
    import docx  # python-docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    d = docx.Document(path)
    parts = [f"# {Path(path).name}", ""]
    for block in d.element.body.iterchildren():
        tag = block.tag.split("}")[-1]
        if tag == "p":
            p = Paragraph(block, d)
            text = p.text.strip()
            if not text:
                continue
            style = (p.style.name or "").lower() if p.style is not None else ""
            if style.startswith("heading"):
                level = "".join(ch for ch in style if ch.isdigit()) or "2"
                parts.append("#" * min(int(level) + 1, 6) + " " + text)
            elif "list" in style:
                parts.append("- " + text)
            else:
                parts.append(text)
            parts.append("")
        elif tag == "tbl":
            t = Table(block, d)
            parts.append(table_md([[cell(c.text) for c in r.cells] for r in t.rows]))
            parts.append("")
    return "\n".join(parts)


def excel(path):
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    parts = [f"# {Path(path).name}", ""]
    for ws in wb.worksheets:
        parts.append(f"## Sheet: {ws.title}")
        rows, total = [], 0
        for r in ws.iter_rows(values_only=True):
            total += 1
            if len(rows) < MAX_ROWS:
                rows.append([cell(v) for v in r])
        parts.append(table_md(rows) or "(empty)")
        if total > MAX_ROWS:
            parts.append(f"\n_Showing the first {MAX_ROWS} of {total} rows. Use the original file for the rest._")
        parts.append("")
    return "\n".join(parts)


def main():
    src, dst = sys.argv[1], sys.argv[2]
    ext = Path(src).suffix.lower()
    md = word(src) if ext == ".docx" else excel(src)
    Path(dst).write_text(md, encoding="utf-8")


if __name__ == "__main__":
    main()
