"""Accept static UTF-8 SVG images only. Renderers must still use an isolated image context."""
import re
from xml.parsers import expat

_NS = "http://www.w3.org/2000/svg"
_BLOCKED = {"script", "foreignobject", "set", "discard", "iframe", "object", "embed", "handler", "listener"}
_LOCAL_URL = re.compile(r"""url\(\s*(['"]?)#[\w:.-]+\1\s*\)""", re.I)


def _deny(*_args):
    raise ValueError


def _check_css(value: str):
    # Reject CSS escapes, comments, imports and non-fragment URL references.
    rest = _LOCAL_URL.sub("", value).lower()
    if any(token in rest for token in ("url(", "@", "\\", "/*", "expression(", "image-set(")):
        _deny()


def passive_svg(data: bytes) -> bool:
    depth = count = 0
    style = None

    def declaration(_version, encoding, _standalone):
        if encoding and encoding.lower() not in ("utf-8", "utf8"):
            _deny()

    def start(tag, attrs):
        nonlocal depth, count, style
        ns, _, name = tag.rpartition("}")
        name = name.lower()
        depth += 1
        count += 1
        if (depth > 64 or count > 50_000 or ns not in ("", _NS) or (depth == 1 and name != "svg")
                or name in _BLOCKED or name.startswith("animate") or style is not None):
            _deny()
        if name == "style":
            style = []
        for attr, value in attrs.items():
            key = attr.rpartition("}")[2].lower()
            if key.startswith("on") or key in ("base", "src") or (key == "href" and not value.startswith("#")):
                _deny()
            if key == "style" or "(" in value or "\\" in value:
                _check_css(value)

    def text(value):
        if style is not None:
            style.append(value)

    def end(_tag):
        nonlocal depth, style
        depth -= 1
        if style is not None:
            _check_css("".join(style))
            style = None

    parser = expat.ParserCreate("utf-8", "}")
    parser.XmlDeclHandler = declaration
    parser.StartDoctypeDeclHandler = parser.ProcessingInstructionHandler = _deny
    parser.StartElementHandler, parser.EndElementHandler = start, end
    parser.CharacterDataHandler = text
    try:
        parser.Parse(data, True)
        return True
    except (ValueError, expat.ExpatError):
        return False
