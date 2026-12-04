# Vendored from the payment lifecycle spec by `psm vendor`. Do not edit here.
"""Read lifecycle surface out of source files: symbols, their bodies, enum values, events, functions.

Standard library only. The drift check runs this file inside other repositories' CI, where
nothing is installed.
"""

from __future__ import annotations

import hashlib
import re

BRACE_EXTENSIONS = {".sol", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".prisma", ".graphql"}
_OPEN = {"(": ")", "[": "]", "{": "}"}
_CLOSE = {")", "]", "}"}
_CONTINUES_LINE = ("=>", "=", "|", "&", ",", "+", "?", ":", "(", "[", "{", "&&", "||", "extends")
_CONTINUES_NEXT = (".", "?", ":", "|", "&", "+", "=", "{", ")", "]", "}", "extends", "implements")
# After a top-level `}`: the statement carries on (`} as const`, `} | {`, `} else {`, `Promise<{...}> {`, `): { a: T } {`).
_CONTINUES_BLOCK = ("|", "&", ".", "as ", "satisfies ", "=", "?", ":", ">", "{", "else", "catch", "finally", "while")


class SurfaceError(Exception):
    """A symbol, anchor or declaration the spec names is not in the source file."""


def extension(path: str) -> str:
    return path[path.rfind(".") :] if "." in path else ""


def mask(text: str, ext: str) -> str:
    """The text with comments and string contents replaced by spaces, same length and line breaks.

    Structure scans (brackets, declarations) run on the mask so a brace inside a string or a
    declaration inside a comment is never seen.
    """
    out = list(text)
    i, n = 0, len(text)
    hash_comments = ext == ".py" or ext in {".prisma", ".graphql"}
    slash_comments = ext != ".py" and ext != ".graphql"

    def blank(start: int, end: int) -> None:
        for k in range(start, end):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        ch = text[i]
        two = text[i : i + 2]
        if slash_comments and two == "//":
            end = text.find("\n", i)
            end = n if end == -1 else end
            blank(i, end)
            i = end
        elif slash_comments and two == "/*":
            end = text.find("*/", i + 2)
            end = n if end == -1 else end + 2
            blank(i, end)
            i = end
        elif hash_comments and ch == "#" and ext != ".prisma":
            end = text.find("\n", i)
            end = n if end == -1 else end
            blank(i, end)
            i = end
        elif ext == ".py" and text[i : i + 3] in ('"""', "'''"):
            end = text.find(text[i : i + 3], i + 3)
            end = n if end == -1 else end + 3
            blank(i + 3, end - 3)
            i = end
        elif ch in "\"'" or (ch == "`" and ext not in {".py", ".sol", ".prisma", ".graphql"}):
            j = i + 1
            while j < n and text[j] != ch:
                if text[j] == "\\":
                    j += 1
                elif text[j] == "\n" and ch != "`":
                    break
                j += 1
            blank(i + 1, min(j, n))
            i = min(j + 1, n)
        else:
            i += 1
    return "".join(out)


