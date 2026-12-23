#!/usr/bin/env python3
"""
proof.py: proof-first checks for Champ's repositories.

One file, standard library only, so it can be copied into any repo as
.proof/proof.py and run in CI without installing anything.

It turns repeated corrections into checks that pass or fail on their own
(rule 5 of the proof-first rules), puts a human gate on one-way doors such
as sending, deleting, paying and publishing (rule 4), and asks every pull
request to carry its proof of done (rule 1).

Commands
  proof.py rules     Champ's style and deploy rules, on lines a change adds
  proof.py doors     new send, delete, pay or publish code needs a human label
  proof.py body      the pull request description must carry real proof
  proof.py ci        all three, for GitHub Actions
  proof.py check F   Champ's rules on whole files or folders, no git needed,
                     for pages, docs and decks a skill builds before it says done
  proof.py selftest  every rule must catch its planted bad sample and pass
                     its good one, so a check that stops catching fails too

Scope flags (rules, doors)
  --range A..B   lines added between two commits
  --base REF     lines added since the merge base with REF (local use)
  --all          every line of every tracked file (baseline audit)
  With no flag, inside a pull_request run, the range is HEAD^1..HEAD of the
  merge commit GitHub checks out, which is exactly what the PR adds.

Config lives in .proof/config.json next to this file. See DEFAULTS below.
"""

import argparse
import bisect
import fnmatch
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

# ---------------------------------------------------------------------------
# Characters are written as escapes so this file passes its own checks.
# ---------------------------------------------------------------------------
EM = chr(0x2014)
EN = chr(0x2013)
SECTION = chr(0xA7)

DEFAULTS = {
    "rules": {
        "dashes": True,
        "section_sign": True,
        "rule_before_eyebrow": True,
        "pill_cta": True,
        "bold_cta": True,
        "logo_white_box": True,
        "narrow_page": True,
        "slop_words": True,
        "vary_button_motion": True,
        "deploy_only": None,
    },
    "vendored_markers": ["UPSTREAM.md"],
    "cta_max_weight": 500,
    "pill_radius_px": 16,
    "narrow_page_px": 1200,
    "slop_words": [
        "delve", "delves", "delving", "leverage", "leverages", "leveraging",
        "streamline", "streamlines", "streamlined", "streamlining",
        "seamless", "seamlessly", "game-changer", "game changer",
        "unlock the power", "in today's fast-paced", "elevate your",
    ],
    "exclude": [
        ".proof/**", ".git/**", "**/node_modules/**", "**/vendor/**",
        "**/third_party/**", "**/dist/**", "**/build/**", "**/.next/**",
        "**/coverage/**", "**/*.min.js", "**/*.min.css", "**/*.map",
        "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock",
        "**/poetry.lock", "**/Cargo.lock", "**/uv.lock", "**/*.lock",
        "**/*.svg", "**/*.pdf", "**/*.png", "**/*.jpg", "**/*.jpeg",
        "**/*.gif", "**/*.webp", "**/*.ico", "**/*.woff", "**/*.woff2",
        "**/*.ttf", "**/*.otf", "**/*.mp3", "**/*.mp4", "**/*.zip",
        "**/*.pickle", "**/*.pkl", "**/*.index", "**/*.db", "**/*.sqlite",
        "**/*.xlsx", "**/*.docx", "**/*.pptx", "**/*.bin", "**/*.onnx",
        "**/LICENSE*", "**/NOTICE*", "**/COPYING*", "**/*.patch", "**/*.csv",
        "**/*.tsv", "**/*.jsonl", "**/*.ndjson",
    ],
    "doors": {
        "label": "one-way-door-ok",
        "exclude": [
            "**/tests/**", "**/__tests__/**", "**/e2e/**", "**/conftest.py",
            "**/*.test.*", "**/*.spec.*", "**/test_*.py", "**/*_test.py",
            "**/fixtures/**", "**/*.md", "**/*.mdx", "**/docs/**",
        ],
        "extra": {},
    },
    "proof": {
        "skip_label": "no-proof-needed",
        "skip_authors": ["dependabot[bot]", "renovate[bot]", "github-actions[bot]"],
    },
}

TEXT_EXT = {
    ".html", ".htm", ".css", ".scss", ".sass", ".less", ".js", ".mjs",
    ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".astro", ".md",
    ".mdx", ".txt", ".json", ".jsonc", ".yml", ".yaml", ".toml", ".py",
    ".njk", ".hbs", ".liquid", ".ejs", ".xml", ".csv", ".sh", ".sql",
    ".ini", ".cfg", ".env", ".example", "",
}
STYLE_EXT = {".html", ".htm", ".css", ".scss", ".sass", ".less", ".jsx",
             ".tsx", ".vue", ".svelte", ".astro", ".js", ".ts", ".mjs", ".njk",
             ".hbs", ".liquid", ".ejs"}
COPY_EXT = {".html", ".htm", ".md", ".mdx", ".txt", ".jsx", ".tsx", ".vue",
            ".svelte", ".astro", ".njk", ".hbs", ".liquid", ".ejs"}
PAGE_EXT = {".html", ".htm", ".jsx", ".tsx", ".vue", ".svelte", ".astro",
            ".mdx", ".njk", ".hbs", ".liquid", ".ejs"}
TEST_GLOBS = ["**/tests/**", "**/__tests__/**", "**/e2e/**",
              "**/*.test.*", "**/*.spec.*", "**/test_*.py", "**/*_test.py",
              "**/fixtures/**", "**/snapshots/**", "**/__snapshots__/**"]
AGENT_DOC_GLOBS = ["**/.claude/**", "**/CLAUDE.md", "**/AGENTS.md", "**/GEMINI.md",
                   "**/.cursor/**", "**/SKILL.md"]


def is_comment(line, ext=""):
    s = line.strip()
    if ext in (".md", ".mdx", ".txt"):
        return s.startswith("<!--")
    if ext in (".html", ".htm", ".njk", ".hbs", ".liquid", ".ejs", ".vue", ".svelte", ".astro"):
        return s.startswith(("<!--", "//", "/*", "{/*"))
    return s.startswith(("//", "/*", "*", "#", "<!--", "{/*"))


CODE_EXT = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".astro", ".py", ".sh",
            ".yml", ".yaml", ".sql", ".go", ".rb", ".php", ".vue", ".svelte",
            ".toml", ".json", ".jsonc", ""}


def load_config(path):
    cfg = json.loads(json.dumps(DEFAULTS))
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            raw = fh.read()
        try:
            user = json.loads(raw) if raw.strip() else {}
        except ValueError as err:
            raise SystemExit("proof.py: %s is not valid JSON (%s). Fix it rather than run without the checks." % (path, err))
        if not isinstance(user, dict):
            raise SystemExit("proof.py: %s must hold a JSON object." % path)
        for key, val in user.items():
            if isinstance(val, dict) and isinstance(cfg.get(key), dict):
                cfg[key].update(val)
            elif key == "exclude" and isinstance(val, list):
                cfg["exclude"] = cfg["exclude"] + val
            else:
                cfg[key] = val
    return cfg


def excluded(path, globs):
    p = path.replace(os.sep, "/")
    for g in globs:
        if fnmatch.fnmatch(p, g) or fnmatch.fnmatch("/" + p, g):
            return True
        if g.startswith("**/") and fnmatch.fnmatch(p, g[3:]):
            return True
    return False


def git(*args, cwd="."):
    out = subprocess.run(["git", "-c", "core.quotePath=off", *args], cwd=cwd, capture_output=True,
                         text=True, encoding="utf-8", errors="replace")
    if out.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (" ".join(args), out.stderr.strip()))
    return out.stdout


# ---------------------------------------------------------------------------
# Which lines to check
# ---------------------------------------------------------------------------
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")


def unquote_path(name):
    name = name.rstrip("\t")
    if name.startswith('"') and name.endswith('"'):
        raw = name[1:-1].encode("latin-1", "backslashreplace").decode("unicode_escape")
        name = raw.encode("latin-1", "replace").decode("utf-8", "replace")
    return name


def added_lines(diff_args, root):
    """Return ({path: set(added line numbers)}, new_files, status_by_path)."""
    text = git("diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv",
               "--diff-filter=ACMR", "-M", *diff_args, cwd=root)
    result, current, new_files = {}, None, set()
    in_header, prev = False, ""
    for line in text.splitlines():
        if line.startswith("diff --git "):
            in_header, current = True, None
        elif in_header and line.startswith("+++ "):
            name = unquote_path(line[4:])
            current = None if name == "/dev/null" else name[2:] if name.startswith("b/") else name
            if current is not None:
                result.setdefault(current, set())
                if prev.startswith("--- /dev/null"):
                    new_files.add(current)
        elif line.startswith("@@") and current is not None:
            in_header = False
            m = HUNK.match(line)
            if m:
                start, count = int(m.group(1)), int(m.group(2) or "1")
                result[current].update(range(start, start + count))
        prev = line
    status = {}
    names = git("diff", "--name-status", "--no-renames", "-z", *diff_args, cwd=root).split("\0")
    i = 0
    while i + 1 < len(names):
        st, path = names[i], names[i + 1]
        status[path] = st[:1]
        i += 2
    return result, new_files, status


