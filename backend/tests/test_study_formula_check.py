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


@pytest.mark.parametrize("text,expected", [
    (r"中文 $19，$19.99 和 $2 + 3$", []),
    ("~~~txt\n$bad\n~~~\n" + r"\(x\]", ["delimiter"]),
    ("~~~txt\n【公式待核对】\n~~~", []),
    ("【公式待核对】", ["omml"]),
    ("\x60\x60$bad\x60\x60 and $x$", []),
    (r"$\{a,b\}$", []),
    (r"$1.00+2.00$", []),
    ("$1,2$", []),
    (r"\[a_{n}\]", []),
    (r"$\frac{a}{x$ and $\sqrt{b$", ["braces"]),
])
def test_word_markers_and_literal_code(text, expected):
    assert formula_issues(text) == expected
