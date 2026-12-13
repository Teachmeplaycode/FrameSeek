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


def _fraction(extra=""):
    return (f"<m:f>{extra}<m:num>{_mrun('8')}</m:num>"
            f"<m:den>{_mrun('3')}</m:den></m:f>")


def test_display_math_and_inline_runs_in_tables_do_not_flatten_or_duplicate():
    radical = f"<m:rad><m:deg>{_mrun('3')}</m:deg><m:e>{_fraction()}</m:e></m:rad>"
    sub_sup = (f"<m:sSubSup><m:e>{_mrun('a')}</m:e><m:sub>{_mrun('n')}</m:sub>"
               f"<m:sup>{_mrun('2')}</m:sup></m:sSubSup>")
    docx = _docx(f"""<w:tbl><w:tr>
      <w:tc><w:p><m:oMathPara>{_math(radical)}{_math(sub_sup)}</m:oMathPara></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>答：</w:t>{_math(_fraction())}<w:t>。</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>""")
    expected = r"| \(\sqrt[3]{\frac{8}{3}}\)\(a_{n}^{2}\) | 答：\(\frac{8}{3}\)。 |"
    assert extract_docx_text(docx).splitlines()[0] == expected
    assert extract_docx_figures(docx).text.splitlines()[0] == expected


def test_unsupported_stacked_values_and_missing_parts_are_never_guessed(tmp_path):
    from modules.study.cli import inspect_file, main

    stacked = _fraction('<m:fPr><m:type m:val="noBar"/></m:fPr>')
    incomplete = f"<m:f><m:num>{_mrun('5')}</m:num><m:den/></m:f>"
    data = _docx(f"<w:p>{_run('第一题')}</w:p><w:p>{_math(stacked)}{_math(incomplete)}</w:p>")
    text = "第一题\n【公式待核对】83【公式待核对】5"
    assert extract_docx_text(data) == text
    assert extract_docx_figures(data).text == text
    path = tmp_path / "formulas.docx"
    path.write_bytes(data)
    assert inspect_file(path)["formulaWarnings"] == [{"line": 2, "count": 2}]
    assert main(["inspect", str(path)]) == 0
    assert path.read_bytes() == data


def test_unsupported_matrix_keeps_row_and_cell_boundaries_for_review():
    rows = "".join("<m:mr>" + "".join(f"<m:e>{_mrun(n)}</m:e>" for n in row) + "</m:mr>"
                   for row in (("1", "2"), ("3", "4")))
    math = _math(f"<m:d><m:e><m:m>{rows}</m:m></m:e></m:d>")
    data = _docx(f"<w:p>{_run('求矩阵')}{math}{_run('的行列式。')}</w:p>")
    assert extract_docx_text(data) == "求矩阵【公式待核对】[[1, 2], [3, 4]]的行列式。"