def scope_from_args(args, root):
    """Return (lines, new_files, status, description, base_ref)."""
    if args.all:
        files = [f for f in git("ls-files", "-z", cwd=root).split("\0") if f]
        return {f: None for f in files}, set(), {}, "every tracked file", None
    if args.range:
        a, b = args.range.split("..", 1)
        lines, new, status = added_lines([a, b], root)
        return lines, new, status, "lines added in %s" % args.range, a
    if args.base:
        mb = git("merge-base", args.base, "HEAD", cwd=root).strip()
        lines, new, status = added_lines([mb, "HEAD"], root)
        return lines, new, status, "lines added since %s" % args.base, mb
    if os.environ.get("GITHUB_EVENT_NAME", "").startswith("pull_request"):
        lines, new, status = added_lines(["HEAD^1", "HEAD"], root)
        return lines, new, status, "lines this pull request adds", "HEAD^1"
    for ref in ("origin/main", "origin/master"):
        try:
            git("rev-parse", "--verify", ref, cwd=root)
        except RuntimeError:
            continue
        mb = git("merge-base", ref, "HEAD", cwd=root).strip()
        lines, new, status = added_lines([mb, "HEAD"], root)
        return lines, new, status, "lines added since %s" % ref, mb
    raise SystemExit("No base found. Pass --base, --range or --all.")


def read_text(root, path):
    full = os.path.join(root, path)
    try:
        if os.path.getsize(full) > 2_000_000:
            return None
        with open(full, "rb") as fh:
            raw = fh.read()
    except (OSError, IsADirectoryError):
        return None
    if b"\x00" in raw[:8192]:
        return None
    return raw.decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# Findings
# ---------------------------------------------------------------------------
class Finding:
    def __init__(self, rule, path, line, message):
        self.rule, self.path, self.line, self.message = rule, path, line, message

    def gh(self):
        msg = self.message.replace("%", "%25").replace("\n", "%0A")
        return "::error file=%s,line=%d,title=%s::%s" % (self.path, self.line, self.rule, msg)

    def plain(self):
        return "%s:%d  [%s] %s" % (self.path, self.line, self.rule, self.message)


def in_scope(lineno, wanted):
    return wanted is None or lineno in wanted


STYLE_OPEN = re.compile(r"<style\b[^>]*>", re.I)


def css_blocks(text):
    """Yield (selector, body, first_line, last_line, parent) for innermost CSS blocks.

    parent is the selector of the enclosing block, such as an @media query.
    """
    # Blank out comments but keep newlines, so line numbers stay right.
    text = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), text, flags=re.S)
    newlines = [i for i, ch in enumerate(text) if ch == "\n"]

    def line_of(pos):
        return bisect.bisect_left(newlines, pos) + 1

    braces = [(i, ch) for i, ch in enumerate(text) if ch in "{}"]
    stack = []
    prev_end = 0
    for k, (pos, ch) in enumerate(braces):
        raw = text[prev_end:pos]
        cut = max(raw.rfind(";"), raw.rfind("}"), raw.rfind("{"))
        off = cut + 1 if cut >= 0 else 0
        tag = None
        for tag in STYLE_OPEN.finditer(raw, off):
            pass
        if tag:
            # The first rule inside an inline <style> block: drop the markup before it.
            off = tag.end()
        seg = raw[off:]
        sel = seg.strip()
        if ch == "{":
            parent = stack[-1] if stack else ""
            if k + 1 < len(braces) and braces[k + 1][1] == "}":
                close = braces[k + 1][0]
                if sel and len(sel) < 400:
                    lead = len(seg) - len(seg.lstrip())
                    yield sel, text[pos + 1:close], line_of(prev_end + off + lead), line_of(close), parent
            stack.append(sel[:200])
        elif stack:
            stack.pop()
        prev_end = pos + 1


ICON_WORDS = {"close", "icon", "toggle", "dot", "avatar", "fab", "swatch", "chip", "tag", "badge",
              "menu", "burger", "hamburger", "copy", "play", "pause", "arrow", "carousel", "slider",
              "switch", "radio", "check", "checkbox", "step", "tab", "tabs", "segment", "pager",
              "pagination", "filter", "sort", "nav", "prev", "next", "x", "dismiss", "more", "kebab",
              "controls", "control", "toolbar", "table", "thead", "th", "td", "zoom", "editor", "back"}
NOT_A_BUTTON_SUFFIX = {"section", "banner", "val", "value", "group", "wrap", "wrapper", "row", "bar",
                       "container", "grid", "card", "block", "text", "label", "title", "copy", "area",
                       "list", "box", "panel", "strip", "band", "caption", "note", "stack", "head",
                       "heading", "body", "inner", "outer", "bg", "img", "image", "desc"}


def token_parts(tok):
    return [t for t in re.split(r"[-_]", tok.lower()) if t]


def is_button_token(tok):
    parts = token_parts(tok)
    if not parts or any(t in ICON_WORDS for t in parts) or parts[-1] in NOT_A_BUTTON_SUFFIX:
        return False
    return any(t in ("button", "btn", "cta") for t in parts)


def is_icon_token(tok):
    return any(t in ICON_WORDS for t in token_parts(tok))


def is_button_selector(sel):
    """A CSS selector whose subject is a call-to-action button, not an icon button."""
    if "::" in sel or sel.lstrip().startswith("@"):
        return False
    for part in sel.split(","):
        # the subject is the last compound selector, after any combinator
        compounds = [c for c in re.split(r"\s*[>+~]\s*|\s+", part.strip()) if c]
        if not compounds:
            continue
        subject = re.sub(r":[\w-]+(\([^)]*\))?", "", compounds[-1])
        toks = re.findall(r"[\w-]+", re.sub(r"\[[^\]]*\]", "", subject))
        context = re.findall(r"[\w-]+", re.sub(r"\[[^\]]*\]|:[\w-]+(\([^)]*\))?", "", part))
        if any(is_icon_token(t) for t in context):
            continue
        if any(t.lower() == "button" or is_button_token(t) for t in toks):
            return True
    return False


def block_hit(start, end, wanted):
    return wanted is None or any(n in wanted for n in range(start, end + 1))


def length_px(value):
    m = re.match(r"\s*(\d+(?:\.\d+)?)\s*(px|rem|em|%|vmax|vw|vh)?", value)
    if not m:
        return None
    n, unit = float(m.group(1)), (m.group(2) or "px")
    if unit in ("rem", "em"):
        return n * 16
    if unit == "%":
        return 9999 if n >= 50 else n
    if unit in ("vmax", "vw", "vh"):
        return 9999
    return n


BTN_SEL = re.compile(r"(^|[\s,.#>+~\[(:])(button|btn|cta)([\w-]*)", re.I)
EYEBROW_SEL = re.compile(r"(eyebrow|kicker|overline|section-label|label)[\w-]*\s*::?(before|after)", re.I)
PAGE_SEL = re.compile(r"^(html|body|main|#root|#app|#__next|\.app|\.page|\.site|\.wrapper|\.wrap|\.layout|\.shell)$", re.I)
CLASS_FN = re.compile(r"""class(?:Name)?\s*=\s*\{\s*(?:cn|clsx|classNames|twMerge|cx)\(\s*["'`]([^"'`]*)["'`]""")
CLASS_ATTR = re.compile(r"""class(?:Name)?\s*=\s*(?:\{\s*)?["'`]([^"'`]*)["'`]""")
TW_RADIUS_PILL = re.compile(r"(?<![\w:-])rounded-(full|3xl|\[\s*(?:9{3,}|[2-9]\d)px\s*\])(?![\w-])")
TW_BOLD = re.compile(r"(?<![\w:-])font-(semibold|bold|extrabold|black)(?![\w-])")
TW_NARROW = re.compile(r"(?<![\w:-])max-w-(xs|sm|md|lg|xl|2xl|3xl|4xl|5xl|6xl|prose|screen-sm|screen-md|screen-lg)(?![\w-])")


