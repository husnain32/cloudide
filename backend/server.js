// CloudIDE backend - Node.js / Express, hosted on Amazon EC2 behind Amazon CloudFront.
//
//   Browser --HTTPS--> CloudFront --HTTP:80--> EC2 (this server) --> DynamoDB / S3 / SNS / CloudWatch
//   Browser --HTTPS--> API Gateway (Cognito JWT) --> Lambda runners
//   Browser --HTTPS--> Cognito (sign-up / sign-in)  [Pre sign-up Lambda trigger]
//
// Configuration comes from environment variables written by CloudFormation into
// /etc/cloudide/app.env. Set LOCAL_DEV=1 to run on a laptop with in-memory stores.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { version } = require("./package.json");

const LOCAL_DEV = process.env.LOCAL_DEV === "1";
const cfg = {
  port: Number(process.env.PORT || 80),
  region: process.env.AWS_REGION || "us-east-1",
  tableName: process.env.TABLE_NAME,
  bucketName: process.env.BUCKET_NAME,
  topicArn: process.env.TOPIC_ARN,
  userPoolId: process.env.USER_POOL_ID,
  clientId: process.env.USER_POOL_CLIENT_ID,
  runApiUrl: process.env.RUN_API_URL,
  groupName: process.env.GROUP_NAME || "CloudIDE-Group",
  metricsNamespace: process.env.METRICS_NAMESPACE || "CloudIDE",
};

// ---------- structured JSON logging -> stdout -> file -> CloudWatch agent -> CloudWatch Logs ----------
function log(level, msg, extra = {}) {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...extra }) + "\n");
}

const { createAwsStore } = require("./lib/aws-store");
const { createLocalStore } = require("./lib/local-store");
const store = LOCAL_DEV ? createLocalStore(log) : createAwsStore(cfg, log);

if (!LOCAL_DEV) {
  for (const key of ["tableName", "bucketName", "userPoolId", "clientId", "runApiUrl"]) {
    if (!cfg[key]) {
      log("ERROR", "missing_config", { key });
      process.exit(1);
    }
  }
}

// ---------- Cognito ID-token verification (signature, issuer, audience, expiry) ----------
let verifier = null;
if (!LOCAL_DEV) {
  const { CognitoJwtVerifier } = require("aws-jwt-verify");
  verifier = CognitoJwtVerifier.create({ userPoolId: cfg.userPoolId, tokenUse: "id", clientId: cfg.clientId });
  verifier.hydrate().catch((e) => log("WARN", "jwks_prefetch_failed", { error: e.message }));
}

// ---------- custom CloudWatch metrics (batched every 60 s) ----------
const counters = { ApiRequests: 0, ProjectsCreated: 0, ProjectsDeleted: 0, FilesSaved: 0 };
const bump = (name, n = 1) => { counters[name] = (counters[name] || 0) + n; };
setInterval(async () => {
  const snapshot = { ...counters };
  Object.keys(counters).forEach((k) => (counters[k] = 0));
  try {
    await store.putMetrics(snapshot);
  } catch (e) {
    log("WARN", "put_metrics_failed", { error: e.message });
  }
}, 60_000).unref();

// ---------- EC2 instance identity via IMDSv2 (shown in the UI footer for the demo) ----------
const instance = { id: LOCAL_DEV ? "local-dev" : "unknown", az: LOCAL_DEV ? "localhost" : "unknown" };
async function loadInstanceIdentity() {
  if (LOCAL_DEV) return;
  try {
    const base = "http://169.254.169.254/latest";
    const ok = async (r) => { if (!r.ok) throw new Error(`IMDS HTTP ${r.status}`); return (await r.text()).trim(); };
    const token = await ok(await fetch(`${base}/api/token`, {
      method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" }, signal: AbortSignal.timeout(1000),
    }));
    const get = async (p) => ok(await fetch(`${base}/meta-data/${p}`, {
      headers: { "X-aws-ec2-metadata-token": token }, signal: AbortSignal.timeout(1000),
    }));
    const [id, az] = [await get("instance-id"), await get("placement/availability-zone")];
    if (!/^i-[0-9a-f]+$/.test(id)) throw new Error("Unexpected IMDS response");
    instance.id = id;
    instance.az = az;
  } catch (e) {
    log("WARN", "imds_unavailable", { error: e.message });
  }
}

