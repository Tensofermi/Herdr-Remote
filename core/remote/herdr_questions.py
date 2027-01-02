"""Live Agent menus. Bundled with herdr_action, never read from conversation history."""
import re

# Codex, Claude Code and AGY use different cursors. Only the currently visible
# screen with an active selector (or a Herdr block) can produce controls.
ROW = re.compile(
    r"^\s*([❯›➜➤▶▸→>])?\s*(?:(\d{1,2})[.、)）:：]\s*|([◉○●◯☐☑◌✓]|\[[ xX✓]\])\s+)(.+)$")
HINT = re.compile(r"\b(?:enter|return|space|tab|esc(?:ape)?)\b|回车|空格|上下键|↑.*↓", re.I)
ACTION_HINT = re.compile(r"select|confirm|submit|navigate|cancel|toggle|continue|answer|选择|确认|提交|取消|切换", re.I)
BINARY = re.compile(r"[\[(]\s*(?:y\s*/\s*n|n\s*/\s*y)\s*[\])]\s*[:?？：]?$", re.I)
FRAME = re.compile(r"^[─━┄═┈╭╮╰╯┌┐└┘\s]+$")


# Only drop a known transient line immediately after a menu footer. Keep
# every character of commands, choices and any unknown trailing content.
TIMER = re.compile(r"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏•◦] Working \((?:\d+m )?\d+s [·•] esc to interrupt\)")


def visible_question(req):
    snap = call("pane.read", pane_id=req["pane"], source="visible", format="text", strip_ansi=True)["read"]
    text = snap["text"]
    if (snap.get("pane_id") != req["pane"] or snap.get("source") != "visible" or
            snap.get("terminal_id", req["terminal"]) != req["terminal"] or
            not isinstance(text, str) or len(text) > 256 * 1024):
        refuse()
    lines = text.rstrip().rsplit("\n", 2)
    if (len(lines) == 3 and TIMER.fullmatch(lines[-1].strip()) and
            HINT.search(lines[-2]) and ACTION_HINT.search(lines[-2])):
        return "\n".join(lines[:-1]).rstrip()
    return text.rstrip()


def plain_choices(raw, rows, end):
    """Claude also shows an aligned, unnumbered list above its key hints."""
    if end < 2 or rows[end][0] - rows[end-1][0] > 2:
        return None
    start = end - 1
    while start and rows[start][0] == rows[start-1][0] + 1:
        start -= 1
    if not 2 <= end - start <= 16:
        return None
    items = []
    cursor, column = -1, None
    for i in range(start, end):
        index, line = rows[i]
        if ROW.match(line):
            return None  # never reinterpret a malformed numbered menu
        match = re.fullmatch(r"\s*([❯›➜➤▶▸→>]\s+)?(\S.*)", raw[index].rstrip())
        if not match or column not in (None, match.start(2)):
            return None
        column = match.start(2)
        if match[1]:
            if cursor >= 0:
                return None
            cursor = i - start
        items.append((i, match[2]))
    return (start, items, cursor) if cursor >= 0 else None


def parse_question(text, blocked):
    # Never offer a confirmation over a silently truncated screen.
    if len(text) > 65536:
        return None
    raw = text.splitlines()
    rows = [(i, s.strip().strip('│┃').strip()) for i, s in enumerate(raw)]
    rows = [(i, s) for i, s in rows if s and not FRAME.fullmatch(s)][-80:]
    if not rows:
        return None
    lines = [line for _, line in rows]
    if blocked and BINARY.search(lines[-1]):
        return dict(title=lines[-1], options=[], selected=-1, yesNo=True, hint="",
                    screen=text)
    # A hint must be near the bottom. Disregard numbered prose and menus in scrollback.
    footer = next((i for i in range(len(lines)-1, max(-1, len(lines)-6), -1)
                   if HINT.search(lines[i]) and ACTION_HINT.search(lines[i])), None)
    end = len(lines) if footer is None else footer
    items, cursor, numbered = [], -1, None
    start = end
    for i, line in enumerate(lines[:end]):
        match = ROW.match(line)
        if not match:
            continue
        arrow, number, mark, label = match.groups()
        n = int(number) if number else None
        if n == 1 or numbered != bool(number):
            start, items, cursor, numbered = i, [], -1, bool(number)
        if n is not None and n != len(items)+1:
            items, cursor, numbered = [], -1, None
            continue
        if arrow:
            cursor = len(items) if cursor == -1 else -2
        items.append((i, ((mark or '')+' '+label).strip()))
    valid = (1 < len(items) <= 16 and cursor >= 0 and end - items[-1][0] <= 5)
    if footer is not None:
        plain = plain_choices(raw, rows, end)
        if plain:
            start, items, cursor = plain
            valid = True
    if not blocked and not (valid and footer is not None):
        return None
    if not valid:
        # Preserve the actual current display for unnumbered, custom and
        # partially drawn prompts. Never guess a choice index.
        start, items, cursor = end, [], -1
    options = []
    for j, (i, label) in enumerate(items):
        stop = items[j+1][0] if j+1 < len(items) else end
        options.append('\n'.join([label] + lines[i+1:stop]))
    title = '\n'.join(raw[:rows[start][0]]).strip('\n') if valid else ""
    hint = '\n'.join(raw[rows[footer][0]:]) if footer is not None else ""
    return dict(title=title, options=options, selected=cursor, hint=hint, screen=text)