def check_rules(path, text, wanted, cfg, new_file):
    out = []
    on = cfg["rules"]
    ext = os.path.splitext(path)[1].lower()
    name = os.path.basename(path).lower()
    if ext not in TEXT_EXT and name not in ("dockerfile", "procfile", "makefile"):
        return out
    lines = text.split("\n")
    is_test = excluded(path, TEST_GLOBS)
    agent_doc = excluded(path, AGENT_DOC_GLOBS)

    for i, line in enumerate(lines, 1):
        if not in_scope(i, wanted):
            continue
        if on.get("dashes") and (EM in line or EN in line):
            kind = "em dash" if EM in line else "en dash"
            out.append(Finding("no-dashes", path, i,
                "%s found. Champ's rule: no em or en dashes anywhere. Use a comma, colon, period or parentheses, or reword. Ranges read '2026 to 2027'. Code that must handle the character writes it as an escape (\\u2014, \\u2013)." % kind))
        if on.get("section_sign") and SECTION in line and ext in PAGE_EXT and not is_test and not is_comment(line, ext):
            out.append(Finding("no-section-sign", path, i,
                "Section sign found. Champ reads '%s 01' style tags as AI-generated. Number sections plainly or drop the tag." % SECTION))

    if ext in STYLE_EXT and not is_test:
        out += style_rules(path, text, lines, wanted, cfg)

    if on.get("vary_button_motion") and ext in PAGE_EXT | {".js", ".ts", ".mjs"} and not is_test:
        out += motion_rules(path, text, lines, wanted)

    if on.get("slop_words") and ext in COPY_EXT and not is_test and not agent_doc:
        words = cfg.get("slop_words") or []
        pat = re.compile(r"(?<![\w-])(%s)(?![\w-])" % "|".join(re.escape(w) for w in words), re.I)
        allow = [a for a in (cfg.get("slop_allow") or []) if a]
        in_quote = False
        for i, line in enumerate(lines, 1):
            raw, in_quote = unquoted(line, in_quote, ext)
            if not in_scope(i, wanted):
                continue
            seg = raw
            if ext in (".jsx", ".tsx", ".vue", ".svelte", ".astro"):
                seg = " ".join(re.findall(r">([^<>{}]+)<", raw))
            if ext in (".html", ".htm"):
                seg = re.sub(r"<[^>]*>", " ", raw)
            for a in allow:
                seg = seg.replace(a, " ")
            m = None
            if not is_comment(line, ext):
                for cand in pat.finditer(seg):
                    if not BRAND_AFTER.match(seg, cand.end()):
                        m = cand
                        break
            if m:
                out.append(Finding("no-slop-words", path, i,
                    "'%s' is on Champ's no-AI-slop list for human-facing copy. Say the plain thing instead." % m.group(1)))

    target = on.get("deploy_only")
    if target:
        out += deploy_rules(path, lines, wanted, target, new_file)
    return out


BRAND_AFTER = re.compile(r"\.(ai|io|com|app|co)\b|\s?[\u00ae\u2122]", re.I)
QUOTE_SPAN = re.compile(r"<(blockquote|q)\b[^>]*>.*?</\1\s*>", re.I | re.S)


def unquoted(line, in_quote, ext):
    """The part of a line outside quoted source material, and whether a quote is still open.

    Quoted words are the source's voice (a client's line in a blockquote), so the
    slop word rule skips them. Dashes and section signs are still checked.
    """
    if ext in (".md", ".mdx", ".txt") and line.lstrip().startswith(">"):
        return "", in_quote
    low = line.lower()
    if in_quote:
        close = low.rfind("</blockquote")
        if close < 0:
            return "", True
        line = line[line.index(">", close) + 1:] if ">" in line[close:] else ""
        low = line.lower()
        in_quote = False
    line = QUOTE_SPAN.sub(" ", line)
    low = line.lower()
    opened = low.rfind("<blockquote")
    if opened >= 0 and low.find("</blockquote", opened) < 0:
        return line[:opened], True
    return line, in_quote


MAGNETIC_TAG = re.compile(r"""<([A-Za-z][\w.]*)\b[^<>]*?\bdata-mk\s*=\s*\{?\s*["']?magnetic\b[^<>]*>([^<]*)""", re.I)
SELECT_ALL = re.compile(r"""querySelectorAll\(\s*(['"`])([^'"`]*)\1""")
MOTION_MSG = ("Champ's rule: vary button motion by role. Keep magnetic for the one primary CTA "
              "(the same CTA repeated in the nav and hero counts once) and give the other buttons "
              "a different effect (label swap, edge shine, glow).")


def motion_rules(path, text, lines, wanted):
    """Champ: don't put the same moving (magnetic) effect on every button; vary it by role."""
    out = []
    for i, line in enumerate(lines, 1):
        if "magnetic" not in line.lower() or not in_scope(i, wanted):
            continue
        for m in SELECT_ALL.finditer(line):
            sel = m.group(2)
            if re.search(r"button|btn|cta", sel, re.I) and not re.search(r"primary|main|hero|magnetic", sel, re.I):
                out.append(Finding("vary-button-motion", path, i,
                    "This puts the magnetic effect on every button matching '%s'. %s" % (sel, MOTION_MSG)))
                break
        else:
            if ".map(" in line and MAGNETIC_TAG.search(line):
                out.append(Finding("vary-button-motion", path, i,
                    "This gives every item in a list the magnetic effect. %s" % MOTION_MSG))
    labels, first = {}, None
    for m in MAGNETIC_TAG.finditer(text):
        line_no = text.count("\n", 0, m.start()) + 1
        label = re.sub(r"\s+", " ", m.group(2)).strip().lower() or "%s@%d" % (m.group(1), m.start())
        labels.setdefault(label, line_no)
        if first is None and in_scope(line_no, wanted):
            first = line_no
    if len(labels) >= 3 and first is not None:
        out.append(Finding("vary-button-motion", path, first,
            "%d different buttons carry the magnetic effect. %s" % (len(labels), MOTION_MSG)))
    return out


def norm_sel(part):
    return re.sub(r"\s+", " ", part).strip().lower()


def is_container(low):
    if re.search(r"display\s*:\s*(grid|inline-grid)|grid-template", low):
        return True
    m = re.search(r"(?<![-\w])padding\s*:\s*(?:clamp\(\s*)?([\d.]+)(px|rem)", low)
    if m:
        px = float(m.group(1)) * (16 if m.group(2) == "rem" else 1)
        return px >= 32
    return False


