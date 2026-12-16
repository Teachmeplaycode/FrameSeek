"""Local document readers and batching shared by the importer and offline inspection."""
import re

from .docx_import import FIGURE_MARKER, extract_docx_text
from .markdown_fences import fenced_code_lines
from .pdf_text import MIN_TEXT_LAYER_CHARS, PdfExtraction, extract_pdf_document

MAX_FILE_BYTES = 25 * 1024 * 1024
TEXT_EXTENSIONS = {".txt", ".md", ".markdown", ".docx"}


def extract_pdf(content: bytes) -> PdfExtraction:
    """Read a local PDF once, retaining page boundaries and review notices."""
    try:
        try:
            import pymupdf
        except ModuleNotFoundError:  # Older PyMuPDF 1.24 releases only expose fitz.
            import fitz as pymupdf
    except ImportError as error:
        raise ValueError("读取 PDF 文字需要安装 PyMuPDF，或改用 DeepSeek 解析版面") from error
    with pymupdf.open(stream=content, filetype="pdf") as document:
        if document.needs_pass:
            raise ValueError("此 PDF 需要密码，请使用有权读取且无需密码的副本。")
        return extract_pdf_document(document)


def extract_pdf_for_ai(content: bytes) -> PdfExtraction:
    pdf = extract_pdf(content)
    if len(pdf.text.strip()) < MIN_TEXT_LAYER_CHARS:
        raise ValueError("这个 PDF 没有可读取的文字层，扫描件请改用 DeepSeek 解析版面")
    return pdf


def extract_text(content, extension):
    if extension == ".pdf":
        return extract_pdf_for_ai(content).text
    if extension != ".docx":
        try:
            return content.decode("utf-8-sig")
        except UnicodeDecodeError as error:
            raise ValueError("文本文件需使用 UTF-8 编码") from error
    return extract_docx_text(content)


ENGLISH_SECTION_PATTERN = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:[一二三四五六七八九十]+[、.．]\s*)?"
    r"(?:英语题?|(?:英语\s*)?(?:词汇题?|单词拼写|完形填空|阅读理解|英汉互译|翻译题?|写作题?)|"
    r"(?:(?:part|section)\s+[A-Z\dIVX]+[.\s:]+)?(?:vocabulary|cloze|reading comprehension|translation|writing))"
    r"(?:\s*[（(][^）)]*[）)])?\s*[:：]?\s*$", re.I
)
ENGLISH_PASSAGE_SECTION = re.compile(r"阅读理解|完形填空|reading comprehension|cloze", re.I)
ENGLISH_PASSAGE_MARKER = re.compile(r"^\s*(?:passage|text)\s+(?:\d+|[IVX]+|[A-Z])\s*[:：.]?\s*$", re.I)
SPECIALIZED_SECTION_PATTERN = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:(?:[一二三四五六七八九十]+|\d+)[、.．)]\s*)?"
    r"(?:(?:高数|高等数学|数学)\s*)?(?:计算|运算|作图|绘图|画图|证明)题"
    r"\s*(?:[（(][^）)]*[）)])?\s*[:：]?\s*$"
)


def chunk_text(text, target=6500):
    if not text.strip():
        raise ValueError("文件没有可读取的文字")
    if len(text) > 400_000:
        raise ValueError("文字超过 40 万字符，请拆分后导入")
    # Prefer question boundaries and keep the active section for unnumbered list items.
    chunks, current, heading = [], [], ""
    size = 0
    objective_section = False
    passage_section = False
    after_answer = False
    lines = text.replace("\r\n", "\n").splitlines()
    fenced = fenced_code_lines(lines)
    for index, line in enumerate(lines):
        if index in fenced:
            # Count the example toward the soft limit without changing the active section.
            current.append(line)
            size += len(line) + 1
            continue
        section = (re.match(r"^\s*[一二三四五六七八九十]+[、.．]\s*(?:单项选择|多项选择|选择|填空|判断|简答|编程|计算|论述)题", line)
                   or ENGLISH_SECTION_PATTERN.match(line) or SPECIALIZED_SECTION_PATTERN.match(line))
        question = re.match(r"^\s*(?:\d+[.．、)]\s*[^\d]|编程题[一二三四五六七八九十\d]+)", line)
        figure_line = bool(line.strip()) and not FIGURE_MARKER.sub("", line).strip()
        unnumbered_question = objective_section and after_answer and line.strip() and not figure_line
        # Keep a shared passage with its questions when crossing the soft batched-input limit.
        boundary = section or (ENGLISH_PASSAGE_MARKER.match(line) if passage_section else question or unnumbered_question)
        if size >= target and boundary:
            chunks.append("\n".join(current))
            current = [heading] if heading and not section else []
            size = len(heading) if current else 0
        if section:
            heading = line
            objective_section = bool(re.search(r"选择|填空|判断|词汇|单词拼写|vocabulary|cloze", line, flags=re.I))
            passage_section = bool(ENGLISH_PASSAGE_SECTION.search(line))
        if line.strip() and not figure_line:
            after_answer = bool(re.match(r"^\s*(?:参考答案|答案|answer)\s*[:：]", line, flags=re.I))
        current.append(line)
        size += len(line) + 1
    if current:
        chunks.append("\n".join(current))
    return chunks
