"""One SSH login, one read-only dispatcher. EOF ends the interpreter.

Only the initial client bundle is compiled. Every subsequent line is data.
Never share a resolved identity, open file, socket or process snapshot between
two reads, even if they name the same pane.
"""
import json
import re
import sys


def dispatch(programs, request):
    operation = request["op"]
    args = request["args"]
    if operation not in ("panes", "history", "read") or not isinstance(args, list):
        raise ValueError()
    library = {"__name__": "herdr_identity"}
    exec(programs["identity"], library)
    scope = {"__name__": "herdr_" + operation, "identity": library}
    exec(programs[operation], scope)
    if operation == "panes":
        if len(args) != 1 or not re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", args[0]):
            raise ValueError()
        if "workDirs" in request:
            library["set_work_dirs"](request["workDirs"])
        return scope["panes"](args[0])
    if operation == "read":
        pane, terminal, binding, lines = args
        if not (1 <= int(lines) <= 10000):
            raise ValueError()
        # Never pass a caller-selected action into perform() on this channel.
        return scope["read_text"]({"action": "read", "pane": pane, "terminal": terminal,
                                   "binding": binding or None, "lines": int(lines)})
    return scope["query"](args)


def serve(sources, stream, out):
    programs = {key: compile(source, key + ".py", "exec") for key, source in sources.items()}
    for line in iter(lambda: stream.readline(4097), b""):
        if len(line) > 4096 or not line.endswith(b"\n"):
            return
        request = json.loads(line)
        number = request["id"]
        if type(number) is not int or number < 1:
            return
        try:
            result = dispatch(programs, request)
            reply = "+" + json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except SystemExit as exc:
            if request["op"] == "read":
                reply = "-" + str(exc)
            else:
                reply = "-" + json.dumps({"code": "history_changed", "message": str(exc)}, ensure_ascii=False)
        except OSError:
            reply = '-{"code":"reader_io","message":"无法访问 Herdr，请检查服务和权限"}'
        except Exception:
            reply = '-{"code":"reader_schema","message":"无法解析会话，请运行服务器自检"}'
        out.write((reply[0] + str(number) + " " + reply[1:] + "\n").encode("utf-8", "replace"))
        out.flush()


if __name__ == "__main__":
    serve(sources, sys.stdin.buffer, sys.stdout.buffer)