// ---------- helpers ----------
const LANGS = { python: { ext: "py" }, javascript: { ext: "js" } };
// New projects start from scratch: one file holding only a comment. "hello" is an optional
// example the user can pick in the New project dialog. Neither reads input.
const STARTER = {
  blank: {
    python: "# main.py - write your Python code here, then press Run (Ctrl+Enter).\n\n",
    javascript: "// main.js - write your JavaScript code here, then press Run (Ctrl+Enter).\n\n",
  },
  hello: {
    python: '# main.py\nname = "World"\nprint(f"Hello, {name}!")\nprint("2 + 2 =", 2 + 2)\n',
    javascript: '// main.js\nconst name = "World";\nconsole.log(`Hello, ${name}!`);\nconsole.log("2 + 2 =", 2 + 2);\n',
  },
};
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MIME = {
  py: "text/x-python", js: "text/javascript", json: "application/json", md: "text/markdown", txt: "text/plain",
  html: "text/html", css: "text/css", csv: "text/csv", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", svg: "image/svg+xml", pdf: "application/pdf",
};
const fileKey = (ownerId, projectId, name) => `projects/${ownerId}/${projectId}/${name}`;
const filePrefix = (ownerId, projectId) => `projects/${ownerId}/${projectId}/`;
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- app ----------
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

app.use((req, res, next) => {
  const started = Date.now();
  req.id = crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);
  res.setHeader("X-Served-By", `EC2 ${instance.id} (${instance.az})`);
  res.on("finish", () => {
    if (!req.path.startsWith("/api/")) return;
    bump("ApiRequests");
    log(res.statusCode >= 500 ? "ERROR" : "INFO", "http_request", {
      requestId: req.id, method: req.method, path: req.path, status: res.statusCode,
      ms: Date.now() - started, user: req.user?.email,
      viewerCountry: req.get("cloudfront-viewer-country"),
    });
  });
  next();
});

// Static front-end (cached by CloudFront under /static/*)
const PUBLIC = path.join(__dirname, "public");
const BUILD = `${version}-${Date.now().toString(36)}`;
const indexHtml = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8").replaceAll("__BUILD__", BUILD);
// app.js / styles.css are requested as /static/v/<BUILD>/..., so every deploy gets a new URL and
// CloudFront (whose cache key ignores query strings) can never serve an old version.
app.use("/static/v/:build", express.static(path.join(PUBLIC, "static"), { maxAge: "365d", immutable: true, index: false }));
app.use("/static", express.static(path.join(PUBLIC, "static"), { maxAge: "1d", index: false }));
app.get("/", (req, res) => res.type("html").set("Cache-Control", "no-store").send(indexHtml));

// ---- public endpoints ----
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", version, build: BUILD, instanceId: instance.id, availabilityZone: instance.az,
    uptimeSeconds: Math.round(process.uptime()), localDev: LOCAL_DEV });
});

app.get("/api/config", (req, res) => {
  res.set("Cache-Control", "no-store").json({
    groupName: cfg.groupName, region: cfg.region, userPoolId: cfg.userPoolId, clientId: cfg.clientId,
    runApiUrl: cfg.runApiUrl, localDev: LOCAL_DEV, instanceId: instance.id, availabilityZone: instance.az,
    tableName: cfg.tableName, bucketName: cfg.bucketName,
  });
});

// ---- authentication: Cognito ID token in X-Id-Token (CloudFront forwards custom headers) ----
app.use("/api", ah(async (req, res, next) => {
  if (LOCAL_DEV) {
    req.user = { sub: "local-dev-user", email: "dev@localhost", name: "Local Dev" };
    return next();
  }
  const raw = req.get("x-id-token") || (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!raw) throw new HttpError(401, "Sign in required");
  try {
    const claims = await verifier.verify(raw);
    req.user = { sub: claims.sub, email: claims.email, name: claims.name };
  } catch (e) {
    throw new HttpError(401, "Invalid or expired session - please sign in again");
  }
  next();
}));

app.get("/api/me", (req, res) => res.json(req.user));

// ---- Projects: application CRUD on DynamoDB ----
async function loadProject(req) {
  const p = await store.getProject(req.user.sub, req.params.id);
  if (!p) throw new HttpError(404, "Project not found");
  return p;
}

// CREATE
app.post("/api/projects", express.json({ limit: "64kb" }), ah(async (req, res) => {
  const name = clean(req.body?.name, 60);
  const language = req.body?.language in LANGS ? req.body.language : "python";
  if (!name) throw new HttpError(400, "Project name is required");
  const now = new Date().toISOString();
  const item = {
    ownerId: req.user.sub, projectId: crypto.randomUUID(), name, language,
    description: clean(req.body?.description, 300) || "", ownerEmail: req.user.email,
    createdAt: now, updatedAt: now, status: "active",
  };
  await store.createProject(item);
  const starter = `main.${LANGS[language].ext}`;
  const template = req.body?.starter === "hello" ? "hello" : "blank";
  await store.putFile(fileKey(item.ownerId, item.projectId, starter), Buffer.from(STARTER[template][language]), MIME[LANGS[language].ext]);
  bump("ProjectsCreated");
  log("INFO", "project_created", { projectId: item.projectId, user: req.user.email });
  store.notify(`CloudIDE: project created - ${name}`,
    `User ${req.user.email} created project "${name}" (${language}) at ${now}.\nProject ID: ${item.projectId}`);
  res.status(201).json(item);
}));

