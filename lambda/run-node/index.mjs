// CloudIDE - JavaScript code runner (AWS Lambda, HTTP trigger through API Gateway).
// Request  (POST /run/javascript, JSON): {"code": "...", "stdin": "...", "projectId": "..."}
// Response (JSON): {stdout, stderr, exitCode, timedOut, durationMs, language, runtime}
//
// Security: role can only write its own logs; user code runs in a child process with an
// empty environment (no AWS credentials), a time limit and an output cap.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_RUN_SECONDS = Number(process.env.MAX_RUN_SECONDS || 5);
const MAX_OUTPUT_BYTES = Number(process.env.MAX_OUTPUT_BYTES || 65536);
const MAX_CODE_BYTES = 100_000;

const resp = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const trim = (buf) => {
  let text = buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
  if (buf.length > MAX_OUTPUT_BYTES) text += `\n... output truncated at ${MAX_OUTPUT_BYTES} bytes`;
  return text;
};

export function runJavaScript(code, stdin = "") {
  const dir = mkdtempSync(join(tmpdir(), "run-"));
  const file = join(dir, "main.js");
  writeFileSync(file, code, "utf8");
  const started = Date.now();

  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--max-old-space-size=128", file], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8", LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || "" },
    });
    const out = [];
    const err = [];
    let size = 0;
    let timedOut = false;
    const collect = (arr) => (chunk) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES * 2) arr.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, MAX_RUN_SECONDS * 1000);

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      let stderr = trim(Buffer.concat(err));
      if (timedOut) stderr += `\nTime limit exceeded (${MAX_RUN_SECONDS}s)`;
      resolve({
        stdout: trim(Buffer.concat(out)),
        stderr,
        exitCode: timedOut ? -1 : exitCode,
        timedOut,
        durationMs: Date.now() - started,
        language: "javascript",
        runtime: `Node.js ${process.version} on AWS Lambda`,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

export const handler = async (event, context) => {
  let raw = event?.body || "{}";
  if (event?.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return resp(400, { error: "Body must be JSON" });
  }
  const { code, stdin = "", projectId } = body;
  if (typeof code !== "string" || !code.trim()) return resp(400, { error: "'code' is required" });
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) return resp(413, { error: "Code is larger than 100 KB" });

  const result = await runJavaScript(code, String(stdin));
  const claims = event?.requestContext?.authorizer?.jwt?.claims || {};
  console.log(JSON.stringify({
    event: "code_run",
    language: "javascript",
    user: claims.email || claims.sub,
    projectId,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    requestId: context?.awsRequestId,
  }));
  return resp(200, result);
};
