"""CloudIDE - Python code runner (AWS Lambda, HTTP trigger through API Gateway).

Request  (POST /run/python, JSON):  {"code": "...", "stdin": "...", "projectId": "..."}
Response (JSON): {"stdout", "stderr", "exitCode", "timedOut", "durationMs", "language", "runtime"}

Security notes (viva):
* The function's IAM role can only write its own CloudWatch logs.
* User code runs in a child process with an EMPTY environment, so it cannot even
  read the Lambda's temporary AWS credentials.
* Hard time limit (MAX_RUN_SECONDS) and output cap (MAX_OUTPUT_BYTES).
"""
import base64
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time

MAX_RUN_SECONDS = float(os.environ.get("MAX_RUN_SECONDS", "5"))
MAX_OUTPUT_BYTES = int(os.environ.get("MAX_OUTPUT_BYTES", "65536"))
MAX_CODE_BYTES = 100_000


def _resp(status, body):
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body),
    }


def _trim(data: bytes) -> str:
    text = data[:MAX_OUTPUT_BYTES].decode("utf-8", errors="replace")
    if len(data) > MAX_OUTPUT_BYTES:
        text += f"\n... output truncated at {MAX_OUTPUT_BYTES} bytes"
    return text


def _claims(event):
    try:
        return event["requestContext"]["authorizer"]["jwt"]["claims"]
    except (KeyError, TypeError):
        return {}


def run_python(code: str, stdin: str = ""):
    workdir = tempfile.mkdtemp(prefix="run-")
    path = os.path.join(workdir, "main.py")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(code)
    started = time.time()
    timed_out = False
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-B", path],
            input=stdin.encode("utf-8"),
            capture_output=True,
            timeout=MAX_RUN_SECONDS,
            cwd=workdir,
            env={"PATH": "/usr/bin:/bin", "HOME": workdir, "PYTHONIOENCODING": "utf-8", "LANG": "C.UTF-8",
                 "LD_LIBRARY_PATH": os.environ.get("LD_LIBRARY_PATH", "")},
        )
        stdout, stderr, exit_code = proc.stdout, proc.stderr, proc.returncode
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        stdout, stderr, exit_code = exc.stdout or b"", (exc.stderr or b"") + (
            f"\nTime limit exceeded ({MAX_RUN_SECONDS:g}s)".encode()
        ), -1
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
    return {
        "stdout": _trim(stdout),
        "stderr": _trim(stderr),
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": int((time.time() - started) * 1000),
        "language": "python",
        "runtime": f"Python {platform.python_version()} on AWS Lambda",
    }


def handler(event, context):
    raw = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    try:
        body = json.loads(raw)
    except json.JSONDecodeError:
        return _resp(400, {"error": "Body must be JSON"})

    code = body.get("code")
    if not isinstance(code, str) or not code.strip():
        return _resp(400, {"error": "'code' is required"})
    if len(code.encode("utf-8")) > MAX_CODE_BYTES:
        return _resp(413, {"error": "Code is larger than 100 KB"})

    result = run_python(code, str(body.get("stdin") or ""))
    claims = _claims(event)
    # One structured log line per run -> CloudWatch Logs (no user code is logged).
    print(json.dumps({
        "event": "code_run",
        "language": "python",
        "user": claims.get("email") or claims.get("sub"),
        "projectId": body.get("projectId"),
        "exitCode": result["exitCode"],
        "timedOut": result["timedOut"],
        "durationMs": result["durationMs"],
        "requestId": getattr(context, "aws_request_id", None),
    }))
    return _resp(200, result)