def style_rules(path, text, lines, wanted, cfg):
    out = []
    on = cfg["rules"]
    max_w = int(cfg.get("cta_max_weight", 500))
    pill_px = float(cfg.get("pill_radius_px", 16))
    narrow_px = float(cfg.get("narrow_page_px", 1200))

    # CSS blocks (also catches <style> in HTML and template literals)
    blocks = list(css_blocks(text))
    containers = set()
    for sel, body, _s, _e, _p in blocks:
        if is_container(body.lower()):
            containers.update(norm_sel(p) for p in sel.split(","))
    for sel, body, start, end, parent in blocks:
        if not block_hit(start, end, wanted):
            continue
        low = body.lower()
        sel_l = sel.lower()
        if "@" in sel_l and "{" not in sel_l and sel_l.strip().startswith("@"):
            continue
        is_btn = is_button_selector(sel)
        if is_btn and all(norm_sel(p) in containers for p in sel.split(",")):
            # A '.cta' that is laid out as a grid or padded like a section is a panel, not a button.
            is_btn = False
        wd = re.search(r"(?<![-\w])width\s*:\s*([\d.]+)px", low)
        ht = re.search(r"(?<![-\w])height\s*:\s*([\d.]+)px", low)
        if wd and ht and wd.group(1) == ht.group(1):
            is_btn = False
        if is_btn and on.get("pill_cta"):
            for m in re.finditer(r"border-radius\s*:\s*([^;]+)", low):
                vals = [length_px(v) for v in m.group(1).split()]
                vals = [v for v in vals if v is not None]
                if vals and max(vals) >= pill_px:
                    out.append(Finding("rectangular-cta", path, start,
                        "Button '%s' is a pill (border-radius %s). Champ wants rectangular CTA buttons." % (sel.strip()[:60], m.group(1).strip())))
                    break
        if is_btn and on.get("bold_cta"):
            m = re.search(r"font-weight\s*:\s*(\d{3}|bold|bolder)", low)
            if m:
                w = m.group(1)
                weight = 700 if w in ("bold", "bolder") else int(w)
                if weight > max_w:
                    out.append(Finding("cta-not-bold", path, start,
                        "Button '%s' text is weight %s. Champ wants CTA text that is not bold (%d or lighter)." % (sel.strip()[:60], w, max_w)))
        if on.get("rule_before_eyebrow") and EYEBROW_SEL.search(sel):
            short = re.search(r"(?<![-\w])width\s*:\s*(\d+(?:\.\d+)?)(px|rem|em)", low)
            thin = re.search(r"(?<![-\w])height\s*:\s*(0?\.\d+px|[0-3]px|0?\.(0\d|1\d?)rem)", low) or "border-top" in low or "border-bottom" in low
            if short and thin:
                wpx = length_px(short.group(1) + short.group(2))
                if wpx is not None and 12 <= wpx <= 96 and "content" in low:
                    out.append(Finding("no-rule-before-eyebrow", path, start,
                        "Short line drawn before an eyebrow or label ('%s'). Champ reads this as an AI design tell. Drop the line." % sel.strip()[:60]))
        if on.get("logo_white_box") and re.search(r"logo", sel_l):
            if re.search(r"background(-color)?\s*:\s*(#fff\b|#ffffff\b|white\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))", low):
                out.append(Finding("logo-no-white-box", path, start,
                    "Logo '%s' sits on a white box. Champ wants logos on the page itself, using the transparent logo file." % sel.strip()[:60]))
        if on.get("narrow_page") and not (parent.startswith("@media") and "max-width" in parent):
            for part in sel.split(","):
                if PAGE_SEL.match(part.strip()):
                    m = re.search(r"(?<![-\w])max-width\s*:\s*([\d.]+)(px|rem|em|ch)", low)
                    if m:
                        n = float(m.group(1)) * (16 if m.group(2) in ("rem", "em") else 8 if m.group(2) == "ch" else 1)
                        if n < narrow_px:
                            out.append(Finding("full-width-page", path, start,
                                "Page container '%s' is capped at %s%s. Champ wants pages to use the full width, not a narrow centered column." % (part.strip(), m.group(1), m.group(2))))
                    break

    # Utility classes (Tailwind and friends) in markup
    for i, line in enumerate(lines, 1):
        if not in_scope(i, wanted):
            continue
        for cm in list(CLASS_ATTR.finditer(line)) + list(CLASS_FN.finditer(line)):
            cls = cm.group(1)
            before = line[:cm.start()]
            tag = ""
            if "<" in before:
                parts = before.rsplit("<", 1)[-1].split()
                tag = parts[0].lower() if parts else ""
            else:
                # attribute on its own line under a multi-line tag
                for back in range(i - 2, max(i - 4, -1), -1):
                    m = re.search(r"<([A-Za-z][\w.]*)(?![^<>]*>)[^<>]*$", lines[back]) if back >= 0 else None
                    if m:
                        tag = m.group(1).lower()
                        break
            toks = cls.split()
            if any(is_icon_token(t) for t in toks if re.search(r"(btn|cta|button)", t, re.I)):
                continue
            btn_class = any(is_button_token(t) for t in toks)
            has_x_pad = bool(re.search(r"(?<![\w:-])px-(\d|\[)", cls))
            link_like_button = tag in ("a", "link") and has_x_pad and re.search(r"(?<![\w:-])py-(\d|\[)", cls) and re.search(r"(?<![\w:-])bg-", cls)
            filled = bool(re.search(r"(?<![\w:-])(bg-(?!transparent\b)|border(?![\w-]*-0\b)(?=\s|$|-))", cls))
            btnish = (tag == "button" and (filled or has_x_pad)) or btn_class or bool(link_like_button)
            wm = re.search(r"(?<![\w:-])w-(\d+)(?![\w])", cls)
            hm = re.search(r"(?<![\w:-])h-(\d+)(?![\w])", cls)
            small_fixed = bool(wm and hm and int(wm.group(1)) <= 14)
            square = bool(re.search(r"(?<![\w-])size-\d", cls)) or bool(wm and hm and wm.group(1) == hm.group(1)) or "aspect-square" in cls
            if btnish and has_x_pad and not square and not small_fixed and on.get("pill_cta") and TW_RADIUS_PILL.search(cls):
                out.append(Finding("rectangular-cta", path, i,
                    "Button classes include '%s', a pill shape. Champ wants rectangular CTA buttons." % TW_RADIUS_PILL.search(cls).group(0)))
            if btnish and on.get("bold_cta") and TW_BOLD.search(cls):
                out.append(Finding("cta-not-bold", path, i,
                    "Button classes include '%s'. Champ wants CTA text that is not bold." % TW_BOLD.search(cls).group(0)))
            if on.get("logo_white_box") and re.search(r"(?<![\w:-])bg-white(?![\w/-])", cls):
                own = re.search(r"logo", cls, re.I)
                rest = line[cm.end():]
                child = re.match(r"""[^>]*>\s*<(img|svg|Image)\b[^>]*(logo)""", rest, re.I)
                if own or child:
                    out.append(Finding("logo-no-white-box", path, i,
                        "Logo sits on bg-white. Champ wants logos on the page itself, using the transparent logo file."))
            if on.get("narrow_page") and tag in ("body", "main") and re.search(r"(?<![\w:-])mx-auto(?![\w-])", cls):
                m = TW_NARROW.search(cls)
                if m:
                    out.append(Finding("full-width-page", path, i,
                        "<%s> is capped with %s. Champ wants pages to use the full width." % (tag, m.group(0))))
            if on.get("rule_before_eyebrow") and re.search(r"(before|after):(h-px|h-\[1px\]|h-0\.5|border-t)", cls) \
                    and re.search(r"(before|after):w-(\d|1\d|\[\d+px\])", cls):
                out.append(Finding("no-rule-before-eyebrow", path, i,
                    "A short ::before line is drawn on a label. Champ reads this as an AI design tell. Drop the line."))
        # inline style logos on white
        if on.get("logo_white_box") and re.search(
                r"<(img|div|span|a)\b[^>]*logo[^>]*style\s*=\s*[\"'{][^>]*background(-color)?\s*:\s*['\"]?(#fff\b|#ffffff\b|white\b)", line, re.I):
            out.append(Finding("logo-no-white-box", path, i,
                "Logo sits on an inline white background. Champ wants logos on the page itself."))

    # A short line element right before an uppercase, tracked label
    if on.get("rule_before_eyebrow"):
        for i, line in enumerate(lines, 1):
            if not in_scope(i, wanted):
                continue
            short_hr = re.search(r"<hr\b[^>]*(class(Name)?\s*=\s*[\"'][^\"']*(?<![\w:-])w-(\d|1\d|\[\d{1,2}px\])|style\s*=\s*[\"'][^\"']*width\s*:\s*\d{1,2}px)", line, re.I)
            is_line_el = short_hr or any(
                re.search(r"(?<![\w:-])(h-px|h-\[1px\]|h-0\.5)(?![\w-])", c) and re.search(r"(?<![\w:-])w-(\d|1\d|\[\d{1,2}px\])(?![\w-])", c)
                for c in CLASS_ATTR.findall(line))
            if not is_line_el:
                continue
            window = " ".join(lines[i - 1:i + 3])
            after = window[window.lower().find("<hr") + 3:] if short_hr else window
            if re.search(r"(eyebrow|kicker|overline)", after, re.I) or (
                    re.search(r"(?<![\w:-])uppercase(?![\w-])", after) and re.search(r"(?<![\w:-])tracking-", after)):
                out.append(Finding("no-rule-before-eyebrow", path, i,
                    "A short rule sits right before an eyebrow or label. Champ reads this as an AI design tell. Drop the line."))
    return out


DEPLOY_HOSTS = {
    "railway": (r"railway\.(json|toml)$|nixpacks\.toml$",
                r"(?<![\w-])railway\s+(up|deploy|redeploy|link|run)\b|\.up\.railway\.app|RAILWAY_(TOKEN|SERVICE|ENVIRONMENT|PROJECT)"),
    "vercel": (r"(^|/)vercel\.json$|(^|/)\.vercel/",
               r"(?<![\w-])vercel\s+(--prod|deploy|link)|\.vercel\.app\b|VERCEL_TOKEN"),
    "netlify": (r"(^|/)netlify\.toml$", r"(?<![\w-])netlify\s+deploy|\.netlify\.app\b"),
    "fly": (r"(^|/)fly\.toml$", r"(?<![\w-])fly(ctl)?\s+deploy|\.fly\.dev\b"),
    "render": (r"(^|/)render\.ya?ml$", r"\.onrender\.com\b"),
    "heroku": (r"(^|/)heroku\.yml$", r"(?<![\w-])heroku\s+(create|deploy|git:remote|container:push)|\.herokuapp\.com\b"),
}


