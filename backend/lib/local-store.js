// LOCAL_DEV mode only: in-memory stand-ins for DynamoDB / S3 / SNS / CloudWatch so the
// app can be tried on a laptop (npm run dev) without an AWS account. Never used on EC2.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function createLocalStore(log) {
  const projects = new Map(); // key ownerId|projectId
  const files = new Map(); // key -> {body, contentType, lastModified}
  const k = (o, p) => `${o}|${p}`;

  return {
    async listProjects(ownerId) {
      return [...projects.values()].filter((p) => p.ownerId === ownerId);
    },
    async getProject(ownerId, projectId) {
      return projects.get(k(ownerId, projectId)) || null;
    },
    async createProject(item) {
      projects.set(k(item.ownerId, item.projectId), item);
      return item;
    },
    async updateProject(ownerId, projectId, fields) {
      const cur = projects.get(k(ownerId, projectId));
      if (!cur) return null;
      Object.assign(cur, fields);
      return cur;
    },
    async deleteProject(ownerId, projectId) {
      const cur = projects.get(k(ownerId, projectId));
      projects.delete(k(ownerId, projectId));
      return cur || null;
    },
    async listFiles(prefix) {
      return [...files.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, f]) => ({ name: key.slice(prefix.length), size: f.body.length, lastModified: f.lastModified }));
    },
    async getFile(key) {
      return files.get(key) || null;
    },
    async putFile(key, body, contentType) {
      files.set(key, { body, contentType, lastModified: new Date() });
      return { versionId: "local" };
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async deletePrefix(prefix) {
      let n = 0;
      for (const key of [...files.keys()]) if (key.startsWith(prefix)) { files.delete(key); n++; }
      return n;
    },
    async notify(subject) {
      log("INFO", "local_notify", { subject });
    },
    async putMetrics() {},
    // Local replacement for the Lambda runners.
    run(language, code, stdin) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-"));
      const file = path.join(dir, language === "python" ? "main.py" : "main.js");
      fs.writeFileSync(file, code);
      const started = Date.now();
      const cmd = language === "python" ? "python3" : process.execPath;
      const r = spawnSync(cmd, [file], { input: stdin, timeout: 5000, cwd: dir, encoding: "utf8" });
      fs.rmSync(dir, { recursive: true, force: true });
      const timedOut = r.error?.code === "ETIMEDOUT";
      return {
        stdout: r.stdout || "",
        stderr: (r.stderr || "") + (timedOut ? "\nTime limit exceeded (5s)" : ""),
        exitCode: timedOut ? -1 : r.status,
        timedOut,
        durationMs: Date.now() - started,
        language,
        runtime: `${language} (LOCAL_DEV - on AWS this runs in Lambda)`,
      };
    },
  };
}

module.exports = { createLocalStore };