// READ (list + single)
app.get("/api/projects", ah(async (req, res) => {
  const items = await store.listProjects(req.user.sub);
  items.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  res.json(items);
}));
app.get("/api/projects/:id", ah(async (req, res) => res.json(await loadProject(req))));

// UPDATE
app.put("/api/projects/:id", express.json({ limit: "64kb" }), ah(async (req, res) => {
  const fields = {};
  const name = clean(req.body?.name, 60);
  if (name) fields.name = name;
  if (typeof req.body?.description === "string") fields.description = clean(req.body.description, 300);
  if (req.body?.language in LANGS) fields.language = req.body.language;
  if (["active", "archived"].includes(req.body?.status)) fields.status = req.body.status;
  if (!Object.keys(fields).length) throw new HttpError(400, "Nothing to update");
  fields.updatedAt = new Date().toISOString();
  const updated = await store.updateProject(req.user.sub, req.params.id, fields);
  if (!updated) throw new HttpError(404, "Project not found");
  log("INFO", "project_updated", { projectId: req.params.id, fields: Object.keys(fields) });
  res.json(updated);
}));

// DELETE (record in DynamoDB + its files in S3)
app.delete("/api/projects/:id", ah(async (req, res) => {
  const p = await loadProject(req);
  const removedFiles = await store.deletePrefix(filePrefix(p.ownerId, p.projectId));
  await store.deleteProject(p.ownerId, p.projectId);
  bump("ProjectsDeleted");
  log("INFO", "project_deleted", { projectId: p.projectId, removedFiles });
  store.notify(`CloudIDE: project deleted - ${p.name}`,
    `User ${req.user.email} deleted project "${p.name}" and ${removedFiles} file(s) at ${new Date().toISOString()}.`);
  res.json({ deleted: true, projectId: p.projectId, removedFiles });
}));

// ---- Files: upload / download / delete on S3 ----
function checkName(name) {
  if (!FILE_RE.test(name || "")) throw new HttpError(400, "File name may contain letters, digits, . _ - (max 100)");
  return name;
}

app.get("/api/projects/:id/files", ah(async (req, res) => {
  const p = await loadProject(req);
  res.json(await store.listFiles(filePrefix(p.ownerId, p.projectId)));
}));

app.get("/api/projects/:id/files/:name", ah(async (req, res) => {
  const p = await loadProject(req);
  const name = checkName(req.params.name);
  const f = await store.getFile(fileKey(p.ownerId, p.projectId, name));
  if (!f) throw new HttpError(404, "File not found");
  const ext = name.split(".").pop().toLowerCase();
  res.set("Content-Type", f.contentType || MIME[ext] || "application/octet-stream");
  res.set("Cache-Control", "no-store");
  if (req.query.download) res.set("Content-Disposition", `attachment; filename="${name}"`);
  res.send(f.body);
}));

app.put("/api/projects/:id/files/:name", express.raw({ type: () => true, limit: "5mb" }), ah(async (req, res) => {
  const p = await loadProject(req);
  const name = checkName(req.params.name);
  const ext = name.split(".").pop().toLowerCase();
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const type = MIME[ext] || req.get("content-type") || "application/octet-stream";
  const { versionId } = await store.putFile(fileKey(p.ownerId, p.projectId, name), body, type);
  await store.updateProject(p.ownerId, p.projectId, { updatedAt: new Date().toISOString(), lastFile: name });
  bump("FilesSaved");
  log("INFO", "file_saved", { projectId: p.projectId, file: name, bytes: body.length, versionId });
  res.json({ saved: true, name, bytes: body.length, versionId });
}));

app.delete("/api/projects/:id/files/:name", ah(async (req, res) => {
  const p = await loadProject(req);
  const name = checkName(req.params.name);
  await store.deleteFile(fileKey(p.ownerId, p.projectId, name));
  log("INFO", "file_deleted", { projectId: p.projectId, file: name });
  res.json({ deleted: true, name });
}));

// ---- LOCAL_DEV only: stand-in for the Lambda runners ----
if (LOCAL_DEV) {
  app.post("/api/local-run/:lang", express.json({ limit: "200kb" }), (req, res) => {
    if (!(req.params.lang in LANGS)) return res.status(404).json({ error: "Unknown language" });
    res.json(store.run(req.params.lang, req.body?.code || "", req.body?.stdin || ""));
  });
}

// ---- errors ----
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, _next) => {
  const status = err.status || (err.type === "entity.too.large" ? 413 : 500);
  if (status >= 500) log("ERROR", "unhandled_error", { requestId: req.id, error: err.message, name: err.name });
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message, requestId: req.id });
});

loadInstanceIdentity().finally(() => {
  app.listen(cfg.port, () => log("INFO", "server_started", {
    port: cfg.port, version, localDev: LOCAL_DEV, region: cfg.region, instanceId: instance.id,
  }));
});