def deploy_rules(path, lines, wanted, target, new_file):
    out = []
    if path.lower().endswith((".md", ".mdx", ".txt")):
        return out
    for host, (file_pat, line_pat) in DEPLOY_HOSTS.items():
        if host == target:
            continue
        if re.search(file_pat, path, re.I) and (wanted is None or wanted):
            out.append(Finding("deploy-only-%s" % target, path, min(wanted) if wanted else 1,
                "This repo deploys to %s only. A %s config was added or changed. Champ: 'I only want it on %s' and never redeploy on Railway." % (target.title(), host.title(), target.title())))
            continue
        for i, line in enumerate(lines, 1):
            if in_scope(i, wanted) and re.search(line_pat, line, re.I):
                out.append(Finding("deploy-only-%s" % target, path, i,
                    "This repo deploys to %s only, and this line points at %s. Never redeploy on Railway." % (target.title(), host.title())))
    return out


# ---------------------------------------------------------------------------
# One-way doors
# ---------------------------------------------------------------------------
DOORS = {
    "send": [
        r"\bsend_?mail\b", r"\bsendEmail\b", r"\bsend_email\b", r"\bsendMail\b",
        r"transporter\.send", r"\bnodemailer\b", r"resend\.emails\.send", r"\bsgMail\.send",
        r"\bmailgun\b", r"SendEmailCommand", r"SendRawEmailCommand", r"\bsmtplib\.SMTP",
        r"\.sendmail\(", r"chat_postMessage", r"postmarkapp\.com", r"\bpostmark\.(ServerClient|Client)\b", r"twilio[\w.]*\.messages\.create", r"chat\.postMessage",
        r"graph\.microsoft\.com[^\"']*/sendMail", r"gmail[\w.]*\.send\(", r"\bsendTelegram",
        r"api\.telegram\.org/bot[^\"']*/sendMessage", r"api\.instantly\.ai", r"api\.lemlist\.com",
        r"smartlead\.ai", r"\bsend_whatsapp", r"whatsapp[\w.]*\.send", r"graph\.facebook\.com[^\"']*/messages",
        r"\bsendBulk", r"\bbulk_send", r"\bsendCampaign", r"\bsend_campaign", r"\bsend_sequence",
    ],
    "delete": [
        r"\bDELETE\s+FROM\b", r"\bdelete\s+from\s+[\w\"`.]+\s+(where|returning|using)\b", r"\bdelete\s+from\s+[\w\"`.]+\s*[;\"'`]",
        r"(?i:\bdrop\s+(table|database|schema)\b)", r"(?i:\btruncate\s+table\b)", r"\.delete_many\(",
        r"\b(requests|axios|httpx|session|client)\.delete\(", r"method\s*[:=]\s*['\"]DELETE['\"]",
        r"shutil\.rmtree\((?!\s*(tmp|temp|tempdir|tmpdir|self\.tmp))", r"\brm\s+-(fr|Rf|rF|RF)\s+(?!/var/lib/apt|/tmp\b|node_modules|\.?/?(dist|build|out|coverage|\.next|\.cache|__pycache__)\b)",
        r"\.deleteMany\(", r"\bdb\.delete\(", r"prisma\.\w+\.delete", r"\.from\([^)]*\)\s*\.delete\(",
        r"\.destroy\(\s*\{\s*where\b", r"\brm\s+-rf?\s+(?!/var/lib/apt|/tmp\b|/root/\.cache|\$\{?TMP|\$\{?RUNNER_TEMP|node_modules|\.?/?(dist|build|out|coverage|\.next|\.cache|__pycache__)\b)",
        r"DeleteObjectCommand", r"\bdelete_object\(", r"\bbucket\.delete\(", r"\.R2\w*\.delete\(",
        r"@(app|router)\.delete\(", r"\b(app|router)\.delete\(\s*['\"]",
    ],
    "pay": [
        r"\bstripe\.(charges|paymentIntents|checkout|subscriptions|invoices|refunds|transfers|payouts)\b",
        r"stripe\.\w+\.(create|confirm|capture)", r"new\s+Razorpay\(", r"razorpay\.\w+\.create",
        r"api(-m)?(\.sandbox)?\.paypal\.com", r"braintree\.\w+\.(sale|create)",
        r"\bpayouts?\.create", r"\brefunds?\.create", r"\bplace_?order\(", r"\bplaceOrder\(",
    ],
    "publish": [
        r"\bwrangler\s+(deploy|publish|pages\s+deploy)\b(?!.*--dry-run)", r"cloudflare/wrangler-action",
        r"(?<![\w-])railway\s+(up|deploy|redeploy)\b", r"(?<![\w-])vercel\s+(--prod|deploy)\b",
        r"(?<![\w-])fly(ctl)?\s+deploy\b", r"\bnpm\s+publish\b", r"\bdocker\s+push\b", r"push:\s*true",
        r"\bgh\s+release\s+create\b", r"\bugcPosts\b", r"api\.linkedin\.com/(v2|rest)/posts",
        r"api\.(twitter|x)\.com/2/tweets", r"\bcreateTweet\b",
    ],
}


def check_doors(path, text, wanted, cfg):
    out = []
    ext = os.path.splitext(path)[1].lower()
    base = os.path.basename(path).lower()
    in_workflow = path.startswith(".github/workflows/")
    if ext not in CODE_EXT and base not in ("dockerfile", "procfile", "makefile"):
        return out
    pats = {k: list(v) + list(cfg["doors"].get("extra", {}).get(k, [])) for k, v in DOORS.items()}
    for kind in list(cfg["doors"].get("extra", {})):
        if kind not in pats:
            pats[kind] = list(cfg["doors"]["extra"][kind])
    lines = text.split("\n")
    in_downgrade = False
    for i, line in enumerate(lines, 1):
        if ext == ".py" and re.match(r"def\s+\w+", line):
            # Alembic downgrades undo a migration; they are not new deletes.
            in_downgrade = bool(re.match(r"def\s+downgrade\b", line))
        if not in_scope(i, wanted) or len(line) > 4000 or in_downgrade:
            continue
        stripped = line.strip()
        if stripped.startswith(("#", "//", "*", "/*")) and not in_workflow:
            continue
        # Read the line with the next two, so a call split across lines still matches.
        joined = " ".join([line] + [l.strip() for l in lines[i:i + 2]])
        for kind, plist in pats.items():
            if kind == "publish" and not (in_workflow or ext in (".sh", ".json", ".toml", "", ".yml", ".yaml", ".py", ".js", ".mjs", ".ts")):
                continue
            if kind == "send" and base in ("package.json", "requirements.txt", "pyproject.toml"):
                continue
            hit = None
            for pat in plist:
                m = re.search(pat, joined)
                if m and m.start() < len(line):
                    hit = pat
                    break
            if hit:
                out.append(Finding("one-way-door:%s" % kind, path, i,
                    "New %s code. Sending, deleting, paying and publishing cannot be undone, so a person must look before this merges. Add the '%s' label after you have checked it." % (kind, cfg["doors"]["label"])))
                break
    return out


# ---------------------------------------------------------------------------
# Labels set by a person, not a bot
# ---------------------------------------------------------------------------
def event_payload():
    p = os.environ.get("GITHUB_EVENT_PATH")
    if p and os.path.exists(p):
        with open(p, encoding="utf-8") as fh:
            return json.load(fh)
    return {}


