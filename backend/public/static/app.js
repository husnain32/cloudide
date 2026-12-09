/* CloudIDE front-end (vanilla JS, no build step).
 *  - Sign-up / sign-in:   browser -> Amazon Cognito (USER_PASSWORD_AUTH)
 *  - Projects & files:    browser -> CloudFront -> EC2 (Express) -> DynamoDB / S3 / SNS
 *  - Run code:            browser -> API Gateway (Cognito JWT authorizer) -> Lambda
 * Run always sends exactly the code that is in the editor, plus the Input box as stdin.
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
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };

  const state = {
    cfg: null, session: null, projects: [], project: null, files: [], file: null,
    editor: null, editorReady: null, dirty: false, saving: null, running: false, activity: 0,
  };
  const TOKEN_KEY = "cloudide.session";
  const RUNNABLE = { py: "python", js: "javascript" };
  const MONACO_LANG = { py: "python", js: "javascript", json: "json", md: "markdown", html: "html", css: "css", txt: "plaintext", csv: "plaintext" };
  const TEXT_EXT = new Set(["py", "js", "json", "md", "txt", "html", "css", "csv", "xml", "yml", "yaml", "sql", "sh"]);
  // Code that reads input: Python input()/sys.stdin, Node process.stdin / readFileSync(0) / readline.
  const READS_INPUT = {
    python: /(^|[^\w.])input\s*\(|sys\.stdin/,
    javascript: /process\.stdin|readFileSync\s*\(\s*(0|["']\/dev\/stdin["'])|require\(\s*["'](node:)?readline["']\s*\)/,
  };
  const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
  const stripComments = (code, lang) => lang === "python"
    ? code.replace(/^\s*#.*$/gm, "")
    : code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  // ---------------------------------------------------------------- status & activity
  const status = (msg, kind = "") => {
    const s = $("#statusMsg");
    s.textContent = msg;
    s.className = kind === "err" ? "st-err" : kind === "ok" ? "st-good" : "";
  };

  function setSaveState(kind) {
    const s = $("#saveState");
    s.className = `savestate ${kind}`;
    s.textContent = { dirty: "● Unsaved changes", saving: "Saving…", saved: "✓ Saved", "": "" }[kind] ?? "";
  }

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
      if (!(await refreshSession())) { signOut("Your session expired. Please sign in again."); throw new Error("Session expired"); }
    }
    return state.session.idToken;
  }

  function signOut(msg) {
    state.session = null;
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    state.project = null; state.projects = [];
    closeEditor();
    showAuth();
    if (msg) $("#authError").textContent = msg;
  }

  // ---------------------------------------------------------------- backend API (EC2 via CloudFront)
  async function api(method, path, { json, body, headers = {}, raw = false } = {}) {
    const t0 = performance.now();
    const h = { "X-Id-Token": await idToken(), ...headers };
    if (json !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    const r = await fetch(path, { method, headers: h, body, cache: "no-store" });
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

  // ---------------------------------------------------------------- editor
  // Exactly ONE editor is ever created. Monaco is served from our own CloudFront/EC2
  // (/static/vendor/monaco). Only if it cannot load at all do we use a plain textarea instead.
  function textareaEditor() {
    const ta = el("textarea", { class: "fallback", spellcheck: "false", "aria-label": "Code editor" });
    $("#editorHost").append(ta);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Tab") { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText("    ", s, ta.selectionEnd, "end"); markDirty(); }
    });
    ta.addEventListener("input", markDirty);
    return {
      kind: "textarea",
      get: () => ta.value,
      set: (v) => { ta.value = v; ta.setSelectionRange(v.length, v.length); ta.scrollTop = 0; },
      lang: () => {}, focus: () => ta.focus(), readOnly: (b) => { ta.readOnly = b; },
    };
  }

  function loadEditor() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (make) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(make());
      };
      const fallback = () => finish(textareaEditor);
      const timer = setTimeout(fallback, 25000);
      const base = `${location.origin}/static/vendor/monaco/vs`; // absolute: Monaco workers need a full URL
      const s = el("script", { src: `${base}/loader.js` });
      s.onerror = fallback;
      s.onload = () => {
        window.require.config({ paths: { vs: base } });
        window.require(["vs/editor/editor.main"], () => finish(() => {
          const m = window.monaco;
          const ed = m.editor.create($("#editorHost"), {
            value: "", language: "python", theme: "vs-dark", automaticLayout: true, fontSize: 15,
            minimap: { enabled: false }, scrollBeyondLastLine: false, tabSize: 4, insertSpaces: true,
            padding: { top: 12 }, readOnly: true, renderLineHighlight: "all",
            fontFamily: "JetBrains Mono, Fira Code, Menlo, Consolas, monospace",
          });
          ed.onDidChangeModelContent(() => markDirty());
          return {
            kind: "monaco",
            get: () => ed.getValue(),
            set: (v) => {
              ed.setValue(v);
              const model = ed.getModel();
              const line = model.getLineCount();
              ed.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
              ed.setScrollTop(0);
            },
            lang: (l) => m.editor.setModelLanguage(ed.getModel(), l),
            focus: () => ed.focus(),
            readOnly: (b) => ed.updateOptions({ readOnly: b }),
          };
        }), fallback);
      };
      document.head.append(s);
    });
  }

  function markDirty() {
    if (!state.file || state.loadingFile) return;
    if (!state.dirty) { state.dirty = true; setSaveState("dirty"); }
  }

  // ---------------------------------------------------------------- modal helpers
  // Resolves to the field values, to {__alt: true} for the optional left button, or null on Cancel.
  function modal(title, fields, okLabel = "OK", { wide = false, hideCancel = false, alt = null, danger = false } = {}) {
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
          input = el("select", { name: f.name, id: `m-${f.name}` }, f.options.map(([v, label]) => el("option", { value: v }, label)));
          input.value = f.value || f.options[0][0];
        } else if (f.type === "textarea") {
          input = el("textarea", { name: f.name, id: `m-${f.name}`, rows: f.rows || 3, maxlength: f.max || 300, spellcheck: "false", class: f.mono ? "mono" : "" });
          input.value = f.value || "";
        } else {
          input = el("input", { name: f.name, id: `m-${f.name}`, type: "text", maxlength: f.max || 100, placeholder: f.placeholder || "" });
          input.value = f.value || "";
          if (f.required) input.required = true;
          if (f.pattern) { input.pattern = f.pattern; input.title = f.patternHint || ""; }
        }
        inputs[f.name] = input;
        body.append(el("label", {}, f.label, input, f.hint ? el("small", {}, f.hint) : null));
      }
      $("#modalOk").textContent = okLabel;
      $("#modalOk").className = danger ? "danger-solid" : "primary";
      $("#modalCancel").classList.toggle("hidden", hideCancel);
      $("#modalAlt").classList.toggle("hidden", !alt);
      $("#modalAlt").textContent = alt || "";
      $("#modal").classList.remove("hidden");
      const first = Object.values(inputs)[0];
      setTimeout(() => (first || $("#modalOk")).focus(), 30);
      const done = (val) => {
        $("#modal").classList.add("hidden");
        $("#modalForm").onsubmit = null; $("#modalCancel").onclick = null; $("#modalAlt").onclick = null;
        document.removeEventListener("keydown", onKey, true);
        resolve(val);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); done(null); } };
      document.addEventListener("keydown", onKey, true);
      $("#modalForm").onsubmit = (e) => {
        e.preventDefault();
        const out = {};
        for (const [k, i] of Object.entries(inputs)) out[k] = i.tagName === "TEXTAREA" ? i.value.replace(/\s+$/, "") : i.value.trim();
        done(out);
      };
      $("#modalCancel").onclick = () => done(null);
      $("#modalAlt").onclick = () => done({ __alt: true });
    });
  }

  // ---------------------------------------------------------------- unsaved work
  // Switching file/project saves your changes first (no silent loss, no surprise dialogs).
  async function keepChanges() {
    if (!state.dirty || !state.file) return true;
    if (await saveFile({ quiet: true })) return true;
    return !!(await modal("Could not save your changes", [{ html: el("p", { class: "muted" }, "Your latest edits could not be saved. Leave this file anyway and lose them?") }], "Leave without saving", { danger: true }));
  }

  // ---------------------------------------------------------------- projects (CRUD)
  async function loadProjects(selectId) {
    state.projects = await api("GET", "/api/projects");
    state.projects.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    renderProjects();
    const target = state.projects.find((p) => p.projectId === (selectId || state.project?.projectId));
    if (target) await openProject(target.projectId, { skipSave: true });
    else if (state.projects[0]) await openProject(state.projects[0].projectId, { skipSave: true });
    else { state.project = null; closeEditor(); renderProjectPanel(); }
  }

  function renderProjects() {
    const ul = $("#projectList");
    ul.replaceChildren();
    if (!state.projects.length) {
      ul.append(el("li", { class: "empty-row" }, "No projects yet."));
      return;
    }
    for (const p of state.projects) {
      ul.append(el("li", {
        class: p.projectId === state.project?.projectId ? "active" : "",
        onclick: () => openProject(p.projectId),
        title: p.description || p.name, tabindex: "0",
        onkeydown: (e) => { if (e.key === "Enter") openProject(p.projectId); },
      },
      el("span", { class: `ext ${p.language === "python" ? "py" : "js"}` }, p.language === "python" ? "py" : "js"),
      el("span", { class: "name" }, p.name),
      p.status === "archived" ? el("span", { class: "tag" }, "archived") : null));
    }
  }

  async function createProject() {
    if (!(await keepChanges())) return;
    const v = await modal("New project", [
      { name: "name", label: "Project name", required: true, max: 60, placeholder: "e.g. Lab 7 practice" },
      { name: "language", label: "Language", type: "select", options: [["python", "Python 3"], ["javascript", "JavaScript (Node.js)"]] },
      { name: "starter", label: "Start with", type: "select", options: [["blank", "An empty file (start from scratch)"], ["hello", "A small Hello World example"]] },
      { name: "description", label: "Description (optional)", type: "textarea" },
    ], "Create project");
    if (!v || !v.name) return;
    status("Creating project…");
    try {
      const p = await api("POST", "/api/projects", { json: v });
      status(`Project "${p.name}" created. Start typing your code, then press Run.`, "ok");
      state.project = null;
      closeEditor();
      await loadProjects(p.projectId);
    } catch (e) { status(e.message, "err"); }
  }

  async function editProject() {
    const p = state.project;
    if (!p) return;
    const v = await modal("Edit project", [
      { name: "name", label: "Project name", value: p.name, required: true, max: 60 },
      { name: "language", label: "Default language", type: "select", value: p.language,
        options: [["python", "Python 3"], ["javascript", "JavaScript (Node.js)"]] },
      { name: "status", label: "Status", type: "select", value: p.status || "active", options: [["active", "Active"], ["archived", "Archived"]] },
      { name: "description", label: "Description", type: "textarea", value: p.description },
    ], "Save changes");
    if (!v) return;
    try {
      state.project = await api("PUT", `/api/projects/${p.projectId}`, { json: v });
      status("Project updated", "ok");
      state.projects = state.projects.map((x) => (x.projectId === p.projectId ? state.project : x));
      renderProjects(); renderProjectPanel();
      if (state.file) $("#currentFile").textContent = `${state.project.name} / ${state.file.name}`;
    } catch (e) { status(e.message, "err"); }
  }

  async function deleteProject() {
    const p = state.project;
    if (!p) return;
    const v = await modal(`Delete "${p.name}"?`, [{
      html: el("p", { class: "muted" }, "The project and all of its files are deleted. This cannot be undone."),
    }], "Delete project", { danger: true });
    if (!v) return;
    try {
      openSeq++;
      const out = await api("DELETE", `/api/projects/${p.projectId}`);
      status(`Deleted "${p.name}" and ${out.removedFiles} file(s)`, "ok");
      state.dirty = false;
      state.project = null;
      closeEditor();
      await loadProjects();
    } catch (e) { status(e.message, "err"); }
  }

  let openSeq = 0; // a newer open (or a delete) makes an older, still-loading open stop quietly
  async function openProject(id, { skipSave = false } = {}) {
    if (!skipSave && !(await keepChanges())) return;
    const seq = ++openSeq;
    try {
      const switching = state.project?.projectId !== id;
      const project = await api("GET", `/api/projects/${id}`);
      if (seq !== openSeq) return;
      state.project = project;
      if (switching) closeEditor();
      renderProjects();
      await loadFiles();
      if (seq !== openSeq) return;
      if (!state.file) {
        const main = state.files.find((f) => /^main\.(py|js)$/.test(f.name))
          || state.files.find((f) => RUNNABLE[extOf(f.name)]) || state.files.find((f) => TEXT_EXT.has(extOf(f.name)));
        if (main) await openFile(main.name, { skipSave: true });
      }
    } catch (e) { if (seq === openSeq) status(e.message, "err"); }
  }

  function renderProjectPanel() {
    const p = state.project;
    $("#projectPanel").classList.toggle("hidden", !p);
    updateEmptyState();
    if (!p) return;
    $("#projectTitle").textContent = p.name;
    const updated = new Date(p.updatedAt).toLocaleString();
    $("#projectMeta").textContent =
      `${p.language === "python" ? "Python 3" : "JavaScript"} · ${p.status || "active"} · updated ${updated}` +
      (p.description ? `\n${p.description}` : "");
  }

  function updateEmptyState() {
    const show = !state.file;
    $("#emptyState").classList.toggle("hidden", !show || !state.editor);
    if (!show) return;
    const hasProject = !!state.project;
    $("#emptyText").textContent = hasProject
      ? (state.files.length ? "Pick a file on the left to open it, or create a new one." : "This project has no files yet.")
      : (state.projects.length ? "Pick a project on the left, or create a new one." : "You have no projects yet. Create one to start coding.");
    $("#emptyNewBtn").textContent = hasProject ? "+ New file" : "+ New project";
  }

  // ---------------------------------------------------------------- files (S3)
  async function loadFiles() {
    const p = state.project;
    state.files = await api("GET", `/api/projects/${p.projectId}/files`);
    state.files.sort((a, b) => a.name.localeCompare(b.name));
    renderProjectPanel();
    renderFiles();
  }

  function renderFiles() {
    const ul = $("#fileList");
    ul.replaceChildren();
    if (!state.files.length) ul.append(el("li", { class: "empty-row" }, "No files yet."));
    for (const f of state.files) {
      const ext = extOf(f.name);
      const open = () => (TEXT_EXT.has(ext) ? openFile(f.name) : downloadFile(f.name));
      ul.append(el("li", {
        class: state.file?.name === f.name ? "active" : "",
        onclick: open, tabindex: "0", onkeydown: (e) => { if (e.key === "Enter") open(); },
        title: `${f.name} · ${f.size} bytes · ${new Date(f.lastModified).toLocaleString()}`,
      },
      el("span", { class: `ext ${ext}` }, ext.slice(0, 3) || "—"),
      el("span", { class: "name" }, f.name),
      el("span", { class: "actions" },
        el("button", { type: "button", title: `Download ${f.name}`, "aria-label": `Download ${f.name}`, onclick: (e) => { e.stopPropagation(); downloadFile(f.name); } }, "⬇"),
        el("button", { type: "button", title: `Delete ${f.name}`, "aria-label": `Delete ${f.name}`, onclick: (e) => { e.stopPropagation(); deleteFile(f.name); } }, "✕"))));
    }
  }

  async function openFile(name, { skipSave = false } = {}) {
    if (!skipSave && state.file?.name !== name && !(await keepChanges())) return;
    const p = state.project;
    try {
      const r = await api("GET", `/api/projects/${p.projectId}/files/${encodeURIComponent(name)}`, { raw: true });
      const text = await r.text();
      await state.editorReady;
      state.loadingFile = true;
      state.editor.set(text);
      state.editor.lang(MONACO_LANG[extOf(name)] || "plaintext");
      state.editor.readOnly(false);
      state.loadingFile = false;
      state.file = { name, projectId: p.projectId };
      state.dirty = false;
      setSaveState("saved");
      updateEmptyState();
      $("#currentFile").textContent = `${p.name} / ${name}`;
      $("#saveBtn").disabled = false;
      updateRunButton();
      renderFiles();
      state.editor.focus();
      status(`Opened ${name}`);
    } catch (e) { state.loadingFile = false; status(e.message, "err"); }
  }

  function updateRunButton() {
    const runnable = state.file && RUNNABLE[extOf(state.file.name)];
    $("#runBtn").disabled = !runnable || state.running;
    $("#runBtn").textContent = state.running ? "Running…" : runnable ? `▶ Run ${state.file.name}` : "▶ Run";
    $("#runBtn").title = runnable ? "Run the code in the editor (Ctrl+Enter)" : "Open a .py or .js file to run it";
  }

  function closeEditor() {
    state.file = null; state.dirty = false;
    if (state.editor) { state.loadingFile = true; state.editor.set(""); state.editor.readOnly(true); state.loadingFile = false; }
    $("#currentFile").textContent = "No file open";
    setSaveState("");
    $("#saveBtn").disabled = true;
    updateRunButton();
    updateEmptyState();
  }

  // Returns true when the file is safely stored.
  async function saveFile({ quiet = false } = {}) {
    if (!state.file) return true;
    if (state.saving) return state.saving;
    const p = state.project;
    const file = state.file;
    const content = state.editor.get();
    setSaveState("saving");
    state.saving = (async () => {
      try {
        const out = await api("PUT", `/api/projects/${p.projectId}/files/${encodeURIComponent(file.name)}`, {
          body: content, headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
        // Only clear "unsaved" if nothing was typed while the save was in flight.
        if (state.file === file && state.editor.get() === content) { state.dirty = false; setSaveState("saved"); }
        else if (state.file === file) setSaveState("dirty");
        if (!quiet) status(`Saved ${out.name} (${out.bytes} bytes)`, "ok");
        const f = state.files.find((x) => x.name === file.name);
        if (f) { f.size = out.bytes; f.lastModified = new Date().toISOString(); }
        return true;
      } catch (e) {
        setSaveState("dirty");
        status(`Could not save: ${e.message}`, "err");
        return false;
      } finally {
        state.saving = null;
      }
    })();
    return state.saving;
  }

  async function newFile() {
    if (!state.project) return createProject();
    if (!(await keepChanges())) return;
    const lang = state.project.language === "javascript" ? "js" : "py";
    const v = await modal("New file", [{
      name: "name", label: "File name", required: true, value: `untitled.${lang}`, pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]{0,99}",
      patternHint: "Letters, numbers, dot, dash and underscore only", hint: "End it with .py for Python or .js for JavaScript to be able to run it.",
    }], "Create file");
    if (!v?.name) return;
    if (state.files.some((f) => f.name === v.name)) { status(`${v.name} already exists - opening it`); return openFile(v.name, { skipSave: true }); }
    try {
      await api("PUT", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(v.name)}`, {
        body: "", headers: { "Content-Type": "text/plain" },
      });
      await loadFiles();
      if (TEXT_EXT.has(extOf(v.name))) await openFile(v.name, { skipSave: true });
      status(`Created ${v.name}`, "ok");
    } catch (e) { status(e.message, "err"); }
  }

  const safeName = (n) => n.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100) || "upload.bin";

  // Upload a file from the computer, then open it so Run runs the uploaded code.
  async function uploadFile(file) {
    if (!file || !state.project) return;
    if (file.size > 5 * 1024 * 1024) { status("Files must be 5 MB or smaller", "err"); return; }
    const name = safeName(file.name);
    const exists = state.files.some((f) => f.name === name);
    if (exists) {
      const v = await modal(`Replace ${name}?`, [{ html: el("p", { class: "muted" }, `This project already has a file called ${name}. Uploading replaces it with the file from your computer.`) }], "Replace");
      if (!v) return;
    }
    if (state.file?.name !== name && !(await keepChanges())) return;
    status(`Uploading ${name}…`);
    try {
      await api("PUT", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}`, {
        body: file, headers: { "Content-Type": file.type || "application/octet-stream" },
      });
      await loadFiles();
      if (TEXT_EXT.has(extOf(name))) {
        state.dirty = false;
        await openFile(name, { skipSave: true });
      }
      status(`Uploaded ${name} (${file.size} bytes)${RUNNABLE[extOf(name)] ? " - press Run to run it" : ""}`, "ok");
    } catch (e) { status(e.message, "err"); }
  }

  async function downloadFile(name) {
    try {
      if (state.file?.name === name && state.dirty) await saveFile({ quiet: true });
      const r = await api("GET", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}?download=1`, { raw: true });
      const url = URL.createObjectURL(await r.blob());
      const a = el("a", { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      status(`Downloaded ${name}`, "ok");
    } catch (e) { status(e.message, "err"); }
  }

  async function deleteFile(name) {
    const v = await modal(`Delete ${name}?`, [{ html: el("p", { class: "muted" }, "The file is deleted from this project.") }], "Delete file", { danger: true });
    if (!v) return;
    try {
      await api("DELETE", `/api/projects/${state.project.projectId}/files/${encodeURIComponent(name)}`);
      if (state.file?.name === name) { state.dirty = false; closeEditor(); }
      status(`Deleted ${name}`, "ok");
      await loadFiles();
    } catch (e) { status(e.message, "err"); }
  }

  // ---------------------------------------------------------------- run (API Gateway -> Lambda)
  async function runFile() {
    if (!state.file || state.running) return;
    const language = RUNNABLE[extOf(state.file.name)];
    if (!language) { status("Only .py and .js files can be run", "err"); return; }
    const code = state.editor.get(); // exactly what is on screen
    if (!code.trim()) { status("The file is empty - type some code first", "err"); return; }

    let stdin = $("#stdinBox").value;
    if (!stdin.trim() && READS_INPUT[language].test(stripComments(code, language))) {
      const asks = (stripComments(code, language).match(/(^|[^\w.])input\s*\(/g) || []).length;
      const v = await modal("Your program asks for input", [
        { html: el("p", { class: "muted" }, "Type the values it should read, one per line, in order. They are also kept in the Input box under the editor, so the next run uses them too.") },
        { name: "stdin", label: "Input", type: "textarea", rows: Math.min(8, Math.max(3, asks + 1)), max: 20000, mono: true },
      ], "▶ Run", { alt: "Run without input" });
      if (!v) return;
      if (!v.__alt) { stdin = v.stdin; $("#stdinBox").value = stdin; }
    }
    if (stdin && !stdin.endsWith("\n")) stdin += "\n";

    const name = state.file.name;
    if (state.dirty) saveFile({ quiet: true }); // keep the cloud copy in step; the run does not wait for it
    const out = $("#outputPanel");
    switchPanel("output");
    out.replaceChildren(el("span", { class: "info" }, `▶ Running ${name} on AWS Lambda…\n`));
    state.running = true; updateRunButton();
    const t0 = performance.now();
    const url = state.cfg.localDev ? `/api/local-run/${language}` : `${state.cfg.runApiUrl}/run/${language}`;
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await idToken()}` },
        body: JSON.stringify({ code, stdin, projectId: state.project.projectId }),
      });
      const total = Math.round(performance.now() - t0);
      activity("POST", url, r.status, total);
      const res = await r.json().catch(() => ({}));
      if (r.status === 429) throw new Error("Too many runs at once - wait a second and try again");
      if (r.status === 401) throw new Error("Your session expired - sign out and sign in again");
      if (!r.ok) throw new Error(res.error || res.message || `Run API returned ${r.status}`);
      const parts = [el("span", { class: "info" }, `▶ ${name} · ${res.runtime}${stdin ? " · with input" : ""}\n\n`)];
      if (res.stdout) parts.push(el("span", {}, res.stdout));
      if (res.stderr) parts.push(el("span", { class: "err" }, (res.stdout && !res.stdout.endsWith("\n") ? "\n" : "") + res.stderr));
      if (!res.stdout && !res.stderr) parts.push(el("span", { class: "info" }, "(The program finished without printing anything.)"));
      if (/EOFError|EOF when reading a line/.test(res.stderr || "")) {
        parts.push(el("span", { class: "hint" }, "\n\nTip: your program called input() but there was no (more) input. Type the values in the Input box on the right, one per line, and run again."));
      }
      parts.push(el("span", { class: res.exitCode === 0 ? "ok" : "err" },
        `\n\n[exit code ${res.exitCode}${res.timedOut ? ", stopped after the time limit" : ""} · ${res.durationMs} ms in Lambda · ${total} ms total]`));
      out.replaceChildren(...parts);
      status(res.exitCode === 0 ? `${name} ran successfully` : `${name} finished with an error (exit code ${res.exitCode})`, res.exitCode === 0 ? "ok" : "err");
    } catch (e) {
      out.append(el("span", { class: "err" }, `Error: ${e.message}`));
      status(e.message, "err");
    } finally {
      state.running = false; updateRunButton();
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
    if (!state.editorReady) {
      state.editorReady = loadEditor().then((ed) => {
        state.editor = ed;
        $("#editorLoading").classList.add("hidden");
        if (!state.file) closeEditor();
        return ed;
      });
    }
    status("Loading your projects…");
    try {
      await loadProjects();
      status(state.projects.length ? "Ready" : "Welcome! Create a project to start coding.", "ok");
    } catch (e) { status(e.message, "err"); }
  }

  function servicesModal() {
    const rows = [
      ["IAM", "Least-privilege roles for EC2 & Lambda; Admin / Developer / Auditor team roles; MFA on sign-in"],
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

  function wireDragDrop() {
    const ws = $("#workspace");
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    ws.addEventListener("dragenter", (e) => { if (!hasFiles(e) || !state.project) return; e.preventDefault(); depth++; $("#dropZone").classList.remove("hidden"); });
    ws.addEventListener("dragover", (e) => { if (hasFiles(e) && state.project) e.preventDefault(); });
    ws.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; $("#dropZone").classList.add("hidden"); } });
    ws.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; $("#dropZone").classList.add("hidden");
      if (state.project && e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
    });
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
      $("#authSubmit").textContent = authMode === "signup" ? "Creating account…" : "Signing in…";
      try {
        if (authMode === "signup") await signUp($("#authName").value.trim(), email, password);
        else await signIn(email, password);
        $("#authPassword").value = "";
        await showApp();
      } catch (err) {
        $("#authError").textContent = /Incorrect username or password/i.test(err.message) ? "Wrong email or password." : err.message;
      } finally {
        $("#authSubmit").disabled = false;
        setAuthMode(authMode);
      }
    });
    $("#logoutBtn").addEventListener("click", async () => { if (await keepChanges()) signOut(); });
    $("#newProjectBtn").addEventListener("click", createProject);
    $("#emptyNewBtn").addEventListener("click", () => (state.project ? newFile() : createProject()));
    $("#editProjectBtn").addEventListener("click", editProject);
    $("#deleteProjectBtn").addEventListener("click", deleteProject);
    $("#newFileBtn").addEventListener("click", newFile);
    $("#uploadInput").addEventListener("change", (e) => { uploadFile(e.target.files[0]); e.target.value = ""; });
    $("#saveBtn").addEventListener("click", () => saveFile());
    $("#runBtn").addEventListener("click", runFile);
    $("#clearOutBtn").addEventListener("click", () => { $("#outputPanel").replaceChildren(); switchPanel("output"); });
    $("#servicesBtn").addEventListener("click", servicesModal);
    // Capture phase, so the shortcuts work the same inside and outside the editor (and fire once).
    window.addEventListener("keydown", (e) => {
      if (!$("#modal").classList.contains("hidden")) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") { e.preventDefault(); e.stopPropagation(); saveFile(); }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); runFile(); }
    }, true);
    window.addEventListener("beforeunload", (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ""; } });
    wireDragDrop();
  }

  async function boot() {
    wire();
    try {
      const r = await fetch("/api/config", { cache: "no-store" });
      state.cfg = await r.json();
    } catch {
      status("Cannot reach the server. Check your connection and reload.", "err");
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