def panel_guard(req):
    """An unresolved history may still have one verifiable foreground Agent."""
    pane = req["pane"]
    p = call("pane.get", pane_id=pane)["pane"]
    kind = p.get("agent")
    if (p["pane_id"] != pane or not req["terminal"] or p.get("terminal_id") != req["terminal"]
            or kind not in identity["AGENTS"] or kind != req["agent"]):
        refuse()
    info = call("pane.process_info", pane_id=pane)["process_info"]
    if info["pane_id"] != pane:
        refuse()
    matches = identity["processes"](info["foreground_processes"], kind)
    if len(matches) != 1:
        refuse()
    proc = matches[0]
    pid = proc["pid"]
    ticks = identity["start"](pid)
    if req.get("binding"):
        match = identity["resolve"](p, info)
        if not match or match["binding"] != req["binding"] or match["pid"] != pid:
            refuse()
    process = identity["digest"](pane, p["terminal_id"], kind, info["shell_pid"], pid, ticks,
                                 proc.get("cwd"), req.get("binding"))
    # Herdr may fill in the initial "idle" status late even as an Agent
    # repaints a menu. Both values require a complete, explicit selector.
    status = p.get("agent_status")
    if status == "unknown":
        status = "idle"
    return process, status, p.get("state_change_seq")


def live_question(req):
    # Only check a full conversation binding if the current screen has a
    # question. Idle polling must not scan the provider's session database.
    quick = dict(req, binding=None)
    process, state, seq = panel_guard(quick)
    text = visible_question(req)
    card = parse_question(text, state == "blocked")
    if not card:
        return None
    if req.get("binding"):
        panel_guard(req)
    # A provider lookup may span many repaints. Re-read on every write,
    # including process-only targets, without trusting a repaint counter.
    if req.get("action") == "answer" and visible_question(req) != text:
        fail("question_changed", "终端画面已变化，请核对后再次选择")
    if panel_guard(quick) != (process, state, seq):
        refuse()
    card["token"] = identity["digest"](process, req.get("binding"), state, seq, text)
    return card


def answer_question(req):
    card = live_question(req)
    if not card or card["token"] != req.get("token"):
        fail("question_changed", "提问或当前选项已经变化，请重新选择")
    key = req["value"]
    literal = ""
    if type(key) is int:
        if not 0 <= key < len(card["options"]) or card["selected"] < 0:
            refuse()
        distance = key - card["selected"]
        if not distance:
            return
        # Navigation must never submit. Repaint and let the user confirm
        # the actual cursor, even if the TUI wraps or skips a disabled row.
        keys = ["down" if distance > 0 else "up"] * abs(distance)
    elif key in ("y", "n") and card.get("yesNo"):
        keys, literal = [], key
    elif key in ("up", "down", "left", "right", "tab", "esc", "enter", "space"):
        keys = [] if key == "space" else [key]
    else:
        refuse()
    result = call("pane.send_input", pane_id=req["pane"], text=" " if key == "space" else literal, keys=keys)
    if result.get("type") != "ok":
        fail("key_unconfirmed", "按键结果未确认，请先核对选项")
