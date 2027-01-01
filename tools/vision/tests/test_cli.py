from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
MAIN_PATH = WORKER_DIR / "main.py"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from cli import serve_requests
from contracts import WorkerError


class FakeEngine:
    def infer(self, body: dict) -> dict:
        if body.get("fail"):
            raise WorkerError("测试失败")
        if body.get("explode"):
            raise RuntimeError("内部异常")
        if body.get("oserror"):
            raise OSError("磁盘读取失败")
        return {
            "detections": [],
            "texts": [],
            "latencyMs": 1,
            "blocked": False,
        }


def _run_main(
    args: list[str],
    *,
    stdin: str = "",
    cwd: str | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            "-I",
            "-u",
            "-X",
            "utf8",
            str(MAIN_PATH),
            *args,
        ],
        input=stdin,
        text=True,
        encoding="utf-8",
        capture_output=True,
        cwd=cwd,
        timeout=20,
    )


class ServeProtocolTests(unittest.TestCase):
    def test_serve_continues_after_errors(self) -> None:
        lines = [
            "\n",
            "{bad json\n",
            "[]\n",
            '{"ok":1}\n',
            '{"fail":1}\n',
            '{"explode":1}\n',
            '{"oserror":1}\n',
            '{"ok":2}\n',
        ]
        emitted: list[dict] = []
        code = serve_requests(
            io.StringIO("".join(lines)),
            emitted.append,
            FakeEngine(),
        )
        self.assertEqual(code, 0)
        self.assertEqual(len(emitted), 7)
        self.assertEqual(emitted[0]["error"], "请求 JSON 无效")
        self.assertEqual(emitted[1]["error"], "推理请求必须是 JSON 对象")
        self.assertFalse(emitted[2]["blocked"])
        self.assertEqual(emitted[3]["error"], "测试失败")
        self.assertIn("RuntimeError", emitted[4]["error"])
        self.assertIn("OSError", emitted[5]["error"])
        self.assertFalse(emitted[6]["blocked"])


class ProcessProtocolTests(unittest.TestCase):
    def test_unknown_mode_emits_single_json_error(self) -> None:
        completed = _run_main(["unknown"])
        lines = completed.stdout.splitlines()
        self.assertEqual(completed.returncode, 2)
        self.assertEqual(len(lines), 1)
        self.assertIn("error", json.loads(lines[0]))

    def test_serve_invalid_request_keeps_stdout_clean(self) -> None:
        completed = _run_main(["serve"], stdin="{}\n")
        lines = completed.stdout.splitlines()
        self.assertEqual(completed.returncode, 0)
        self.assertEqual(len(lines), 1)
        self.assertEqual(
            json.loads(lines[0])["error"],
            "classes 缺失",
        )

    def test_train_missing_input_emits_json_and_nonzero_exit(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            completed = _run_main(["train"], cwd=temp_dir)
        lines = completed.stdout.splitlines()
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(len(lines), 1)
        self.assertIn("input.json", json.loads(lines[0])["error"])


if __name__ == "__main__":
    unittest.main()
