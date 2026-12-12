import io
import zipfile

from modules.study.recall.docx_import import extract_docx_figures, extract_docx_text

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"


def _docx(body):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", (
            f'<w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>{body}</w:body></w:document>'
        ))
    return buf.getvalue()


def _run(text):
    return f"<w:r><w:t>{text}</w:t></w:r>"


def _mrun(text):
    return f"<m:r><m:t>{text}</m:t></m:r>"


def _math(inner):
    return f"<m:oMath>{inner}</m:oMath>"


def test_docx_math_both_paths_fraction_and_superscript():
    math = _math(
        _mrun("y=")
        + "<m:f><m:num>" + _mrun("1") + "</m:num><m:den>" + _mrun("2") + "</m:den></m:f>"
        + "<m:sSup><m:e>" + _mrun("x") + "</m:e><m:sup>" + _mrun("2") + "</m:sup></m:sSup>"
    )
    docx = _docx(f"<w:p>{_run('1. 求')}{math}{_run('的值')}</w:p>")
    expected = "\\(y=\\frac{1}{2}x^{2}\\)"
    assert expected in extract_docx_text(docx)
    assert expected in extract_docx_figures(docx).text


def test_docx_math_unknown_structure_keeps_text_for_review():
    math = _math("<m:d><m:e>" + _mrun("x+1") + "</m:e></m:d>")
    docx = _docx(f"<w:p>{_run('前')}{math}{_run('后')}</w:p>")
    expected = "前【公式待核对】x+1后"
    assert expected in extract_docx_text(docx)
    assert expected in extract_docx_figures(docx).text
