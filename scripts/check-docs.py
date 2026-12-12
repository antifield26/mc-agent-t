"""Check repository-relative inline Markdown links used by the project manuals."""
import posixpath
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
LINK = re.compile(r"\]\((?:<([^>]+)>|([^\s)]+))(?:\s+\"[^\"]*\")?\)")
HEADING = re.compile(r"^#{1,6}\s+(.+?)\s*#*\s*$")


def markdown_lines(path):
    fence = ""
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        delimiter = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if fence:
            if delimiter and delimiter[1].startswith(fence) and not delimiter[2].strip():
                fence = ""
        elif delimiter:
            fence = delimiter[1]
        else:
            yield number, line


def main():
    # Use Git's spelling even on a case-insensitive filesystem. Ignore local data and builds.
    raw = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=ROOT
    )
    files = {s for s in raw.decode("utf-8").split("\0") if s and (ROOT / s).is_file()}
    directories = {parent.as_posix() for file in files for parent in PurePosixPath(file).parents}
    manuals = sorted(
        s for s in files if s.endswith(".md") and ("/" not in s or s.startswith("docs/"))
    )
    headings = {}
    links = []
    for name in manuals:
        anchors = set()
        for number, line in markdown_lines(ROOT / name):
            heading = HEADING.match(line)
            if heading:
                # Our ATX headings use plain text or inline code. Match GitHub's CJK anchors.
                slug = re.sub(r"[^\w -]", "", heading[1].lower()).replace(" ", "-")
                anchor = slug
                suffix = 0
                while anchor in anchors:
                    suffix += 1
                    anchor = f"{slug}-{suffix}"
                anchors.add(anchor)
            prose = re.sub(r"`([^`]+)`", "", line)
            for match in LINK.finditer(prose):
                target = urlsplit(match[1] or match[2])
                if not target.scheme and not target.netloc:
                    links.append((name, number, target))
        headings[name] = anchors

    errors = []
    neighbours = {name: set() for name in manuals}
    for name, number, target in links:
        dest = name
        if target.path:
            dest = posixpath.normpath(posixpath.join(posixpath.dirname(name), unquote(target.path)))
        if dest not in files and dest not in directories:
            errors.append(f"{name}:{number}: missing path {dest}")
        elif dest in headings:
            neighbours[name].add(dest)
            if target.fragment and unquote(target.fragment) not in headings[dest]:
                errors.append(f"{name}:{number}: missing heading {dest}#{target.fragment}")
    visited = set()
    pending = ["README.md"]
    while pending:
        page = pending.pop()
        if page not in visited:
            visited.add(page)
            pending.extend(neighbours.get(page, ()))
    for page in sorted(set(manuals) - visited):
        errors.append(f"{page}: unreachable from README.md")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Checked {len(manuals)} Markdown files and {len(links)} local links.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