def gh_api(path, method="GET"):
    repo, token = os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GITHUB_TOKEN")
    url = "https://api.github.com/repos/%s/%s" % (repo, path)
    req = urllib.request.Request(url, method=method, headers={
        "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        body = r.read()
    return json.loads(body) if body else None


def human_label(label, labels):
    """True if a person (not a bot or app) added the label after the latest push.

    On a push (synchronize), the label is taken off again: whatever the person
    checked has changed, so they look at the new code and add it back.
    """
    if label not in labels:
        return False, "label '%s' is not on the pull request" % label
    ev = event_payload()
    pr = ev.get("pull_request") or {}
    repo, token = os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GITHUB_TOKEN")
    if not (pr and repo and token):
        return True, "label present (labeler not checked outside GitHub Actions)"
    if ev.get("action") == "synchronize":
        try:
            gh_api("issues/%d/labels/%s" % (pr["number"], urllib.parse.quote(label)), method="DELETE")
            removed = "removed it"
        except Exception as exc:
            removed = "could not remove it (%s)" % exc
        return False, ("new code was pushed after the '%s' label was added, so it no longer counts; %s. "
                       "A person looks at the new code and adds it again." % (label, removed))
    last = None
    try:
        for page in range(1, 11):
            items = gh_api("issues/%d/events?per_page=100&page=%d" % (pr["number"], page))
            if not items:
                break
            for it in items:
                if it.get("event") == "labeled" and (it.get("label") or {}).get("name") == label:
                    last = it
    except Exception as exc:  # network or permission problem: fail closed
        return False, "could not read who added the label (%s)" % exc
    if not last:
        return False, "no record of who added the label"
    actor = last.get("actor") or {}
    login = actor.get("login", "")
    if actor.get("type") != "User" or login.endswith("[bot]") or last.get("performed_via_github_app"):
        return False, "the label was added by %s through a bot or app. A person has to add it." % login
    return True, "label added by %s" % login


# ---------------------------------------------------------------------------
# Proof of done in the PR description
# ---------------------------------------------------------------------------
PLACEHOLDER = re.compile(r"^(n/?a|none|todo|tbd|done|works|tested|all tests pass(ed)?|tests pass(ed)?|lgtm|-|\.)\.?$", re.I)


def check_body(body):
    body = re.sub(r"<!--.*?-->", "", body or "", flags=re.S)
    m = re.search(r"^(#{1,4})\s*(proof( of done)?|evidence)\b[^\n]*\n", body, re.I | re.M)
    if not m:
        return False, "The description has no '## Proof' section. Show that it works: screenshots of the page, the command and its output, or numbers matched to the source."
    level = len(m.group(1))
    rest = body[m.end():]
    nxt = re.search(r"^(#{1,%d}\s|\s*(-{3,}|\*{3,}|_{3,})\s*$)" % level, rest, re.M)
    section = rest[:nxt.start()] if nxt else rest
    # A tool's footer link ("Generated by ...") is not evidence.
    section = "\n".join(l for l in section.split("\n") if not re.search(r"generated (by|with)", l, re.I))
    text = section.strip()
    plain = re.sub(r"[`*_>\-\[\]\s]+", " ", text).strip()
    if not text or PLACEHOLDER.match(plain):
        return False, "The Proof section is empty or only says it works. 'All tests pass' is not proof on its own."
    evidence = []
    if re.search(r"!\[[^\]]*\]\([^)]+\)|<img\b|<video\b|user-attachments/assets/", text, re.I):
        evidence.append("image or video")
    if re.search(r"```[^\n]*\n.+?\n```", text, re.S):
        evidence.append("command output")
    if re.search(r"https?://\S+", text):
        evidence.append("link")
    if not evidence:
        return False, "The Proof section has words but no evidence. Add a screenshot, a video, a fenced block of command output, or a link to the run."
    return True, "proof present: " + ", ".join(evidence)


# ---------------------------------------------------------------------------
# Runners
# ---------------------------------------------------------------------------
JSON_OUT = []


def report(findings, title, scope, gh):
    JSON_OUT.extend({"check": title, "rule": f.rule, "path": f.path, "line": f.line, "message": f.message} for f in findings)
    if gh:
        for f in findings:
            print(f.gh())
    print("\n%s (%s): %d finding%s" % (title, scope, len(findings), "" if len(findings) == 1 else "s"))
    for f in findings[:400]:
        print("  " + f.plain())
    if len(findings) > 400:
        print("  ... and %d more" % (len(findings) - 400))
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write("### %s\n\n%s, %d finding(s)\n\n" % (title, scope, len(findings)))
            for f in findings[:100]:
                fh.write("- `%s:%d` **%s** %s\n" % (f.path, f.line, f.rule, f.message))
            fh.write("\n")


def vendored(root, path, markers, base, cache={}):
    """True if the file sits under a folder holding an upstream marker file.

    In a diff, only markers that already exist on the base branch count, so a
    PR cannot switch the rules off by adding an UPSTREAM.md of its own.
    """
    if not markers:
        return False
    d = os.path.dirname(path)
    while True:
        key = (root, d, base)
        if key not in cache:
            found = False
            for m in markers:
                rel = os.path.join(d, m) if d else m
                if base:
                    found = subprocess.run(["git", "cat-file", "-e", "%s:%s" % (base, rel)], cwd=root,
                                           capture_output=True).returncode == 0
                else:
                    found = os.path.exists(os.path.join(root, rel))
                if found:
                    break
            cache[key] = found
        if cache[key]:
            return True
        if not d:
            return False
        d = os.path.dirname(d)


def unreadable(root, path):
    full = os.path.join(root, path)
    return not os.path.lexists(full)


def run_rules(args, cfg, root):
    scope, new_files, _status, desc, base = scope_from_args(args, root)
    findings = []
    markers = cfg.get("vendored_markers") or []
    for path, wanted in sorted(scope.items()):
        if excluded(path, cfg["exclude"]) or (wanted is not None and not wanted):
            continue
        if vendored(root, path, markers, base):
            continue
        if wanted is not None and unreadable(root, path):
            findings.append(Finding("unreadable", path, 1, "This file is in the diff but could not be read, so it was not checked."))
            continue
        text = read_text(root, path)
        if text is None:
            continue
        findings += check_rules(path, text, wanted, cfg, path in new_files)
    report(findings, "Champ's rules", desc, args.gh)
    return findings


SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__"}
OFFICE_PARTS = {
    ".docx": re.compile(r"word/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$"),
    ".pptx": re.compile(r"ppt/(slides/slide|notesSlides/notesSlide)\d+\.xml$"),
    ".xlsx": re.compile(r"xl/sharedStrings\.xml$"),
}


def office_text(path, ext):
    """The words in a Word, PowerPoint or Excel file, one paragraph per line."""
    import zipfile
    out = []
    with zipfile.ZipFile(path) as z:
        names = sorted(n for n in z.namelist() if OFFICE_PARTS[ext].search(n))
        names.sort(key=lambda n: [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", n)])
        for name in names:
            xml = z.read(name).decode("utf-8", errors="replace")
            for para in re.findall(r"<(?:w|a):p\b.*?</(?:w|a):p>|<si\b.*?</si>", xml, re.S):
                words = "".join(re.findall(r"<(?:w:|a:)?t\b[^>]*>([^<]*)</(?:w:|a:)?t>", para))
                words = words.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&#39;", "'")
                if words.strip():
                    out.append(words)
    return "\n".join(out)


def readable(path):
    ext = os.path.splitext(path)[1].lower()
    name = os.path.basename(path).lower()
    return ext in TEXT_EXT or ext in OFFICE_PARTS or name in ("dockerfile", "procfile", "makefile")


CHECK_SKIP = ["**/vendor/**", "**/third_party/**", "**/*.min.js", "**/*.min.css", "**/*.map",
              "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/*.lock",
              "**/LICENSE*", "**/NOTICE*", "**/COPYING*"]


def run_check(args, cfg):
    """Whole files or folders, no git: for what a skill builds before it says done.

    Build output (dist, build) and Word, PowerPoint and Excel files are what ships,
    so unlike the repo checks this reads them. Only vendored code, minified bundles
    and lock files are skipped, plus any extra excludes the config adds.
    """
    skip_globs = CHECK_SKIP + [g for g in cfg["exclude"] if g not in DEFAULTS["exclude"]]
    paths, findings, skipped = [], [], {}
    for target in args.files:
        if os.path.isdir(target):
            for dirpath, dirnames, filenames in os.walk(target):
                dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
                for fn in sorted(filenames):
                    full = os.path.join(dirpath, fn)
                    if excluded(os.path.relpath(full, target), skip_globs):
                        continue
                    if readable(full):
                        paths.append(full)
                    else:
                        ext = os.path.splitext(fn)[1].lower() or fn
                        skipped[ext] = skipped.get(ext, 0) + 1
        elif os.path.isfile(target):
            if readable(target):
                paths.append(target)
            else:
                findings.append(Finding("not-checked", target, 1,
                    "NOT CHECKED: proof.py does not read this file type. Check the HTML, Markdown, Word, PowerPoint or Excel source instead, or export the text and check that."))
        else:
            findings.append(Finding("not-checked", target, 1, "NOT CHECKED: nothing exists at this path."))
    read = 0
    for path in paths:
        ext = os.path.splitext(path)[1].lower()
        try:
            if ext in OFFICE_PARTS:
                text, as_name = office_text(path, ext), os.path.splitext(path)[0] + ".md"
            else:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    text, as_name = fh.read(), path
        except Exception as err:  # a corrupt file is not a pass
            findings.append(Finding("not-checked", path, 1, "NOT CHECKED: could not be read (%s)." % err.__class__.__name__))
            continue
        read += 1
        for f in check_rules(as_name, text, None, cfg, True):
            f.path = path
            findings.append(f)
    if skipped:
        print("Not read (file types proof.py does not check): " + ", ".join("%d %s" % (n, e) for e, n in sorted(skipped.items())))
    report(findings, "Champ's rules", "%d file%s read whole" % (read, "" if read == 1 else "s"), args.gh)
    return findings


GUARD_FILES = (".proof/", ".github/workflows/proof-first.yml", ".github/workflows/fresh-review.yml",
               ".github/workflows/skill-tests.yml", "engineering/proof-first/kit/",
               "design/skills/visual-verify/scripts/proof.py")


def guard_changes(status, cfg):
    """Any change to the checks, other than adding them for the first time."""
    out = []
    markers = tuple(cfg.get("vendored_markers") or [])
    for path, st in sorted(status.items()):
        guarded = path.startswith(GUARD_FILES) or (markers and os.path.basename(path) in markers)
        if guarded and st != "A" or (markers and os.path.basename(path) in markers):
            verb = {"D": "deletes", "M": "changes", "T": "changes", "A": "adds"}.get(st, "changes")
            out.append(Finding("one-way-door:checks", path, 1,
                "This %s part of the proof-first checks. An agent must never weaken its own checks, so a person signs off with the '%s' label." % (verb, cfg["doors"]["label"])))
    return out


def run_doors(args, cfg, root):
    scope, new_files, status, desc, base = scope_from_args(args, root)
    findings = [] if args.all else guard_changes(status, cfg)
    for path, wanted in sorted(scope.items()):
        if excluded(path, cfg["exclude"]) or excluded(path, cfg["doors"]["exclude"]):
            continue
        if wanted is not None and not wanted:
            continue
        if wanted is not None and unreadable(root, path):
            findings.append(Finding("unreadable", path, 1, "This file is in the diff but could not be read, so it was not checked for one-way doors."))
            continue
        text = read_text(root, path)
        if text is None:
            continue
        findings += check_doors(path, text, wanted, cfg)
    if args.audit:
        report(findings, "One-way doors (inventory)", desc, False)
        return []
    if findings:
        pr = event_payload().get("pull_request") or {}
        labels = [l["name"] for l in pr.get("labels", [])] or [
            l for l in (args.labels or os.environ.get("PR_LABELS", "")).split(",") if l]
        ok, why = human_label(cfg["doors"]["label"], labels)
        if ok:
            print("One-way doors found, cleared by a person: %s" % why)
            report(findings, "One-way doors (cleared)", desc, False)
            return []
        print("One-way doors found and not cleared: %s" % why)
    report(findings, "One-way doors", desc, args.gh)
    return findings


def run_body(args, cfg):
    ev = event_payload()
    pr = ev.get("pull_request") or {}
    author = (pr.get("user") or {}).get("login", "")
    if author in cfg["proof"]["skip_authors"]:
        print("Proof check skipped for %s." % author)
        return True
    labels = [l["name"] for l in pr.get("labels", [])] or [
        l for l in (args.labels or os.environ.get("PR_LABELS", "")).split(",") if l]
    if cfg["proof"]["skip_label"] in labels:
        ok, why = human_label(cfg["proof"]["skip_label"], labels)
        if ok:
            print("Proof check skipped by a person: %s" % why)
            return True
        print("Skip label ignored: %s" % why)
    if args.body_file:
        with open(args.body_file, encoding="utf-8") as fh:
            body = fh.read()
    else:
        body = pr.get("body") if pr else os.environ.get("PR_BODY", "")
    ok, why = check_body(body)
    if ok:
        print("Proof of done: " + why)
    else:
        if args.gh:
            print("::error title=proof-of-done::" + why)
        print("Proof of done missing: " + why)
    return ok


# ---------------------------------------------------------------------------
# Selftest: plant each bad pattern, make sure the matching rule catches it
# ---------------------------------------------------------------------------
SAMPLES = [
    # (rule, filename, bad text, good text)
    ("no-dashes", "a.md", "Fast " + EM + " and cheap", "Fast, and cheap"),
    ("no-dashes", "b.html", "<p>2026" + EN + "2027</p>", "<p>2026 to 2027</p>"),
    ("no-section-sign", "c.html", "<span>" + SECTION + " 01</span>", "<span>01</span>"),
    ("rectangular-cta", "d.css", ".btn-primary { border-radius: 999px; }", ".btn-primary { border-radius: 4px; }"),
    ("rectangular-cta", "e.tsx", '<button className="rounded-full px-6 py-3">Book</button>',
     '<button className="rounded-sm px-6 py-3">Book</button>'),
    ("cta-not-bold", "f.css", ".cta { font-weight: 700; }", ".cta { font-weight: 500; }"),
    ("cta-not-bold", "g.jsx", '<a className="btn font-semibold" href="/x">Go</a>', '<a className="btn font-medium" href="/x">Go</a>'),
    ("no-rule-before-eyebrow", "h.css",
     ".eyebrow::before { content: ''; display: inline-block; width: 24px; height: 1px; background: currentColor; }",
     ".eyebrow { letter-spacing: .12em; text-transform: uppercase; }"),
    ("no-rule-before-eyebrow", "i.html",
     '<div><span class="h-px w-8 bg-white"></span><span class="uppercase tracking-widest">Field notes</span></div>',
     '<div><span class="uppercase tracking-widest">Field notes</span></div>'),
    ("logo-no-white-box", "j.css", ".client-logo { background: #fff; padding: 12px; }", ".client-logo { background: transparent; }"),
    ("logo-no-white-box", "k.tsx", '<div className="bg-white p-3 rounded"><img src="/logo.svg" alt="logo" /></div>',
     '<div className="p-3"><img src="/logo.svg" alt="logo" /></div>'),
    ("full-width-page", "l.css", "main { max-width: 760px; margin: 0 auto; }", "main { max-width: none; padding: 0 4vw; }"),
    ("full-width-page", "m.html", '<main class="max-w-3xl mx-auto">', '<main class="w-full px-8">'),
    ("no-slop-words", "n.md", "We leverage data to delve deeper.", "We use data to look closer."),
    ("deploy-only-cloudflare", "deploy.sh", "railway up --service api", "npx wrangler deploy"),
    ("vary-button-motion", "ad.html",
     '<a class="btn" data-mk="magnetic">Book</a>\n<a class="btn" data-mk="magnetic">Pricing</a>\n<button data-mk="magnetic">Send</button>',
     '<a class="btn" data-mk="magnetic">Book</a>\n<a class="btn" data-mk="swap">Pricing</a>\n<button data-mk="shine">Send</button>'),
]
DOOR_SAMPLES = [
    ("send", "mailer.py", "server = smtplib.SMTP(host)", "server = make_client(host)"),
    ("send", "outbox.ts", "await resend.emails.send({ to })", "await queue.push({ to })"),
    ("delete", "jobs.py", 'cur.execute("DELETE FROM leads WHERE stale")', 'cur.execute("UPDATE leads SET archived = true WHERE stale")'),
    ("pay", "billing.ts", "await stripe.paymentIntents.create({ amount })", "await quote.create({ amount })"),
    ("publish", ".github/workflows/deploy.yml", "      - run: npx wrangler deploy", "      - run: npx wrangler deploy --dry-run --outdir dist"),
]
# Lines that once raised a false alarm, or slipped through, stay here for good.
CLEAN_SAMPLES = [
    ("o.css", ".cta h2 { font-weight: 700; }"),
    ("p.css", ".cta-section { border-radius: 24px; }"),
    ("q.tsx", '<button className="h-6 w-11 rounded-full bg-gray-200" aria-label="Dark mode"></button>'),
    ("r.tsx", '<button className="p-2 rounded-full" aria-label="Close"><X /></button>'),
    ("s.css", "label::after { content: ''; width: 6px; height: 1px; border-bottom: 2px solid; }"),
    ("t.css", "@media (max-width: 640px) { main { max-width: 600px; } }"),
    ("u.tsx", '<nav className="bg-white flex gap-6"><a href="/">Home</a><img src="/logo.svg" alt="logo" /></nav>'),
    ("v.html", '<hr class="w-full border-gray-200"><p class="uppercase tracking-wide">Pricing</p>'),
    ("ab.css", ".qc-settings__tabs button { font-weight: 600; border-radius: 999px; }"),
    ("ac.html", '<button id="back"\n  class="flex items-center gap-2 text-orange-400 font-semibold">Back to tools</button>'),
    ("ah.html", "<p>Your Apollo or Seamless.AI subscription has contacts you cannot use yet.</p>"),
    ("al.html", '<blockquote>"The onboarding was seamless," said the ops lead.</blockquote>'),
    ("am.html", '<blockquote>\n<p>"It was seamless from day one."</p>\n</blockquote>\n<p>Plain words here.</p>'),
    ("an.md", '> "We leverage every list we buy," the client wrote.'),
    ("ao.html", '<style>[data-mk="magnetic"]{will-change:transform}</style>\n<a class="btn" data-mk="magnetic">Book a call</a>\n'
     '<script>document.querySelectorAll(\'[data-mk="magnetic"]\').forEach(m);</script>'),
    ("ap.js", "document.querySelectorAll('.btn-primary').forEach(b => b.dataset.mk = 'magnetic');"),
    ("aq.css", ".cta{border-radius:36px;padding:clamp(36px,5vw,80px);display:grid;gap:32px}\n@media(max-width:700px){.cta{border-radius:24px}}"),
    ("ae.html", '<a class="btn" data-mk="magnetic">Book a call</a>\n<a class="btn" data-mk="magnetic">Book a call</a>\n<a class="btn" data-mk="swap">Pricing</a>'),
]
MISSED_SAMPLES = [
    ("rectangular-cta", "w.css", ".btn-checkout { border-radius: 999px; }"),
    ("rectangular-cta", "x.tsx", "<button\n  className=\"rounded-full px-6 py-3\">Book</button>"),
    ("cta-not-bold", "y.tsx", '<Link className={cn("btn font-bold px-4")} href="/a">Go</Link>'),
    ("no-slop-words", "z.md", "# Leverage your data"),
    ("no-slop-words", "ai.md", "Results so far. Leverage what you have."),
    ("no-section-sign", "aa.mdx", "# " + SECTION + " 02 Results"),
    ("full-width-page", "ak.html", "<!DOCTYPE html><html><head><style>main { max-width: 760px; margin: 0 auto; }</style>"),
    ("no-slop-words", "ar.html", "<h2>How Teams Streamline Outreach</h2>"),
    ("no-slop-words", "as.html", "<h3>Built For Seamless Integration</h3>"),
    ("no-slop-words", "at.html", "<li>Clean data</li><li>Leverage your list</li>"),
    ("no-slop-words", "au.html", "<h2>Results</h2><p>Leverage what works.</p>"),
    ("no-slop-words", "av.md", "Fast setup, Seamless handoff."),
    ("no-slop-words", "aw.md", "## How Teams Streamline Outreach"),
    ("no-dashes", "ax.html", "<script>const d=[" + ",".join(["1"] * 2500) + "];const t='Q1 " + EM + " Q2';</script>"),
    ("vary-button-motion", "ay.html", '<a data-mk="magnetic">A</a><a data-mk="magnetic">B</a><a data-mk="magnetic">C</a><a data-mk="magnetic">D</a>'),
    ("vary-button-motion", "az.tsx", '{items.map(c => <Button key={c.id} data-mk="magnetic">{c.label}</Button>)}'),
    ("vary-button-motion", "ba.html", "<a data-mk=magnetic>A</a>\n<a data-mk=magnetic>B</a>\n<a data-mk=magnetic>C</a>"),
    ("vary-button-motion", "bb.js", "MicroKit.magnetic(document.querySelectorAll('.btn'));"),
    ("vary-button-motion", "af.js", "document.querySelectorAll('.btn').forEach(b => b.dataset.mk = 'magnetic');"),
    ("vary-button-motion", "ag.tsx", '<Button data-mk={"magnetic"}>A</Button>\n<Button data-mk={"magnetic"}>B</Button>\n<Button data-mk={"magnetic"}>C</Button>'),
]
DOOR_EXTRA = [
    ("delete", "cart.ts", 'await supabase\n  .from("leads")\n  .delete()\n  .eq("id", id)', True),
    ("delete", "Cart.tsx", '<button aria-label="Delete from cart">x</button>', False),
    ("send", "sms.py", "client.chat_postMessage(channel=c, text=t)", True),
    ("delete", "versions/0012_x.py", "def downgrade():\n    op.execute(\"DROP TABLE IF EXISTS x\")", False),
    ("send", "package.json", '    "nodemailer": "^6.9.9",', False),
]
BODY_SAMPLES = [
    (False, "## What\nAdds a filter.\n\n## Proof\nAll tests pass\n"),
    (False, "## What\nAdds a filter.\n"),
    (True, "## Proof\n![filter on the leads page](https://github.com/user-attachments/assets/abc)\n"),
    (True, "## Proof\n```\n$ pytest -q\n42 passed in 3.1s\n```\n"),
    (False, "## Proof\n- [x] pnpm test\n- [x] checked by hand\n"),
    (False, "## Proof\n\nAll tests pass\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n"),
]


def selftest():
    failures = []
    cfg = load_config(None)
    cfg["rules"]["deploy_only"] = "cloudflare"
    with tempfile.TemporaryDirectory() as tmp:
        for rule, name, bad, good in SAMPLES:
            for kind, text in (("bad", bad), ("good", good)):
                path = os.path.join(tmp, name)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(text + "\n")
                got = [f.rule for f in check_rules(name, text + "\n", None, cfg, True)]
                if kind == "bad" and rule not in got:
                    failures.append("%s did not catch its bad sample in %s" % (rule, name))
                if kind == "good" and got:
                    failures.append("%s good sample in %s was flagged: %s" % (rule, name, got))
        for kind, name, bad, good in DOOR_SAMPLES:
            got_bad = [f.rule for f in check_doors(name, bad + "\n", None, cfg)]
            got_good = [f.rule for f in check_doors(name, good + "\n", None, cfg)]
            if "one-way-door:%s" % kind not in got_bad:
                failures.append("door %s missed in %s" % (kind, name))
            if got_good:
                failures.append("door good sample in %s was flagged: %s" % (name, got_good))
        for name, text in CLEAN_SAMPLES:
            got = [f.rule for f in check_rules(name, text + "\n", None, cfg, True)]
            if got:
                failures.append("clean sample %s was flagged: %s" % (name, got))
        for rule, name, text in MISSED_SAMPLES:
            got = [f.rule for f in check_rules(name, text + "\n", None, cfg, True)]
            if rule not in got:
                failures.append("%s missed its sample in %s" % (rule, name))
        for kind, name, text, want in DOOR_EXTRA:
            got = [f.rule for f in check_doors(name, text + "\n", None, cfg)]
            if want and "one-way-door:%s" % kind not in got:
                failures.append("door %s missed in %s" % (kind, name))
            if not want and got:
                failures.append("door sample in %s was flagged: %s" % (name, got))
        for want, body in BODY_SAMPLES:
            ok, _ = check_body(body)
            if ok != want:
                failures.append("proof body check gave %s, wanted %s, for: %r" % (ok, want, body[:40]))
    total = 2 * len(SAMPLES) + 2 * len(DOOR_SAMPLES) + len(BODY_SAMPLES) + len(CLEAN_SAMPLES) + len(MISSED_SAMPLES) + len(DOOR_EXTRA)
    if failures:
        print("selftest FAILED, %d of %d cases:" % (len(failures), total))
        for f in failures:
            print("  " + f)
        return False
    print("selftest passed: %d planted cases caught or cleared as expected" % total)
    return True


def main(argv=None):
    ap = argparse.ArgumentParser(description="Proof-first checks")
    ap.add_argument("command", choices=["rules", "doors", "body", "ci", "selftest", "check"])
    ap.add_argument("files", nargs="*", help="check: files or folders to check whole")
    ap.add_argument("--range")
    ap.add_argument("--base")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--root", default=".")
    ap.add_argument("--config", default=None)
    ap.add_argument("--labels", default=None)
    ap.add_argument("--body-file", default=None)
    ap.add_argument("--audit", action="store_true", help="doors: list doors without failing")
    ap.add_argument("--json", default=None, help="also write findings to this JSON file")
    ap.add_argument("--gh", action="store_true", default=bool(os.environ.get("GITHUB_ACTIONS")))
    args = ap.parse_args(argv)
    root = os.path.abspath(args.root)
    cfg_path = args.config or os.path.join(root, ".proof", "config.json")
    cfg = load_config(cfg_path)

    def dump():
        if args.json:
            with open(args.json, "w", encoding="utf-8") as fh:
                json.dump(JSON_OUT, fh, indent=1)

    if args.command == "selftest":
        return 0 if selftest() else 1
    if args.files and args.command != "check":
        print("proof.py %s does not take file names. To check whole files, run: proof.py check FILE" % args.command)
        return 2
    if args.command == "check":
        if not args.files:
            print("proof.py check: name one or more files or folders")
            return 2
        bad = run_check(args, cfg)
        dump()
        return 1 if bad else 0
    if args.command == "rules":
        bad = run_rules(args, cfg, root)
        dump()
        return 1 if bad else 0
    if args.command == "doors":
        bad = run_doors(args, cfg, root)
        dump()
        return 1 if bad else 0
    if args.command == "body":
        return 0 if run_body(args, cfg) else 1
    # ci
    ok = selftest()
    bad_rules = run_rules(args, cfg, root)
    bad_doors = run_doors(args, cfg, root)
    ok_body = run_body(args, cfg)
    return 0 if ok and not bad_rules and not bad_doors and ok_body else 1


if __name__ == "__main__":
    sys.exit(main())
