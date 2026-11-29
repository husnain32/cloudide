/* CloudIDE front-end (vanilla JS, no build step).
 *  - Sign-up / sign-in:   browser -> Amazon Cognito (USER_PASSWORD_AUTH)
 *  - Projects & files:    browser -> CloudFront -> EC2 (Express) -> DynamoDB / S3 / SNS
 *  - Run code:            browser -> API Gateway (Cognito JWT authorizer) -> Lambda
 * The "Cloud activity" tab shows which AWS services handled every request (for the demo).
 */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null) n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };

  const state = {
    cfg: null, session: null, projects: [], project: null, files: [], file: null,
    editor: null, dirty: false, activity: 0,
  };
  const TOKEN_KEY = "cloudide.session";
  const RUNNABLE = { py: "python", js: "javascript" };
  const MONACO_LANG = { py: "python", js: "javascript", json: "json", md: "markdown", html: "html", css: "css", txt: "plaintext", csv: "plaintext" };
  const TEXT_EXT = new Set(["py", "js", "json", "md", "txt", "html", "css", "csv", "xml", "yml", "yaml", "sql", "sh"]);
  const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");

  // ---------------------------------------------------------------- status & activity
  const status = (msg, kind = "") => {
    const s = $("#statusMsg");
    s.textContent = msg;
    s.style.color = kind === "err" ? "#ff8f93" : kind === "ok" ? "#7ee2a8" : "";
  };

  function serviceFor(method, url) {
    if (url.includes("cognito-idp")) return "Amazon Cognito";
    if (url.includes("/run/")) return `API Gateway (JWT) → Lambda ${url.endsWith("python") ? "run-python" : "run-node"}`;
    if (url.includes("/api/local-run/")) return "LOCAL_DEV runner (Lambda on AWS)";
    const p = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const via = "CloudFront → EC2 → ";
    if (/\/api\/projects$/.test(p)) return via + (method === "POST" ? "DynamoDB PutItem + S3 PutObject + SNS Publish" : "DynamoDB Query");
    if (/\/api\/projects\/[^/]+$/.test(p)) {
      return via + ({ GET: "DynamoDB GetItem", PUT: "DynamoDB UpdateItem", DELETE: "DynamoDB DeleteItem + S3 DeleteObjects + SNS Publish" }[method] || "DynamoDB");
    }
    if (/\/files$/.test(p)) return via + "S3 ListObjectsV2";
    if (/\/files\/[^/]+$/.test(p)) {
      return via + ({ GET: "S3 GetObject", PUT: "S3 PutObject + DynamoDB UpdateItem", DELETE: "S3 DeleteObject" }[method] || "S3");
    }
    return via.slice(0, -3);
  }

  function activity(method, url, statusCode, ms, note = "") {
    state.activity++;
    $("#activityCount").textContent = state.activity;
    const ok = statusCode >= 200 && statusCode < 400;
    const shortUrl = url.replace(/^https?:\/\/[^/]+/, "") || url;
    $("#activityRows").prepend(el("tr", {},
      el("td", { class: "muted" }, new Date().toLocaleTimeString()),
      el("td", {}, `${method} ${shortUrl.length > 60 ? shortUrl.slice(0, 57) + "…" : shortUrl}`),
      el("td", { class: "svc" }, serviceFor(method, url)),
      el("td", { class: ok ? "st-ok" : "st-bad" }, String(statusCode)),
      el("td", { class: "muted" }, `${ms} ms ${note}`),
    ));
  }

  // ---------------------------------------------------------------- Cognito (no SDK needed)
  async function cognito(target, payload) {
    const url = `https://cognito-idp.${state.cfg.region}.amazonaws.com/`;
    const t0 = performance.now();
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": `AWSCognitoIdentityProviderService.${target}` },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    activity("POST", `cognito-idp ${target}`, r.status, Math.round(performance.now() - t0));
    if (!r.ok) throw new Error(data.message || data.__type || `Cognito error ${r.status}`);
    return data;
  }

  const decodeJwt = (t) => JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));

  function saveSession(auth, refreshToken) {
    const claims = decodeJwt(auth.IdToken);
    state.session = {
      idToken: auth.IdToken, refreshToken: refreshToken || auth.RefreshToken,
      email: claims.email, name: claims.name, sub: claims.sub, exp: claims.exp,
    };
    try { localStorage.setItem(TOKEN_KEY, JSON.stringify(state.session)); } catch { /* private mode */ }
  }

  async function signIn(email, password) {
    const out = await cognito("InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH", ClientId: state.cfg.clientId,
      AuthParameters: { USERNAME: email, PASSWORD: password },
    });
    if (!out.AuthenticationResult) throw new Error(`Additional step required: ${out.ChallengeName}`);
    saveSession(out.AuthenticationResult);
  }

  async function signUp(name, email, password) {
    await cognito("SignUp", {
      ClientId: state.cfg.clientId, Username: email, Password: password,
      UserAttributes: [{ Name: "email", Value: email }, { Name: "name", Value: name || email.split("@")[0] }],
    });
    await signIn(email, password); // Pre sign-up Lambda auto-confirms the user
  }

  async function refreshSession() {
    if (!state.session?.refreshToken) return false;
    try {
      const out = await cognito("InitiateAuth", {
        AuthFlow: "REFRESH_TOKEN_AUTH", ClientId: state.cfg.clientId,
        AuthParameters: { REFRESH_TOKEN: state.session.refreshToken },
      });
      saveSession(out.AuthenticationResult, state.session.refreshToken);
      return true;
    } catch {
      return false;
    }
  }

  async function idToken() {
    if (state.cfg.localDev) return "local";
    if (state.session && state.session.exp * 1000 - Date.now() < 60_000) {
      if (!(await refreshSession())) { signOut("Session expired, please sign in again."); throw new Error("Session expired"); }
    }
    return state.session.idToken;
  }

  function signOut(msg) {
    state.session = null;
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    state.project = null; state.file = null; state.projects = [];
    showAuth();
    if (msg) $("#authError").textContent = msg;
  }

  // ---------------------------------------------------------------- backend API (EC2 via CloudFront)
  async function api(method, path, { json, body, headers = {}, raw = false } = {}) {
    const t0 = performance.now();
    const h = { "X-Id-Token": await idToken(), ...headers };
    if (json !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    const r = await fetch(path, { method, headers: h, body });
    activity(method, path, r.status, Math.round(performance.now() - t0));
    const served = r.headers.get("x-served-by");
    if (served) $("#servedBy").textContent = `Served by ${served} · via CloudFront`;
    if (r.status === 401 && !state.cfg.localDev) { signOut("Please sign in again."); throw new Error("Unauthorized"); }
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `Request failed (${r.status})`);
    }
    return raw ? r : r.json();
  }

  // ---------------------------------------------------------------- editor (Monaco, textarea fallback)
  function textareaEditor() {
    const ta = el("textarea", { class: "fallback", spellcheck: "false" });
    $("#editorHost").append(ta);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Tab") { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText("    ", s, ta.selectionEnd, "end"); markDirty(); }
    });
    ta.addEventListener("input", markDirty);
    return { get: () => ta.value, set: (v) => { ta.value = v; }, lang: () => {}, focus: () => ta.focus(), readOnly: (b) => { ta.readOnly = b; } };
  }

  function loadMonaco() {
    return new Promise((resolve) => {
      const base = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min";
      const fail = () => resolve(textareaEditor());
      // Monaco web workers must be same-origin: load them through a tiny data: URL proxy.
      window.MonacoEnvironment = {
        getWorkerUrl: () => `data:text/javascript;charset=utf-8,${encodeURIComponent(
          `self.MonacoEnvironment={baseUrl:"${base}/"};importScripts("${base}/vs/base/worker/workerMain.js");`)}`,
      };
      const timer = setTimeout(fail, 8000);
      const s = el("script", { src: `${base}/vs/loader.js` });
      s.onerror = () => { clearTimeout(timer); fail(); };
      s.onload = () => {
        window.require.config({ paths: { vs: `${base}/vs` } });
        window.require(["vs/editor/editor.main"], () => {
          clearTimeout(timer);
          const m = window.monaco;
          const ed = m.editor.create($("#editorHost"), {
            value: "", language: "python", theme: "vs-dark", automaticLayout: true, fontSize: 14,
            minimap: { enabled: false }, scrollBeyondLastLine: false, tabSize: 4, padding: { top: 10 },
            fontFamily: "JetBrains Mono, Fira Code, Menlo, Consolas, monospace",
          });
          ed.onDidChangeModelContent(() => { if (!state.loadingFile) markDirty(); });
          ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => saveFile());
          ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.Enter, () => runFile());
          resolve({
            get: () => ed.getValue(),
            set: (v) => ed.setValue(v),
            lang: (l) => m.editor.setModelLanguage(ed.getModel(), l),
            focus: () => ed.focus(),
            readOnly: (b) => ed.updateOptions({ readOnly: b }),
          });
        }, fail);
      };
      document.head.append(s);
    });
  }

  function markDirty() {
    if (!state.file || state.loadingFile) return;
    state.dirty = true;
    $("#dirtyDot").classList.remove("hidden");
  }

  // ---------------------------------------------------------------- modal helpers
  function modal(title, fields, okLabel = "OK", { wide = false, hideCancel = false } = {}) {
    return new Promise((resolve) => {
      $("#modalTitle").textContent = title;
      const body = $("#modalBody");
      body.replaceChildren();
      $("#modalForm").classList.toggle("wide", wide);
      const inputs = {};
      for (const f of fields) {
        if (f.html) { body.append(f.html); continue; }
        let input;
        if (f.type === "select") {
          input = el("select", { name: f.name }, f.options.map(([v, label]) => el("option", { value: v }, label)));
          input.value = f.value || f.options[0][0];
        } else if (f.type === "textarea") {
          input = el("textarea", { name: f.name, rows: 3, maxlength: f.max || 300 });
          input.value = f.value || "";
        } else {
          input = el("input", { name: f.name, type: "text", maxlength: f.max || 100, placeholder: f.placeholder || "" });
          input.value = f.value || "";
          if (f.required) input.required = true;
          if (f.pattern) input.pattern = f.pattern;
        }
        inputs[f.name] = input;
        body.append(el("label", {}, f.label, input));
      }
      $("#modalOk").textContent = okLabel;
      $("#modalOk").className = okLabel.startsWith("Delete") ? "danger" : "primary";
      $("#modalCancel").classList.toggle("hidden", hideCancel);
      $("#modal").classList.remove("hidden");
      const first = Object.values(inputs)[0];
      if (first) setTimeout(() => first.focus(), 30);
      const done = (val) => {
        $("#modal").classList.add("hidden");
        $("#modalForm").onsubmit = null; $("#modalCancel").onclick = null;
        resolve(val);
      };
      $("#modalForm").onsubmit = (e) => {
        e.preventDefault();
        const out = {};
        for (const [k, i] of Object.entries(inputs)) out[k] = i.value.trim();
        done(out);
      };
      $("#modalCancel").onclick = () => done(null);
    });
  }

  // ---------------------------------------------------------------- projects (CRUD)
  async function loadProjects(selectId) {
    state.projects = await api("GET", "/api/projects");
    renderProjects();
    const target = state.projects.find((p) => p.projectId === (selectId || state.project?.projectId));
    if (target) await openProject(target.projectId);
    else if (!state.project && state.projects[0]) await openProject(state.projects[0].projectId);
    else if (!state.projects.length) { state.project = null; renderProjectPanel(); }
  }

  function renderProjects() {
    const ul = $("#projectList");
    ul.replaceChildren();
    if (!state.projects.length) {
      ul.append(el("li", { class: "empty-row" }, "No projects yet — click + New"));
      return;
    }
    for (const p of state.projects) {
      ul.append(el("li", {
        class: p.projectId === state.project?.projectId ? "active" : "",
        onclick: () => openProject(p.projectId),
        title: p.description || p.name,
      },
      el("span", { class: `ext ${p.language === "python" ? "py" : "js"}` }, p.language === "python" ? "py" : "js"),
      el("span", { class: "name" }, p.name),
      p.status === "archived" ? el("span", { class: "tag" }, "archived") : null));
    }
  }

  async function createProject() {
    const v = await modal("New project", [
      { name: "name", label: "Project name", required: true, max: 60, placeholder: "e.g. Lab 7 practice" },
      { name: "language", label: "Language", type: "select", options: [["python", "Python 3"], ["javascript", "JavaScript (Node.js)"]] },
      { name: "description", label: "Description (optional)", type: "textarea" },
    ], "Create");
    if (!v || !v.name) return;
    status("Creating project…");
    try {
      const p = await api("POST", "/api/projects", { json: v });
      status(`Project "${p.name}" created (DynamoDB + S3)`, "ok");
      state.project = null;
      await loadProjects(p.projectId);
    } catch (e) { status(e.message, "err"); }
  }

  async function editProject() {
    const p = state.project;
    if (!p) return;
    const v = await modal("Update project", [
      { name: "name", label: "Project name", value: p.name, required: true, max: 60 },
      { name: "language", label: "Default language", type: "select", value: p.language,
        options: [["python", "Python 3"], ["javascript", "JavaScript (Node.js)"]] },
      { name: "status", label: "Status", type: "select", value: p.status || "active", options: [["active", "Active"], ["archived", "Archived"]] },
      { name: "description", label: "Description", type: "textarea", value: p.description },
    ], "Save changes");
    if (!v) return;
    try {
      state.project = await api("PUT", `/api/projects/${p.projectId}`, { json: v });
      status("Project updated (DynamoDB UpdateItem)", "ok");
      await loadProjects(p.projectId);
    } catch (e) { status(e.message, "err"); }
  }

  async function deleteProject() {
    const p = state.project;
    if (!p) return;
    const v = await modal(`Delete "${p.name}"?`, [{
      html: el("p", { class: "muted" }, "This deletes the project record from DynamoDB and all of its files from S3. An SNS notification is sent."),
    }], "Delete project");
    if (!v) return;
    try {
      const out = await api("DELETE", `/api/projects/${p.projectId}`);
      status(`Deleted project and ${out.removedFiles} file(s)`, "ok");
      state.project = null; state.file = null;
      closeEditor();
      await loadProjects();
    } catch (e) { status(e.message, "err"); }
  }

  async function openProject(id) {
    if (state.dirty && !(await confirmDiscard())) return;
    try {
      state.project = await api("GET", `/api/projects/${id}`);
      if (state.file && state.file.projectId !== id) closeEditor();
      renderProjects();
      await loadFiles();
      if (!state.file) {
        const main = state.files.find((f) => RUNNABLE[extOf(f.name)]) || state.files.find((f) => TEXT_EXT.has(extOf(f.name)));
        if (main) await openFile(main.name);
      }
    } catch (e) { status(e.message, "err"); }
  }

  function renderProjectPanel() {
    const p = state.project;
    $("#projectPanel").classList.toggle("hidden", !p);
    if (!p) return;
    $("#projectTitle").textContent = p.name;
    const updated = new Date(p.updatedAt).toLocaleString();
    $("#projectMeta").textContent =
      `${p.language === "python" ? "Python 3" : "JavaScript"} · ${p.status || "active"} · updated ${updated}` +
      (p.description ? `\n${p.description}` : "") + `\nID ${p.projectId.slice(0, 8)}…`;
  }

  // ---------------------------------------------------------------- files (S3)
  async function loadFiles() {
    const p = state.project;
    state.files = await api("GET", `/api/projects/${p.projectId}/files`);
    renderProjectPanel();
    const ul = $("#fileList");
    ul.replaceChildren();
    if (!state.files.length) ul.append(el("li", { class: "empty-row" }, "No files"));
    for (const f of state.files) {
      const ext = extOf(f.name);
      ul.append(el("li", {
        class: state.file?.name === f.name ? "active" : "",
        onclick: () => (TEXT_EXT.has(ext) ? openFile(f.name) : downloadFile(f.name)),
        title: `${f.name} · ${f.size} bytes · ${new Date(f.lastModified).toLocaleString()}`,
      },
      el("span", { class: `ext ${ext}` }, ext.slice(0, 3) || "—"),
      el("span", { class: "name" }, f.name),
      el("span", { class: "actions" },
        el("button", { title: "Download from S3", onclick: (e) => { e.stopPropagation(); downloadFile(f.name); } }, "⬇"),
        el("button", { title: "Delete from S3", onclick: (e) => { e.stopPropagation(); deleteFile(f.name); } }, "✕"))));
    }
  }

  async function openFile(name) {
    if (state.dirty && !(await confirmDiscard())) return;
    const p = state.project;
    try {
      const r = await api("GET", `/api/projects/${p.projectId}/files/${encodeURIComponent(name)}`, { raw: true });
      const text = await r.text();
      state.loadingFile = true;
      state.editor.set(text);
      state.editor.lang(MONACO_LANG[extOf(name)] || "plaintext");
      state.editor.readOnly(false);
      state.loadingFile = false;
      state.file = { name, projectId: p.projectId };
      state.dirty = false;
      $("#dirtyDot").classList.add("hidden");
      $("#emptyState").classList.add("hidden");
      $("#currentFile").textContent = `${p.name} / ${name}`;
      $("#saveBtn").disabled = false;
      $("#runBtn").disabled = !RUNNABLE[extOf(name)];
      $("#runBtn").title = RUNNABLE[extOf(name)] ? "Ctrl+Enter — API Gateway → Lambda" : "Only .py and .js files can run";
      await loadFiles();
      state.editor.focus();
      status(`Opened ${name} from S3`);
    } catch (e) { state.loadingFile = false; status(e.message, "err"); }
  }

  function closeEditor() {
    state.file = null; state.dirty = false;
    $("#emptyState").classList.remove("hidden");
    $("#currentFile").textContent = "No file open";
    $("#dirtyDot").classList.add("hidden");
    $("#saveBtn").disabled = true; $("#runBtn").disabled = true;
  }

  async function saveFile() {
    if (!state.file) return;
    const p = state.project;
    try {
      const out = await api("PUT", `/api/projects/${p.projectId}/files/${encodeURIComponent(state.file.name)}`, {
        body: state.editor.get(), headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
      state.dirty = false;
      $("#dirtyDot").classList.add("hidden");
      status(`Saved ${out.name} to S3 (${out.bytes} bytes${out.versionId && out.versionId !== "local" ? `, version ${out.versionId.slice(0, 10)}…` : ""})`, "ok");
      await loadFiles();
    } catch (e) { status(e.message, "err"); }
  }

  async function newFile() {
    const lang = state.project?.language === "javascript" ? "js" : "py";
    const v = await modal("New file", [{
      name: "name", label: "File name", required: true, value: `untitled.${lang}`, pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]{0,99}",
    }], "Create");
    if (!v?.name) return;
    try {
      await api("PUT", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(v.name)}`, {
        body: "", headers: { "Content-Type": "text/plain" },
      });
      await loadFiles();
      if (TEXT_EXT.has(extOf(v.name))) await openFile(v.name);
    } catch (e) { status(e.message, "err"); }
  }

  async function uploadFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { status("Files must be 5 MB or smaller", "err"); return; }
    const name = file.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100) || "upload.bin";
    status(`Uploading ${name} to S3…`);
    try {
      await api("PUT", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}`, {
        body: file, headers: { "Content-Type": file.type || "application/octet-stream" },
      });
      status(`Uploaded ${name} (${file.size} bytes) to S3`, "ok");
      await loadFiles();
    } catch (e) { status(e.message, "err"); }
  }

  async function downloadFile(name) {
    try {
      const r = await api("GET", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}?download=1`, { raw: true });
      const url = URL.createObjectURL(await r.blob());
      const a = el("a", { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      status(`Downloaded ${name} from S3`, "ok");
    } catch (e) { status(e.message, "err"); }
  }

  async function deleteFile(name) {
    const v = await modal(`Delete ${name}?`, [{ html: el("p", { class: "muted" }, "The file is deleted from S3 (older versions stay for 7 days because versioning is on).") }], "Delete file");
    if (!v) return;
    try {
      await api("DELETE", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}`);
      if (state.file?.name === name) closeEditor();
      status(`Deleted ${name}`, "ok");
      await loadFiles();
    } catch (e) { status(e.message, "err"); }
  }

  async function confirmDiscard() {
    return !!(await modal("Discard unsaved changes?", [{ html: el("p", { class: "muted" }, "Your edits have not been saved to S3.") }], "Discard"));
  }

  // ---------------------------------------------------------------- run (API Gateway -> Lambda)
  async function runFile() {
    if (!state.file) return;
    const language = RUNNABLE[extOf(state.file.name)];
    if (!language) { status("Only .py and .js files can be run", "err"); return; }
    const out = $("#outputPanel");
    switchPanel("output");
    out.replaceChildren(el("span", { class: "info" }, `▶ Running ${state.file.name} on AWS Lambda…\n`));
    $("#runBtn").disabled = true;
    const t0 = performance.now();
    const url = state.cfg.localDev ? `/api/local-run/${language}` : `${state.cfg.runApiUrl}/run/${language}`;
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await idToken()}` },
        body: JSON.stringify({ code: state.editor.get(), stdin: $("#stdinBox").value, projectId: state.project.projectId }),
      });
      const total = Math.round(performance.now() - t0);
      activity("POST", url, r.status, total);
      const res = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(res.error || res.message || `Run API returned ${r.status}`);
      out.replaceChildren(...[
        el("span", { class: "info" }, `▶ ${state.file.name} · ${res.runtime}\n\n`),
        res.stdout ? el("span", {}, res.stdout) : null,
        res.stderr ? el("span", { class: "err" }, (res.stdout && !res.stdout.endsWith("\n") ? "\n" : "") + res.stderr) : null,
        el("span", { class: res.exitCode === 0 ? "ok" : "err" },
          `\n\n[exit code ${res.exitCode}${res.timedOut ? ", timed out" : ""} · ${res.durationMs} ms in Lambda · ${total} ms round trip]`),
      ].filter(Boolean));
      status(`Run finished with exit code ${res.exitCode}`, res.exitCode === 0 ? "ok" : "err");
    } catch (e) {
      out.append(el("span", { class: "err" }, `Error: ${e.message}`));
      status(e.message, "err");
    } finally {
      $("#runBtn").disabled = false;
    }
  }

  // ---------------------------------------------------------------- UI wiring
  function switchPanel(name) {
    document.querySelectorAll(".small-tabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.panel === name));
    $("#outputPanel").classList.toggle("hidden", name !== "output");
    $("#activityPanel").classList.toggle("hidden", name !== "activity");
  }

  let authMode = "signin";
  function setAuthMode(mode) {
    authMode = mode;
    document.querySelectorAll(".auth .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === mode));
    document.querySelectorAll(".signup-only").forEach((n) => n.classList.toggle("hidden", mode !== "signup"));
    $("#authSubmit").textContent = mode === "signup" ? "Create account" : "Sign in";
    $("#authPassword").autocomplete = mode === "signup" ? "new-password" : "current-password";
    $("#authError").textContent = "";
  }

  function showAuth() {
    $("#appView").classList.add("hidden");
    $("#userBox").classList.add("hidden");
    $("#authView").classList.remove("hidden");
    status("Not signed in");
  }

  async function showApp() {
    $("#authView").classList.add("hidden");
    $("#appView").classList.remove("hidden");
    $("#userBox").classList.remove("hidden");
    $("#userEmail").textContent = state.cfg.localDev ? "LOCAL_DEV" : state.session.email;
    if (!state.editor) state.editor = await loadMonaco();
    state.editor.readOnly(true);
    status("Loading projects from DynamoDB…");
    await loadProjects();
    status("Ready", "ok");
  }

  function servicesModal() {
    const rows = [
      ["IAM", "Least-privilege roles for EC2 & Lambda; Admin / Developer / Auditor groups; MFA on admin"],
      ["EC2", "Hosts this Node.js backend (Amazon Linux 2023, IMDSv2, systemd)"],
      ["DynamoDB", "Projects table — Create / Read / Update / Delete from this app"],
      ["S3", "Project files — save, upload, download, delete (versioned, private, encrypted)"],
      ["VPC", "Own VPC + public subnet; security group allows only port 80 from CloudFront"],
      ["CloudWatch", "Agent ships app logs; custom metrics; 6 alarms; dashboard"],
      ["Budgets", "Monthly cost budget with email + SNS alerts"],
      ["Lambda", "Runs your Python/JS code (HTTP) + Cognito pre-sign-up trigger (event)"],
      ["API Gateway", "HTTPS run API with Cognito JWT authorizer and throttling"],
      ["SNS", "Email notifications for alarms, budget and project events"],
      ["CloudFront", "HTTPS public URL + CDN caching for /static/*"],
      ["Cognito", "Sign-up and sign-in (ID tokens verified by EC2 and API Gateway)"],
    ];
    const cfg = state.cfg;
    modal("Cloud services used by CloudIDE", [{
      html: el("div", {},
        el("table", { class: "svc-table" }, el("tbody", {}, rows.map(([a, b]) => el("tr", {}, el("td", {}, a), el("td", {}, b))))),
        el("p", { class: "muted" }, `Group: ${cfg.groupName} · Region: ${cfg.region} · EC2: ${cfg.instanceId} (${cfg.availabilityZone})`),
        el("p", { class: "muted" }, `Table: ${cfg.tableName || "-"} · Bucket: ${cfg.bucketName || "-"}`)),
    }], "Close", { wide: true, hideCancel: true });
  }

  function wire() {
    document.querySelectorAll(".auth .tab").forEach((t) => t.addEventListener("click", () => setAuthMode(t.dataset.tab)));
    document.querySelectorAll(".small-tabs .tab").forEach((t) => t.addEventListener("click", () => switchPanel(t.dataset.panel)));
    $("#authForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = $("#authEmail").value.trim().toLowerCase();
      const password = $("#authPassword").value;
      $("#authError").textContent = "";
      $("#authSubmit").disabled = true;
      try {
        if (authMode === "signup") await signUp($("#authName").value.trim(), email, password);
        else await signIn(email, password);
        $("#authPassword").value = "";
        await showApp();
      } catch (err) {
        $("#authError").textContent = err.message;
      } finally {
        $("#authSubmit").disabled = false;
      }
    });
    $("#logoutBtn").addEventListener("click", () => signOut());
    $("#newProjectBtn").addEventListener("click", createProject);
    $("#editProjectBtn").addEventListener("click", editProject);
    $("#deleteProjectBtn").addEventListener("click", deleteProject);
    $("#newFileBtn").addEventListener("click", newFile);
    $("#uploadInput").addEventListener("change", (e) => { uploadFile(e.target.files[0]); e.target.value = ""; });
    $("#saveBtn").addEventListener("click", saveFile);
    $("#runBtn").addEventListener("click", runFile);
    $("#stdinBtn").addEventListener("click", () => $("#stdinBox").classList.toggle("hidden"));
    $("#servicesBtn").addEventListener("click", servicesModal);
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); saveFile(); }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runFile(); }
    });
    window.addEventListener("beforeunload", (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ""; } });
  }

  async function boot() {
    wire();
    try {
      const r = await fetch("/api/config");
      state.cfg = await r.json();
    } catch {
      status("Cannot reach the backend (EC2)", "err");
      return;
    }
    $("#groupChip").textContent = state.cfg.groupName;
    $("#regionChip").textContent = `AWS ${state.cfg.region}`;
    $("#servedBy").textContent = `EC2 ${state.cfg.instanceId} (${state.cfg.availabilityZone})`;
    if (state.cfg.localDev) return showApp();
    try { state.session = JSON.parse(localStorage.getItem(TOKEN_KEY) || "null"); } catch { state.session = null; }
    if (state.session) {
      try { await idToken(); return await showApp(); } catch { /* fall through to sign-in */ }
    }
    setAuthMode("signin");
    showAuth();
  }

  boot();
})();