def _line_of(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def _line_start(text: str, index: int) -> int:
    return text.rfind("\n", 0, index) + 1


def _definition_patterns(name: str, ext: str) -> list[str]:
    n = re.escape(name)
    if ext == ".sol":
        return [rf"\b(?:function|event|error|modifier|enum|struct|contract|interface|library)\s+{n}\b"]
    if ext in {".prisma", ".graphql"}:
        return [rf"^[ \t]*(?:enum|model|type|input)\s+{n}\b"]
    if ext == ".py":
        return [rf"^[ \t]*(?:async\s+)?def\s+{n}\b", rf"^[ \t]*class\s+{n}\b", rf"^{n}\s*(?::[^=\n]+)?="]
    return [
        rf"\b(?:function\*?|class|enum|interface|type|namespace)\s+{n}\b",
        rf"\b(?:const|let|var)\s+{n}\b",
        rf"^[ \t]*(?:(?:public|private|protected|static|async|override|readonly|get|set|export|default)\s+)*\*?{n}\s*(?:<[^>()\n]*>)?\s*\(",
        rf"^[ \t]*(?:readonly\s+)?{n}\s*[:=]",
    ]


def _is_method_definition(masked: str, open_paren: int) -> bool:
    """True when the parenthesis at open_paren closes into a body, as a method does and a call does not."""
    depth = 0
    i = open_paren
    while i < len(masked):
        if masked[i] == "(":
            depth += 1
        elif masked[i] == ")":
            depth -= 1
            if depth == 0:
                break
        i += 1
    rest = masked[i + 1 :].lstrip()
    if rest.startswith("{"):
        return True
    if not rest.startswith(":"):
        return False
    brace, semi = rest.find("{"), rest.find(";")
    return brace != -1 and (semi == -1 or brace < semi)


def _find_definition(masked: str, name: str, ext: str, start: int, end: int) -> int | None:
    for number, pattern in enumerate(_definition_patterns(name, ext)):
        for match in re.finditer(pattern, masked[start:end], re.MULTILINE):
            is_method_pattern = ext not in {".sol", ".py", ".prisma", ".graphql"} and number == 2
            if is_method_pattern and not _is_method_definition(masked, start + match.end() - 1):
                continue
            return _line_start(masked, start + match.start())
    return None


def _brace_end(masked: str, start: int, newline_ends: bool) -> int:
    """Index just past the construct that starts at `start`.

    It ends at the `}` that closes its first top-level block, or at a top-level `;`. Where
    semicolons are optional (`newline_ends`), a line break after a closed bracket also ends it.
    """
    depth: list[str] = []
    opened = False
    i, n = start, len(masked)
    while i < n:
        ch = masked[i]
        if ch in _OPEN:
            depth.append(ch)
            opened = True
        elif ch in _CLOSE:
            if not depth:
                return i
            if depth.pop() == "{" and not depth and not masked[i + 1 :].lstrip().startswith(_CONTINUES_BLOCK):
                return i + 1
        elif ch == ";" and not depth:
            return i + 1
        elif ch == "\n" and newline_ends and not depth and opened and _statement_ended(masked, i):
            return i
        i += 1
    return n


def _statement_ended(masked: str, newline: int) -> bool:
    line = masked[_line_start(masked, newline) : newline].rstrip()
    following = masked[newline + 1 :].lstrip()
    if not line or line.endswith(_CONTINUES_LINE):
        return False
    return not following.startswith(_CONTINUES_NEXT)


def _python_end(text: str, start: int) -> int:
    lines = text[start:].split("\n")
    indent = len(lines[0]) - len(lines[0].lstrip())
    depth = 0
    header_done = False
    consumed = 0
    last_body = len(lines[0])
    for number, line in enumerate(lines):
        stripped = line.strip()
        if number and header_done and stripped and (len(line) - len(line.lstrip())) <= indent:
            break
        depth += sum(line.count(c) for c in "([{") - sum(line.count(c) for c in ")]}")
        if depth <= 0 and stripped:
            header_done = True
        consumed += len(line) + 1
        if stripped:
            last_body = consumed - 1
    return start + last_body


def locate(text: str, path: str, *, symbol: str | None = None, anchor: str | None = None) -> tuple[int, int]:
    """Start and end character offsets of a cited symbol or anchored statement.

    A dotted symbol (`OrderService.cancel`) is resolved one part at a time, each inside the last.
    """
    ext = extension(path)
    masked = mask(text, ext)

    def end_of(start: int) -> int:
        if ext == ".py":
            return _python_end(text, start)
        return _brace_end(masked, start, newline_ends=ext not in {".sol", ".prisma", ".graphql"})

    if anchor is not None:
        at = text.find(anchor)
        if at == -1:
            raise SurfaceError(f"{path}: anchor not found: {anchor!r}")
        start = _line_start(text, at)
        return start, end_of(start)
    if symbol is None:
        raise SurfaceError(f"{path}: citation needs a symbol or an anchor")
    start, end = 0, len(text)
    for part in symbol.split("."):
        found = _find_definition(masked, part, ext, start, end)
        if found is None:
            raise SurfaceError(f"{path}: symbol not found: {symbol!r} (at {part!r})")
        start, end = found, end_of(found)
    return start, end


def normalise(body: str, ext: str) -> str:
    """The body with comments dropped and whitespace collapsed, so formatting never counts as drift."""
    kept = []
    quote = None
    for original, blanked in zip(body, mask(body, ext)):
        unmasked = original == blanked
        if quote is None:
            # Outside a string, mask() only blanks comments.
            if unmasked:
                kept.append(original)
                if original in "\"'`":
                    quote = original
        else:
            kept.append(original)
            if unmasked and original == quote:
                quote = None
    return " ".join("".join(kept).split())


def cite(text: str, path: str, *, symbol: str | None = None, anchor: str | None = None) -> dict:
    """Where a citation resolves and the hash of what it covers."""
    start, end = locate(text, path, symbol=symbol, anchor=anchor)
    body = text[start:end]
    digest = hashlib.sha256(normalise(body, extension(path)).encode()).hexdigest()
    return {"line": _line_of(text, start), "end_line": _line_of(text, max(start, end - 1)), "sha256": digest}


def _declaration_body(text: str, path: str, name: str) -> str:
    start, end = locate(text, path, symbol=name)
    masked = mask(text, extension(path))[start:end]
    open_brace = masked.find("{")
    if open_brace == -1:
        raise SurfaceError(f"{path}: {name} has no body")
    return masked[open_brace + 1 : masked.rfind("}")]


def enum_values(text: str, path: str, name: str) -> list[str]:
    """Member names of an enum in Prisma, GraphQL, Solidity or TypeScript."""
    body = _declaration_body(text, path, name)
    values = []
    for entry in re.split(r"[,\n]", body):
        match = re.match(r"\s*([A-Za-z_][A-Za-z0-9_]*)", entry)
        if match and not entry.strip().startswith("@@"):
            values.append(match.group(1))
    return values


def enum_names(text: str, path: str) -> list[str]:
    masked = mask(text, extension(path))
    return re.findall(
        r"^[ \t]*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)", masked, re.MULTILINE
    )


def literals(text: str, path: str, *, symbol: str | None = None, anchor: str | None = None) -> list[str]:
    """Distinct string literals inside a symbol, in source order: union types, zod enums, const maps."""
    start, end = locate(text, path, symbol=symbol, anchor=anchor)
    body, masked = text[start:end], mask(text, extension(path))[start:end]
    found: list[str] = []
    i = 0
    while i < len(masked):
        if masked[i] in "\"'":
            close = masked.find(masked[i], i + 1)
            if close == -1:
                break
            value = body[i + 1 : close]
            if value and value not in found:
                found.append(value)
            i = close + 1
        else:
            i += 1
    return found


def _split_params(params: str) -> list[str]:
    parts, depth, current = [], 0, []
    for ch in params:
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append("".join(current))
            current = []
        else:
            current.append(ch)
    if "".join(current).strip():
        parts.append("".join(current))
    return parts


def _param_type(param: str) -> str:
    words = [w for w in param.split() if w not in {"indexed", "calldata", "memory", "storage", "payable"}]
    return words[0] if len(words) <= 1 else " ".join(words[:-1])


def _signature(name: str, params: str) -> str:
    return f"{name}({','.join(_param_type(p) for p in _split_params(params))})"


def solidity_events(text: str, path: str) -> list[str]:
    masked = mask(text, extension(path))
    return sorted(
        {
            _signature(m.group(1), m.group(2))
            for m in re.finditer(r"\bevent\s+(\w+)\s*\(([^;]*)\)\s*(?:anonymous\s*)?;", masked)
        }
    )


def solidity_functions(text: str, path: str) -> list[str]:
    """State-changing external and public functions: the calls that can move a machine."""
    masked = mask(text, extension(path))
    found = set()
    for match in re.finditer(r"\bfunction\s+(\w+)\s*\(", masked):
        close = _matching_paren(masked, match.end() - 1)
        tail_end = min(x for x in (masked.find("{", close), masked.find(";", close), len(masked)) if x != -1)
        modifiers = masked[close + 1 : tail_end].split("returns")[0]
        words = set(re.findall(r"\w+", modifiers))
        if words & {"external", "public"} and not words & {"view", "pure"}:
            found.add(_signature(match.group(1), masked[match.end() : close]))
    return sorted(found)


def _matching_paren(masked: str, open_paren: int) -> int:
    depth = 0
    for i in range(open_paren, len(masked)):
        if masked[i] == "(":
            depth += 1
        elif masked[i] == ")":
            depth -= 1
            if depth == 0:
                return i
    return len(masked) - 1


def extract_entry(entry: dict, text: str) -> list[str] | dict[str, list[str]]:
    """The current values for one surface entry, in the shape the manifest stores."""
    kind, path = entry["kind"], entry["path"]
    if kind == "enum":
        return enum_values(text, path, entry["name"])
    if kind == "enum_file":
        return {name: enum_values(text, path, name) for name in enum_names(text, path)}
    if kind == "literals":
        return literals(text, path, symbol=entry.get("symbol"), anchor=entry.get("anchor"))
    if kind == "sol_events":
        return solidity_events(text, path)
    if kind == "sol_functions":
        return solidity_functions(text, path)
    raise SurfaceError(f"unknown surface kind {kind!r}")
