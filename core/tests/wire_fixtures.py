"""Emit current adapter replies for contract.rs using only offline test harnesses."""
from contextlib import contextmanager
import json
from pathlib import Path
from runpy import run_path


@contextmanager
def harness(name, case):
    env = run_path(str(Path(__file__).with_name(f"test_herdr_{name}.py")))
    test = env[case]()
    try:
        test.setUp()
        yield test, env
    finally:
        test.doCleanups()


def replies():
    with harness("management", "ManagementTests") as (manage, env):
        manage.m.identity["shell_status"] = lambda *_: {"shell_ready": False}
        yield "launch", manage.launch("cx", env["IDS"]["cx"])
        yield "rename", manage.m.rename(dict(
            pane="w2:pB", terminal="term_new", binding="a"*64, kind="cx",
            session=env["IDS"]["cx"], name="示例", revision=0,
        ))
        yield "panes", manage.m.panes(env["OWNER"])
        yield "models", {"models": manage.models.models("cx")}
        yield "finish", manage.m.finish(env["OWNER"], "w2:pB", "term_new", "a" * 64)
    with harness("identity", "IdentityTests") as (identity, _):
        identity.make_codex()
        yield "catalog", {"sessions": identity.c.catalog("cx")}
    with harness("history", "HistoryTests") as (history, _):
        history.h.MAX_TEXT = 8
        history.append(True, "测试")
        history.append(False, "one two three\nfour")
        yield "history", history.request()
        yield "outline", history.request("outline")


if __name__ == "__main__":
    for operation, response in replies():
        print(operation, json.dumps(response, separators=(",", ":"), ensure_ascii=False))
