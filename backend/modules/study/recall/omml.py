"""Conservative Office Math (OMML) to inline LaTeX conversion."""

import re

MATH_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
M = "{%s}" % MATH_NS
OMATH_TAG = M + "oMath"
_CONTAINERS = {"oMath", "oMathPara", "e", "num", "den", "sub", "sup", "deg", "fName", "lim"}
_ESCAPES = {"\\": r"\backslash ", "{": r"\{", "}": r"\}", "_": r"\_", "^": r"\^",
            "%": r"\%", "$": r"\$", "&": r"\&", "#": r"\#", "~": r"\textasciitilde{}"}

def _name(tag):
    return tag.rsplit("}", 1)[-1]

def _child(el, name):
    found = el.find(M + name)
    if found is None:
        raise LookupError(name)
    return found

def _on(value):
    return value is None or value.strip().lower() not in {"0", "false", "off", "no"}

def _children(el):
    return "".join(_render(c) for c in el if not _name(c.tag).endswith("Pr"))

def _group(text):
    return text if re.fullmatch(r"[0-9A-Za-z]+", text or "") else "{%s}" % text

def _script(el, name):
    base = _render(_child(el, "e"))
    if name == "sSup":
        return "%s^{%s}" % (_group(base), _render(_child(el, "sup")))
    if name == "sSub":
        return "%s_{%s}" % (_group(base), _render(_child(el, "sub")))
    sub, sup = _render(_child(el, "sub")), _render(_child(el, "sup"))
    if name == "sSubSup":
        return "%s_{%s}^{%s}" % (_group(base), sub, sup)
    return "_{%s}^{%s}%s" % (sub, sup, _group(base))

def _render(el):
    name = _name(el.tag)
    if name == "t":
        return "".join(_ESCAPES.get(ch, ch) for ch in (el.text or ""))
    if name == "r":
        return _children(el)
    if name == "f":
        return "\\frac{%s}{%s}" % (_render(_child(el, "num")), _render(_child(el, "den")))
    if name == "rad":
        deg = el.find(M + "deg")
        hide = el.find(M + "radPr/" + M + "degHide")
        deg_text = _render(deg) if deg is not None else ""
        if (hide is not None and _on(hide.get(M + "val"))) or not deg_text.strip():
            return "\\sqrt{%s}" % _render(_child(el, "e"))
        return "\\sqrt[%s]{%s}" % (deg_text, _render(_child(el, "e")))
    if name in {"sSup", "sSub", "sSubSup", "sPre"}:
        return _script(el, name)
    if name in _CONTAINERS:
        return _children(el)
    if name.endswith("Pr"):
        return ""
    raise LookupError(name)

def _raw(el):
    return "".join(n.text or "" for n in el.iter() if _name(n.tag) == "t")

def render_omml(element):
    try:
        latex = _render(element)
    except (LookupError, RecursionError):
        return "【公式待核对】" + _raw(element)
    if not latex:
        return ""
    return "\\(" + latex + "\\)"
