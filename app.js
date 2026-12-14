// My Classroom Dashboard: read-only view of Google Classroom.
// Runs entirely in the browser. The sign-in token stays in memory and is never stored.

const SCOPES = [
  "https://www.googleapis.com/auth/classroom.courses.readonly",
  "https://www.googleapis.com/auth/classroom.coursework.me.readonly",
  "https://www.googleapis.com/auth/classroom.announcements.readonly",
].join(" ");
const API = "https://classroom.googleapis.com/v1";
const LS_KEY = "classroomDashboard.clientId";
const COLORS = ["#1a73e8", "#188038", "#e37400", "#a142f4", "#d93025", "#12b5cb", "#9334e6", "#f538a0"];

const $ = (id) => document.getElementById(id);
const state = {
  token: null,
  tokenClient: null,
  courses: [],           // [{course, color, work: [{cw, sub}], announcements: null|[]}]
  selected: "__upcoming",
  courseTab: "work",
  demo: false,
};

/* ---------- Client ID ---------- */
function getClientId() {
  const fromFile = (window.CLASSROOM_CONFIG && window.CLASSROOM_CONFIG.clientId || "").trim();
  return fromFile || (localStorage.getItem(LS_KEY) || "").trim();
}
function looksLikeClientId(v) {
  return /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(v);
}

/* ---------- Views ---------- */
function show(view) {
  for (const id of ["setupView", "signInView", "dashView"]) $(id).classList.toggle("hidden", id !== view);
  const signedIn = view === "dashView";
  $("signOutBtn").classList.toggle("hidden", !signedIn);
  $("refreshBtn").classList.toggle("hidden", !signedIn || state.demo);
  $("help").classList.toggle("hidden", signedIn);
  $("signOutBtn").textContent = state.demo ? "Exit preview" : "Sign out";
}

function start() {
  const id = getClientId();
  if (!id) { show("setupView"); return; }
  $("clientIdShown").textContent = id.length > 60 ? id.slice(0, 24) + "…" + id.slice(-27) : id;
  show("signInView");
}

$("saveClientIdBtn").onclick = () => {
  const v = $("clientIdInput").value.trim();
  const err = $("clientIdError");
  if (!looksLikeClientId(v)) {
    err.textContent = "That doesn't look like a Client ID. It should look like 1234567890-abc123def.apps.googleusercontent.com (no spaces).";
    err.classList.remove("hidden");
    return;
  }
  err.classList.add("hidden");
  localStorage.setItem(LS_KEY, v);
  state.tokenClient = null;
  start();
};
$("changeClientIdLink").onclick = (e) => {
  e.preventDefault();
  if (window.CLASSROOM_CONFIG && window.CLASSROOM_CONFIG.clientId) {
    alert("Your Client ID is set in config.js. Edit that file to change it.");
    return;
  }
  $("clientIdInput").value = localStorage.getItem(LS_KEY) || "";
  show("setupView");
};
$("showHelpLink").onclick = (e) => { e.preventDefault(); $("help").scrollIntoView({ behavior: "smooth" }); };

/* ---------- Sign in (Google Identity Services) ---------- */
function signInError(msg) {
  $("signInError").textContent = msg;
  $("signInError").classList.remove("hidden");
}
$("signInBtn").onclick = () => {
  $("signInError").classList.add("hidden");
  if (!window.google || !google.accounts || !google.accounts.oauth2) {
    signInError("Google's sign-in script hasn't loaded. Check your internet connection, turn off ad/tracker blocking for this page (Brave Shields), and reload.");
    return;
  }
  if (!state.tokenClient) {
    state.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: getClientId(),
      scope: SCOPES,
      callback: (resp) => {
        if (resp.error) { signInError("Sign-in failed: " + resp.error + (resp.error_description ? " (" + resp.error_description + ")" : "")); return; }
        state.token = resp.access_token;
        state.demo = false;
        loadAll();
      },
      error_callback: (err) => {
        signInError(err.type === "popup_closed" ? "The sign-in window was closed. Try again." :
                    err.type === "popup_failed_to_open" ? "The sign-in popup was blocked. Allow pop-ups for this site and try again." :
                    "Sign-in problem: " + (err.message || err.type));
      },
    });
  }
  state.tokenClient.requestAccessToken();
};

$("signOutBtn").onclick = () => {
  if (state.token && window.google) google.accounts.oauth2.revoke(state.token, () => {});
  state.token = null; state.demo = false; state.courses = [];
  $("whoami").textContent = "";
  start();
};
$("refreshBtn").onclick = () => loadAll();
document.querySelectorAll(".demoBtn").forEach((b) => (b.onclick = () => { state.demo = true; loadDemo(); }));

