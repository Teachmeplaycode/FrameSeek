import pytest

from modules.study.recall.formula_check import formula_issues


@pytest.mark.parametrize("text,expected", [
    ("普通文本", []), ("$a+b$", []), ("$$a+b$$", []), (r"\(a+b\)", []),
    (r"\[a+b\]", []), ("$$\na+b\n$$", []), (r"价格 \$5 和 $x$", []),
    ("价格 $19.99", []), ("```\n$bad\n```", []), ("~~~\n$bad\n~~~", []),
    ("`$bad`", []), (r"$\frac{1}{2}$", []),
    ("$a+b", ["delimiter"]), ("$$a+b", ["delimiter"]), (r"\(a+b", ["delimiter"]),
    (r"\[a+b", ["delimiter"]), (r"\(a+b\]", ["delimiter"]), (r"$a+b\)", ["delimiter"]),
    (r"$a}$", ["braces"]), (r"$\frac{1}{2$", ["braces"]),
    (r"${a$ \[b", ["delimiter", "braces"]),
])
def test_formula_issues(text, expected):
    assert formula_issues(text) == expected
