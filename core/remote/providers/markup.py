"""Distinguish quoted markup from transport wrappers in public text fields."""
import re


_FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)")
_TICKS = re.compile(r"`+")
_TAG = re.compile(r"<(/?)(think|thinking|analysis)>", re.I)
# A Markdown label can name several fields without giving their values,
# e.g. <think>+<answer>. Only bare names separated by symbols or whitespace
# qualify. Any prose, attributes or closing tags go through the normal checks.
_NAME = r"<[A-Za-z][A-Za-z0-9_.:-]*>"
_LABELS = re.compile(rf"{_NAME}(?:[^\w<`]*{_NAME})+")


def _code_ranges(text):
    """Only closed fences and matching inline delimiters establish code.

    Scan once, never let an unmatched delimiter consume the rest of a reply.
    Offsets refer to the original string, including CRLF and indentation.
    """
    fence = None
    end = 0
    for line in text.splitlines(keepends=True):
        start, end = end, end + len(line)
        marker = _FENCE.match(line.rstrip("\r\n"))
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                yield begin, start
                fence = None
            continue
        if marker and (marker[1][0] == "~" or "`" not in marker[2]):
            fence, begin = marker[1], end
            continue
        tick = None
        for run in _TICKS.finditer(line):
            if tick is None:
                if not run.start() or line[run.start() - 1] != "\\":
                    tick = run
            elif tick[0] == run[0]:
                # Ambiguous doubled delimiters glued to a following word.
                tail = line[run.end():run.end() + 1]
                if len(run[0]) == 1 or not (tail.isascii() and tail.isalnum()):
                    yield start + tick.end(), start + run.start()
                tick = None


def _example(sample):
    """Require complete, non-nested examples or payload-free tag names."""
    if _TAG.fullmatch(sample) or _LABELS.fullmatch(sample):
        return True
    active = None
    count = 0
    for tag in _TAG.finditer(sample):
        count += 1
        name = tag[2].lower()
        if tag[1] and active == name:
            active = None
        elif not tag[1] and active is None:
            active = name
        else:
            return False
    # A payload consisting solely of a private envelope is ambiguous even
    # when quoted. Keep filtering it. Code containing other fields is distinct.
    isolated = count == 2 and re.fullmatch(r"<(think|thinking|analysis)>.*?</\1>", sample, re.I | re.S)
    return count and not active and not isolated


def protocol_view(text):
    """Return an offset-preserving view for matching *only* protocol markup.

    Do not grant arbitrary code a blanket exemption. A tag list or balanced
    example is data. Metadata, tool envelopes, nested or incomplete private
    spans, and an isolated wrapped payload remain subject to provider policy.
    """
    if ("`" not in text and "~~~" not in text) or not _TAG.search(text):
        return text
    chunks, pos = [], 0
    for start, end in _code_ranges(text):
        sample = text[start:end]
        if not _example(sample.strip()):
            continue
        chunks.extend((text[pos:start], _TAG.sub(lambda m: " " + m[0][1:], sample)))
        pos = end
    return "".join(chunks) + text[pos:] if pos else text