/* ---------- Classroom API ---------- */
async function api(path, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
    else if (v != null) url.searchParams.set(k, v);
  }
  const r = await fetch(url, { headers: { Authorization: "Bearer " + state.token } });
  if (!r.ok) {
    let msg = r.status + " " + r.statusText;
    try { const j = await r.json(); if (j.error && j.error.message) msg = j.error.message; } catch {}
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r.json();
}
async function apiAll(path, key, params = {}) {
  let out = [], pageToken;
  do {
    const j = await api(path, { ...params, pageSize: 100, pageToken });
    out = out.concat(j[key] || []);
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}

async function loadAll() {
  show("dashView");
  $("contentArea").innerHTML = "";
  $("loading").classList.remove("hidden");
  hideBanner();
  try {
    const courses = await apiAll("/courses", "courses", { studentId: "me", courseStates: "ACTIVE" });
    state.courses = courses.map((course, i) => ({ course, color: COLORS[i % COLORS.length], work: [], announcements: null, error: null }));
    await Promise.all(state.courses.map(loadCourseWork));
    $("whoami").textContent = state.courses.length + " class" + (state.courses.length === 1 ? "" : "es");
    renderSidebar();
    render();
  } catch (e) {
    if (e.status === 401) { state.token = null; start(); signInError("Your sign-in expired. Please sign in again."); return; }
    $("contentArea").innerHTML = "";
    showBanner(friendlyError(e));
  } finally {
    $("loading").classList.add("hidden");
  }
}

async function loadCourseWork(c) {
  try {
    const [work, subs] = await Promise.all([
      apiAll(`/courses/${c.course.id}/courseWork`, "courseWork", { orderBy: "dueDate desc" }),
      apiAll(`/courses/${c.course.id}/courseWork/-/studentSubmissions`, "studentSubmissions", { userId: "me" }),
    ]);
    const byWork = Object.fromEntries(subs.map((s) => [s.courseWorkId, s]));
    c.work = work.map((cw) => ({ cw, sub: byWork[cw.id] || null }));
  } catch (e) {
    c.error = friendlyError(e);
  }
}

async function loadAnnouncements(c) {
  if (state.demo || c.announcements) return;
  try {
    c.announcements = await api(`/courses/${c.course.id}/announcements`, { pageSize: 30, orderBy: "updateTime desc" })
      .then((j) => j.announcements || []);
  } catch (e) {
    c.announcements = [];
    c.annError = friendlyError(e);
  }
}

function friendlyError(e) {
  const m = String(e.message || e);
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(m)) return "The Google Classroom API isn't turned on in your Google Cloud project yet (setup step 3). Turn it on, wait a couple of minutes, then click Refresh.";
  if (e.status === 403) return "Google said no (403): " + m + ". Your school may block third-party apps. Ask your teacher or school IT.";
  return "Something went wrong: " + m;
}
function showBanner(msg) { $("banner").textContent = msg; $("banner").classList.remove("hidden"); }
function hideBanner() { $("banner").classList.add("hidden"); }

/* ---------- Status logic ---------- */
function dueDateOf(cw) {
  if (!cw.dueDate) return null;
  const { year, month, day } = cw.dueDate;
  const t = cw.dueTime || {};
  // Classroom stores due date/time in UTC
  return new Date(Date.UTC(year, month - 1, day, t.hours ?? 23, t.minutes ?? 59));
}
function statusOf(item) {
  const s = item.sub, due = dueDateOf(item.cw), now = new Date();
  const st = s ? s.state : "NEW";
  if (st === "RETURNED") {
    const g = s.assignedGrade ?? s.draftGrade;
    return { cls: "s-graded", label: g != null && item.cw.maxPoints ? `Returned · ${g}/${item.cw.maxPoints}` : "Returned", done: true };
  }
  if (st === "TURNED_IN") return { cls: "s-done", label: s.late ? "Turned in late" : "Turned in", done: true };
  if (due && due < now) return { cls: "s-missing", label: "Missing", done: false, missing: true };
  if (due && due - now < 3 * 864e5) return { cls: "s-due", label: "Due soon", done: false };
  return { cls: "s-assigned", label: "Assigned", done: false };
}
function fmtDue(cw) {
  const d = dueDateOf(cw);
  if (!d) return "No due date";
  const opts = { weekday: "short", month: "short", day: "numeric" };
  const hasTime = cw.dueTime && (cw.dueTime.hours != null || cw.dueTime.minutes != null);
  return "Due " + d.toLocaleDateString(undefined, opts) + (hasTime ? ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "");
}
const typeLabel = { ASSIGNMENT: "Assignment", SHORT_ANSWER_QUESTION: "Question", MULTIPLE_CHOICE_QUESTION: "Question" };

