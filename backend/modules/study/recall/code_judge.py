"""Local stdin/stdout judging in disposable Docker containers."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import threading
from typing import List, Literal, Optional
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .auto_imports import clean_stderr, prepare_source
from .settings_store import default_store

IMAGE = "review-oj:local"
RESPONSE_LIMIT = 512 * 1024
router = APIRouter(prefix="/api/judge")
slots = threading.Semaphore(1)


class TestCase(BaseModel):
    input: str = Field(default="", max_length=32768)
    expected: Optional[str] = Field(default=None, max_length=32768)
    public: bool = True


class CodeRun(BaseModel):
    language: Literal["python", "cpp"]
    source: str = Field(min_length=1, max_length=65536)
    cases: List[TestCase] = Field(min_length=1, max_length=8)


def auto_imports_enabled():
    return bool(default_store().get().get("autoImports", True))


def execute_case(docker, language, source, stdin, auto_imports=None):
    name = f"review-oj-{uuid4().hex}"
    enabled = auto_imports_enabled() if auto_imports is None else auto_imports
    source, added = prepare_source(language, source, enabled)
    command = [
        docker, "run", "--rm", "--pull=never", "-i", "--name", name,
        "--network=none", "--ipc=none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--read-only", "--pids-limit=48", "--memory=512m", "--memory-swap=512m", "--cpus=1",
        "--ulimit", "nofile=128:128", "--ulimit", "core=0:0", "--log-driver=none",
        "--tmpfs", "/work:rw,exec,nosuid,nodev,size=32m,mode=1777",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777",
        IMAGE,
    ]
    try:
        payload = json.dumps({"language": language, "source": source, "input": stdin}).encode()
        status, output = run_container(command, payload)
    except subprocess.TimeoutExpired as error:
        clean_container(docker, name)
        raise HTTPException(503, "判题容器启动或退出超时，请重试") from error
    except OSError as error:
        raise HTTPException(503, "无法启动 Docker，请检查本地运行环境") from error

    if output is None:
        clean_container(docker, name)
        return {"verdict": "output_limit", "output": "", "stderr": "判题输出超限", "durationMs": 0}
    if status != 0:
        if status == 137:
            return {"verdict": "runtime_error", "output": "", "stderr": "容器提前退出，可能达到内存限制", "durationMs": 0}
        raise HTTPException(503, "判题环境未就绪，请启动 Docker 并构建 review-oj:local")
    try:
        result = json.loads(output)
        if (result["verdict"] not in {"executed", "compile_error", "runtime_error", "time_limit", "output_limit"}
                or not isinstance(result["durationMs"], int)
                or not all(isinstance(result[key], str) for key in ("output", "stderr"))):
            raise ValueError("invalid runner result")
        result["stderr"] = clean_stderr(result["stderr"])
        result["autoImports"] = added
        return result
    except (ValueError, TypeError, KeyError) as error:
        raise HTTPException(503, "无法读取判题结果，请重试") from error


def clean_container(docker, name):
    from modules.runtime.subproc import no_window_kwargs

    try:
        subprocess.run(
            [docker, "rm", "-f", name],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.TimeoutExpired):
        pass


def run_container(command, payload):
    from modules.runtime.subproc import no_window_kwargs

    with tempfile.TemporaryFile() as source_file:
        source_file.write(payload)
        source_file.seek(0)
        with subprocess.Popen(
            command, stdin=source_file, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            **no_window_kwargs(),
        ) as process:
            output = []

            def read_output():
                data = process.stdout.read(RESPONSE_LIMIT + 1)
                if len(data) <= RESPONSE_LIMIT:
                    output.append(data)
                else:
                    process.kill()

            reader = threading.Thread(target=read_output)
            reader.start()
            try:
                process.wait(timeout=18)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
                reader.join()
            return process.returncode, output[0] if output else None


def normalized_output(value):
    return "\n".join(line.rstrip() for line in value.replace("\r\n", "\n").split("\n")).rstrip("\n")


@router.post("/runs")
def run_code(payload: CodeRun):
    if not payload.source.strip():
        raise HTTPException(422, "请先输入代码")
    docker = shutil.which("docker")
    if not docker:
        raise HTTPException(503, "需要 Docker 才能运行代码")
    if not slots.acquire(blocking=False):
        raise HTTPException(429, "有代码正在运行，请稍后重试")

    cases = []
    added_imports = []
    passed = 0
    total = sum(case.expected is not None for case in payload.cases)
    verdict = "accepted" if total else "executed"
    try:
        for index, case in enumerate(payload.cases, 1):
            result = execute_case(docker, payload.language, payload.source, case.input)
            added_imports = result.get("autoImports") or added_imports
            status = result["verdict"]
            if status == "executed" and case.expected is not None:
                status = "accepted" if normalized_output(result["output"]) == normalized_output(case.expected) else "wrong_answer"
            if status == "accepted":
                passed += 1
            elif status != "executed" and (verdict in {"accepted", "executed"} or status == "compile_error"):
                verdict = status
            cases.append({
                "index": index, "verdict": status, "durationMs": result["durationMs"],
                **({"input": case.input, "expected": case.expected, "output": result["output"], "stderr": result["stderr"]}
                   if case.public else {"stderr": result["stderr"]} if status == "compile_error" else {}),
            })
            if status == "compile_error":
                break
    finally:
        slots.release()
    return {"verdict": verdict, "passed": passed, "total": total, "autoImports": added_imports,
            "durationMs": sum(case["durationMs"] for case in cases), "cases": cases}
