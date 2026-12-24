"use strict";
// Fleet dashboard. `npm run build` compiles this (tsc, strict) to fleetd/web/app.js,
// which is committed so installing fleetd needs no Node. Edit this file, not app.js.
// Plain script (no modules / bundler) so fleetd can serve it as a static file.
const REFRESH_MS = 5000;
const WRITE_HEADER = "X-Fleet-Request";
// ---------------------------------------------------------------- types
const STATES = ["needs_input", "working", "failed", "done", "idle", "stopped", "unknown", "ended"];
const AWAKE_MODES = ["off", "ac", "always"];
const GROUPS = [
    ["needs_input", "Cần bạn trả lời"], ["working", "Đang chạy"], ["failed", "Lỗi"],
    ["done", "Xong"], ["idle", "Idle"], ["stopped", "Đã dừng"], ["unknown", "Khác"],
    ["ended", "Lịch sử (đã đóng)"],
];
const STATE_LABEL = {
    needs_input: "Cần input", working: "Đang chạy", failed: "Lỗi", done: "Xong",
    idle: "Idle", stopped: "Đã dừng", unknown: "?", ended: "Đã đóng",
};
const NOTIFY_ON = new Set(["needs_input", "done", "failed"]);
const ROLE_LABEL = { user: "Bạn", assistant: "Claude", tool: "công cụ" };
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v) => (isObj(v) ? v : {});
const str = (v) => (typeof v === "string" ? v : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v) => v === true;
const list = (v) => (Array.isArray(v) ? v : []);
const STATE_SET = new Set(STATES);
const isState = (v) => STATE_SET.has(v);
const isRole = (v) => v === "user" || v === "assistant" || v === "tool";
function parseSession(v) {
    const o = obj(v);
    return {
        id: str(o.id) ?? "", sessionId: str(o.sessionId), name: str(o.name), cwd: str(o.cwd),
        kind: str(o.kind), state: isState(o.state) ? o.state : "unknown", rawState: str(o.rawState),
        pid: num(o.pid), startedAt: num(o.startedAt), updatedAt: str(o.updatedAt),
        lastPrompt: str(o.lastPrompt), lastReply: str(o.lastReply), costUSD: num(o.costUSD),
        gitBranch: str(o.gitBranch), detail: str(o.detail), result: str(o.result), live: bool(o.live),
    };
}
const AWAKE_SET = new Set(AWAKE_MODES);
const isAwakeMode = (v) => AWAKE_SET.has(v);
function parseHealth(h, b) {
    const a = isObj(h.awake) ? h.awake : null;
    // one label per holding process: "fleetd", "homecam.supervisor", "claude", "backupd"…
    const holders = [...new Set(list(h.holders).flatMap((x) => {
            const o = obj(x);
            const label = str(o.owner) ?? str(o.process);
            return label ? [label] : [];
        }))];
    return {
        battery: { percent: num(b.percent), onAC: bool(b.onAc) },
        sleepPrevented: bool(h.sleepPrevented),
        holders,
        awake: a && isAwakeMode(a.mode) ? { mode: a.mode, active: bool(a.active) } : null,
    };
}
function parseMachine(v) {
    const o = obj(v);
    const h = isObj(o.health) ? o.health : null;
    const b = obj(h?.battery);
    return {
        machine: str(o.machine) ?? "?", label: str(o.label) ?? str(o.machine) ?? "?",
        online: bool(o.online), lastSeen: num(o.lastSeen), claudeVersion: str(o.claudeVersion),
        apiLevel: num(o.apiLevel) ?? 0, isSelf: bool(o.isSelf), appVersion: str(o.appVersion),
        health: h ? parseHealth(h, b) : null,
        sessions: list(o.sessions).map(parseSession), history: list(o.history).map(parseSession),
        error: str(o.error),
    };
}
const parseFleet = (v) => ({ machines: list(obj(v).machines).map(parseMachine), webVersion: str(obj(v).webVersion) ?? "" });
const SAFE_HREF = /^(https?:|mailto:)/i;
function parseInlines(v) {
    return list(v).flatMap((x) => {
        const o = obj(x);
        const text = str(o.text) ?? "";
        switch (o.type) {
            case "text":
            case "code": return [{ type: o.type, text }];
            case "strong":
            case "em": return [{ type: o.type, children: parseInlines(o.children) }];
            case "link": {
                const href = str(o.href);
                const children = parseInlines(o.children);
                // fleetd already drops unsafe schemes; an old or odd peer must not get past here either.
                return href && SAFE_HREF.test(href) ? [{ type: "link", href, children }] : children;
            }
            default: return text ? [{ type: "text", text }] : [];
        }
    });
}
const parseAlign = (v) => (v === "left" || v === "center" || v === "right" ? v : null);
function parseBlocks(v) {
    return list(v).flatMap((x) => {
        const o = obj(x);
        switch (o.type) {
            case "heading": return [{ type: "heading", level: Math.min(6, Math.max(1, num(o.level) ?? 3)), inlines: parseInlines(o.inlines) }];
            case "paragraph": return [{ type: "paragraph", inlines: parseInlines(o.inlines) }];
            case "code": return [{ type: "code", lang: str(o.lang), text: str(o.text) ?? "" }];
            case "list": return [{ type: "list", ordered: bool(o.ordered), start: num(o.start), items: list(o.items).map(parseBlocks) }];
            case "quote": return [{ type: "quote", children: parseBlocks(o.children) }];
            case "table": return [{
                    type: "table", align: list(o.align).map(parseAlign), header: list(o.header).map(parseInlines),
                    rows: list(o.rows).map((r) => list(r).map(parseInlines)),
                }];
            case "rule": return [{ type: "rule" }];
            default: return [];
        }
    });
}
const parseTodoStatus = (v) => (v === "in_progress" || v === "completed" ? v : "pending");
function parseTool(v) {
    if (!isObj(v))
        return null;
    return {
        name: str(v.name) ?? "tool", detail: str(v.detail), result: str(v.result), isError: bool(v.isError),
        questions: list(v.questions).flatMap((q) => {
            const o = obj(q);
            const question = str(o.question);
            return question ? [{ question, header: str(o.header), options: list(o.options).flatMap((x) => str(x) ?? []) }] : [];
        }),
        todos: list(v.todos).flatMap((t) => {
            const o = obj(t);
            const content = str(o.content);
            return content ? [{ content, status: parseTodoStatus(o.status) }] : [];
        }),
        plan: Array.isArray(v.plan) ? parseBlocks(v.plan) : null,
    };
}
function parseMessages(v) {
    return list(obj(v).messages).flatMap((m) => {
        const o = obj(m);
        const text = str(o.text);
        const blocks = Array.isArray(o.blocks) ? parseBlocks(o.blocks) : null;
        return isRole(o.role) && text !== null
            ? [{ id: str(o.id), role: o.role, text, ts: str(o.ts), blocks, tool: parseTool(o.tool) }] : [];
    });
}
const PROMPT_KINDS = new Set(["plan", "permission", "question", "menu"]);
const isPromptKind = (v) => PROMPT_KINDS.has(v);
const MODES = new Set(["default", "manual", "auto", "acceptEdits", "plan", "bypassPermissions", "dontAsk"]);
const isMode = (v) => MODES.has(v);
function parsePrompt(v) {
    if (!isObj(v) || !isPromptKind(v.kind))
        return null;
    const options = list(v.options).flatMap((x) => {
        const o = obj(x);
        const key = str(o.key);
        const label = str(o.label);
        return key && label ? [{ key, label, detail: str(o.detail), needsText: bool(o.needsText), selected: bool(o.selected) }] : [];
    });
    return options.length ? { kind: v.kind, title: str(v.title) ?? "", body: str(v.body), options } : null;
}
function parseScreen(v) {
    const o = obj(v);
    return { text: str(o.text) ?? "", mode: isMode(o.mode) ? o.mode : null, prompt: parsePrompt(o.prompt) };
}
function parseTranscript(v) {
    const o = obj(v);
    return { version: str(o.version) ?? "", unchanged: bool(o.unchanged), model: str(o.model),
        contextTokens: num(o.contextTokens), messages: parseMessages(v) };
}
function parseAction(v) {
    const o = obj(v);
    return { id: str(o.id), action: str(o.action) ?? "", output: str(o.output) ?? "" };
}
// ---------------------------------------------------------------- DOM helpers
function el(id, type) {
    const e = document.getElementById(id);
    if (!(e instanceof type))
        throw new Error(`#${id} missing or not a ${type.name}`);
    return e;
}
function h(tag, attrs = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false)
            continue;
        if (typeof v === "function")
            node.addEventListener(k.slice(2), v);
        else if (k === "class")
            node.className = String(v);
        else
            node.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) {
        if (kid == null || kid === false)
            continue;
        node.append(kid instanceof Node ? kid : String(kid));
    }
    return node;
}
const store = {
    get(k, d) { try {
        return localStorage.getItem(k) ?? d;
    }
    catch {
        return d;
    } },
    set(k, v) { try {
        localStorage.setItem(k, v);
    }
    catch { /* private mode */ } },
};
function ago(t) {
    if (t == null)
        return "";
    const ms = typeof t === "number" ? (t < 1e12 ? t * 1000 : t) : Date.parse(t);
    if (!ms)
        return "";
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60)
        return "vừa xong";
    if (s < 3600)
        return `${Math.floor(s / 60)} phút trước`;
    if (s < 86400)
        return `${Math.floor(s / 3600)} giờ trước`;
    return `${Math.floor(s / 86400)} ngày trước`;
}
const shortPath = (p) => (p ?? "").replace(/^\/Users\/[^/]+/, "~");
/** For cards: "~/Documents/code/app/.claude/worktrees/feat-x" -> "~/…/app ⎇wt feat-x". */
function compactPath(p) {
    const s = shortPath(p);
    const wt = s.match(/^(.*)\/\.claude\/worktrees\/([^/]+)$/);
    const base = wt?.[1] ?? s;
    const parts = base.split("/");
    const head = parts.length > 3 ? `~/…/${parts.slice(-1).join("/")}` : base;
    return wt?.[2] ? `${head} ⎇wt ${wt[2]}` : head;
}
const timeOf = (s) => Date.parse(s.updatedAt ?? "") || s.startedAt || 0;
let toastTimer = 0;
function toast(msg, isError = false) {
    const t = el("toast", HTMLDivElement);
    t.textContent = msg;
    t.classList.toggle("error", isError);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { t.hidden = true; }, isError ? 7000 : 3500);
}
// ---------------------------------------------------------------- API
class Unauthorized extends Error {
}
async function api(path, init = {}) {
    const r = await fetch(path, { credentials: "same-origin", ...init });
    if (r.status === 401) {
        showLogin();
        throw new Unauthorized("unauthorized");
    }
    const body = await r.json().catch(() => null);
    if (!r.ok)
        throw new Error(str(obj(body).detail) ?? `${r.status} ${r.statusText}`);
    return body;
}
async function send(method, path, body) {
    const headers = { [WRITE_HEADER]: "1" };
    if (body)
        headers["Content-Type"] = "application/json";
    return api(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
}
async function write(method, path, body) {
    return parseAction(await send(method, path, body));
}
const mpath = (machine) => `/api/m/${encodeURIComponent(machine)}/sessions`;
// ---------------------------------------------------------------- attachments
// Like Claude Code's own pasted images: the file is saved on the machine that runs the
// session and its path goes into the message, so Claude reads it with its Read tool.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // fleetd/uploads.py MAX_UPLOAD_BYTES
class Attachments {
    chips;
    picker;
    busyNote;
    files = [];
    constructor(chips, picker, busyNote) {
        this.chips = chips;
        this.picker = picker;
        this.busyNote = busyNote;
    }
    add(files) {
        for (const f of files) {
            if (f.size > MAX_UPLOAD_BYTES) {
                toast(`"${f.name}" quá lớn (${size(f.size)}, tối đa ${size(MAX_UPLOAD_BYTES)}).`, true);
                continue;
            }
            this.files.push(f);
        }
        this.render();
    }
    clear() { this.files = []; this.picker.value = ""; this.render(); }
    get isEmpty() { return !this.files.length; }
    /** Upload every file to `machine`; returns their saved paths, or throws naming the file that failed. */
    async upload(machine) {
        const paths = [];
        for (const [k, f] of this.files.entries()) {
            this.busyNote.textContent = `Đang tải lên ${k + 1}/${this.files.length}: ${f.name}…`;
            try {
                paths.push(await uploadFile(machine, f));
            }
            catch (err) {
                if (err instanceof Unauthorized)
                    throw err;
                throw new Error(`tải "${f.name}" lên thất bại: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return paths;
    }
    render() {
        this.chips.hidden = !this.files.length;
        this.chips.replaceChildren(...this.files.map((f, k) => h("span", { class: "chip" }, h("span", { class: "chip-name", title: f.name }, f.name || "file"), h("span", { class: "muted" }, size(f.size)), h("button", { type: "button", class: "ghost", "aria-label": `Bỏ ${f.name}`, onclick: () => {
                this.files.splice(k, 1);
                this.render();
            } }, "✕"))));
    }
}
/** Save `f` on `machine`, where the session runs; returns its path there. */
async function uploadFile(machine, f) {
    const saved = obj(await api(`/api/m/${encodeURIComponent(machine)}/uploads?name=${encodeURIComponent(f.name || "file")}`, {
        method: "POST", headers: { [WRITE_HEADER]: "1", "Content-Type": "application/octet-stream" }, body: f,
    }));
    const path = str(saved.path);
    if (!path)
        throw new Error("máy đích không trả về đường dẫn");
    return path;
}
function size(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
/** The message as Claude Code's CLI would send it: text, then one attached path per line. */
const withPaths = (text, paths) => (paths.length ? `${text}\n\n${paths.join("\n")}` : text);
/** 📎 button, paste and drag-and-drop for one form. */
function wireAttachments(prefix, target, text, noteId) {
    const picker = el(`${prefix}-file`, HTMLInputElement);
    const files = new Attachments(el(`${prefix}-files`, HTMLDivElement), picker, el(noteId, HTMLSpanElement));
    el(`${prefix}-attach`, HTMLButtonElement).addEventListener("click", () => picker.click());
    picker.addEventListener("change", () => { files.add(picker.files ?? []); picker.value = ""; });
    text.addEventListener("paste", (e) => {
        const pasted = e.clipboardData?.files;
        if (!pasted?.length)
            return;
        files.add(pasted);
        // A copied image also carries text (its name/URL): keep only the file.
        e.preventDefault();
    });
    target.addEventListener("dragover", (e) => {
        if (!e.dataTransfer?.types.includes("Files"))
            return;
        e.preventDefault();
        target.classList.add("dropping");
    });
    target.addEventListener("dragleave", () => target.classList.remove("dropping"));
    target.addEventListener("drop", (e) => {
        target.classList.remove("dropping");
        if (!e.dataTransfer?.files.length)
            return;
        e.preventDefault();
        files.add(e.dataTransfer.files);
    });
    return files;
}
let messageFiles = null;
let sessionFiles = null;
// ---------------------------------------------------------------- state
let fleet = null;
let prevStates = null;
let drawer = null;
let timer = 0;
// ---------------------------------------------------------------- login
function showLogin() {
    clearInterval(timer);
    timer = 0;
    el("app", HTMLDivElement).hidden = true;
    el("login", HTMLDivElement).hidden = false;
    el("token", HTMLInputElement).focus();
}
async function login(e) {
    e.preventDefault();
    const err = el("login-error", HTMLParagraphElement);
    err.hidden = true;
    const r = await fetch("/api/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: el("token", HTMLInputElement).value }),
    });
    if (!r.ok) {
        err.textContent = "Sai token.";
        err.hidden = false;
        return;
    }
    el("token", HTMLInputElement).value = "";
    start();
}
// ---------------------------------------------------------------- data
function rows() {
    const showHist = el("show-history", HTMLInputElement).checked;
    const q = el("q", HTMLInputElement).value.trim().toLowerCase();
    const out = (fleet?.machines ?? []).flatMap((m) => [...m.sessions, ...(showHist ? m.history : [])].map((s) => ({ ...s, machine: m.machine, mlabel: m.label, stale: !m.online })));
    if (!q)
        return out;
    return out.filter((s) => [s.name, s.cwd, s.lastPrompt, s.detail, s.mlabel, s.id]
        .some((v) => (v ?? "").toLowerCase().includes(q)));
}
function notifyChanges(f) {
    const cur = new Map();
    for (const m of f.machines) {
        if (!m.online)
            continue;
        for (const s of m.sessions)
            cur.set(`${m.machine}/${s.id}`, { s, m });
    }
    if (prevStates && "Notification" in window && Notification.permission === "granted") {
        for (const [k, { s, m }] of cur) {
            const before = prevStates.get(k);
            if (before && before !== s.state && NOTIFY_ON.has(s.state)) {
                new Notification(`${m.label}: ${STATE_LABEL[s.state]}`, {
                    body: `${s.name ?? s.id}\n${s.detail ?? s.lastReply ?? ""}`.slice(0, 180), tag: k,
                });
            }
        }
    }
    prevStates = new Map([...cur].map(([k, v]) => [k, v.s.state]));
}
/** "#s=<machine>/<id>" (used by Fleet.app's menu and notifications) opens that session once. */
function focusFromHash(f) {
    const m = location.hash.match(/^#s=([^/]+)\/(.+)$/);
    if (!m)
        return;
    history.replaceState(null, "", location.pathname); // consume it first: a bad hash must not stick
    let machine = "", id = "";
    try {
        [machine, id] = [decodeURIComponent(m[1] ?? ""), decodeURIComponent(m[2] ?? "")];
    }
    catch {
        return; // malformed %-escape
    }
    const mach = f.machines.find((x) => x.machine === machine);
    const s = mach && [...mach.sessions, ...mach.history].find((x) => x.id === id || x.sessionId === id);
    if (mach && s)
        openDrawer({ ...s, machine: mach.machine, mlabel: mach.label, stale: !mach.online });
}
async function refresh() {
    try {
        const f = parseFleet(await api("/api/fleet"));
        reloadIfOutdated(f.webVersion);
        fleet = f;
        notifyChanges(f);
        render();
        focusFromHash(f);
        el("updated", HTMLSpanElement).textContent = `cập nhật ${new Date().toLocaleTimeString("vi-VN")}`;
    }
    catch (e) {
        if (!(e instanceof Unauthorized))
            el("updated", HTMLSpanElement).textContent = `lỗi: ${String(e)}`;
    }
}
// ---------------------------------------------------------------- reload after an update
// fleetd serves a new page after an update, but an open tab, and above all the iPhone
// app (iOS keeps it in memory for days), keeps running the old script. Reload as soon as
// nothing typed would be lost; until then each poll tries again.
const PAGE_VERSION = document.querySelector('meta[name="fleet-web-version"]')?.content ?? "";
const RELOADED_FOR_KEY = "fleet.reloadedFor";
function reloadIfOutdated(serverVersion) {
    if (!PAGE_VERSION || !serverVersion || serverVersion === PAGE_VERSION)
        return;
    // Already reloaded for this version and still different (a proxy serving an old page): stop, never loop.
    if (store.get(RELOADED_FOR_KEY, "") === serverVersion)
        return;
    if (hasUnsavedInput())
        return;
    store.set(RELOADED_FOR_KEY, serverVersion);
    // Reopen the session being read after the reload (focusFromHash consumes this).
    const open = drawer?.row;
    if (open)
        history.replaceState(null, "", `#s=${encodeURIComponent(open.machine)}/${encodeURIComponent(open.id)}`);
    location.reload();
}
function hasUnsavedInput() {
    const dialogOpen = !el("modal", HTMLDivElement).hidden || !el("handoff", HTMLDivElement).hidden;
    const draft = el("d-text", HTMLTextAreaElement).value.trim() !== "";
    const files = !(messageFiles?.isEmpty ?? true) || !(sessionFiles?.isEmpty ?? true);
    return dialogOpen || draft || files;
}
// ---------------------------------------------------------------- render: list
const AWAKE_LABEL = { off: "Tắt", ac: "Khi cắm sạc", always: "Luôn luôn" };
/** "giữ thức bởi …" line plus warnings, so you know whether the Mac stays reachable. */
function awakeLine(m) {
    const hl = m.health;
    if (!m.online || !hl)
        return null;
    const warn = [];
    if (hl.awake?.mode === "ac" && !hl.battery.onAC)
        warn.push("đang chạy pin: chế độ 'Khi cắm sạc' không có tác dụng");
    if (hl.awake && hl.awake.mode !== "off" && !hl.awake.active)
        warn.push("caffeinate không chạy được");
    const who = hl.holders.length ? `giữ thức bởi: ${hl.holders.join(", ")}` : "⚠ có thể ngủ khi rảnh";
    return h("div", { class: `awake${hl.holders.length ? "" : " warn"}` }, [who, ...warn].join(" · "));
}
function awakeSelect(m) {
    const a = m.health?.awake;
    if (!m.online || !a)
        return null;
    const sel = h("select", { "aria-label": `Giữ ${m.label} thức` }, AWAKE_MODES.map((mode) => h("option", { value: mode, selected: mode === a.mode }, AWAKE_LABEL[mode])));
    sel.addEventListener("change", () => {
        const mode = sel.value;
        if (!isAwakeMode(mode))
            return;
        void act(`Giữ thức (${m.label})`, () => setAwake(m.machine, mode));
    });
    return h("label", { class: "awake-select" }, "Giữ thức ", sel);
}
async function setAwake(machine, mode) {
    const r = obj(await api(`/api/m/${encodeURIComponent(machine)}/awake`, {
        method: "POST", headers: { [WRITE_HEADER]: "1", "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
    }));
    return { id: null, action: "awake", output: bool(r.active) ? "đang giữ thức" : "không giữ thức" };
}
/** A peer whose fleetd is older than the one serving this page lacks newer buttons. */
function outdatedLine(m, selfLevel) {
    if (!m.online || m.isSelf || m.apiLevel >= selfLevel)
        return null;
    return h("div", { class: "awake warn" }, "⚠ Fleet bản cũ — bấm 'Cập nhật tất cả máy' hoặc cập nhật Fleet trên máy này");
}
function renderMachines(f) {
    const box = el("machines", HTMLElement);
    const selfLevel = f.machines.find((m) => m.isSelf)?.apiLevel ?? 0;
    box.replaceChildren(...f.machines.map((m) => {
        const bits = [];
        if (!m.online)
            bits.push(`offline · lần cuối ${ago(m.lastSeen) || "chưa từng"}`);
        else {
            bits.push(`${m.sessions.length} session`);
            const b = m.health?.battery;
            if (b?.percent != null)
                bits.push(`pin ${b.percent}%${b.onAC ? " ⚡" : ""}`);
            if (m.claudeVersion)
                bits.push(`Claude ${m.claudeVersion.replace(" (Claude Code)", "")}`);
            bits.push(m.appVersion ? `Fleet ${m.appVersion}` : "Fleet (chưa cài app)");
        }
        if (m.error)
            bits.push(m.error);
        return h("div", { class: `machine${m.online ? "" : " offline"}`, title: m.error ?? "" }, h("span", { class: "dot" }), h("div", { class: "machine-body" }, h("div", { class: "machine-head" }, h("b", {}, m.label), awakeSelect(m)), h("div", { class: "muted" }, bits.join(" · ")), awakeLine(m), outdatedLine(m, selfLevel)));
    }), ...updateAllButton(f));
}
/** Ask every online machine to update itself (Fleet.app picks the request up). */
function updateAllButton(f) {
    const targets = f.machines.filter((m) => m.online);
    if (!targets.length)
        return [];
    const btn = h("button", { class: "ghost update-all" }, "↻ Cập nhật tất cả máy");
    btn.addEventListener("click", () => { void updateAll(btn, targets); });
    return [btn];
}
async function updateAll(btn, targets) {
    btn.disabled = true;
    const results = await Promise.allSettled(targets.map(async (m) => {
        const r = obj(await send("POST", `/api/m/${encodeURIComponent(m.machine)}/update`));
        return { label: m.label, app: bool(r.appManaged) };
    }));
    const ok = results.flatMap((r) => (r.status === "fulfilled" && r.value.app ? [r.value.label] : []));
    const noApp = results.flatMap((r) => (r.status === "fulfilled" && !r.value.app ? [r.value.label] : []));
    // a rejected call carries the server's explanation (e.g. "… đang chạy Fleet bản cũ …")
    const errors = results.flatMap((r) => r.status === "rejected" && !(r.reason instanceof Unauthorized)
        ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []);
    const parts = [
        ok.length ? `Đang cập nhật: ${ok.join(", ")}` : "",
        noApp.length ? `Chưa cài app (cập nhật bằng tay): ${noApp.join(", ")}` : "",
        ...errors,
    ].filter(Boolean);
    toast(parts.join(" · ") || "Không có máy nào để cập nhật", errors.length > 0);
    btn.disabled = false;
}
function card(s) {
    const active = s.state === "working" || s.state === "needs_input";
    const line = active ? (s.detail ?? s.lastReply ?? s.lastPrompt) : (s.result ?? s.detail ?? s.lastReply ?? s.lastPrompt);
    const kind = s.kind === "background" ? "bg" : s.kind === "history" ? null : s.kind;
    return h("button", { class: `card${s.stale ? " stale" : ""}`, onclick: () => openDrawer(s) }, h("div", { class: "row" }, h("span", { class: "name" }, s.name ?? s.id), h("span", { class: `badge st-${s.state}` }, s.state === "unknown" ? (s.rawState ?? "?") : STATE_LABEL[s.state]), h("span", { class: "badge m" }, s.mlabel)), line ? h("div", { class: "line" }, line) : null, h("div", { class: "muted", title: shortPath(s.cwd) }, [compactPath(s.cwd), s.gitBranch && s.gitBranch !== "HEAD" ? `⎇ ${s.gitBranch}` : null, kind,
        ago(s.updatedAt ?? s.startedAt)].filter(Boolean).join(" · ")));
}
function render() {
    if (!fleet)
        return;
    renderMachines(fleet);
    const all = rows();
    const sections = GROUPS.flatMap(([key, label]) => {
        const items = all.filter((s) => s.state === key).sort((a, b) => timeOf(b) - timeOf(a));
        return items.length ? [h("section", { class: "group" }, h("h2", {}, label, h("span", { class: "n" }, items.length)), h("div", { class: "cards" }, items.map(card)))] : [];
    });
    el("groups", HTMLElement).replaceChildren(...(sections.length ? sections : [h("p", { class: "empty" }, "Không có session nào.")]));
    if (drawer) {
        const cur = drawer;
        const fresh = all.find((s) => s.machine === cur.row.machine && s.id === cur.row.id)
            ?? all.find((s) => s.machine === cur.row.machine && cur.row.sessionId != null && s.sessionId === cur.row.sessionId);
        if (fresh) {
            const stateChanged = fresh.state !== cur.row.state;
            cur.row = fresh;
            renderDrawerHead();
            if (stateChanged && live?.loaded && cur.tab === "transcript")
                renderConversation(live, false); // the "working" line
        }
    }
}
// ---------------------------------------------------------------- render: drawer
function copyBtn(label, text) {
    const b = h("button", { title: text }, label);
    b.addEventListener("click", () => { void copy(b, label, text); });
    return b;
}
async function copy(b, label, text) {
    try {
        await navigator.clipboard.writeText(text);
        b.textContent = "Đã copy ✓";
    }
    catch {
        window.prompt("Copy lệnh này:", text);
    }
    window.setTimeout(() => { b.textContent = label; }, 1500);
}
/** Run a lifecycle action from the drawer; refreshes the list afterwards. */
async function act(label, run, confirmText) {
    if (confirmText && !window.confirm(confirmText))
        return;
    try {
        const r = await run();
        toast(`${label}: xong${r.output ? ` — ${r.output}` : ""}`);
        await refresh();
    }
    catch (e) {
        if (!(e instanceof Unauthorized))
            toast(`${label} lỗi: ${e instanceof Error ? e.message : String(e)}`, true);
    }
}
function actionButtons(s) {
    const base = `${mpath(s.machine)}/${encodeURIComponent(s.id)}`;
    const btn = (label, cls, fn) => h("button", { class: cls, onclick: fn, disabled: s.stale }, label);
    if (s.kind !== "background")
        return [];
    const out = [];
    if (s.pid != null)
        out.push(btn("Dừng", "", () => { void act("Dừng", () => write("POST", `${base}/stop`)); }));
    out.push(btn("Restart", "", () => { void act("Restart", () => write("POST", `${base}/respawn`)); }));
    out.push(btn("Xoá", "danger", () => {
        void act("Xoá", () => write("DELETE", base), `Xoá session "${s.name ?? s.id}" khỏi danh sách và xoá worktree của nó?\nHội thoại vẫn được giữ (claude --resume).`);
    }));
    return out;
}
/** Secondary drawer actions behind one button, so the row fits a phone without hidden sideways scrolling. */
function moreMenu(items, isOpen) {
    return h("details", { class: "more", open: isOpen }, h("summary", {}, "Thêm"), h("div", { class: "menu" }, items));
}
function closeMoreMenus(except) {
    for (const d of document.querySelectorAll("details.more[open]")) {
        if (!except || !d.contains(except))
            d.open = false;
    }
}
function renderCompose(s) {
    const form = el("d-compose", HTMLFormElement);
    const note = el("d-compose-note", HTMLSpanElement);
    const forceWrap = el("d-force-wrap", HTMLLabelElement);
    const openInTerminal = s.kind === "interactive" && s.pid != null;
    form.hidden = s.stale || !s.sessionId || openInTerminal || termView !== null;
    forceWrap.hidden = s.state !== "working" || canDrive(s);
    if (canDrive(s)) {
        note.textContent = s.state === "working" ? "Gửi thẳng vào session; Claude đọc khi xong bước đang làm." :
            s.state === "needs_input" ? "Claude đang chờ bạn chọn ở trên." : "Gửi thẳng vào session.";
        return;
    }
    note.textContent = s.state === "working" ? "Session đang chạy dở." :
        s.pid != null ? "Session sẽ được dừng rồi tiếp tục với tin nhắn này." :
            "Session sẽ được mở lại ở chế độ nền với tin nhắn này.";
}
function renderDrawerHead() {
    if (!drawer)
        return;
    const s = drawer.row;
    el("d-title", HTMLHeadingElement).textContent = s.name ?? s.id;
    el("d-meta", HTMLDivElement).textContent = [s.mlabel, STATE_LABEL[s.state], shortPath(s.cwd),
        s.costUSD != null ? `$${s.costUSD.toFixed(2)}` : null,
        live?.model ? live.model.replace(/^claude-/, "") : null,
        live?.contextTokens ? `${Math.round(live.contextTokens / 1000)}k token context` : null,
        ago(s.updatedAt ?? s.startedAt)]
        .filter(Boolean).join(" · ");
    const extras = [];
    if (s.kind === "background")
        extras.push(copyBtn("Copy attach", `claude attach ${s.id}`));
    if (s.sessionId)
        extras.push(copyBtn("Copy resume", `cd ${shortPath(s.cwd)} && claude --resume ${s.sessionId}`));
    extras.push(...handoffButtons(s));
    extras.push(h("a", { href: "https://claude.ai/code", target: "_blank", rel: "noopener" }, "claude.ai/code ↗"));
    el("d-panel", HTMLDivElement).classList.toggle("wide", termView !== null);
    const actions = el("d-actions", HTMLDivElement);
    // Every refresh rebuilds this row; keep the menu open if the user had opened it.
    const isMenuOpen = actions.querySelector("details.more")?.open ?? false;
    actions.replaceChildren(...actionButtons(s), moreMenu(extras, isMenuOpen));
    for (const b of document.querySelectorAll(".tabs button")) {
        b.classList.toggle("active", b.dataset.tab === drawer.tab);
        if (b.dataset.tab === "logs")
            b.hidden = s.kind !== "background";
    }
    renderCompose(s);
    renderControl();
}
function renderInlines(inlines) {
    return inlines.map((i) => {
        switch (i.type) {
            case "text": return document.createTextNode(i.text);
            case "code": return h("code", {}, i.text);
            case "strong": return h("strong", {}, renderInlines(i.children));
            case "em": return h("em", {}, renderInlines(i.children));
            case "link": return h("a", { href: i.href, target: "_blank", rel: "noopener noreferrer" }, renderInlines(i.children));
        }
    });
}
const HEADING_TAGS = ["h3", "h3", "h4", "h5", "h6", "h6"]; // h1/h2 belong to the page
function cell(tag, inlines, align) {
    return h(tag, { style: align ? `text-align:${align}` : null }, renderInlines(inlines));
}
function renderBlock(b) {
    switch (b.type) {
        case "heading": return h(HEADING_TAGS[b.level - 1] ?? "h6", { class: "md-h" }, renderInlines(b.inlines));
        case "paragraph": return h("p", {}, renderInlines(b.inlines));
        case "code": return h("pre", { class: "md-code", "data-lang": b.lang }, h("code", {}, b.text));
        case "list": {
            const items = b.items.map((item) => h("li", {}, renderBlocks(item)));
            return b.ordered ? h("ol", { start: b.start != null && b.start !== 1 ? String(b.start) : null }, items) : h("ul", {}, items);
        }
        case "quote": return h("blockquote", {}, renderBlocks(b.children));
        case "table": return h("div", { class: "md-table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, b.header.map((c, k) => cell("th", c, b.align[k])))), h("tbody", {}, b.rows.map((r) => h("tr", {}, r.map((c, k) => cell("td", c, b.align[k])))))));
        case "rule": return h("hr");
    }
}
function renderBlocks(blocks) {
    return blocks.map(renderBlock);
}
const TODO_MARK = { pending: "☐", in_progress: "◐", completed: "☑" };
const DIFF_TOOLS = new Set(["Edit", "MultiEdit"]);
/** Edit diffs: "- " lines red, "+ " lines green, like the terminal. */
function detailNode(t) {
    if (!t.detail)
        return null;
    if (!DIFF_TOOLS.has(t.name))
        return h("pre", { class: "tool-detail" }, t.detail);
    return h("pre", { class: "tool-detail" }, t.detail.split("\n").map((line) => h("span", {
        class: line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : null,
    }, `${line}\n`)));
}
function toolNode(m) {
    const t = m.tool;
    if (!t)
        return h("div", { class: "msg tool" }, `→ ${m.text}`);
    const mark = t.result === null ? " …" : t.isError ? " ✗" : "";
    const always = [];
    if (t.questions.length) {
        always.push(h("div", { class: "tool-questions" }, t.questions.map((q) => h("div", {}, h("strong", {}, q.question), q.options.length ? h("ul", {}, q.options.map((o) => h("li", {}, o))) : null))));
    }
    if (t.todos.length)
        always.push(h("ul", { class: "todos" }, t.todos.map((td) => h("li", { class: td.status }, `${TODO_MARK[td.status]} ${td.content}`))));
    if (t.plan?.length)
        always.push(h("div", { class: "plan md" }, renderBlocks(t.plan)));
    const output = t.result === null ? h("p", { class: "muted" }, "đang chạy…")
        : h("pre", { class: `tool-result${t.isError ? " error" : ""}` }, t.result || "(không có output)");
    return h("div", { class: `msg tool${t.isError ? " error" : ""}` }, h("details", {}, h("summary", {}, `→ ${m.text}${mark}`), detailNode(t), output), always);
}
function messageNode(m) {
    if (m.role === "tool")
        return toolNode(m);
    const who = h("div", { class: "who" }, `${ROLE_LABEL[m.role]} · ${ago(m.ts)}`);
    // Old fleetd peers send no blocks: keep their plain text.
    if (m.blocks && m.blocks.length)
        return h("div", { class: `msg ${m.role} md` }, who, renderBlocks(m.blocks));
    return h("div", { class: `msg ${m.role}` }, who, m.text);
}
// ---------------------------------------------------------------- live drawer
// The open tab polls its machine: fast while Claude works or a sent message has not
// shown up yet, slower otherwise. Transcript polls send ?since=<version>, so an
// unchanged transcript costs fleetd one stat. Only changed messages are rebuilt,
// so open tool details and the scroll position survive.
const LIVE_FAST_MS = 1500;
const LIVE_SLOW_MS = 4000;
const PENDING_TTL_MS = 3 * 60 * 1000;
const TRANSCRIPT_LIMIT = 200;
const NEAR_BOTTOM_PX = 80;
let live = null;
const liveKey = (s, tab) => `${s.machine}/${s.sessionId ?? s.id}/${tab}`;
const sameText = (a, b) => a.trim().startsWith(b.trim().slice(0, 200));
/** Has `p` shown up? Only messages newer than the send count, so a repeated "ok" is not mistaken for it. */
function arrived(msgs, p) {
    const from = p.after ? msgs.findIndex((m) => m.id === p.after) : -1; // -1: scrolled out, all are newer
    return msgs.slice(from + 1).some((m) => m.role === "user" && sameText(m.text, p.text));
}
function stopLive() {
    if (live)
        clearTimeout(live.timer);
    live = null;
}
/** Open (or force-refresh) the drawer's current tab. */
async function loadTab() {
    if (!drawer)
        return;
    if (drawer.tab === "logs" && canLiveTerminal(drawer.row)) {
        stopLive();
        showTerminal(drawer.row);
        return;
    }
    if (termView) {
        closeTerminal();
        renderDrawerHead(); // the compose box and mode picker come back
    }
    const key = liveKey(drawer.row, drawer.tab);
    if (live?.key !== key) {
        stopLive();
        live = { key, version: "", timer: 0, busy: false, loaded: false, messages: [], nodes: new Map(),
            pending: [], model: null, contextTokens: null, logs: null,
            screen: null, screenAt: 0, screenBusy: false, screenError: null, promptCard: null };
        el("d-body", HTMLDivElement).replaceChildren(h("p", { class: "muted" }, "Đang tải…"));
    }
    else {
        live.version = "";
    }
    await pollLive();
}
async function pollLive() {
    const cur = live;
    if (!cur || !drawer)
        return;
    clearTimeout(cur.timer);
    if (!document.hidden && !cur.busy) {
        cur.busy = true;
        try {
            const row = drawer.row;
            if (wantsScreen(cur, row))
                void fetchScreen(cur, row); // slow (attach): never blocks the transcript
            if (drawer.tab === "logs" && canDrive(row))
                renderScreenTab(cur);
            else if (drawer.tab === "logs")
                await pollLogs(cur, row);
            else
                await pollTranscript(cur, row);
        }
        catch (e) {
            if (!(e instanceof Unauthorized) && live === cur && !cur.loaded) {
                el("d-body", HTMLDivElement).replaceChildren(h("p", { class: "error" }, `Không tải được: ${String(e)}`));
            }
        }
        finally {
            cur.busy = false;
        }
    }
    if (live !== cur)
        return;
    const fast = drawer?.row.state === "working" || cur.pending.length > 0;
    cur.timer = window.setTimeout(() => { void pollLive(); }, fast ? LIVE_FAST_MS : LIVE_SLOW_MS);
}
/** Run `update`, then stay pinned to the bottom if the reader was there; else keep their place. */
function keepScroll(update, toBottom) {
    const body = el("d-body", HTMLDivElement);
    const atBottom = toBottom || body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    const top = body.scrollTop;
    update();
    body.scrollTop = atBottom ? body.scrollHeight : top;
}
async function pollLogs(cur, s) {
    const d = obj(await api(`${mpath(s.machine)}/${encodeURIComponent(s.id)}/logs`));
    const logs = str(d.logs) || "(trống)";
    if (live !== cur || logs === cur.logs)
        return;
    const first = !cur.loaded;
    cur.logs = logs;
    cur.loaded = true;
    keepScroll(() => el("d-body", HTMLDivElement).replaceChildren(h("pre", { class: "logs" }, logs)), first);
}
async function pollTranscript(cur, s) {
    if (!s.sessionId) {
        cur.loaded = true;
        el("d-body", HTMLDivElement).replaceChildren(h("p", { class: "muted" }, "Không có transcript."));
        return;
    }
    const q = new URLSearchParams({ limit: String(TRANSCRIPT_LIMIT) });
    if (cur.version)
        q.set("since", cur.version);
    const t = parseTranscript(await api(`${mpath(s.machine)}/${encodeURIComponent(s.sessionId)}/transcript?${q.toString()}`));
    if (live !== cur)
        return;
    if (!t.unchanged) {
        cur.version = t.version;
        cur.messages = t.messages;
        cur.model = t.model ?? cur.model;
        cur.contextTokens = t.contextTokens ?? cur.contextTokens;
    }
    const first = !cur.loaded;
    cur.loaded = true;
    renderConversation(cur, first);
    if (first || !t.unchanged)
        renderDrawerHead();
    // The session's state (working → done) lives in the fleet list, polled every REFRESH_MS.
    // Claude's daemon flips it a few seconds after the last reply, so while someone watches
    // a working session, follow it at the drawer's pace instead.
    if (!first && (!t.unchanged || s.state === "working"))
        void refresh();
}
/** The "Claude is working" line: which tool runs right now, if any. */
function workingNode(msgs) {
    if (drawer?.row.state !== "working")
        return null;
    const last = msgs[msgs.length - 1];
    const doing = last?.role === "tool" && last.tool?.result === null ? `đang chạy ${last.text}` : "đang làm việc";
    return h("div", { class: "msg working", "aria-live": "polite" }, h("span", { class: "dots" }), `Claude ${doing}…`);
}
function renderConversation(cur, toBottom) {
    const msgs = cur.messages;
    const now = Date.now();
    cur.pending = cur.pending.filter((p) => now - p.at < PENDING_TTL_MS && !arrived(msgs, p));
    const next = new Map();
    const nodes = msgs.map((m, k) => {
        const id = m.id ?? `i${k}`;
        const sig = JSON.stringify(m);
        const old = cur.nodes.get(id);
        const node = old?.sig === sig ? old.node : messageNode(m);
        const who = node.querySelector(":scope > .who");
        if (node === old?.node && who && m.role !== "tool")
            who.textContent = `${ROLE_LABEL[m.role]} · ${ago(m.ts)}`;
        if (old && old.node !== node && old.node.querySelector("details")?.open) {
            node.querySelector("details")?.setAttribute("open", "");
        }
        next.set(id, { sig, node });
        return node;
    });
    cur.nodes = next;
    nodes.push(...cur.pending.map((p) => h("div", { class: "msg user pending" }, h("div", { class: "who" }, `${ROLE_LABEL.user} · đã gửi, chờ Claude nhận…`), p.text)));
    const working = workingNode(msgs);
    if (working)
        nodes.push(working);
    const card = promptCard(cur);
    if (card)
        nodes.push(card);
    if (!nodes.length)
        nodes.push(h("p", { class: "muted" }, "Chưa có tin nhắn."));
    keepScroll(() => el("d-body", HTMLDivElement).replaceChildren(...nodes), toBottom);
}
// An open session is a history entry, so Back closes it instead of leaving Fleet:
// Safari's swipe from the left edge, Android's back gesture, a desktop Back button.
const DRAWER_ENTRY = { fleetDrawer: true };
const isDrawerEntry = (state) => obj(state).fleetDrawer === true;
function openDrawer(row) {
    const tab = preferredTab(row);
    if (drawer && liveKey(drawer.row, drawer.tab) !== liveKey(row, tab))
        stopLive(); // no stale model/tokens in the head
    if (!isDrawerEntry(history.state))
        history.pushState(DRAWER_ENTRY, "");
    resetSwipe(); // a swipe still settling must not leave the new session off screen
    drawer = { row, tab };
    el("drawer", HTMLDivElement).hidden = false;
    renderDrawerHead();
    void loadTab();
}
/** ✕, backdrop, Esc, swipe: step back, and popstate hides the drawer. */
function closeDrawer() {
    if (isDrawerEntry(history.state))
        history.back();
    else
        hideDrawer();
}
function hideDrawer() {
    drawer = null;
    stopLive();
    closeTerminal();
    messageFiles?.clear();
    el("drawer", HTMLDivElement).hidden = true;
    resetSwipe();
}
// ---------------------------------------------------------------- swipe back (Home Screen app)
// The Home Screen app has no browser around it, so iOS gives it no back swipe. Drag
// from the left edge: the session follows the finger, then slides away if let go far
// or fast enough, else springs back. In a browser tab the browser's own swipe does
// this through the history entry above, so this stays off there.
const EDGE_PX = 30; // a swipe must start this close to the left edge
const DECIDE_PX = 8; // movement before it is known to be sideways, not a scroll
const FLING_MS = 300; // on release the finger's speed carries it this much further
const RESTED_MS = 100; // a finger that rested this long before lifting has no speed
const SETTLE_MS = 220; // matches the .drawer.settling transition in style.css
const BACKDROP_ALPHA = 0.35; // matches the .drawer background in style.css
let swipe = null;
function isHomeScreenApp() {
    const nav = navigator;
    return nav.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}
/** A drag inside something scrolled sideways (terminal, code, table) scrolls it back instead. */
function inSidewaysScroll(target) {
    for (let n = target instanceof Element ? target : null; n; n = n.parentElement) {
        if (n.scrollLeft > 0)
            return true;
    }
    return false;
}
function onSwipeStart(e) {
    if (swipe?.dragging) {
        onSwipeCancel();
        return;
    } // a second finger: put the panel back
    swipe = null;
    const t = e.touches[0];
    const settling = el("drawer", HTMLDivElement).classList.contains("settling");
    if (!drawer || settling || e.touches.length !== 1 || !t || t.clientX > EDGE_PX || inSidewaysScroll(e.target))
        return;
    const width = el("d-panel", HTMLDivElement).offsetWidth;
    swipe = { x0: t.clientX, y0: t.clientY, width, dx: 0, t: e.timeStamp, v: 0, dragging: false };
}
function onSwipeMove(e) {
    const t = e.touches[0];
    if (!swipe || !t)
        return;
    const dx = t.clientX - swipe.x0;
    if (!swipe.dragging) {
        const dy = t.clientY - swipe.y0;
        if (Math.hypot(dx, dy) < DECIDE_PX)
            return;
        if (dx <= Math.abs(dy)) {
            swipe = null;
            return;
        } // a scroll, leave it alone
        swipe.dragging = true;
        el("drawer", HTMLDivElement).classList.add("swiping");
    }
    e.preventDefault(); // nothing scrolls under the finger while the panel follows it
    trackSwipe(swipe, Math.max(0, dx), e.timeStamp);
    paintSwipe(swipe.dx, swipe.width);
}
function trackSwipe(s, dx, t) {
    const dt = t - s.t;
    if (dt > 0)
        s.v = 0.8 * ((dx - s.dx) / dt) + 0.2 * s.v;
    s.dx = dx;
    s.t = t;
}
function onSwipeEnd(e) {
    const s = swipe;
    swipe = null;
    if (!s?.dragging)
        return;
    const v = e.timeStamp - s.t > RESTED_MS ? 0 : s.v;
    settleSwipe(s.dx + v * FLING_MS > s.width / 2 ? s.width : 0, s.width);
}
function onSwipeCancel() {
    const s = swipe;
    swipe = null;
    if (s?.dragging)
        settleSwipe(0, s.width);
}
function paintSwipe(dx, width) {
    el("d-panel", HTMLDivElement).style.transform = `translateX(${dx}px)`;
    el("drawer", HTMLDivElement).style.backgroundColor = `rgb(0 0 0 / ${BACKDROP_ALPHA * (1 - Math.min(1, dx / width))})`;
}
/** Let go: slide to `dx` (0 = back in place, width = off screen), then close or tidy up. */
function settleSwipe(dx, width) {
    const open = drawer;
    el("drawer", HTMLDivElement).classList.replace("swiping", "settling");
    paintSwipe(dx, width);
    window.setTimeout(() => {
        if (drawer !== open)
            return; // closed (or another session opened) meanwhile
        if (dx > 0)
            closeDrawer();
        else
            resetSwipe();
    }, SETTLE_MS);
}
function resetSwipe() {
    swipe = null;
    const box = el("drawer", HTMLDivElement);
    box.classList.remove("swiping", "settling");
    box.style.backgroundColor = "";
    el("d-panel", HTMLDivElement).style.transform = "";
}
function onHistoryStep(e) {
    if (location.hash.startsWith("#s="))
        return; // a session link, not Back: hashchange opens it
    if (drawer && !isDrawerEntry(e.state))
        hideDrawer();
}
function wireBackNavigation() {
    // A reload shows the list: a drawer entry left from before would make ✕ step back out of the page.
    if (isDrawerEntry(history.state))
        history.replaceState(null, "");
    window.addEventListener("popstate", onHistoryStep);
    // A session link (#s=…, from Fleet.app's menu) arriving while the page is open: switch now.
    // A fresh fetch (it ends in focusFromHash) also finds a session started since the last poll.
    window.addEventListener("hashchange", () => { if (location.hash.startsWith("#s="))
        void refresh(); });
    if (!isHomeScreenApp())
        return;
    const box = el("drawer", HTMLDivElement);
    box.addEventListener("touchstart", onSwipeStart, { passive: true });
    box.addEventListener("touchmove", onSwipeMove, { passive: false });
    box.addEventListener("touchend", onSwipeEnd);
    box.addEventListener("touchcancel", onSwipeCancel);
}
async function sendMessage(e) {
    e.preventDefault();
    if (!drawer)
        return;
    const s = drawer.row;
    const text = el("d-text", HTMLTextAreaElement);
    const force = el("d-force", HTMLInputElement);
    const target = s.pid != null ? s.id : (s.sessionId ?? s.id);
    const submit = el("d-compose", HTMLFormElement).querySelector("button[type=submit]");
    const note = el("d-compose-note", HTMLSpanElement);
    const noteText = note.textContent;
    if (submit instanceof HTMLButtonElement)
        submit.disabled = true;
    // Show the message at once, as a terminal would; stopping/resuming the session takes seconds.
    const typed = text.value;
    const shownIn = live && drawer.tab === "transcript" ? live : null;
    const bubble = { text: typed, at: Date.now(), after: shownIn?.messages.at(-1)?.id ?? null };
    if (shownIn) {
        shownIn.pending.push(bubble);
        renderConversation(shownIn, true);
    }
    try {
        const paths = await messageFiles?.upload(s.machine) ?? [];
        const message = withPaths(typed, paths);
        const r = canDrive(s)
            ? await typeInto(s, message)
            : await write("POST", `${mpath(s.machine)}/${encodeURIComponent(target)}/message`, { text: message, force: force.checked });
        text.value = "";
        force.checked = false;
        messageFiles?.clear();
        // A resume can give the job a new short id; keep the drawer on it.
        if (drawer?.row === s && r.id && r.id !== s.id)
            drawer.row = { ...s, id: r.id };
        toast(`Đã gửi tới ${r.id ?? s.id}`);
        await refresh();
        void pollLive();
    }
    catch (err) {
        if (shownIn) {
            shownIn.pending = shownIn.pending.filter((p) => p !== bubble);
            if (live === shownIn)
                renderConversation(shownIn, false);
        }
        if (!(err instanceof Unauthorized))
            toast(`Gửi lỗi: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    finally {
        note.textContent = noteText;
        if (submit instanceof HTMLButtonElement)
            submit.disabled = false;
    }
}
// ---------------------------------------------------------------- session terminal (answer, mode, esc)
// fleetd attaches to a running background session and presses keys as a person would,
// so everything the terminal offers (plan approval, permission prompts, questions,
// shift+tab modes, esc) works from the web dashboard, Fleet.app and the phone alike.
const MIN_DRIVE_API = 8;
const SCREEN_MS = 3000;
const SETTABLE_MODES = ["manual", "auto", "acceptEdits", "plan"];
const MODE_LABEL = {
    default: "Mặc định", manual: "Manual: hỏi trước mọi thao tác", auto: "Auto: tự quyết, hỏi khi rủi ro",
    acceptEdits: "Accept edits: tự sửa file", plan: "Plan: chỉ lập plan", bypassPermissions: "Bypass permissions",
    dontAsk: "Don't ask",
};
const PROMPT_LABEL = {
    plan: "Claude xin duyệt plan", permission: "Claude xin quyền", question: "Claude hỏi bạn", menu: "Claude đang chờ bạn chọn",
};
const apiLevelOf = (machine) => fleet?.machines.find((m) => m.machine === machine)?.apiLevel ?? 0;
/** A running background session on a Fleet new enough to attach to it. */
const canDrive = (s) => s.kind === "background" && s.pid != null && !s.stale && apiLevelOf(s.machine) >= MIN_DRIVE_API;
function wantsScreen(cur, s) {
    if (!canDrive(s) || cur.screenBusy)
        return false;
    if (cur.screenAt === 0)
        return true; // once on open: the mode
    const watching = s.state === "needs_input" || drawer?.tab === "logs";
    return watching && Date.now() - cur.screenAt >= SCREEN_MS;
}
const inputPath = (s) => `${mpath(s.machine)}/${encodeURIComponent(s.id)}/input`;
async function fetchScreen(cur, s) {
    cur.screenBusy = true;
    try {
        const v = parseScreen(await api(`${mpath(s.machine)}/${encodeURIComponent(s.id)}/screen`));
        if (live !== cur)
            return;
        cur.screen = v;
        cur.screenError = null;
    }
    catch (e) {
        if (live === cur && !(e instanceof Unauthorized))
            cur.screenError = e instanceof Error ? e.message : String(e);
    }
    finally {
        cur.screenAt = Date.now();
        cur.screenBusy = false;
    }
    showScreen(cur);
}
function showScreen(cur) {
    if (live !== cur || !drawer)
        return;
    renderControl();
    if (drawer.tab === "logs")
        renderScreenTab(cur);
    else if (cur.loaded)
        renderConversation(cur, false);
}
function renderScreenTab(cur) {
    const text = cur.screen?.text ?? (cur.screenError ? `Không đọc được màn hình: ${cur.screenError}` : "Đang đọc màn hình…");
    const first = !cur.loaded;
    cur.loaded = true;
    keepScroll(() => el("d-body", HTMLDivElement).replaceChildren(h("pre", { class: "logs screen" }, text)), first);
}
/** Send one input; the reply is the screen afterwards. */
async function sendInput(s, input, done) {
    const cur = live;
    cur?.promptCard?.node.classList.add("busy");
    try {
        const v = parseScreen(await send("POST", inputPath(s), { input }));
        if (cur && live === cur) {
            cur.screen = v;
            cur.screenAt = Date.now();
        }
        toast(done);
        await refresh();
        void pollLive();
        return true;
    }
    catch (err) {
        cur?.promptCard?.node.classList.remove("busy");
        if (!(err instanceof Unauthorized))
            toast(`Không gửi được: ${err instanceof Error ? err.message : String(err)}`, true);
        return false;
    }
    finally {
        if (cur)
            showScreen(cur);
    }
}
async function typeInto(s, text) {
    const cur = live; // the drawer may switch sessions while this is in flight
    const v = parseScreen(await send("POST", inputPath(s), { input: { action: "type", text } }));
    if (cur && live === cur) {
        cur.screen = v;
        cur.screenAt = Date.now();
    }
    return { id: s.id, action: "type", output: "" };
}
/** The menu Claude waits on, as buttons; rebuilt only when the menu itself changes (typed feedback survives polls). */
function promptCard(cur) {
    const s = drawer?.row;
    const p = cur.screen?.prompt;
    if (!s || !p || s.state !== "needs_input" || !canDrive(s))
        return null;
    const sig = JSON.stringify(p);
    if (cur.promptCard?.sig !== sig)
        cur.promptCard = { sig, node: buildPromptCard(p, s) };
    return cur.promptCard.node;
}
function buildPromptCard(p, s) {
    let chosen = null;
    const feedback = h("textarea", { rows: "3", placeholder: "Nội dung gửi kèm…" });
    const sendBtn = h("button", { type: "button", class: "primary" }, "Gửi");
    const textBox = h("div", { class: "prompt-text", hidden: true }, feedback, h("div", { class: "prompt-text-actions" }, h("button", { type: "button", onclick: () => { textBox.hidden = true; chosen = null; } }, "Huỷ"), sendBtn));
    sendBtn.addEventListener("click", () => {
        const text = feedback.value.trim();
        if (!chosen || !text) {
            feedback.focus();
            return;
        }
        void sendInput(s, { action: "choose", option: chosen.key, title: p.title, label: chosen.label, text }, `Đã gửi: ${chosen.label}`);
    });
    const options = p.options.map((o) => h("button", {
        type: "button", class: `prompt-option${o.selected ? " selected" : ""}`,
        onclick: () => {
            if (o.needsText) {
                chosen = o;
                textBox.hidden = false;
                sendBtn.textContent = `Gửi · ${o.label}`;
                feedback.focus();
                return;
            }
            void sendInput(s, { action: "choose", option: o.key, title: p.title, label: o.label }, `Đã chọn: ${o.label}`);
        },
    }, h("span", { class: "key" }, o.key), h("span", { class: "label" }, o.label), o.detail ? h("span", { class: "detail" }, o.detail) : null));
    return h("div", { class: `msg prompt ${p.kind}`, role: "group", "aria-label": PROMPT_LABEL[p.kind] }, h("div", { class: "who" }, PROMPT_LABEL[p.kind]), p.title ? h("div", { class: "prompt-title" }, p.title) : null, p.body ? h("pre", { class: "prompt-body" }, p.body) : null, h("div", { class: "prompt-options" }, options), textBox);
}
let controlSig = "";
/** Mode picker and Esc for a running background session. */
function renderControl() {
    const box = el("d-control", HTMLDivElement);
    const s = drawer?.row;
    if (!s || !canDrive(s) || termView) {
        box.hidden = true;
        box.replaceChildren();
        controlSig = "";
        return;
    }
    const mode = live?.screen?.mode ?? null;
    const sig = [s.machine, s.id, s.state, mode, live?.screenError ?? ""].join("|");
    if (!box.hidden && sig === controlSig)
        return; // rebuilding would close an open picker
    controlSig = sig;
    const menuOpen = s.state === "needs_input";
    const sel = h("select", { "aria-label": "Mode của session" }, mode === null ? h("option", { value: "", selected: true, disabled: true }, menuOpen ? "Trả lời câu hỏi trước" : live?.screenError ? "Không rõ" : "Đang đọc mode…") : null, mode !== null && !SETTABLE_MODES.some((m) => m === mode) ? h("option", { value: mode, selected: true, disabled: true }, MODE_LABEL[mode]) : null, SETTABLE_MODES.map((m) => h("option", { value: m, selected: m === mode }, MODE_LABEL[m])));
    const working = s.state === "working";
    sel.disabled = menuOpen || working || mode === null;
    sel.title = menuOpen ? "Trả lời câu hỏi đang chờ trước, rồi mới đổi mode"
        : working ? "Chỉ đổi mode khi Claude đang rảnh: đợi xong hoặc bấm Esc" : "Như Shift+Tab trong terminal";
    sel.addEventListener("change", () => {
        const target = SETTABLE_MODES.find((m) => m === sel.value);
        if (target)
            void sendInput(s, { action: "mode", mode: target }, `Đã chuyển sang ${MODE_LABEL[target]}`);
    });
    const esc = h("button", {
        type: "button", title: "Như phím Esc: ngắt Claude đang làm, hoặc đóng câu hỏi đang chờ",
        onclick: () => { void sendInput(s, { action: "key", key: "esc" }, "Đã gửi Esc"); },
    }, "⎋ Ngắt (Esc)");
    esc.disabled = s.state !== "working" && !menuOpen;
    box.hidden = false;
    const problem = live?.screenError ? [h("span", { class: "muted" }, "Không đọc được màn hình")] : [];
    box.replaceChildren(h("label", { class: "mode" }, "Mode", sel), esc, ...problem);
}
// ---------------------------------------------------------------- live terminal (Terminal tab)
// Like an iTerm tab on the session. While this tab shows, fleetd keeps `claude attach`
// open (fleetd/terminal.py) and streams what Claude Code draws as server-sent events,
// read with fetch so that a refusal keeps its status and reason. Every key typed here
// goes to the session as it is (Ctrl+Z aside); keys typed while one request is in
// flight follow together in the next, in order.
const MIN_TERMINAL_API = 10;
const KEYS_CHUNK = 16000; // a long paste goes in pieces, under fleetd's MAX_KEYS_CHARS
const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const RESIZE_DEBOUNCE_MS = 120;
// A page out of sight lets go of its attach, or a frozen page (iPhone app in the background,
// back/forward cache) would hold it open. A desktop tab gets a minute for a quick look elsewhere.
const HIDDEN_GRACE_MS = 60_000;
const SHIFT_ENTER = "\x1b\r"; // Meta+Enter: a new line in Claude Code's prompt, as in iTerm after /terminal-setup
const BACKSPACE = "\x7f"; // what xterm.js sends for the Backspace key
const REPLACE_TEXT = "insertReplacementText";
const PASTE_TEXT = "insertFromPaste";
const IME_KEY_CODE = 229; // a key an input method took; xterm.js tests keyCode for it the same way
const TAB_KEY = "fleet.tab";
const TERM_FONT = 'Menlo, "SF Mono", Monaco, monospace';
const TERM_FONT_PX = 13;
const TERM_FONT_PX_PHONE = 11; // about 54 columns on a 390-point iPhone
const TERM_THEME = {
    background: "#15171c", foreground: "#e3e5e8", cursor: "#e3e5e8", cursorAccent: "#15171c", selectionBackground: "#3b4a66",
};
/** Cursor keys as the terminal currently expects them (DECCKM switches ESC [ to ESC O). */
const arrowKey = (t, code) => `\x1b${t.modes.applicationCursorKeysMode ? "O" : "["}${code}`;
/** Keys a phone keyboard lacks, in a bar under the terminal. */
const KEY_BAR = [
    { label: "esc", title: "Esc: ngắt Claude, đóng menu", keys: () => "\x1b" },
    { label: "⇧⇥", title: "Shift+Tab: đổi mode", keys: () => "\x1b[Z" },
    { label: "⇥", title: "Tab", keys: () => "\t" },
    { label: "↑", title: "Mũi tên lên", keys: (t) => arrowKey(t, "A") },
    { label: "↓", title: "Mũi tên xuống", keys: (t) => arrowKey(t, "B") },
    { label: "←", title: "Mũi tên trái", keys: (t) => arrowKey(t, "D") },
    { label: "→", title: "Mũi tên phải", keys: (t) => arrowKey(t, "C") },
    { label: "^C", title: "Ctrl+C", keys: () => "\x03" },
    { label: "⏎", title: "Enter", keys: () => "\r" },
];
const TERM_STATE_TEXT = {
    connecting: "Đang mở terminal…", live: "", retrying: "Mất kết nối, đang nối lại…",
    paused: "Đã ngắt khi rời trang; quay lại để nối tiếp.",
    ended: "Session đã dừng hoặc không còn chạy nền.", failed: "Không mở được terminal.",
};
/** A running background session on a Fleet new enough for the live terminal. */
const canLiveTerminal = (s) => canDrive(s) && apiLevelOf(s.machine) >= MIN_TERMINAL_API;
/** The tab a session opens on: the live terminal where there is one, unless the user last chose the conversation. */
const preferredTab = (s) => (canLiveTerminal(s) && store.get(TAB_KEY, "logs") === "logs" ? "logs" : "transcript");
/** One server-sent event ("event: …\ndata: {…}"); null for a keepalive comment. */
function parseStreamEvent(block) {
    let name = "", data = "";
    for (const line of block.split("\n")) {
        if (line.startsWith("event: "))
            name = line.slice(7);
        else if (line.startsWith("data: "))
            data += line.slice(6);
    }
    if (!name)
        return null;
    try {
        return { name, data: obj(JSON.parse(data || "{}")) };
    }
    catch {
        return null; // damaged event: skipped like a keepalive, the next redraw repaints
    }
}
/** The next piece of a long paste, never cutting an emoji (a surrogate pair) in two. */
function nextKeys(queued) {
    if (queued.length <= KEYS_CHUNK)
        return queued;
    const code = queued.charCodeAt(KEYS_CHUNK - 1);
    return queued.slice(0, code >= 0xd800 && code <= 0xdbff ? KEYS_CHUNK - 1 : KEYS_CHUNK);
}
/** Keys that turn a line ending in `before` into one ending in `after`: Backspace over what changed, then the new text. */
function retypeKeys(before, after) {
    const was = [...before]; // by code point, so an emoji is erased with one Backspace
    const now = [...after];
    let kept = 0;
    while (kept < was.length && kept < now.length && was[kept] === now[kept])
        kept++;
    return BACKSPACE.repeat(was.length - kept) + now.slice(kept).join("");
}
/** Whether a key edits the text before the cursor: a character, a key an input method took, or Backspace over `text`. */
function editsText(e, text) {
    if (e.ctrlKey || e.altKey || e.metaKey)
        return false;
    if (e.keyCode === IME_KEY_CODE || e.key === "Dead")
        return true;
    return e.key === "Backspace" ? text !== "" : [...e.key].length === 1;
}
/** A path typed the way iTerm types a dropped file: shell characters escaped. */
const typedPath = (path) => path.replace(/([\s\\'"()&;$`!*?[\]{}<>|#~])/g, "\\$1");
class TerminalView {
    machine;
    id;
    root;
    screen;
    status;
    term;
    fit = new FitAddon.FitAddon();
    resizeObserver;
    state = "connecting";
    termId = null;
    abort = null;
    queued = "";
    sending = false;
    retries = 0;
    retryTimer = 0;
    hideTimer = 0;
    resizeTimer = 0;
    fitFrame = 0;
    disposed = false;
    constructor(machine, id) {
        this.machine = machine;
        this.id = id;
        this.term = new Terminal({
            fontFamily: TERM_FONT, fontSize: isTouchScreen() ? TERM_FONT_PX_PHONE : TERM_FONT_PX, lineHeight: 1.1, cursorBlink: true,
            theme: TERM_THEME, scrollback: 2000, allowProposedApi: true, macOptionClickForcesSelection: true,
        });
        this.term.loadAddon(this.fit);
        this.term.loadAddon(new Unicode11Addon.Unicode11Addon());
        this.term.unicode.activeVersion = "11"; // emoji and CJK widths as Claude Code counts them
        this.term.onData((data) => { this.type(data); });
        this.term.onResize(() => { this.resizeSoon(); });
        this.term.attachCustomKeyEventHandler((e) => this.onKey(e));
        this.screen = h("div", { class: "term-screen" });
        this.status = h("div", { class: "term-status", role: "status", "aria-live": "polite" });
        this.root = h("div", { class: "term" }, this.screen, this.status, isTouchScreen() ? this.keyBar() : null);
        this.resizeObserver = new ResizeObserver(() => { this.fitSoon(); });
        this.wireFiles();
    }
    get key() { return `${this.machine}/${this.id}`; }
    get base() { return `${mpath(this.machine)}/${encodeURIComponent(this.id)}/terminal`; }
    /** Show it in `parent` and connect. */
    mount(parent) {
        parent.replaceChildren(this.root);
        this.term.open(this.screen);
        // The session has one size for all its viewers (the last to resize wins): take it back on focus.
        this.term.textarea?.addEventListener("focus", () => { void this.postSize(); });
        if (this.term.textarea)
            this.wireTyping(this.term.textarea);
        this.fit.fit();
        this.resizeObserver.observe(this.screen);
        window.visualViewport?.addEventListener("resize", this.fitToKeyboard);
        window.visualViewport?.addEventListener("scroll", this.fitToKeyboard);
        void this.connect();
    }
    /** ↻: a fresh attach, which redraws the whole screen. */
    reconnect() {
        this.retries = 0;
        void this.connect();
    }
    /** The page went out of sight: let go of the attach, at once on a phone, after HIDDEN_GRACE_MS elsewhere. */
    hide() {
        clearTimeout(this.hideTimer);
        if (isTouchScreen())
            this.pause(); // iOS may freeze the page before any timer runs
        else
            this.hideTimer = window.setTimeout(() => { this.pause(); }, HIDDEN_GRACE_MS);
    }
    /** Close the stream (fleetd closes the attach) until `wake`. */
    pause() {
        clearTimeout(this.hideTimer);
        clearTimeout(this.retryTimer);
        this.abort?.abort();
        this.abort = null;
        this.termId = null;
        this.show("paused");
    }
    /** In sight again: reconnect if the stream was let go or dropped, else take the size back. */
    wake() {
        clearTimeout(this.hideTimer);
        if (this.state === "live")
            void this.postSize();
        else if (this.state === "retrying" || this.state === "paused")
            this.reconnect();
    }
    owns(target) {
        return target instanceof Node && this.root.contains(target);
    }
    dispose() {
        this.disposed = true;
        this.abort?.abort(); // fleetd sees the viewer leave and closes the attach
        clearTimeout(this.retryTimer);
        clearTimeout(this.hideTimer);
        clearTimeout(this.resizeTimer);
        cancelAnimationFrame(this.fitFrame);
        this.resizeObserver.disconnect();
        window.visualViewport?.removeEventListener("resize", this.fitToKeyboard);
        window.visualViewport?.removeEventListener("scroll", this.fitToKeyboard);
        const panel = el("d-panel", HTMLDivElement);
        panel.style.height = "";
        panel.style.marginTop = "";
        this.term.dispose();
    }
    // ------------------------------------------------------------ output
    async connect() {
        clearTimeout(this.retryTimer);
        this.abort?.abort();
        const abort = new AbortController();
        this.abort = abort;
        this.termId = null;
        this.show(this.retries ? "retrying" : "connecting");
        try {
            const size = new URLSearchParams({ cols: String(this.term.cols), rows: String(this.term.rows) });
            const r = await fetch(`${this.base}?${size.toString()}`, { credentials: "same-origin", signal: abort.signal });
            if (r.status === 401) {
                showLogin();
                return;
            }
            if (!r.ok || !r.body) {
                await this.refused(r);
                return;
            }
            await this.read(r.body);
            if (this.abort === abort && this.state !== "ended")
                this.retryLater("mất kết nối");
        }
        catch (e) {
            if (abort.signal.aborted)
                return; // closed, or replaced by a newer connection
            this.retryLater(e instanceof Error ? e.message : String(e));
        }
    }
    /** fleetd said no: 409 not running in the background, 429 too many terminals; 5xx a peer that did not answer. */
    async refused(r) {
        const reason = str(obj(await r.json().catch(() => null)).detail) ?? `${r.status} ${r.statusText}`;
        if (r.status >= 500)
            this.retryLater(reason);
        else
            this.show("failed", reason);
    }
    retryLater(reason) {
        if (this.disposed)
            return;
        const wait = RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)] ?? RETRY_MS[0];
        this.retries++;
        this.show("retrying", `${TERM_STATE_TEXT.retrying} (${reason})`);
        this.retryTimer = window.setTimeout(() => { void this.connect(); }, wait);
    }
    async read(body) {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                return;
            buffer += decoder.decode(value, { stream: true });
            for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
                const event = parseStreamEvent(buffer.slice(0, end));
                buffer = buffer.slice(end + 2);
                if (event)
                    this.onEvent(event);
            }
        }
    }
    onEvent(e) {
        switch (e.name) {
            case "ready":
                this.retries = 0;
                this.term.reset(); // the new attach redraws the whole screen
                // Focus first: the attach already has our size, so the focus handler has no size to take back.
                if (!isTouchScreen())
                    this.term.focus();
                this.termId = str(e.data.term);
                this.show("live");
                void this.flush();
                return;
            case "out":
                this.term.write(str(e.data.data) ?? "");
                return;
            case "exit":
                this.show("ended");
                void refresh();
                return;
        }
    }
    show(state, note) {
        this.state = state;
        const stuck = state === "ended" || state === "failed";
        this.status.hidden = state === "live";
        this.status.classList.toggle("stuck", stuck);
        this.status.replaceChildren(h("span", {}, note ?? TERM_STATE_TEXT[state]), ...(stuck ? [
            h("button", { type: "button", onclick: () => { this.reconnect(); } }, "Mở lại"),
            h("button", { type: "button", onclick: () => { selectTab("transcript"); } }, "Xem hội thoại"),
        ] : []));
    }
    // ------------------------------------------------------------ input
    type(data) {
        this.queued += data;
        void this.flush();
    }
    async flush() {
        const termId = this.termId;
        if (this.sending || !termId || !this.queued)
            return;
        const data = nextKeys(this.queued);
        this.queued = this.queued.slice(data.length);
        this.sending = true;
        try {
            await send("POST", `${this.base}/${encodeURIComponent(termId)}`, { input: { action: "keys", data } });
        }
        catch (err) {
            if (!(err instanceof Unauthorized))
                toast(`Không gửi được phím: ${err instanceof Error ? err.message : String(err)}`, true);
        }
        finally {
            this.sending = false;
        }
        void this.flush();
    }
    /**
     * Input methods that rewrite the word being typed (Vietnamese Telex: "vie", then "e" makes it
     * "viê") do it in xterm's hidden text field. The rewrite is typed as keys: Backspace over what
     * changed, then the new letters.
     *
     * That relies on the field holding exactly what was typed just before the cursor, so it is
     * emptied whenever keys it never saw change the line (`forgetTypedText`).
     */
    wireTyping(input) {
        // Added after xterm.js's own capture listener, so this sees what xterm.js did with the key.
        input.addEventListener("keydown", (e) => {
            // A key xterm.js sent itself (Backspace, arrows, Esc, Tab…): the field missed it. xterm.js has
            // already sent any composition this key ended, so emptying the field loses nothing.
            if (e.defaultPrevented)
                this.forgetTypedText();
        }, true);
        if (isTouchScreen())
            this.wireTouchKeyboard(input);
        else
            this.wireReplacedText(input);
    }
    /**
     * iOS's Vietnamese keyboard rewrites with a plain delete and insert, no composition, and only
     * finds letters to put a mark on if they are in the field. xterm.js sends a letter at keydown and
     * keeps it out of the field, so "viee" stayed "viee". Here the keyboard edits the field, xterm.js
     * sees none of it, and every change to the field is typed as keys.
     */
    wireTouchKeyboard(input) {
        let before = "";
        // Captured on the parent, ahead of xterm.js's listeners on the field itself.
        const intercept = (type, listener) => {
            this.screen.addEventListener(type, listener, true);
        };
        intercept("keydown", (e) => { if (editsText(e, input.value))
            e.stopPropagation(); });
        for (const type of ["keypress", "compositionstart", "compositionupdate", "compositionend"]) {
            intercept(type, (e) => { e.stopPropagation(); });
        }
        intercept("beforeinput", () => { before = input.value; });
        intercept("input", (e) => {
            e.stopPropagation();
            if (e instanceof InputEvent && e.inputType === PASTE_TEXT) {
                this.forgetTypedText(); // xterm.js sent it on the paste event, before the field got it
                return;
            }
            const keys = retypeKeys(before, input.value);
            if (keys)
                this.term.input(keys);
        });
    }
    /**
     * WebKit reports a rewrite by macOS's Vietnamese input sources (Telex, VNI) as an
     * insertReplacementText input, which xterm.js ignores: only the first letter of each word
     * reached the session.
     */
    wireReplacedText(input) {
        let before = null;
        let xtermDiffing = false;
        input.addEventListener("keydown", (e) => {
            // After a key an input method handled, xterm.js sends whatever changed in the field on its
            // next tick: a rewrite landing before then is left to it, or the session would get it twice.
            if (e.defaultPrevented || e.keyCode !== IME_KEY_CODE || e.isComposing)
                return;
            xtermDiffing = true;
            window.setTimeout(() => { xtermDiffing = false; }, 0);
        }, true);
        input.addEventListener("beforeinput", (e) => {
            if (e.inputType === REPLACE_TEXT)
                before = input.value;
        });
        input.addEventListener("input", (e) => {
            if (!(e instanceof InputEvent) || e.inputType !== REPLACE_TEXT)
                return;
            const was = before;
            before = null;
            if (was === null || xtermDiffing)
                return; // without its beforeinput, what it replaced is unknown
            const keys = retypeKeys(was, input.value);
            if (keys)
                this.type(keys);
        });
    }
    /** Keys the hidden text field never saw changed the line: empty it, so it again matches what precedes the cursor. */
    forgetTypedText() {
        if (this.term.textarea)
            this.term.textarea.value = "";
    }
    /** Shift+Enter starts a new line in the prompt instead of sending it. */
    onKey(e) {
        const shiftEnter = e.key === "Enter" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
        if (!shiftEnter)
            return true;
        if (e.type === "keydown") {
            e.preventDefault();
            this.type(SHIFT_ENTER);
        }
        return false;
    }
    keyBar() {
        return h("div", { class: "term-keys", role: "toolbar", "aria-label": "Phím terminal" }, KEY_BAR.map((k) => {
            const b = h("button", { type: "button", title: k.title, "aria-label": k.title }, k.label);
            const press = () => { this.type(k.keys(this.term)); this.forgetTypedText(); };
            // Pressed on touch, not on click, and without taking focus: the phone keyboard stays open.
            b.addEventListener("touchstart", (e) => { e.preventDefault(); press(); }, { passive: false });
            b.addEventListener("click", press);
            return b;
        }));
    }
    /** Files dropped or pasted on the terminal: saved on the session's machine and their paths typed, as iTerm does. */
    wireFiles() {
        this.root.addEventListener("paste", (e) => {
            const files = e.clipboardData?.files;
            if (!files?.length)
                return;
            e.preventDefault();
            e.stopPropagation(); // a copied image also carries its name as text
            void this.typePaths([...files]);
        }, true);
        this.root.addEventListener("dragover", (e) => {
            if (!e.dataTransfer?.types.includes("Files"))
                return;
            e.preventDefault();
            this.root.classList.add("dropping");
        });
        this.root.addEventListener("dragleave", () => { this.root.classList.remove("dropping"); });
        this.root.addEventListener("drop", (e) => {
            this.root.classList.remove("dropping");
            if (!e.dataTransfer?.files.length)
                return;
            e.preventDefault();
            void this.typePaths([...e.dataTransfer.files]);
        });
    }
    async typePaths(files) {
        const tooBig = files.find((f) => f.size > MAX_UPLOAD_BYTES);
        if (tooBig) {
            toast(`"${tooBig.name}" quá lớn (${size(tooBig.size)}, tối đa ${size(MAX_UPLOAD_BYTES)}).`, true);
            return;
        }
        toast(`Đang tải lên ${files.length} file…`);
        try {
            const paths = [];
            for (const f of files)
                paths.push(await uploadFile(this.machine, f));
            this.type(`${paths.map(typedPath).join(" ")} `);
        }
        catch (err) {
            if (!(err instanceof Unauthorized))
                toast(`Tải lên thất bại: ${err instanceof Error ? err.message : String(err)}`, true);
        }
    }
    // ------------------------------------------------------------ size
    fitSoon() {
        cancelAnimationFrame(this.fitFrame);
        this.fitFrame = requestAnimationFrame(() => { if (!this.disposed)
            this.fit.fit(); });
    }
    resizeSoon() {
        clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(() => { void this.postSize(); }, RESIZE_DEBOUNCE_MS);
    }
    /** Our size to fleetd, which also redraws the session at it. */
    async postSize() {
        const termId = this.termId;
        if (!termId)
            return; // the next connect sends the size
        try {
            await send("POST", `${this.base}/${encodeURIComponent(termId)}`, { input: { action: "resize", cols: this.term.cols, rows: this.term.rows } });
        }
        catch (err) {
            if (!(err instanceof Unauthorized))
                toast(`Không đổi được cỡ terminal: ${err instanceof Error ? err.message : String(err)}`, true);
        }
    }
    /** iOS shrinks only the visual viewport for the keyboard: fit the panel to it, so Claude's prompt stays in view. */
    fitToKeyboard = () => {
        const vv = window.visualViewport;
        if (!vv || !isTouchScreen())
            return;
        const panel = el("d-panel", HTMLDivElement);
        panel.style.height = `${vv.height}px`;
        panel.style.marginTop = `${vv.offsetTop}px`;
    };
}
let termView = null;
/** The Terminal tab of a session with a live terminal: open it, or reconnect the one showing. */
function showTerminal(s) {
    if (termView?.key === `${s.machine}/${s.id}`) {
        termView.reconnect();
        return;
    }
    closeTerminal();
    termView = new TerminalView(s.machine, s.id);
    renderDrawerHead(); // wide panel, no compose box: the terminal then fits the room it will really have
    const body = el("d-body", HTMLDivElement);
    body.classList.add("terminal-mode");
    termView.mount(body);
}
function closeTerminal() {
    if (!termView)
        return;
    termView.dispose();
    termView = null;
    el("d-body", HTMLDivElement).classList.remove("terminal-mode");
}
/** A tab chosen by the user, remembered for the next session opened. */
function selectTab(tab) {
    if (!drawer)
        return;
    store.set(TAB_KEY, tab);
    drawer.tab = tab;
    renderDrawerHead();
    void loadTab();
}
// ---------------------------------------------------------------- new session modal
function openNewSession() {
    const machines = (fleet?.machines ?? []).filter((m) => m.online);
    if (!machines.length) {
        toast("Không có máy nào online.", true);
        return;
    }
    const sel = el("n-machine", HTMLSelectElement);
    sel.replaceChildren(...machines.map((m) => h("option", { value: m.machine }, m.label)));
    const preferred = drawer?.row.machine;
    if (preferred && machines.some((m) => m.machine === preferred))
        sel.value = preferred;
    fillCwds();
    el("modal", HTMLDivElement).hidden = false;
    // On a phone, focusing opens the keyboard over the form before the user has
    // picked a machine or folder; they tap the prompt themselves when ready.
    if (!isTouchScreen())
        el("n-prompt", HTMLTextAreaElement).focus();
}
function isTouchScreen() {
    return window.matchMedia("(pointer: coarse)").matches;
}
function fillCwds() {
    const m = fleet?.machines.find((x) => x.machine === el("n-machine", HTMLSelectElement).value);
    const cwds = [...new Set([...(m?.sessions ?? []), ...(m?.history ?? [])].map((s) => shortPath(s.cwd)).filter(Boolean))];
    el("n-cwds", HTMLDataListElement).replaceChildren(...cwds.map((c) => h("option", { value: c })));
    const cwd = el("n-cwd", HTMLInputElement);
    if (!cwd.value && cwds[0])
        cwd.value = cwds[0];
    closeFolderBrowser();
    const browse = el("n-browse", HTMLButtonElement);
    browse.disabled = !m || apiLevelOf(m.machine) < MIN_FOLDERS_API;
    browse.title = browse.disabled ? "Máy này chạy Fleet bản cũ: cập nhật để chọn thư mục" : "Duyệt thư mục trên máy đã chọn";
}
// ---------------------------------------------------------------- folder picker (new session)
const MIN_FOLDERS_API = 9;
function parseFolders(v) {
    const o = obj(v);
    return {
        path: str(o.path) ?? "~", parent: str(o.parent), truncated: bool(o.truncated),
        folders: list(o.folders).flatMap((f) => (typeof f === "string" ? [f] : [])),
    };
}
let browseSeq = 0; // a slow reply for a folder already left must not replace the newer listing
function closeFolderBrowser() {
    browseSeq++;
    el("n-browser", HTMLDivElement).hidden = true;
    el("n-browse", HTMLButtonElement).setAttribute("aria-expanded", "false");
}
function toggleFolderBrowser() {
    if (!el("n-browser", HTMLDivElement).hidden) {
        closeFolderBrowser();
        return;
    }
    el("n-browse", HTMLButtonElement).setAttribute("aria-expanded", "true");
    void browseFolder(el("n-cwd", HTMLInputElement).value.trim());
}
async function browseFolder(path) {
    const box = el("n-browser", HTMLDivElement);
    const machine = el("n-machine", HTMLSelectElement).value;
    const seq = ++browseSeq;
    box.hidden = false;
    box.replaceChildren(h("div", { class: "fb-note muted" }, "Đang tải…"));
    try {
        const query = new URLSearchParams({ path });
        const folders = parseFolders(await api(`/api/m/${encodeURIComponent(machine)}/folders?${query}`));
        if (seq === browseSeq)
            renderFolders(box, folders);
    }
    catch (err) {
        if (seq !== browseSeq || err instanceof Unauthorized)
            return;
        const msg = err instanceof Error ? err.message : String(err);
        // A half-typed path usually does not exist: offer home instead of a dead end.
        box.replaceChildren(h("div", { class: "fb-note error" }, `Không mở được ${path || "~"}: ${msg}`), ...(path ? [h("div", { class: "fb-note" }, h("button", { type: "button", onclick: () => { void browseFolder(""); } }, "Mở thư mục home (~)"))] : []));
    }
}
function renderFolders(box, f) {
    const parent = f.parent;
    const up = h("button", {
        type: "button", class: "ghost", "aria-label": "Lên thư mục cha", title: parent ?? "Đang ở thư mục home",
        onclick: () => { if (parent)
            void browseFolder(parent); },
    }, "↑");
    up.disabled = parent === null;
    const choose = h("button", {
        type: "button", class: "primary",
        onclick: () => { el("n-cwd", HTMLInputElement).value = f.path; closeFolderBrowser(); },
    }, "Chọn");
    const items = f.folders.map((name) => h("li", {}, h("button", { type: "button", onclick: () => { void browseFolder(`${f.path}/${name}`); } }, `📁 ${name}`)));
    box.replaceChildren(h("div", { class: "fb-head" }, up, h("code", { class: "fb-path" }, f.path), choose), items.length ? h("ul", { "aria-label": `Thư mục con của ${f.path}` }, items)
        : h("div", { class: "fb-note muted" }, "Không có thư mục con."), ...(f.truncated ? [h("div", { class: "fb-note muted" }, `Chỉ hiện ${f.folders.length} thư mục đầu tiên.`)] : []));
}
async function startSession(e) {
    e.preventDefault();
    const machine = el("n-machine", HTMLSelectElement).value;
    const prompt = el("n-prompt", HTMLTextAreaElement);
    const submit = el("new-form", HTMLFormElement).querySelector("button[type=submit]");
    if (submit instanceof HTMLButtonElement)
        submit.disabled = true;
    try {
        const paths = await sessionFiles?.upload(machine) ?? [];
        const r = await write("POST", mpath(machine), {
            cwd: el("n-cwd", HTMLInputElement).value.trim(), prompt: withPaths(prompt.value, paths),
            name: el("n-name", HTMLInputElement).value.trim() || null,
            permissionMode: el("n-mode", HTMLSelectElement).value || null,
        });
        prompt.value = "";
        el("n-name", HTMLInputElement).value = "";
        sessionFiles?.clear();
        el("modal", HTMLDivElement).hidden = true;
        toast(`Đã tạo session ${r.id ?? ""}`);
        await refresh();
    }
    catch (err) {
        if (!(err instanceof Unauthorized))
            toast(`Không tạo được: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    finally {
        el("n-note", HTMLSpanElement).textContent = "";
        if (submit instanceof HTMLButtonElement)
            submit.disabled = false;
    }
}
// ---------------------------------------------------------------- wiring
async function enableNotifications() {
    const btn = el("notify", HTMLButtonElement);
    if (!("Notification" in window)) {
        toast("Trình duyệt không hỗ trợ thông báo (cần HTTPS / Add to Home Screen trên iPhone).", true);
        return;
    }
    const p = await Notification.requestPermission();
    btn.title = p === "granted" ? "Đã bật thông báo" : "Thông báo bị chặn";
    btn.style.opacity = p === "granted" ? "1" : ".5";
}
function start() {
    el("login", HTMLDivElement).hidden = true;
    el("app", HTMLDivElement).hidden = false;
    void refresh();
    clearInterval(timer);
    timer = window.setInterval(() => { void refresh(); }, REFRESH_MS);
}
let handoffCtx = null;
function handoffButtons(s) {
    const sid = s.sessionId;
    if (!sid || s.stale || (s.kind === "interactive" && s.pid != null))
        return [];
    return (fleet?.machines ?? [])
        .filter((m) => m.online && m.machine !== s.machine)
        .map((m) => h("button", { onclick: () => openHandoff(s, m) }, `Chuyển sang ${m.label}`));
}
function handoffBody(dryRun) {
    if (!handoffCtx)
        return {};
    const cwd = el("h-cwd", HTMLInputElement).value.trim();
    const message = el("h-message", HTMLTextAreaElement).value.trim();
    return {
        source: handoffCtx.row.machine, target: handoffCtx.target.machine, sessionId: handoffCtx.row.sessionId,
        targetCwd: cwd || null, message: message || null, dryRun,
        force: el("h-force", HTMLInputElement).checked, overwrite: el("h-overwrite", HTMLInputElement).checked,
    };
}
function parsePreview(v) {
    const o = obj(v);
    return { cwd: str(o.cwd) ?? "", warnings: list(o.warnings).flatMap((w) => (typeof w === "string" ? [w] : [])) };
}
async function previewHandoff() {
    if (!handoffCtx)
        return;
    const box = el("h-preview", HTMLDivElement);
    const go = el("h-go", HTMLButtonElement);
    box.replaceChildren(h("p", { class: "muted" }, "Đang kiểm tra hai máy…"));
    go.disabled = true;
    try {
        const p = parsePreview(await send("POST", "/api/handoff", handoffBody(true)));
        const cwd = el("h-cwd", HTMLInputElement);
        if (!cwd.value)
            cwd.value = p.cwd;
        box.replaceChildren(...(p.warnings.length
            ? p.warnings.map((w) => h("div", { class: "warn" }, `⚠ ${w}`))
            : [h("div", { class: "ok" }, `✓ Sẵn sàng: sẽ ghi vào ${p.cwd} trên ${handoffCtx.target.label}.`)]));
        go.disabled = false;
    }
    catch (e) {
        if (e instanceof Unauthorized)
            return;
        const msg = e instanceof Error ? e.message : String(e);
        // let the user opt in to the two recoverable refusals, then re-check
        if (msg.includes("đang chạy dở"))
            el("h-force-wrap", HTMLLabelElement).hidden = false;
        if (msg.includes("đã có transcript"))
            el("h-overwrite-wrap", HTMLLabelElement).hidden = false;
        box.replaceChildren(h("div", { class: "err" }, msg));
    }
}
function openHandoff(row, target) {
    handoffCtx = { row, target };
    el("h-route", HTMLParagraphElement).textContent =
        `${row.name ?? row.id}: ${row.mlabel} → ${target.label}`;
    el("h-cwd", HTMLInputElement).value = "";
    el("h-message", HTMLTextAreaElement).value = "";
    el("h-force", HTMLInputElement).checked = false;
    el("h-overwrite", HTMLInputElement).checked = false;
    el("h-force-wrap", HTMLLabelElement).hidden = row.state !== "working";
    el("h-overwrite-wrap", HTMLLabelElement).hidden = true;
    el("handoff", HTMLDivElement).hidden = false;
    void previewHandoff();
}
async function runHandoff(e) {
    e.preventDefault();
    if (!handoffCtx)
        return;
    const { target } = handoffCtx;
    const go = el("h-go", HTMLButtonElement);
    go.disabled = true;
    try {
        const r = obj(await send("POST", "/api/handoff", handoffBody(false)));
        el("handoff", HTMLDivElement).hidden = true;
        const resumed = str(r.resumedId);
        toast(resumed ? `Đã chuyển sang ${target.label} và chạy tiếp (${resumed}).`
            : `Đã chuyển sang ${target.label}. Gửi tin nhắn ở đó để chạy tiếp.`);
        closeDrawer();
        await refresh();
    }
    catch (err) {
        if (!(err instanceof Unauthorized)) {
            el("h-preview", HTMLDivElement).replaceChildren(h("div", { class: "err" }, err instanceof Error ? err.message : String(err)));
        }
    }
    finally {
        go.disabled = false;
    }
}
function wire() {
    el("handoff-form", HTMLFormElement).addEventListener("submit", (e) => { void runHandoff(e); });
    el("h-close", HTMLButtonElement).addEventListener("click", () => { el("handoff", HTMLDivElement).hidden = true; });
    el("h-recheck", HTMLButtonElement).addEventListener("click", () => { void previewHandoff(); });
    for (const id of ["h-force", "h-overwrite"]) {
        el(id, HTMLInputElement).addEventListener("change", () => { void previewHandoff(); });
    }
    el("login-form", HTMLFormElement).addEventListener("submit", (e) => { void login(e); });
    el("d-close", HTMLButtonElement).addEventListener("click", closeDrawer);
    wireBackNavigation();
    el("d-reload", HTMLButtonElement).addEventListener("click", () => { void loadTab(); });
    document.addEventListener("click", (e) => { closeMoreMenus(e.target instanceof Node ? e.target : undefined); });
    el("drawer", HTMLDivElement).addEventListener("click", (e) => { if (e.target === e.currentTarget)
        closeDrawer(); });
    el("d-compose", HTMLFormElement).addEventListener("submit", (e) => { void sendMessage(e); });
    messageFiles = wireAttachments("d", el("d-compose", HTMLFormElement), el("d-text", HTMLTextAreaElement), "d-compose-note");
    sessionFiles = wireAttachments("n", el("new-form", HTMLFormElement), el("n-prompt", HTMLTextAreaElement), "n-note");
    for (const b of document.querySelectorAll(".tabs button")) {
        b.addEventListener("click", () => {
            const tab = b.dataset.tab;
            if (tab === "transcript" || tab === "logs")
                selectTab(tab);
        });
    }
    el("new-session", HTMLButtonElement).addEventListener("click", openNewSession);
    el("n-close", HTMLButtonElement).addEventListener("click", () => { el("modal", HTMLDivElement).hidden = true; });
    el("n-machine", HTMLSelectElement).addEventListener("change", fillCwds);
    el("n-browse", HTMLButtonElement).addEventListener("click", toggleFolderBrowser);
    el("new-form", HTMLFormElement).addEventListener("submit", (e) => { void startSession(e); });
    el("q", HTMLInputElement).addEventListener("input", render);
    const hist = el("show-history", HTMLInputElement);
    hist.checked = store.get("fleet.history", "0") === "1";
    hist.addEventListener("change", () => { store.set("fleet.history", hist.checked ? "1" : "0"); render(); });
    el("notify", HTMLButtonElement).addEventListener("click", () => { void enableNotifications(); });
    document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || termView?.owns(e.target))
            return;
        if (document.querySelector("details.more[open]"))
            closeMoreMenus();
        else if (!el("handoff", HTMLDivElement).hidden)
            el("handoff", HTMLDivElement).hidden = true;
        else if (!el("modal", HTMLDivElement).hidden)
            el("modal", HTMLDivElement).hidden = true;
        else if (drawer)
            closeDrawer();
    });
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            termView?.hide();
            return;
        }
        if (!timer)
            return;
        void refresh();
        void pollLive(); // back from the background (iPhone): catch up at once
        termView?.wake();
    });
    window.addEventListener("pagehide", () => { termView?.pause(); }); // into the back/forward cache, or gone
    window.addEventListener("pageshow", (e) => { if (e.persisted)
        termView?.wake(); });
}
wire();
start();