/* ---------- Rendering ---------- */
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function safeLink(u) { return /^https:\/\//.test(u || "") ? u : "#"; }

function renderSidebar() {
  const list = $("courseList");
  list.innerHTML = "";
  for (const c of state.courses) {
    const missing = c.work.filter((w) => statusOf(w).missing).length;
    const b = document.createElement("button");
    b.className = "course-btn";
    b.dataset.course = c.course.id;
    b.style.setProperty("--c", c.color);
    b.innerHTML = (missing ? `<span class="badge-count" title="Missing">${missing}</span>` : "") +
      esc(c.course.name) + (c.course.section ? `<span class="sub">${esc(c.course.section)}</span>` : "");
    list.appendChild(b);
  }
  document.querySelectorAll(".course-btn").forEach((b) => {
    b.onclick = () => { state.selected = b.dataset.course; state.courseTab = "work"; render(); };
  });
}

function itemHtml(w, courseName) {
  const st = statusOf(w), cw = w.cw;
  const link = safeLink((w.sub && w.sub.alternateLink) || cw.alternateLink);
  return `<div class="item">
    <div>
      <div class="title"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(cw.title)}</a></div>
      <div class="meta">${courseName ? esc(courseName) + " · " : ""}${esc(typeLabel[cw.workType] || "Material")} · ${esc(fmtDue(cw))}${cw.maxPoints ? " · " + cw.maxPoints + " pts" : ""}</div>
    </div>
    <span class="status ${st.cls}">${esc(st.label)}</span>
  </div>`;
}

function render() {
  document.querySelectorAll(".course-btn").forEach((b) => b.classList.toggle("active", b.dataset.course === state.selected));
  const area = $("contentArea");
  if (!state.courses.length) {
    area.innerHTML = `<div class="empty">No active classes found for this Google account. Are you signed in with your school account?</div>`;
    return;
  }
  if (state.selected === "__upcoming") return renderUpcoming(area);
  const c = state.courses.find((x) => x.course.id === state.selected);
  if (c) renderCourse(area, c);
}

function renderUpcoming(area) {
  const all = state.courses.flatMap((c) => c.work.map((w) => ({ ...w, c })));
  const missing = all.filter((w) => statusOf(w).missing).sort((a, b) => dueDateOf(b.cw) - dueDateOf(a.cw));
  const upcoming = all.filter((w) => { const s = statusOf(w), d = dueDateOf(w.cw); return !s.done && !s.missing && d; })
    .sort((a, b) => dueDateOf(a.cw) - dueDateOf(b.cw));
  const noDate = all.filter((w) => !statusOf(w).done && !dueDateOf(w.cw) && w.cw.workType && w.cw.workType !== "MATERIAL");
  const errs = state.courses.filter((c) => c.error).map((c) => `${esc(c.course.name)}: ${esc(c.error)}`);

  area.innerHTML = `
    <h2>Upcoming &amp; missing</h2>
    <p class="muted">${upcoming.length} to do · <b style="color:var(--red)">${missing.length} missing</b> · across ${state.courses.length} classes</p>
    ${errs.length ? `<div class="banner">${errs.join("<br>")}</div>` : ""}
    <div class="section-title">Due next</div>
    ${upcoming.length ? upcoming.map((w) => itemHtml(w, w.c.course.name)).join("") : `<div class="empty">Nothing due. Nice! 🎉</div>`}
    <div class="section-title">Missing</div>
    ${missing.length ? missing.map((w) => itemHtml(w, w.c.course.name)).join("") : `<div class="empty">No missing work.</div>`}
    ${noDate.length ? `<div class="section-title">Not turned in, no due date</div>${noDate.map((w) => itemHtml(w, w.c.course.name)).join("")}` : ""}
  `;
}

async function renderCourse(area, c) {
  const co = c.course;
  const head = `
    <h2>${esc(co.name)}</h2>
    <p class="muted">${esc([co.section, co.room && "Room " + co.room].filter(Boolean).join(" · "))}
      ${co.alternateLink ? ` · <a href="${esc(safeLink(co.alternateLink))}" target="_blank" rel="noopener">Open in Classroom ↗</a>` : ""}</p>
    <div class="tabs">
      <button data-tab="work" class="${state.courseTab === "work" ? "active" : ""}">Classwork (${c.work.length})</button>
      <button data-tab="ann" class="${state.courseTab === "ann" ? "active" : ""}">Announcements</button>
    </div>`;
  let body = "";
  if (state.courseTab === "work") {
    if (c.error) body = `<div class="banner">${esc(c.error)}</div>`;
    else if (!c.work.length) body = `<div class="empty">No classwork posted yet.</div>`;
    else {
      const sorted = [...c.work].sort((a, b) => (dueDateOf(b.cw) || new Date(b.cw.creationTime)) - (dueDateOf(a.cw) || new Date(a.cw.creationTime)));
      const todo = sorted.filter((w) => !statusOf(w).done), done = sorted.filter((w) => statusOf(w).done);
      body = `<div class="section-title">To do (${todo.length})</div>` +
        (todo.length ? todo.map((w) => itemHtml(w)).join("") : `<div class="empty">All caught up.</div>`) +
        `<div class="section-title">Done (${done.length})</div>` +
        (done.length ? done.map((w) => itemHtml(w)).join("") : `<div class="empty">Nothing turned in yet.</div>`);
    }
  } else {
    area.innerHTML = head + `<div class="muted">Loading announcements…</div>`;
    wireTabs(area, c);
    await loadAnnouncements(c);
    if (state.selected !== co.id || state.courseTab !== "ann") return;
    const anns = c.announcements || [];
    body = (c.annError ? `<div class="banner">${esc(c.annError)}</div>` : "") +
      (anns.length ? anns.map((a) => `<div class="item">
          <div class="meta">${new Date(a.updateTime || a.creationTime).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div>
          ${a.alternateLink ? `<a class="meta" href="${esc(safeLink(a.alternateLink))}" target="_blank" rel="noopener">Open ↗</a>` : "<span></span>"}
          <div class="desc">${esc(a.text)}</div>
        </div>`).join("") : `<div class="empty">No announcements.</div>`);
  }
  area.innerHTML = head + body;
  wireTabs(area, c);
}
function wireTabs(area, c) {
  area.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => { state.courseTab = b.dataset.tab; renderCourse(area, c); }));
}

/* ---------- Sample data (preview without signing in) ---------- */
function loadDemo() {
  const d = (offsetDays) => { const x = new Date(Date.now() + offsetDays * 864e5); return { year: x.getUTCFullYear(), month: x.getUTCMonth() + 1, day: x.getUTCDate() }; };
  const mk = (id, title, due, state_, extra = {}) => ({
    cw: { id, title, workType: "ASSIGNMENT", dueDate: due == null ? undefined : d(due), dueTime: due == null ? undefined : { hours: 23, minutes: 59 }, maxPoints: 100, creationTime: new Date().toISOString(), ...extra },
    sub: state_ ? { courseWorkId: id, state: state_, ...(extra.sub || {}) } : null,
  });
  state.courses = [
    { course: { id: "c1", name: "Environmental Science", section: "Period 3" }, color: COLORS[1], announcements: [
        { text: "Final review worksheet is posted on Kami. Finish it before the final on Thursday!", updateTime: new Date().toISOString() },
        { text: "Reminder: bring a calculator for the energy unit quiz.", updateTime: new Date(Date.now() - 5 * 864e5).toISOString() }],
      work: [mk("a1", "Final Review Worksheet (Kami)", 2, "CREATED"), mk("a2", "Biomes Lab Report", -3, "CREATED"),
             mk("a3", "Carbon Cycle Diagram", -8, "RETURNED", { sub: { assignedGrade: 92 } }), mk("a4", "Energy Unit Quiz", -12, "TURNED_IN")] },
    { course: { id: "c2", name: "English 10", section: "Period 1" }, color: COLORS[0], announcements: [],
      work: [mk("b1", "Essay draft: The Great Gatsby", 6, "CREATED"), mk("b2", "Vocab Quiz 12", -1, "TURNED_IN", { sub: { late: true } }), mk("b3", "Reading log", null, "CREATED")] },
    { course: { id: "c3", name: "Algebra II", section: "Period 5" }, color: COLORS[2], announcements: [],
      work: [mk("m1", "Unit 6 Practice Set", 1, "CREATED"), mk("m2", "Logarithms Homework", 9, "CREATED"), mk("m3", "Unit 5 Test Corrections", -2, "CREATED")] },
  ];
  show("dashView");
  hideBanner();
  showBanner("👀 This is sample data so you can see how it looks. Sign in to see your real classes.");
  $("whoami").textContent = "Preview";
  state.selected = "__upcoming";
  renderSidebar();
  render();
}

start();

// Show this site's real address in the setup steps (localhost, Netlify, etc.)
document.querySelectorAll(".origin").forEach((el) => (el.textContent = location.origin));
