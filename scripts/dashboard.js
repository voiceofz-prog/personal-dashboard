const VERSION = "2026.12.26.2";
let dashboardReadEpoch = 0;
const QUEUE_KEY = "jessica-dashboard-pending-v2";
const DEFERRED_PREFIX = QUEUE_KEY + ":deferred:";
const REVIEW_PREFIX = QUEUE_KEY + ":review:";
const LEGACY_QUEUE_KEY = "jessica-dashboard-pending-v1";
const TOKEN_KEY = "jessica-dashboard-session-v1";
const DATA_CACHE_KEY = "jessica-dashboard-last-data-v2";
const SessionSecurity = globalThis.DashboardSessionSecurity;
const REVIEW_DURATION_MS = 5 * 60 * 1000;
const FITNESS_BUNDLE_TABLE = "fitness_entry_bundle";
const FITNESS_CREATE_INTENT = "create";
const FITNESS_EDIT_LOCK_MESSAGE = "Editing existing Fitness records is temporarily paused to protect historical fields. You can still view past records and create a new entry.";
const FITNESS_QUEUE_REVIEW_MESSAGE = "This pending Fitness item was created by an older build and cannot be synced safely or re-confirmed in the current app. It remains on this device; review the source record before clearing it.";
const WRITABLE_TABLES = new Set([
  "english_review_events",
  "english_self_checks",
  "fitness_daily_entries",
  "fitness_workouts"
]);

const state = {
  activeView: "home",
  config: null,
  session: null,
  authResolved: false,
  demoData: null,
  data: null,
  pending: loadQueue(),
  supabaseReady: false,
  lastSync: null,
  lastReadError: null,
  lastWriteError: null,
  moduleStatus: {
    english: { ok: false, error: null, updatedAt: null },
    fitness: { ok: false, error: null, updatedAt: null }
  },
  reviewSession: null,
  reviewTimerId: null,
  editingFitnessId: null,
  lastSavedReport: ""
};

const views = {
  home: document.getElementById("homeView"),
  english: document.getElementById("englishView"),
  fitness: document.getElementById("fitnessView"),
  settings: document.getElementById("settingsView")
};

const pageTitle = document.getElementById("pageTitle");
const toast = document.getElementById("toast");

async function init() {
  setDefaultDates();
  document.addEventListener("visibilitychange", syncDefaultDate);
  window.addEventListener("pageshow", syncDefaultDate);
  bindNavigation();
  bindAuthAndSettings();
  bindEnglishReview();
  bindFitnessForm();
  globalThis.FitnessRecordsUI?.bind();
  bindNetworkEvents();
  render();
  await loadConfig();
  await restoreSession();
  state.authResolved = true;

  if (state.session) {
    await withQueueLock(adoptLegacyPendingRecords);
    await loadDashboardData();
    await refreshDashboardData({ silent: true });
  }

  render();
  registerServiceWorker();
}

function bindNavigation() {
  window.addEventListener("resize", () => {
    const field = document.activeElement;
    if (!field?.matches("input, select, textarea") || !field.closest(".view.active")) return;
    requestAnimationFrame(() => {
      const bounds = field.getBoundingClientRect();
      if (bounds.bottom > document.getElementById("bottomNav").getBoundingClientRect().top ||
          bounds.top < document.getElementById("appHeader").getBoundingClientRect().bottom) {
        field.scrollIntoView({block:"center"});
      }
    });
  });
  // A Fitness bookmark must select the screen, including after sign-in/Demo.
  const openFitnessRoute = () => {
    if (window.location.hash === "#fitness") switchView("fitness");
  };
  window.addEventListener("hashchange", openFitnessRoute);
  openFitnessRoute();
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => switchView(button.dataset.view));
  });
  document.querySelectorAll("[data-jump]").forEach((button) => {
    button.addEventListener("click", () => switchView(button.dataset.jump));
  });
  document.getElementById("homeLearningMap").addEventListener("click", (event) => {
    if (event.target.closest("[data-jump-learning-map]")) openLearningMap();
  });
}

function bindAuthAndSettings() {
  document.getElementById("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = formToObject(event.target);
    await login(values.email, values.password);
  });
  document.getElementById("demoModeButton").addEventListener("click", enterDemoPreview);
  document.getElementById("logoutButton").addEventListener("click", logout);
  document.getElementById("syncButton").addEventListener("click", async () => {
    await syncPending();
    await refreshDashboardData();
  });
  document.getElementById("refreshButton").addEventListener("click", () => refreshDashboardData());
  document.getElementById("clearLocalButton").addEventListener("click", clearLocalQueue);
  document.getElementById("problemFilter").addEventListener("change", renderEnglish);
  window.addEventListener("storage", handleSessionStorageChange);
}

function bindNetworkEvents() {
  window.addEventListener("online", async () => {
    renderNetwork();
    await syncPending();
    await refreshDashboardData({ silent: true });
  });
  window.addEventListener("offline", () => {
    if (state.data?.english) state.data.english.learningMap = emptyLearningMap("offline");
    renderNetwork();
    render();
  });
}

async function loadConfig() {
  try {
    const response = await fetch("config.json", { cache: "no-store" });
    if (!response.ok) throw new Error("No config.json");
    state.config = await response.json();
    state.supabaseReady = isValidRuntimeConfig(state.config);
  } catch (error) {
    state.config = null;
    state.supabaseReady = false;
  }
}

function isValidRuntimeConfig(config) {
  if (!config?.supabaseUrl || !config?.supabaseAnonKey) return false;
  if (config.supabaseUrl.includes("YOUR_PROJECT_REF") || config.supabaseAnonKey.includes("YOUR_")) return false;

  try {
    const url = new URL(config.supabaseUrl);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".supabase.co")) return false;
  } catch (error) {
    return false;
  }

  const [, payload] = String(config.supabaseAnonKey).split(".");
  if (!payload) return true;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "=");
    return JSON.parse(atob(normalized)).role !== "service_role";
  } catch (error) {
    return false;
  }
}

async function loadDashboardData() {
  try {
    const response = await fetch("data/demo.json?build=2026.12.26.2", { cache: "no-store" });
    if (!response.ok) throw new Error("Demo data unavailable");
    state.demoData = normalizeDemoData(await response.json());
  } catch (error) {
    state.demoData = emptyDashboard();
  }

  if (state.session?.demo) {
    state.data = clone(state.demoData);
    state.data.english.learningMap = emptyLearningMap("offline");
    state.moduleStatus.english = { ok: true, error: null, updatedAt: new Date().toISOString() };
    state.moduleStatus.fitness = { ok: true, error: null, updatedAt: new Date().toISOString() };
    return;
  }

  state.data = loadCachedData() || emptyDashboard();
  state.data.english.learningMap = emptyLearningMap(learningMapUnavailableStatus());
}

async function restoreSession() {
  const raw = localStorage.getItem(TOKEN_KEY);
  if (!raw) return;
  let verifying;
  try {
    const stored = JSON.parse(raw);
    if (stored?.demo && !state.supabaseReady) {
      state.session = stored;
      return;
    }
    if (!state.supabaseReady) {
      // A missing runtime configuration cannot establish that the session expired.
      state.session = null;
      state.data = null;
      state.lastReadError = "Session verification unavailable";
      return;
    }
    const verifiedSession = await SessionSecurity?.verifyStoredSession(stored, {
      refreshSession: async (candidate) => {
        state.session = candidate;
        verifying = candidate;
        await refreshAccessTokenIfNeeded();
        verifying = state.session;
        return state.session;
      },
      getUser: async () => supabaseFetch("/auth/v1/user", { method: "GET" }, true)
    });
    if (!verifiedSession) throw new Error("Stored session could not be verified");
    if (state.session !== verifying || !sessionStillStored(verifying)) {
      if (state.session === verifying) state.session = null;
      return;
    }
    state.session = verifiedSession;
    localStorage.setItem(TOKEN_KEY, JSON.stringify(state.session));
  } catch (error) {
    if (verifying && state.session !== verifying) return;
    if (verifying && !sessionStillStored(verifying)) {
      state.session = null;
      state.data = null;
      return;
    }
    if (error?.transportFailure || error?.status >= 500) {
      state.session = null;
      state.data = null;
      state.lastReadError = "Session verification unavailable";
      return;
    }
    clearInvalidStoredSession();
  }
}

async function enterDemoPreview() {
  state.session = {
    access_token: "demo-preview",
    refresh_token: "",
    expires_at: Math.floor(Date.now() / 1000) + 86400,
    user: { id: "demo-preview", email: "demo-preview.local" },
    demo: true
  };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(state.session));
  await loadDashboardData();
  state.activeView = "home";
  render();
  showToast("Demo preview opened");
}

async function login(email, password) {
  if (!state.supabaseReady) {
    showToast("Configuration unavailable");
    return;
  }

  try {
    const result = await supabaseFetch(
      "/auth/v1/token?grant_type=password",
      { method: "POST", body: JSON.stringify({ email, password }) },
      false
    );
    state.session = {
      access_token: result.access_token,
      refresh_token: result.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + Number(result.expires_in || 3600),
      user: result.user
    };
    localStorage.setItem(TOKEN_KEY, JSON.stringify(state.session));
    await withQueueLock(adoptLegacyPendingRecords);
    await loadDashboardData();
    await syncPending();
    await refreshDashboardData({ silent: true });
    showToast("Logged in");
  } catch (error) {
    showToast(`Login failed: ${friendlyError(error)}`);
  }
  render();
}

async function logout() {
  const session = state.session;
  if (pendingForCurrentUser().length && !window.confirm("Log out? Unsynced records will remain on this device for this account.")) return;
  let remoteLogoutError = null;
  if (state.supabaseReady && state.session && !state.session.demo) {
    try {
      await supabaseFetch("/auth/v1/logout?scope=local", { method: "POST" }, true);
    } catch (error) {
      remoteLogoutError = error;
    }
  }
  if (state.session && state.session !== session) return;
  stopReviewTimer();
  state.session = null;
  state.data = null;
  state.demoData = null;
  state.pending = loadQueue();
  state.reviewSession = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(DATA_CACHE_KEY);
  render();
  showToast(remoteLogoutError ? "Logged out locally; remote session revocation failed" : "Logged out");
}

function handleSessionStorageChange(event) {
  if (event.key === QUEUE_KEY || event.key?.startsWith(DEFERRED_PREFIX) || event.key?.startsWith(REVIEW_PREFIX)) {
    state.pending = loadQueue();
    if (state.session && state.authResolved) render();
    return;
  }
  if (event.key !== TOKEN_KEY || !state.session) return;
  const stored = SessionSecurity.normalizeStoredSession(loadJson(TOKEN_KEY,null));
  if (event.newValue && stored?.user.id === state.session.user.id) {
    state.session = stored;
    return;
  }
  stopReviewTimer();
  state.session = null;
  state.data = null;
  state.demoData = null;
  state.pending = loadQueue();
  state.reviewSession = null;
  render();
  showToast("Logged out in another tab");
}

function clearInvalidStoredSession() {
  state.session = null;
  state.data = null;
  state.reviewSession = null;
  state.lastWriteError = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(DATA_CACHE_KEY);
}

async function refreshDashboardData(options = {}) {
  const readEpoch = ++dashboardReadEpoch;
  const readOwner = state.session?.user?.id;
  const currentRead = () => readEpoch === dashboardReadEpoch && readOwner === state.session?.user?.id;
  if (!canUseCloud()) {
    if (state.data?.english) state.data.english.learningMap = emptyLearningMap(learningMapUnavailableStatus());
    render();
    return;
  }

  try {
    await refreshAccessTokenIfNeeded();
  } catch (error) {
    if (!currentRead()) return;
    if ([400, 401, 403].includes(error?.status)) {
      clearInvalidStoredSession();
    }
    state.lastReadError = friendlyError(error);
    render();
    return;
  }

  if (!currentRead()) return;
  const next = clone(state.data || emptyDashboard());
  next.english.learningMap = emptyLearningMap("loading");
  state.data = composeDashboard(next);
  render();

  const [englishResult, fitnessResult, learningMapResult] = await Promise.allSettled([
    fetchEnglishRows(),
    fetchFitnessRows(),
    fetchEnglishLearningMap()
  ]);
  const now = new Date().toISOString();
  if (!currentRead()) return;

  if (englishResult.status === "fulfilled") {
    next.english = buildEnglishData(englishResult.value);
    state.moduleStatus.english = { ok: true, error: null, updatedAt: now };
  } else {
    const message = friendlyError(englishResult.reason);
    state.moduleStatus.english = { ...state.moduleStatus.english, ok: false, error: message };
  }

  if (fitnessResult.status === "fulfilled") {
    next.fitness = buildFitnessData(fitnessResult.value);
    state.moduleStatus.fitness = { ok: true, error: null, updatedAt: now };
  } else {
    const message = friendlyError(fitnessResult.reason);
    state.moduleStatus.fitness = { ...state.moduleStatus.fitness, ok: false, error: message };
  }

  if (learningMapResult.status === "fulfilled") {
    next.english.learningMap = learningMapResult.value;
  } else {
    next.english.learningMap = emptyLearningMap("error", friendlyError(learningMapResult.reason));
  }

  next._source = "cloud";
  state.data = composeDashboard(next);
  if (englishResult.status === "fulfilled" || fitnessResult.status === "fulfilled") {
    state.lastSync = now;
  }
  state.lastReadError = [state.moduleStatus.english.error, state.moduleStatus.fitness.error].filter(Boolean).join(" | ") || null;
  saveCachedData(state.data);
  if (!options.silent) showToast(state.lastReadError ? "Refresh completed with a module warning" : "Dashboard refreshed");
  render();
  if (fitnessResult.status === "fulfilled") globalThis.FitnessRecordBrowserUI?.refresh();
}

async function fetchEnglishRows() {
  const [focus, sessions, problems, reviewCards, reviewEvents, selfChecks, reviewCycles] = await Promise.all([
    selectRows("english_focus_cards", "select=*&order=updated_at.desc&limit=1"),
    selectRows("english_sessions", "select=*&order=session_date.desc,created_at.desc&limit=8"),
    selectRows("english_problem_tracker", "select=*&order=updated_at.desc"),
    selectRows("english_review_cards", "select=*&active=eq.true&order=sort_order.asc,updated_at.desc"),
    selectRows("english_review_events", "select=*&order=reviewed_at.desc&limit=200"),
    selectRows("english_self_checks", "select=*&order=updated_at.desc,created_at.desc&limit=30"),
    selectRows("jessica_review_cycles", "select=*&domain=eq.english&status=eq.active&order=reviewed_at.desc&limit=1")
  ]);
  return { focus, sessions, problems, reviewCards, reviewEvents, selfChecks, reviewCycles };
}

async function fetchEnglishLearningMap() {
  const snapshots = await selectRows(
    "english_learning_map_snapshots",
    "select=*,jessica_review_cycles!inner(domain,status)&jessica_review_cycles.domain=eq.english&jessica_review_cycles.status=eq.active&order=updated_at.desc&limit=1"
  );
  if (!snapshots.length) return emptyLearningMap("empty");
  return { status: "ready", data: normalizeLearningMap(snapshots[0]), error: null };
}

async function fetchFitnessRows() {
  const [dailyEntries, workouts, planTargets, weeklyReviews, exerciseTargets, reviewCycles] = await Promise.all([
    selectRows("fitness_daily_entries", "select=*&order=entry_date.desc,created_at.desc&limit=60"),
    selectRows("fitness_workouts", "select=*&order=workout_date.desc,created_at.desc&limit=200"),
    selectRows("fitness_plan_targets", "select=*&order=sort_order.asc,updated_at.desc"),
    selectRows("fitness_weekly_reviews", "select=*&order=week_start.desc&limit=8"),
    selectRows("fitness_exercise_targets", "select=*&active=eq.true&order=plan_type.asc,sort_order.asc"),
    selectRows("jessica_review_cycles", "select=*&domain=eq.fitness&status=eq.active&order=reviewed_at.desc")
  ]);
  let recordHeads = [], activities = [], reviewAcknowledgements = [];
  let recordsV2Ready = false;
  const v2Reads = await Promise.allSettled([
    selectAllFitnessRows("fitness_record_heads", "select=*&order=record_kind.asc,record_id.asc"),
    selectAllFitnessRows("fitness_activities", "select=*&order=id.asc"),
    selectAllFitnessRows("fitness_review_acknowledgements", "select=*&order=record_kind.asc,record_id.asc,revision.asc"),
    selectRows("fitness_record_revisions", "select=record_id&limit=1"),
    ...["fitness_daily_effective", "fitness_workouts_effective", "fitness_activities_effective"].map((table) => selectRows(table, "select=id&limit=1"))
  ]);
  const missing = ({ status, reason }) => status === "rejected" && [404, 400].includes(reason?.status) && /PGRST205|42P01|does not exist|schema cache/i.test(reason.message || "");
  if (v2Reads.every((r) => r.status === "fulfilled")) {
    [recordHeads, activities, reviewAcknowledgements] = v2Reads.slice(0, 3).map((r) => r.value);
    recordsV2Ready = true;
  } else if (!v2Reads.every(missing)) {
    const failure = v2Reads.find((r) => r.status === "rejected" && !missing(r));
    if (failure) throw failure.reason;
    throw new Error("FITNESS_V2_INCOMPLETE: 部分新版資料介面缺失，請完成資料庫升級後重新整理");
  }
  return { dailyEntries, workouts, planTargets, weeklyReviews, exerciseTargets, reviewCycles, recordHeads, activities, reviewAcknowledgements, recordsV2Ready };
}

async function selectAllFitnessRows(table, query) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const page = await selectRows(table, `${query}&limit=500&offset=${offset}`);
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}

async function selectRows(table, query) {
  const userId = encodeURIComponent(state.session.user.id);
  return supabaseFetch(`/rest/v1/${table}?${query}&user_id=eq.${userId}`, { method: "GET" }, true);
}

function buildEnglishData(rows) {
  const focus = rows.focus[0] || {};
  return {
    cefr: focus.cefr || "No level yet",
    currentFocus: focus.current_focus || "Add a speaking focus for the next commute review.",
    tags: normalizeArray(focus.tags, []),
    reviewSentences: normalizeArray(focus.review_sentences, []),
    problems: rows.problems.map((item) => ({
      problem: item.problem,
      status: item.status,
      latestEvidence: item.latest_evidence || "No recent evidence yet.",
      improvementLooksLike: item.improvement_condition || "Define an observable improvement."
    })),
    improvementLog: rows.sessions.map((item) => ({
      date: item.session_date || dateOnly(item.created_at),
      title: item.topic || "English practice",
      detail: [item.improvement, item.next_focus].filter(Boolean).join(" Next: ") || item.main_bottleneck || "Session summary saved."
    })),
    reviewCards: rows.reviewCards.map(EnglishDomain.normalizeReviewCard),
    _reviewEvents: rows.reviewEvents.map((item) => EnglishDomain.normalizeReviewEvent(item)),
    _selfChecks: rows.selfChecks.map((item) => EnglishDomain.normalizeSelfCheck(item)),
    jessicaReview: rows.reviewCycles[0] ? normalizeJessicaReview(rows.reviewCycles[0]) : null,
    learningMap: emptyLearningMap(learningMapUnavailableStatus())
  };
}

function buildFitnessData(rows) {
  const fitness = emptyFitness();
  fitness._entries = rows.dailyEntries.map(normalizeFitnessEntry);
  fitness._workouts = rows.workouts.map(normalizeWorkout);
  fitness.planTargets = rows.planTargets.map((item) => ({
    title: item.title,
    status: item.status || "Baseline",
    detail: item.detail || "No detail yet."
  }));
  fitness._weeklyReviews = rows.weeklyReviews;
  fitness.exerciseTargets = rows.exerciseTargets.map(normalizeExerciseTarget);
  fitness.jessicaReviews = rows.reviewCycles.map(normalizeJessicaReview);
  fitness.jessicaReview = fitness.jessicaReviews.length === 1 ? fitness.jessicaReviews[0] : null;
  fitness._activities = rows.activities || [];
  fitness._reviewAcknowledgements = rows.reviewAcknowledgements || [];
  fitness.recordsV2Ready = Boolean(rows.recordsV2Ready);
  for (const head of rows.recordHeads || []) {
    const rowsForKind = { daily: fitness._entries, workout: fitness._workouts, activity: fitness._activities }[head.record_kind];
    if (!rowsForKind) continue;
    const normalized = head.record_kind === "daily" ? normalizeFitnessEntry(head.snapshot) : head.record_kind === "workout" ? normalizeWorkout(head.snapshot) : head.snapshot;
    const row = { ...normalized, revision: head.revision, withdrawn: head.withdrawn, updated_at: head.changed_at };
    const i = rowsForKind.findIndex((r) => r.id === head.record_id);
    if (i < 0) rowsForKind.push(row); else rowsForKind[i] = row;
  }
  return recalculateFitness(fitness);
}

function composeDashboard(data) {
  const result = clone(data);
  const progress = EnglishDomain.progressStats(result.english);
  const recommendation = computeFitnessRecommendation(result.fitness);
  const updates = buildRecentUpdates(result);
  result.home = {
    todayFocus: progress.nextFocus || recommendation.title || "Choose one useful action for today.",
    todaySummary: `English: ${progress.reviewed} cards in 7 days. Fitness: ${recommendation.summary}.`,
    recentUpdates: updates
  };
  return result;
}

function buildRecentUpdates(data) {
  const updates = [];
  const sessions = EnglishDomain.groupReviewEventsBySession(data.english._reviewEvents || []);
  sessions.slice(0, 3).forEach((session) => {
    updates.push({
      date: dateOnly(session.reviewedAt),
      title: "Commute review",
      detail: `${session.count} cards: ${session.mastered} mastered, ${session.again} to review again.`
    });
  });
  EnglishDomain.sortedSelfChecks(data.english._selfChecks).slice(0, 2).forEach((item) => {
    updates.push({
      date: item.check_date,
      title: "English review summary",
      detail: [item.answer_chain, item.future_action, item.note].filter(Boolean).join(" / ") || "Summary saved."
    });
  });
  (data.fitness._entries || []).filter((row) => !row.withdrawn).slice(0, 5).forEach((item) => {
    updates.push({
      date: item.entry_date,
      title: item.training_status === "trained" ? "Training logged" : "Recovery logged",
      detail: fitnessEntrySummary(item)
    });
  });
  (data.fitness._activities || []).filter((row) => !row.withdrawn).slice(0, 5).forEach((item) => updates.push({ date: item.activity_date, title: item.name, detail: globalThis.FitnessRecordsUI?.summary(item,"activity") || item.name }));
  return updates.sort((a, b) => compareDateDesc(a.date, b.date)).slice(0, 8);
}

async function saveOperation(table, payload, options = {}) {
  const operation = options.operation || "insert";
  const rowId = options.rowId || payload.id || crypto.randomUUID();
  const item = {
    id: options.queueId || crypto.randomUUID(),
    operation,
    table,
    row_id: rowId,
    payload: operation === "delete" ? {} : { ...payload, id: rowId },
    owner_user_id: state.session?.user?.id || null,
    queued_at: new Date().toISOString()
  };

  if (state.session?.demo) return item;

  if (!canUseCloud() || !navigator.locks) {
    await enqueueOperation(item);
    state.lastWriteError = "Waiting for connection";
    render();
    return item;
  }

  try {
    await refreshAccessTokenIfNeeded();
    await executeOperation(item);
    if (state.session?.user?.id === item.owner_user_id) state.lastWriteError = null;
  } catch (error) {
    const message = friendlyError(error);
    await enqueueOperation({ ...item, last_error: message, last_attempt_at: new Date().toISOString() });
    if (state.session?.user?.id !== item.owner_user_id) return item;
    state.lastWriteError = message;
  }
  return item;
}

function upsertPendingOperation(item) {
  const index = state.pending.findIndex((queued) =>
    queued.owner_user_id === item.owner_user_id &&
    queued.table === item.table &&
    queued.row_id === item.row_id
  );
  if (index < 0) {
    state.pending.push(item);
    return;
  }

  const existing = state.pending[index];
  if (existing.operation === "insert" && item.operation === "delete") {
    state.pending.splice(index, 1);
    return;
  }
  if (existing.operation === "insert" && item.operation === "update") {
    state.pending[index] = {
      ...item,
      operation: "insert",
      payload: { ...existing.payload, ...item.payload }
    };
    return;
  }
  state.pending[index] = item;
}

async function executeOperation(item) {
  if (!item.owner_user_id || item.owner_user_id !== state.session.user.id) {
    throw new Error("Pending operation is not owned by this session");
  }
  if (isUnsafeFitnessPendingItem(item)) throw new Error(FITNESS_QUEUE_REVIEW_MESSAGE);
  if (state.config?.fitnessRecordsV2ReadOnly && ["fitness_records_v2", FITNESS_BUNDLE_TABLE].includes(item.table)) throw new Error("Fitness is temporarily read-only; pending records remain on this device");
  if (item.table === "fitness_records_v2") {
    if (item.intent !== "fitness-records/v2" || item.operation !== "rpc" || item.payload?.request_id !== item.row_id || !globalThis.FitnessRecords?.isRequest(item.payload)) throw new Error("Invalid Fitness v2 queue envelope");
    return supabaseFetch("/rest/v1/rpc/save_fitness_record_v2", { method: "POST", body: JSON.stringify({ p_request: item.payload }) });
  }
  const userId = encodeURIComponent(state.session.user.id);
  const rowId = encodeURIComponent(item.row_id);

  if (item.table === FITNESS_BUNDLE_TABLE) {
    if (!isFitnessCreateOperation(item)) throw new Error(FITNESS_QUEUE_REVIEW_MESSAGE);
    return supabaseFetch("/rest/v1/rpc/save_fitness_entry_atomic", {
      method: "POST",
      body: JSON.stringify({
        p_daily_entry: item.payload.daily,
        p_workouts: item.payload.workouts
      })
    });
  }

  if (item.operation === "delete") {
    return supabaseFetch(`/rest/v1/${item.table}?id=eq.${rowId}&user_id=eq.${userId}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });
  }

  const payload = prepareOperationPayload(item);
  if (item.operation === "update") {
    delete payload.id;
    return supabaseFetch(`/rest/v1/${item.table}?id=eq.${rowId}&user_id=eq.${userId}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(payload)
    });
  }

  return supabaseFetch(`/rest/v1/${item.table}?on_conflict=id`, {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(payload)
  });
}

function isFitnessCreateOperation(item) {
  return item?.table === FITNESS_BUNDLE_TABLE
    && item.operation === "rpc"
    && item.intent === FITNESS_CREATE_INTENT;
}

function isUnsafeFitnessPendingItem(item) {
  return item?.table === FITNESS_BUNDLE_TABLE
    ? !isFitnessCreateOperation(item)
    : item?.table === "fitness_daily_entries" || item?.table === "fitness_workouts";
}

function fitnessQueueWarning(item) {
  const priorError = typeof item?.last_error === "string" ? item.last_error : "";
  if (!priorError) return FITNESS_QUEUE_REVIEW_MESSAGE;
  if (priorError.startsWith(FITNESS_QUEUE_REVIEW_MESSAGE)) return priorError;
  return `${FITNESS_QUEUE_REVIEW_MESSAGE} Previous sync error: ${priorError}`;
}

function prepareOperationPayload(item) {
  const payload = { ...item.payload, user_id: state.session.user.id };
  if (item.table !== "fitness_workouts" || item.operation === "delete") return payload;
  payload.target_id = resolveWorkoutTargetId(payload);
  return payload;
}

async function saveFitnessBundle(draft, intent) {
  if (intent !== FITNESS_CREATE_INTENT) throw new Error(FITNESS_QUEUE_REVIEW_MESSAGE);
  const item = {
    id: crypto.randomUUID(),
    operation: "rpc",
    intent,
    table: FITNESS_BUNDLE_TABLE,
    row_id: draft.daily.id,
    payload: { daily: draft.daily, workouts: draft.exercises },
    owner_user_id: state.session?.user?.id || null,
    queued_at: new Date().toISOString()
  };

  if (state.session?.demo) return { ...item, save_status: "saved" };
  if (!canUseCloud() || !navigator.locks) {
    await enqueueOperation(item);
    state.lastWriteError = "Waiting for connection; the complete Fitness entry is pending as one atomic save";
    return { ...item, save_status: "pending" };
  }

  try {
    await refreshAccessTokenIfNeeded();
    await executeOperation(item);
    if (state.session?.user?.id !== item.owner_user_id) return { ...item, save_status: "session_changed" };
    state.lastWriteError = null;
    return { ...item, save_status: "saved" };
  } catch (error) {
    const message = friendlyError(error);
    if (state.session?.user?.id !== item.owner_user_id) return { ...item, save_status: "session_changed" };
    state.lastWriteError = message;
    if (error?.status && error.status < 500) {
      return { ...item, save_status: "rejected", last_error: message };
    }
    await enqueueOperation({ ...item, last_error: message, last_attempt_at: new Date().toISOString() });
    return { ...item, save_status: "pending", last_error: message };
  }
}

function withQueueLock(task) {
  if (!navigator.locks) {
    state.pending = loadQueue();
    state.lastWriteError = "Local records retained. Sync requires browser lock support.";
    return;
  }
  return navigator.locks.request(QUEUE_KEY, () => {
    state.pending = loadBaseQueue();
    const imported = [];
    for (const key of storageKeys(DEFERRED_PREFIX)) {
      const item = loadJson(key,null);
      if (!item || item.owner_user_id !== state.session?.user?.id) continue;
      const prior = state.pending.find(row => row.owner_user_id === item.owner_user_id &&
        row.table === item.table && row.row_id === item.row_id);
      if (prior && JSON.stringify(prior.payload) !== JSON.stringify(item.payload)) preserveDraft(item);
      else if (!prior) upsertPendingOperation(item);
      imported.push(key);
    }
    if (imported.length) {
      localStorage.setItem(QUEUE_KEY,JSON.stringify(state.pending));
      imported.forEach(key=>localStorage.removeItem(key));
    }
    state.pending = loadQueue();
    return task();
  });
}

function enqueueOperation(item) {
  if (!item.owner_user_id) throw new Error("Missing record owner");
  if (!navigator.locks) {
    localStorage.setItem(DEFERRED_PREFIX + crypto.randomUUID(),JSON.stringify(item));
    state.pending = loadQueue();
    return;
  }
  return withQueueLock(() => {
    const previous = state.pending.find(row => row.owner_user_id === item.owner_user_id &&
      row.table === item.table && row.row_id === item.row_id);
    if (previous && item.table === "fitness_records_v2") {
      if (JSON.stringify(previous.payload) === JSON.stringify(item.payload)) return;
      preserveDraft(item);
      throw new Error("此請求已有不同內容，已保留待確認副本");
    }
    upsertPendingOperation(item);
    saveQueue();
  });
}

function preserveDraft(item) {
  localStorage.setItem(REVIEW_PREFIX + crypto.randomUUID(), JSON.stringify(item));
}

async function syncPending() {
  const owner = state.session?.user?.id;
  if (!owner) return;
  if (!navigator.locks) {
    state.pending = loadQueue();
    state.lastWriteError = "Local records retained. Sync requires browser lock support.";
    render();
    return;
  }
  return navigator.locks.request(QUEUE_KEY + ":sync:" + owner, async () => {
    await withQueueLock(()=>{});
    return syncOwner(owner);
  });
}

async function syncOwner(owner) {
  if (state.session?.user?.id !== owner) return;
  const visible = pendingForCurrentUser();
  if (!visible.length) {
    render();
    return;
  }
  if (!canUseCloud()) {
    showToast("Cannot sync yet");
    return;
  }

  const unsafeFitnessItems = visible.filter(isUnsafeFitnessPendingItem);
  if (unsafeFitnessItems.length === visible.length) {
    const message = fitnessQueueWarning(unsafeFitnessItems[0]);
    const visibleSet = new Set(visible);
    await withQueueLock(() => {
      state.pending = state.pending.map((item) => visibleSet.has(item) || visible.some(row=>JSON.stringify(row)===JSON.stringify(item))
        ? { ...item, last_error: fitnessQueueWarning(item) }
        : item);
      saveQueue();
    });
    state.lastWriteError = message;
    showToast(`0 synced; ${visible.length} still pending`);
    render();
    return;
  }

  try {
    await refreshAccessTokenIfNeeded();
  } catch (error) {
    if (state.session?.user?.id !== owner) { render(); return; }
    state.lastWriteError = friendlyError(error);
    render();
    return;
  }

  const session = state.session;
  if (session?.user?.id !== owner) return;
  const outcomes = new Map();
  let synced = 0;
  let firstError = null;

  for (const item of visible) {
    if (state.session !== session) { if (!state.session) render(); return; }
    try {
      await executeOperation(item);
      outcomes.set(item, null);
      synced += 1;
    } catch (error) {
      const message = isUnsafeFitnessPendingItem(item) ? fitnessQueueWarning(item) : friendlyError(error);
      firstError ||= message;
      outcomes.set(item, { ...item, last_error: message, conflict: item.table === "fitness_records_v2" && /FITNESS_VERSION_CONFLICT/.test(message), last_attempt_at: new Date().toISOString() });
    }
  }

  if (state.session !== session) { if (!state.session) render(); return; }
  await withQueueLock(() => {
    if (state.session !== session) return;
    state.pending = state.pending.flatMap(row => {
      const sent = visible.find(item => item.owner_user_id === row.owner_user_id && item.table === row.table && item.row_id === row.row_id);
      if (!sent || JSON.stringify(sent) !== JSON.stringify(row)) return [row];
      return outcomes.get(sent) ? [outcomes.get(sent)] : [];
    });
    saveQueue();
  });
  if (state.session !== session) return;
  state.lastWriteError = firstError;
  showToast(`${synced} synced; ${pendingForCurrentUser().length} still pending`);
  render();
}

async function refreshAccessTokenIfNeeded() {
  if (!state.session?.refresh_token) return;
  const session = state.session;
  const refresh = () => {
    if (state.session !== session) throw new Error("Session changed");
    const stored = SessionSecurity.normalizeStoredSession(loadJson(TOKEN_KEY,null));
    if (stored && stored.user.id !== session.user.id) throw new Error("Session changed");
    if (stored && stored.refresh_token !== session.refresh_token) state.session = stored;
    return refreshCurrentSession();
  };
  return navigator.locks ? navigator.locks.request(TOKEN_KEY,refresh) : refresh();
}

async function refreshCurrentSession() {
  const session = state.session;
  const initial = localStorage.getItem(TOKEN_KEY);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (state.session.expires_at && state.session.expires_at - nowSeconds > 60) return;
  let result;
  try {
    result = await supabaseFetch(
      "/auth/v1/token?grant_type=refresh_token",
      { method: "POST", body: JSON.stringify({ refresh_token: state.session.refresh_token }) },
      false
    );
  } catch (error) {
    if (state.session === session && initial === localStorage.getItem(TOKEN_KEY) &&
        [400, 401, 403].includes(error?.status)) clearInvalidStoredSession();
    throw error;
  }
  if (state.session !== session || initial !== localStorage.getItem(TOKEN_KEY)) throw new Error("Session changed");
  if (result.user && result.user.id !== session.user.id) {
    clearInvalidStoredSession();
    throw new Error("Session owner changed");
  }
  const refreshedSession = SessionSecurity?.normalizeStoredSession({
    access_token: result.access_token,
    refresh_token: result.refresh_token || state.session.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + Number(result.expires_in || 3600),
    user: result.user || state.session.user
  });
  if (!refreshedSession) throw new Error("Supabase returned an invalid refreshed session");
  state.session = refreshedSession;
  localStorage.setItem(TOKEN_KEY, JSON.stringify(state.session));
}

function sessionStillStored(session) {
  const stored = loadJson(TOKEN_KEY,null);
  return stored?.user?.id === session?.user?.id && stored?.access_token === session?.access_token;
}

async function supabaseFetch(path, options = {}, useAuth = true) {
  const baseUrl = state.config.supabaseUrl.replace(/\/$/, "");
  const headers = {
    apikey: state.config.supabaseAnonKey,
    "Content-Type": "application/json",
    ...(options.headers || {})
  };
  if (useAuth && state.session?.access_token) headers.Authorization = `Bearer ${state.session.access_token}`;
  const requestSession = state.session;
  const initial = localStorage.getItem(TOKEN_KEY);
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  } catch (cause) {
    throw Object.assign(new Error("Network unavailable", {cause}), {transportFailure:true});
  }
  if (!response.ok) {
    if (useAuth && response.status === 401 && state.session === requestSession &&
        initial === localStorage.getItem(TOKEN_KEY)) {
      clearInvalidStoredSession();
      if (state.authResolved) render();
    }
    const text = await response.text();
    try {
      const details = JSON.parse(text);
      const error = new Error(`${details.code ? `${details.code}: ` : ""}${details.message || response.statusText}`);
      error.status = response.status;
      error.code = details.code || null;
      throw error;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(text || response.statusText);
      throw error;
    }
  }
  if (response.status === 204 || response.headers.get("content-length") === "0") return null;
  return response.json();
}

function render() {
  renderNetwork();
  renderAuthGate();
  if (!state.authResolved || !state.session) return;
  renderHome();
  renderEnglish();
  renderFitness();
  renderSettings();
}

function renderAuthGate() {
  const authenticated = Boolean(state.authResolved && state.session);
  document.body.classList.toggle("login-only", !authenticated);
  document.body.classList.toggle("authenticated", authenticated);
  document.getElementById("loginGate").hidden = authenticated;
  document.getElementById("appHeader").hidden = !authenticated;
  document.getElementById("appMain").hidden = !authenticated;
  document.getElementById("bottomNav").hidden = !authenticated;
  const demoButton = document.getElementById("demoModeButton");
  const locked = !state.supabaseReady && Boolean(localStorage.getItem(TOKEN_KEY));
  demoButton.hidden = authenticated || state.supabaseReady || locked;
  if (!authenticated) {
    document.getElementById("loginGateStatus").textContent = !state.authResolved
      ? "Checking saved session..."
      : state.supabaseReady
      ? "Sign in to continue."
      : locked
      ? "無法驗證登入。已保留本機資料，請恢復連線後重新載入。"
      : "Supabase is unavailable. Use Demo Preview for low-risk sample data.";
  }
}

function switchView(view) {
  if (!views[view]) return;
  if (view === "fitness") syncDefaultDate();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  state.activeView = view;
  if (view === "home" && state.session) renderHome();
  Object.entries(views).forEach(([key, element]) => element.classList.toggle("active", key === view));
  document.querySelectorAll(".nav-item").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  pageTitle.textContent = view[0].toUpperCase() + view.slice(1);
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}

function renderNetwork() {
  const status = document.getElementById("networkStatus");
  const online = navigator.onLine;
  status.textContent = online ? "Online" : "Offline";
  status.classList.toggle("offline", !online);
}

function renderHome() {
  const data = currentDashboard();
  const progress = EnglishDomain.progressStats(data.english);
  const recommendation = computeFitnessRecommendation(data.fitness);
  const pendingCount = pendingForCurrentUser().length;
  const todayFocus = progress.nextFocus || recommendation.title || "Choose one useful action for today.";

  document.getElementById("todayFocus").textContent = todayFocus;
  document.getElementById("todaySummary").textContent =
    `English: ${progress.reviewed} cards reviewed in 7 days. Fitness: ${recommendation.summary}.`;
  document.getElementById("dataSource").textContent = dataSourceLabel(data);
  document.getElementById("homeFitnessBadge").textContent = recommendation.modeLabel;
  document.getElementById("recentStatus").textContent = data.home.recentUpdates.length ? "Latest" : "Empty";

  const alerts = [];
  if (pendingCount) alerts.push(listCard("Sync needed", `${pendingCount} local operation${pendingCount === 1 ? "" : "s"} waiting.`, "Pending"));
  if (state.moduleStatus.english.error) alerts.push(listCard("English unavailable", state.moduleStatus.english.error, "Module"));
  if (state.moduleStatus.fitness.error) alerts.push(listCard("Fitness unavailable", state.moduleStatus.fitness.error, "Module"));
  document.getElementById("homeAlerts").hidden = !alerts.length;
  document.getElementById("homeAlertList").innerHTML = alerts.join("");
  renderHomeLearningMap(data.english.learningMap);

  const metrics = [
    metric("English", progress.reviewed, "cards / 7 days"),
    metric("Recovery", data.fitness.latestRecoveryScore || "--", "latest / 5"),
    metric("Next", recommendation.plan, recommendation.modeLabel)
  ];
  if (pendingCount) metrics.push(metric("Sync", pendingCount, "pending"));
  document.getElementById("homeMetrics").innerHTML = metrics.join("");

  document.getElementById("homeFitnessStatus").innerHTML = [
    listCard("Current", latestBodyState(data.fitness), data.fitness.recoveryStatus),
    listCard("Evidence", latestTrainingEvidence(data.fitness), "Latest"),
    listCard("Next", recommendation.detail, recommendation.plan)
  ].join("");
  document.getElementById("recentUpdates").innerHTML = data.home.recentUpdates.length
    ? data.home.recentUpdates.map((item) => listCard(item.title, item.detail, item.date)).join("")
    : emptyState("No personal records yet", "Complete an English review or save a fitness record.");
}

function openLearningMap() {
  switchView("english");
  window.requestAnimationFrame(() => {
    const target = document.getElementById("englishLearningMap");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

function renderHomeLearningMap(learningMap) {
  const element = document.getElementById("homeLearningMap");
  if (learningMap.status !== "ready") {
    element.innerHTML = learningMapStatusMarkup(learningMap.status, "home");
    return;
  }

  const map = learningMap.data;
  const riskNotice = map.repetition_risk === "elevated" || map.repetition_risk === "high"
    ? `<p class="learning-map-risk learning-map-clamp">${escapeHtml(map.repetition_note)}</p>`
    : "";
  element.innerHTML = `
    <div class="section-heading"><div><p class="eyebrow">English direction</p><h2>Learning Map</h2></div><span class="mini-status">${escapeHtml(readinessLabel(map.exit_readiness))}</span></div>
    <p class="learning-map-module">${escapeHtml(map.current_main_module)}</p>
    <p class="learning-map-copy learning-map-clamp">${escapeHtml(map.current_stage)}</p>
    <p class="learning-map-copy learning-map-clamp">${escapeHtml(map.building_capability)}</p>
    <div class="learning-map-home-meta">
      <div><span class="label">Exit readiness</span><span class="value">${escapeHtml(readinessLabel(map.exit_readiness))}</span></div>
      <div><span class="label">Next module</span><span class="value">${escapeHtml(nextModuleLabel(map.next_main_module))}</span></div>
    </div>
    ${riskNotice}
    <button class="secondary-action" type="button" data-jump-learning-map>查看完整 Learning Map</button>
  `;
}

function renderEnglishLearningMap(learningMap) {
  const element = document.getElementById("englishLearningMap");
  if (learningMap.status !== "ready") {
    element.innerHTML = learningMapStatusMarkup(learningMap.status, "full");
    return;
  }

  const map = learningMap.data;
  element.innerHTML = `
    <div class="section-heading"><div><p class="eyebrow">English direction</p><h2>Student Learning Map</h2></div><span class="mini-status">${escapeHtml(readinessLabel(map.exit_readiness))}</span></div>
    <p class="learning-map-module">${escapeHtml(map.current_stage)}</p>
    <p class="learning-map-label">Current module</p><p class="learning-map-copy">${escapeHtml(map.current_main_module)}</p>
    <p class="learning-map-label">Building capability</p><p class="learning-map-copy">${escapeHtml(map.building_capability)}</p>
    <p class="learning-map-label">Why this module remains active</p><p class="learning-map-copy">${escapeHtml(map.why_current_module)}</p>
    <div class="learning-map-summary-grid">
      ${learningMapListCard("Already demonstrated", map.demonstrated_skills.slice(0, 2))}
      ${learningMapListCard("Still building", map.remaining_skills.slice(0, 2))}
      ${learningMapDetailCard("Exit readiness", readinessLabel(map.exit_readiness))}
      ${learningMapDetailCard("Next main module", nextModuleLabel(map.next_main_module))}
      ${learningMapDetailCard("Repetition risk", `${riskLabel(map.repetition_risk)}${map.repetition_note ? ` · ${map.repetition_note}` : ""}`, "wide")}
    </div>
    <details class="learning-map-disclosure">
      <summary>完整依據</summary>
      <div class="learning-map-detail-grid">
        ${learningMapListCard("All demonstrated skills", map.demonstrated_skills)}
        ${learningMapListCard("All remaining skills", map.remaining_skills)}
        ${learningMapListCard("Exit criteria", map.exit_criteria, "wide")}
        ${learningMapDetailCard("Recent progress summary", map.recent_progress_summary, "wide")}
        ${learningMapDetailCard("Mika recommendation disposition", recommendationDispositionLabel(map.recommendation_disposition))}
        ${learningMapDetailCard("Recommendation reason", map.recommendation_reason)}
        ${learningMapDetailCard("Evidence period", formatEvidencePeriod(map.evidence_period), "wide")}
        ${learningMapDetailCard("Last updated", formatDateTime(map.updated_at), "wide")}
      </div>
    </details>
  `;
}

function learningMapStatusMarkup(status, variant) {
  const content = {
    loading: ["Learning Map", "正在讀取 Learning Map…"],
    empty: ["Learning Map", "Learning Map 尚未提供"],
    error: ["Learning Map", "Learning Map 暫時無法讀取，其他功能仍可使用。"],
    offline: ["Learning Map", "需連線取得目前 Learning Map"]
  }[status] || ["Learning Map", "Learning Map 尚未提供"];
  const skeleton = status === "loading" ? '<div class="learning-map-skeleton"><span></span><span></span><span></span></div>' : "";
  return `<div class="learning-map-status learning-map-status-${escapeHtml(variant)}"><p class="eyebrow">English direction</p><h2>${escapeHtml(content[0])}</h2><p>${escapeHtml(content[1])}</p>${skeleton}</div>`;
}

function learningMapListCard(title, items, extraClass = "") {
  const list = items.length
    ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
    : '<p>Not provided.</p>';
  return `<article class="learning-map-skill-card ${escapeHtml(extraClass)}"><h3>${escapeHtml(title)}</h3>${list}</article>`;
}

function learningMapDetailCard(title, detail, extraClass = "") {
  return `<article class="learning-map-detail-card ${escapeHtml(extraClass)}"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(detail)}</p></article>`;
}

function nextModuleLabel(value) {
  return value === null ? "尚待判定" : value;
}

function readinessLabel(value) {
  return { building: "建立中", near: "接近退出", met: "已達退出標準", exited: "已退出" }[value] || value;
}

function riskLabel(value) {
  return { low: "Low", elevated: "Elevated", high: "High" }[value] || value;
}

function recommendationDispositionLabel(value) {
  return String(value).replace(/_/g, " ");
}

function bindEnglishReview() {
  document.getElementById("startReviewSession").addEventListener("click", startReviewSession);
  document.getElementById("revealReviewAnswer").addEventListener("click", revealReviewAnswer);
  document.getElementById("finishReviewSession").addEventListener("click", finishReviewSession);
  document.querySelectorAll("[data-review-result]").forEach((button) => {
    button.addEventListener("click", () => rateReviewCard(button.dataset.reviewResult));
  });
  document.getElementById("englishCheckForm").addEventListener("submit", saveEnglishSummary);
  document.getElementById("editEnglishSummary").addEventListener("click", editLatestEnglishSummary);
  document.getElementById("cancelEnglishEdit").addEventListener("click", resetEnglishSummaryEditor);
}

function renderEnglish() {
  const data = currentDashboard().english;
  const progress = EnglishDomain.progressStats(data);
  renderEnglishLearningMap(data.learningMap);
  document.getElementById("cefrBadge").textContent = data.cefr;
  document.getElementById("englishFocus").textContent = data.currentFocus;
  document.getElementById("englishJessicaReview").textContent = data.jessicaReview
    ? `Jessica reviewed ${formatDateTime(data.jessicaReview.reviewed_at)} · ${data.jessicaReview.next_focus}`
    : "Awaiting the first Jessica evidence review.";
  document.getElementById("englishTags").innerHTML = data.tags.map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
  document.getElementById("englishProgressBadge").textContent = progress.reviewed ? `${progress.reviewed} reviews` : "No evidence";
  document.getElementById("englishProgress").innerHTML = [
    metric("Reviewed", progress.reviewed, "cards"),
    metric("Mastered", `${progress.masteredRate}%`, "self-rated"),
    metric("Again", progress.again, "needs review"),
    metric("Sessions", progress.sessions, "last 7 days")
  ].join("");
  document.getElementById("englishProgressDetail").innerHTML = [
    listCard("Most difficult", progress.difficultType, "7 days"),
    listCard("Latest self-check", progress.latestCheck, "Evidence"),
    listCard("Next focus", progress.nextFocus, "Commute")
  ].join("");
  document.getElementById("editEnglishSummary").hidden = !data._selfChecks.length;

  document.getElementById("sentenceList").innerHTML = data.reviewSentences.length
    ? data.reviewSentences.map((sentence) => `<button class="sentence-button" type="button">${escapeHtml(sentence)}</button>`).join("")
    : emptyState("No review sentences", "Jessica can publish the next commute pack.");
  document.querySelectorAll(".sentence-button").forEach((button) => {
    button.addEventListener("click", () => copyText(button.textContent, "Copied sentence"));
  });

  const filter = document.getElementById("problemFilter").value;
  const problems = data.problems.filter((item) => filter === "all" || item.status === filter);
  document.getElementById("problemList").innerHTML = problems.length ? problems.map(problemCard).join("") : emptyState("No matching problems", "Try another filter.");
  document.getElementById("improvementLog").innerHTML = data.improvementLog.length
    ? data.improvementLog.map((item) => listCard(item.title, item.detail, item.date)).join("")
    : emptyState("No improvement log", "Jessica can add a curated session summary.");
  renderReviewCardGroup("commuteCards", data.reviewCards, "commute");
  renderReviewCardGroup("mistakeCards", data.reviewCards, "mistake");
  renderReviewCardGroup("warmupCards", data.reviewCards, "warmup");
  renderReviewCardGroup("selfTestCards", data.reviewCards, "self_test");
  renderReviewWorkspace(data);
}

function startReviewSession() {
  const data = currentDashboard().english;
  const cards = EnglishDomain.orderReviewCards(data.reviewCards, data._reviewEvents);
  if (!cards.length) {
    showToast("No active review cards");
    return;
  }
  const summaryForm = document.getElementById("englishCheckForm");
  summaryForm.reset();
  summaryForm.elements.id.value = "";
  summaryForm.elements.session_id.value = "";
  document.getElementById("cancelEnglishEdit").hidden = true;
  state.reviewSession = {
    id: crypto.randomUUID(),
    startedAt: Date.now(),
    deadline: Date.now() + REVIEW_DURATION_MS,
    cards,
    index: 0,
    ratings: { again: 0, hard: 0, mastered: 0 },
    completed: false
  };
  stopReviewTimer();
  state.reviewTimerId = window.setInterval(updateReviewTimer, 1000);
  renderEnglish();
}

function renderReviewWorkspace(data) {
  const session = state.reviewSession;
  document.getElementById("reviewIdle").hidden = Boolean(session);
  document.getElementById("reviewActive").hidden = !session || session.completed;
  document.getElementById("reviewComplete").hidden = !session?.completed;

  if (!session) {
    document.getElementById("reviewTimer").textContent = "05:00";
    return;
  }
  updateReviewTimer();
  if (session.completed) {
    document.getElementById("reviewTimer").textContent = "Complete";
    const total = session.ratings.again + session.ratings.hard + session.ratings.mastered;
    document.getElementById("reviewSessionSummary").innerHTML = [
      metric("Reviewed", total, "cards"),
      metric("Mastered", session.ratings.mastered, "cards"),
      metric("Hard", session.ratings.hard, "cards"),
      metric("Again", session.ratings.again, "cards")
    ].join("");
    const form = document.getElementById("englishCheckForm");
    if (!form.elements.session_id.value) form.elements.session_id.value = session.id;
    return;
  }

  const card = session.cards[session.index % session.cards.length];
  document.getElementById("reviewProgress").textContent = `Card ${session.index + 1} · ${session.ratings.mastered + session.ratings.hard + session.ratings.again} reviewed`;
  document.getElementById("reviewCardType").textContent = card.type.replace("_", " ");
  document.getElementById("reviewCardTitle").textContent = card.title;
  document.getElementById("reviewPrompt").textContent = card.prompt;
  document.getElementById("reviewAnswer").textContent = card.answerHint || "Say one complete answer before moving on.";
  document.getElementById("reviewAnswer").hidden = true;
  document.getElementById("reviewRating").hidden = true;
  document.getElementById("revealReviewAnswer").hidden = false;
}

function revealReviewAnswer() {
  document.getElementById("reviewAnswer").hidden = false;
  document.getElementById("reviewRating").hidden = false;
  document.getElementById("revealReviewAnswer").hidden = true;
}

async function rateReviewCard(result) {
  const session = state.reviewSession;
  if (!session || session.completed) return;
  const card = session.cards[session.index % session.cards.length];
  const event = {
    id: crypto.randomUUID(),
    review_card_id: isUuid(card.id) ? card.id : null,
    session_id: session.id,
    result,
    card_type_snapshot: card.type,
    card_title_snapshot: card.title,
    tags_snapshot: card.tags,
    reviewed_at: new Date().toISOString()
  };
  session.ratings[result] += 1;
  upsertLocalRow("english_review_events", event);
  await saveOperation("english_review_events", event);
  session.index += 1;
  if (Date.now() >= session.deadline) finishReviewSession();
  else renderEnglish();
}

function finishReviewSession() {
  if (!state.reviewSession) return;
  state.reviewSession.completed = true;
  stopReviewTimer();
  renderEnglish();
}

function updateReviewTimer() {
  const session = state.reviewSession;
  if (!session || session.completed) return;
  const remaining = Math.max(0, session.deadline - Date.now());
  document.getElementById("reviewTimer").textContent = formatCountdown(remaining);
  if (!remaining) finishReviewSession();
}

function stopReviewTimer() {
  if (state.reviewTimerId) window.clearInterval(state.reviewTimerId);
  state.reviewTimerId = null;
}

async function saveEnglishSummary(event) {
  event.preventDefault();
  const form = event.target;
  if (!form.reportValidity()) return;
  const values = formToObject(form);
  const id = values.id || crypto.randomUUID();
  const existing = currentDashboard().english._selfChecks.find((item) => item.id === id);
  const payload = {
    id,
    session_id: values.session_id || state.reviewSession?.id || crypto.randomUUID(),
    check_date: todayISO(),
    answer_chain: values.answer_chain,
    future_action: values.future_action,
    note: values.note.trim()
  };
  const saved = await saveOperation("english_self_checks", payload, { operation: existing ? "update" : "insert", rowId: id });
  if (state.session?.user?.id !== saved.owner_user_id) return;
  upsertLocalRow("english_self_checks", { ...payload, updated_at: new Date().toISOString(), created_at: existing?.created_at || new Date().toISOString() });
  showToast("Review summary saved");
  state.reviewSession = null;
  resetEnglishSummaryEditor();
  render();
}

function editLatestEnglishSummary() {
  const latest = EnglishDomain.sortedSelfChecks(currentDashboard().english._selfChecks)[0];
  if (!latest) return;
  stopReviewTimer();
  state.reviewSession = {
    id: latest.session_id || crypto.randomUUID(),
    startedAt: Date.now(),
    deadline: Date.now(),
    cards: [],
    index: 0,
    ratings: { again: 0, hard: 0, mastered: 0 },
    completed: true
  };
  const form = document.getElementById("englishCheckForm");
  form.elements.id.value = latest.id;
  form.elements.session_id.value = latest.session_id || "";
  form.elements.answer_chain.value = latest.answer_chain || "";
  form.elements.future_action.value = latest.future_action || "";
  form.elements.note.value = latest.note || "";
  document.getElementById("cancelEnglishEdit").hidden = false;
  renderEnglish();
  document.getElementById("reviewComplete").scrollIntoView({ block: "start" });
}

function resetEnglishSummaryEditor() {
  const form = document.getElementById("englishCheckForm");
  form.reset();
  form.elements.id.value = "";
  form.elements.session_id.value = "";
  document.getElementById("cancelEnglishEdit").hidden = true;
  if (state.reviewSession?.completed && !state.reviewSession.cards.length) state.reviewSession = null;
  renderEnglish();
}

function bindFitnessForm() {
  const form = document.getElementById("fitnessReportForm");
  form.addEventListener("submit", saveFitnessEntry);
  const markDateTouched = () => {
    form.dataset.dateTouched = "true";
  };
  form.elements.entry_date.addEventListener("input", markDateTouched);
  form.elements.entry_date.addEventListener("change", markDateTouched);
  form.addEventListener("change", (event) => {
    if (event.target.name === "day_type") updateFitnessFormVisibility();
    if (event.target.name === "plan_template") {
      const fitness = currentDashboard().fitness;
      renderExerciseInputs(event.target.value, recommendedExercises(event.target.value, fitness._workouts, "maintain", targetsForPlan(fitness, event.target.value)));
    }
    if (event.target.name === "soreness_level" && event.target.value === "none") {
      setCheckedValues(form, "soreness_areas", []);
    }
    if (event.target.name === "soreness_areas" && event.target.checked && form.elements.soreness_level.value === "none") {
      form.elements.soreness_level.value = "mild";
    }
  });
  document.getElementById("copyFitnessReport").addEventListener("click", () => copyText(state.lastSavedReport, "Copied report"));

  document.getElementById("cancelFitnessEdit").addEventListener("click", resetFitnessForm);
  renderExerciseInputs(form.elements.plan_template.value);
  updateFitnessFormVisibility();
}

function renderFitness() {
  const fitness = currentDashboard().fitness;
  const recommendation = computeFitnessRecommendation(fitness);
  const latest = latestFitnessEntry(fitness._entries);
  const trainingLocked = isTrainingLockedCycle(fitness);
  document.getElementById("recoveryBadge").textContent = fitness.recoveryStatus;
  document.getElementById("recoveryBadge").classList.toggle("warning", fitness.recoveryLevel === "warning");
  document.getElementById("fitnessMetrics").innerHTML = [
    metric("Bodyweight", fitness.latestBodyweight, "latest"),
    metric("7-day avg", fitness.weeklyAverageBodyweight, "bodyweight"),
    metric("運動日", fitness.exerciseDaysThisWeek ?? fitness.trainingDaysThisWeek, "days this week"),
    metric("Recovery", fitness.latestRecoveryScore || "--", "latest / 5")
  ].join("");
  document.getElementById("recommendationMode").textContent = recommendation.modeLabel;
  document.getElementById("fitnessRecommendation").innerHTML = [
    listCard(recommendation.title, recommendation.detail, recommendation.plan),
    fitness.recoveryLevel === "warning" || ["recovery", "caution"].includes(recommendation.mode) ? listCard("恢復提醒", recommendation.reason, recommendation.modeLabel) : "",
    `<details><summary>訓練理由與審查</summary>${listCard("Reason", recommendation.reason, recommendation.modeLabel)}`,
    fitness.jessicaReview
      ? listCard("Jessica review", fitness.jessicaReview.summary, formatDateTime(fitness.jessicaReview.reviewed_at))
      : listCard("Jessica review", "No reviewed target yet. Publish it from the Fitness project before training.", "Awaiting review")
  ].join("") + "</details>";
  document.getElementById("planList").innerHTML = buildStructuredPlanCards(fitness).map((item) => listCard(item.title, item.detail, item.status)).join("");
  document.getElementById("savedFitnessReport").hidden = !state.lastSavedReport;
  document.getElementById("fitnessReportOutput").textContent = state.lastSavedReport;

  const form = document.getElementById("fitnessReportForm");
  if (trainingLocked && !state.editingFitnessId) {
    setRadioValue(form, "day_type", "rest");
  }
  if (!state.editingFitnessId && !form.dataset.touched) {
    form.elements.plan_template.value = recommendation.plan === "Recovery" ? inferNextPlanFromFitness(fitness) : recommendation.plan;
    renderExerciseInputs(form.elements.plan_template.value, recommendation.exercises);
    form.dataset.touched = "true";
  }
  updateFitnessFormVisibility();
  globalThis.FitnessRecordsUI?.render(fitness);
}

function computeFitnessRecommendation(fitness) {
  const entries = fitness._entries || [];
  const workouts = globalThis.FitnessRecords ? FitnessRecords.activeWorkouts(fitness) : fitness._workouts || [];
  const latest = latestFitnessEntry(entries);
  const plan = inferNextPlanFromFitness(fitness);
  const relevantAreas = plan === "Plan A" ? ["肩", "胸", "背", "手臂"] : ["腿", "臀", "下背", "核心"];
  const sorenessAreas = latest?.soreness_areas || [];
  const relevantSoreness = sorenessAreas.some((area) => relevantAreas.includes(area));
  const lowSleep = latest?.sleep_hours !== null && latest?.sleep_hours < 6;
  const veryLowRecovery = latest?.recovery_score !== null && latest?.recovery_score <= 1;
  const lowRecovery = latest?.recovery_score === 2;
  const lowEnergy = latest?.energy_score !== null && latest?.energy_score <= 2;
  const severe = latest?.soreness_level === "severe";
  const moderateRelevant = latest?.soreness_level === "moderate" && relevantSoreness;
  const trainingLocked = isTrainingLockedCycle(fitness);
  const latestPlanWorkouts = latestWorkoutsForPlan(workouts, oppositePlan(plan));
  const completedLastPlan = latestPlanWorkouts.length > 0 && latestPlanWorkouts.every((item) => item.completed);

  let mode = "maintain";
  if (trainingLocked || severe || veryLowRecovery || (lowSleep && lowEnergy)) mode = "recovery";
  else if (lowRecovery || lowSleep) mode = "caution";
  else if (
    latest?.recovery_score >= 4 &&
    latest?.energy_score >= 4 &&
    ["none", "mild"].includes(latest?.soreness_level || "none") &&
    completedLastPlan
  ) mode = "progress";
  else if (moderateRelevant || latest?.recovery_score === 3) mode = "maintain";

  const jessicaTargets = targetsForPlan(fitness, plan);
  const hasJessicaTargets = jessicaTargets.length > 0;
  const exercises = recommendedExercises(plan, workouts, mode, jessicaTargets);
  const modeLabel = mode === "recovery"
    ? "Recovery"
    : mode === "caution"
      ? "Conservative"
      : hasJessicaTargets ? "Jessica target" : mode === "progress" ? "Progress" : "Maintain";
  const reason = !latest
    ? "No body-status record yet; start with the baseline and confirm actual completion."
    : [
      latest.sleep_hours !== null ? `sleep ${formatNumber(latest.sleep_hours)}h` : null,
      latest.energy_score !== null ? `energy ${latest.energy_score}/5` : null,
      latest.recovery_score !== null ? `recovery ${latest.recovery_score}/5` : null,
      latest.soreness_level !== "none" ? `${latest.soreness_level} soreness${sorenessAreas.length ? `: ${sorenessAreas.join(", ")}` : ""}` : "no soreness"
    ].filter(Boolean).join(" · ");

  if (mode === "recovery") {
    return {
      plan: "Recovery",
      mode,
      modeLabel,
      title: "Recovery day recommended",
      summary: "recover before the next plan",
      detail: "Do not add load or reps. Record sleep, energy, recovery and soreness again before training.",
      reason,
      exercises,
      reviewed: hasJessicaTargets
    };
  }

  if (!hasJessicaTargets) {
    return {
      plan,
      mode: "pending",
      modeLabel: "Awaiting Jessica",
      title: `${plan} · target pending`,
      summary: `${plan} awaiting reviewed target`,
      detail: "The Fitness project has not published an executable target for this plan yet.",
      reason,
      exercises: [],
      reviewed: false
    };
  }

  return {
    plan,
    mode,
    modeLabel,
    title: `${plan} · ${modeLabel}`,
    summary: `${plan} ${modeLabel.toLowerCase()}`,
    detail: mode === "caution"
      ? "Rest is valid. If you choose to train, follow Jessica's reduced target, add no load or reps, keep 2–3 reps in reserve, and stop if form or alertness declines."
      : hasJessicaTargets
      ? "Follow Jessica's reviewed target exactly; record actual reps and do not exceed the reviewed ceiling."
      : mode === "progress"
        ? "Keep the same load and add 1–2 reps to the final set of the main exercise only if form stays clean."
      : "Repeat the previous target with cleaner tempo; do not add load.",
    reason,
    exercises,
    reviewed: hasJessicaTargets
  };
}

function recommendedExercises(plan, workouts, mode, reviewedTargets = []) {
  const baseline = reviewedTargets.length
    ? reviewedTargets.map((item) => ({
      key: item.exercise_key,
      name: item.exercise_name,
      load: item.weight_kg,
      reps: item.reps_by_set,
      instructions: item.instructions,
      targetId: item.id
    }))
    : [];
  return baseline.map((item, index) => {
    const latest = [...workouts]
      .filter((workout) => workout.exercise_key === item.key && workout.completed)
      .sort((a, b) => compareDateDesc(a.workout_date, b.workout_date))[0];
    const reps = reviewedTargets.length
      ? [...item.reps]
      : latest?.reps_by_set?.length ? [...latest.reps_by_set] : [...item.reps];
    if (!reviewedTargets.length && mode === "progress" && index === 0 && reps.length) reps[reps.length - 1] += 1;
    return {
      ...item,
      load: reviewedTargets.length ? item.load : latest?.weight_kg ?? item.load,
      reps,
      prefix: item.prefix || "",
      targetId: item.targetId || null,
      instructions: item.instructions || ""
    };
  });
}

function targetsForPlan(fitness, plan) {
  return FitnessTargetLink.selectActiveTargetsForPlan({
    targets: fitness.exerciseTargets || [],
    activeCycle: fitness.jessicaReview,
    userId: fitness.jessicaReview?.user_id || null,
    plan
  });
}

function isTrainingLockedCycle(fitness = currentDashboard()?.fitness || emptyFitness()) {
  return FitnessTargetLink.isTrainingLockedCycle({
    activeCycle: fitness.jessicaReview,
    targets: fitness.exerciseTargets || [],
    userId: fitness.jessicaReview?.user_id || state.session?.user?.id || null
  });
}

function renderExerciseInputs(planName, recommendations = null, completedRows = []) {
  const picker = document.getElementById("exercisePicker");
  const fitness = currentDashboard()?.fitness || emptyFitness();
  const items = recommendations || recommendedExercises(planName, fitness._workouts, "maintain", targetsForPlan(fitness, planName));
  const completedMap = new Map(completedRows.map((item) => [item.exercise_key, item]));
  picker.innerHTML = items.length
    ? items.map((item) => exerciseInput(item, completedMap.get(item.key))).join("")
    : emptyState("Awaiting Jessica target", "Record recovery status first. Training targets are published from the Fitness project.");
}

function exerciseInput(item, completed) {
  const weight = completed?.weight_kg ?? item.load ?? "";
  const reps = completed?.reps_by_set?.length ? completed.reps_by_set.join("/") : item.reps.join("/");
  const targetId = completed?.target_id || item.targetId || "";
  return `<article class="exercise-row" data-exercise-key="${escapeHtml(item.key)}" data-exercise-name="${escapeHtml(item.name)}" data-target-id="${escapeHtml(targetId)}"><label class="switch-line"><input type="checkbox" name="exercise_completed" ${completed ? "checked" : ""}><span>${escapeHtml(item.name)}</span></label>${item.instructions ? `<p class="card-text">${escapeHtml(item.instructions)}</p>` : ""}<div class="exercise-fields ${item.load === null && weight === "" ? "single" : ""}">${item.load !== null || weight !== "" ? `<label>重量 kg<input name="exercise_weight" type="text" inputmode="decimal" value="${escapeHtml(weight)}"></label>` : ""}<label>各組次數<input name="exercise_reps" type="text" inputmode="numeric" value="${escapeHtml(`${item.prefix || ""}${reps}`)}"></label></div></article>`;
}

function updateFitnessFormVisibility() {
  const form = document.getElementById("fitnessReportForm");
  const trainingLocked = isTrainingLockedCycle();
  const trainedOption = form.querySelector('input[name="day_type"][value="trained"]');
  if (trainedOption) trainedOption.disabled = trainingLocked;
  if (trainingLocked && getRadioValue(form, "day_type") === "trained") {
    setRadioValue(form, "day_type", "rest");
  }
  const trained = !trainingLocked && getRadioValue(form, "day_type") === "trained";
  document.getElementById("planTemplateLabel").hidden = !trained;
  document.getElementById("exercisePicker").hidden = !trained;
  form.elements.plan_template.disabled = !trained;
}

function normalizeFitnessDraft(form) {
  if (!form.reportValidity()) return null;
  const dayType = getRadioValue(form, "day_type") || "rest";
  const entryId = form.elements.id.value || crypto.randomUUID();
  const existing = currentDashboard().fitness._entries.find((item) => item.id === entryId);
  const existingWorkouts = currentDashboard().fitness._workouts.filter((item) => item.daily_entry_id === entryId);
  if (isTrainingLockedCycle() && dayType === "trained") {
    showToast("Training is locked by the current safety review. Record recovery status before training.");
    return null;
  }
  if (existing?.training_status === "trained" && dayType === "rest" && existingWorkouts.length) {
    showToast("A completed training record cannot be converted to a recovery day.");
    return null;
  }
  if (
    dayType === "rest" &&
    !existing &&
    currentDashboard().fitness._entries.some((item) =>
      item.entry_date === (form.elements.entry_date.value || todayISO()) &&
      item.training_status === "trained"
    )
  ) {
    showToast("This date already has a completed training record. Use the next recovery date.");
    return null;
  }
  const plan = form.elements.plan_template.value;
  const exercises = dayType === "trained" ? collectCompletedExercises(form, plan, entryId) : [];
  if (dayType === "trained" && !exercises.length) {
    showToast("Check at least one completed exercise");
    return null;
  }
  const supplements = formatSupplements(selectedValues(form, "supplements"), form.elements.custom_supplement.value.trim());
  const sorenessLevel = form.elements.soreness_level.value;
  const daily = {
    id: entryId,
    entry_date: form.elements.entry_date.value || todayISO(),
    bodyweight_kg: numberOrNull(form.elements.bodyweight.value.trim()),
    training_status: dayType,
    training_content: "",
    protein: supplements,
    sleep_hours: numberOrNull(form.elements.sleep_hours.value.trim()),
    energy_score: numberOrNull(form.elements.energy_score.value),
    recovery_score: numberOrNull(form.elements.recovery_score.value),
    soreness_level: sorenessLevel,
    soreness_areas: sorenessLevel === "none" ? [] : selectedValues(form, "soreness_areas"),
    source: "manual",
    notes: form.elements.recovery_note.value.trim()
  };
  daily.training_content = buildFitnessReportFromDraft({
    entry_date: daily.entry_date,
    dayType,
    plan,
    exercises,
    supplements,
    bodyweight_kg: daily.bodyweight_kg,
    sleep_hours: daily.sleep_hours,
    energy_score: daily.energy_score,
    recovery_score: daily.recovery_score,
    soreness_level: daily.soreness_level,
    soreness_areas: daily.soreness_areas,
    notes: daily.notes
  });
  return { daily, exercises, report: daily.training_content };
}

function collectCompletedExercises(form, plan, entryId) {
  return Array.from(form.querySelectorAll(".exercise-row")).flatMap((row) => {
    if (!row.querySelector('input[name="exercise_completed"]').checked) return [];
    const repsText = row.querySelector('input[name="exercise_reps"]')?.value || "";
    const weight = row.querySelector('input[name="exercise_weight"]')?.value || "";
    const key = row.dataset.exerciseKey;
    const existing = currentDashboard().fitness._workouts.find((item) =>
      item.daily_entry_id === entryId && item.exercise_key === key
    );
    const repsBySet = parseReps(repsText);
    const workout = {
      id: existing?.id || crypto.randomUUID(),
      daily_entry_id: entryId,
      workout_date: form.elements.entry_date.value || todayISO(),
      plan_type: plan,
      exercise_key: key,
      exercise: row.dataset.exerciseName,
      target_id: existing?.target_id || (isUuid(row.dataset.targetId) ? row.dataset.targetId : null),
      weight_kg: numberOrNull(weight),
      weight: weight ? `${weight} kg` : "",
      reps_by_set: repsBySet,
      reps: repsBySet.join("/"),
      sets: String(repsBySet.length),
      completed: true,
      source: "manual",
      next_target: ""
    };
    workout.target_id = resolveWorkoutTargetId(workout);
    return [workout];
  });
}

function resolveWorkoutTargetId(workout) {
  const fitness = currentDashboard().fitness;
  return FitnessTargetLink.resolveTargetId({
    workout,
    targets: fitness.exerciseTargets,
    activeCycles: fitness.jessicaReviews || (fitness.jessicaReview ? [fitness.jessicaReview] : []),
    userId: state.session?.user?.id
  });
}

async function saveFitnessEntry(event) {
  event.preventDefault();
  if (state.editingFitnessId || event.target.elements.id.value) {
    showToast(FITNESS_EDIT_LOCK_MESSAGE);
    return;
  }
  let draft;
  try {
    draft = normalizeFitnessDraft(event.target);
  } catch (error) {
    state.lastWriteError = friendlyError(error);
    showToast(state.lastWriteError);
    render();
    return;
  }
  if (!draft) return;
  if (globalThis.FitnessRecordsUI && (state.session?.demo || currentDashboard().fitness.recordsV2Ready)) {
    const status = await FitnessRecordsUI.save({ bundle: { daily: draft.daily, workouts: draft.exercises } });
    if (["saved","pending"].includes(status)) {
      globalThis.FitnessRecordBrowserUI?.changed(draft.daily.entry_date);
  state.lastSavedReport = draft.report;
      resetFitnessForm({ keepReport: true });
    }
    return;
  }
  const existing = currentDashboard().fitness._entries.find((item) => item.id === draft.daily.id);
  const result = await saveFitnessBundle(draft, FITNESS_CREATE_INTENT);
  if (result.save_status === "session_changed") return;
  if (result.save_status === "rejected") {
    showToast(`Fitness save rejected; nothing was saved. ${result.last_error}`);
    render();
    return;
  }
  replaceLocalFitnessBundle(draft, existing);

  globalThis.FitnessRecordBrowserUI?.changed(draft.daily.entry_date);
  state.lastSavedReport = draft.report;
  state.editingFitnessId = null;
  const action = existing ? "updated" : "saved";
  showToast(result.save_status === "pending"
    ? `Fitness record pending; the complete batch will sync atomically`
    : `Fitness record ${action}`);
  resetFitnessForm({ keepReport: true });
  if (result.save_status === "saved" && canUseCloud()) await refreshDashboardData({ silent: true });
  else render();
}

function replaceLocalFitnessBundle(draft, existing) {
  upsertLocalRow("fitness_daily_entries", {
    ...draft.daily,
    created_at: existing?.created_at || new Date().toISOString()
  });
  const rows = state.data.fitness._workouts;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].daily_entry_id === draft.daily.id) rows.splice(index, 1);
  }
  draft.exercises.slice().reverse().forEach((workout) => upsertLocalRow("fitness_workouts", workout));
}

function editLatestFitnessEntry() {
  const data = currentDashboard().fitness;
  const latest = latestFitnessEntry(data._entries);
  if (!latest) return;
  showToast(FITNESS_EDIT_LOCK_MESSAGE);
}

function resetFitnessForm(options = {}) {
  const form = document.getElementById("fitnessReportForm");
  form.reset();
  delete form.dataset.dateTouched;
  form.elements.id.value = "";
  form.elements.entry_date.value = todayISO();
  state.editingFitnessId = null;
  document.getElementById("saveFitnessEntry").textContent = "Save Today";
  document.getElementById("cancelFitnessEdit").hidden = true;
  const recommendation = computeFitnessRecommendation(currentDashboard().fitness);
  if (isTrainingLockedCycle()) setRadioValue(form, "day_type", "rest");
  const plan = recommendation.plan === "Recovery" ? inferNextPlanFromFitness(currentDashboard().fitness) : recommendation.plan;
  form.elements.plan_template.value = plan;
  renderExerciseInputs(plan, recommendation.exercises);
  updateFitnessFormVisibility();
  form.dataset.touched = "true";
  if (!options.keepReport) state.lastSavedReport = "";
  render();
}

function buildFitnessReportFromDraft(draft) {
  const date = formatReportDate(draft.entry_date);
  const status = [
    draft.bodyweight_kg !== null ? `體重 ${formatNumber(draft.bodyweight_kg)}kg` : null,
    draft.sleep_hours !== null ? `睡眠 ${formatNumber(draft.sleep_hours)}h` : null,
    draft.energy_score !== null ? `精神 ${draft.energy_score}/5` : null,
    draft.recovery_score !== null ? `恢復 ${draft.recovery_score}/5` : null,
    draft.soreness_level !== "none"
      ? `痠痛 ${draft.soreness_level}${draft.soreness_areas.length ? `（${draft.soreness_areas.join("、")}）` : ""}`
      : "痠痛 無"
  ].filter(Boolean);
  if (draft.dayType !== "trained") {
    return [date, "恢復日", ...status, draft.supplements ? `今日補給 ${draft.supplements}` : null, draft.notes || null].filter(Boolean).join("\n");
  }
  const lines = draft.exercises.map((item) => {
    const load = item.weight_kg !== null ? ` ${formatNumber(item.weight_kg)}kg` : "";
    return `${item.exercise}${load}，${item.reps_by_set.join("/")}`;
  });
  return [date, draft.plan, ...status, ...lines, draft.supplements ? `今日補給 ${draft.supplements}` : null, draft.notes || null].filter(Boolean).join("\n");
}

function buildStructuredPlanCards(fitness) {
  return ["Plan A", "Plan B"].map((plan) => {
    const rows = latestWorkoutsForPlan(globalThis.FitnessRecords ? FitnessRecords.activeWorkouts(fitness) : fitness._workouts, plan);
    if (!rows.length) {
      const baseline = fitness.planTargets.find((item) => item.title === plan);
      return {
        title: plan,
        status: "Baseline needed",
        detail: baseline?.detail || `Complete one ${plan} session to start structured tracking.`
      };
    }
    const date = rows[0].workout_date;
    const details = rows.map((item) => {
      const load = item.weight_kg !== null ? `${formatNumber(item.weight_kg)}kg ` : "";
      return `${item.exercise}: ${load}${item.reps_by_set.join("/") || item.reps}`;
    });
    return { title: plan, status: `Last ${date}`, detail: details.join(" · ") };
  });
}

function latestWorkoutsForPlan(workouts, plan) {
  const relevant = workouts.filter((item) => !item.withdrawn && item.plan_type === plan && item.completed);
  const latestDate = relevant.sort((a, b) => compareDateDesc(a.workout_date, b.workout_date))[0]?.workout_date;
  return latestDate ? relevant.filter((item) => item.workout_date === latestDate) : [];
}

function inferNextPlanFromFitness(fitness) {
  const latestWorkout = [...(globalThis.FitnessRecords ? FitnessRecords.activeWorkouts(fitness) : fitness._workouts || [])]
    .filter((item) => item.completed && ["Plan A", "Plan B"].includes(item.plan_type))
    .sort((a, b) => compareDateDesc(a.workout_date, b.workout_date))[0];
  if (latestWorkout) return oppositePlan(latestWorkout.plan_type);
  const latestTraining = [...(fitness._entries || [])]
    .filter((item) => !item.withdrawn && item.training_status === "trained")
    .sort((a, b) => compareDateDesc(a.entry_date, b.entry_date))[0];
  return oppositePlan(inferPlanFromText(latestTraining?.training_content)) || "Plan A";
}

function oppositePlan(plan) {
  if (plan === "Plan A") return "Plan B";
  if (plan === "Plan B") return "Plan A";
  return "Plan A";
}

function recalculateFitness(fitness) {
  const entries = [...fitness._entries].filter((r) => !r.withdrawn).sort((a, b) => compareDateDesc(a.entry_date, b.entry_date));
  const latest = entries[0];
  const latestWeight = entries.find((item) => item.bodyweight_kg !== null);
  fitness.latestBodyweight = latestWeight ? `${formatNumber(latestWeight.bodyweight_kg)} kg` : "--";
  const cutoff = startOfDayOffset(-6);
  const recentWeights = entries.filter((item) => item.bodyweight_kg !== null && new Date(`${item.entry_date}T00:00:00`) >= cutoff).map((item) => item.bodyweight_kg);
  fitness.weeklyAverageBodyweight = recentWeights.length ? `${formatNumber(avg(recentWeights))} kg` : "--";
  const weekStart = startOfWeek(new Date());
  fitness.trainingDaysThisWeek = String(new Set(entries.filter((item) =>
    item.training_status === "trained" && new Date(`${item.entry_date}T00:00:00`) >= weekStart
  ).map((item) => item.entry_date)).size);
  fitness.latestRecoveryScore = latest?.recovery_score ?? null;
  if (globalThis.FitnessRecords) {
    const start = `${weekStart.getFullYear()}-${String(weekStart.getMonth()+1).padStart(2,"0")}-${String(weekStart.getDate()).padStart(2,"0")}`;
    fitness.exerciseDaysThisWeek = String(FitnessRecords.stats(fitness, start, todayISO()).exerciseDays);
  }
  if (!latest) {
    fitness.recoveryStatus = "No status yet";
    fitness.recoveryLevel = "ok";
  } else if (
    latest.recovery_score !== null && latest.recovery_score <= 2 ||
    latest.sleep_hours !== null && latest.sleep_hours < 6 ||
    latest.soreness_level === "severe"
  ) {
    fitness.recoveryStatus = "Recovery warning";
    fitness.recoveryLevel = "warning";
  } else {
    fitness.recoveryStatus = latest.recovery_score ? "Recovery recorded" : "Recovery incomplete";
    fitness.recoveryLevel = "ok";
  }
  return fitness;
}

function renderSettings() {
  const pending = pendingForCurrentUser();
  const pendingCount = pending.length;
  document.getElementById("authStatus").textContent = state.session.demo
    ? "Demo preview. Cloud sync is disabled."
    : `Logged in as ${state.session.user.email}`;
  const syncParts = [pendingCount ? `${pendingCount} pending` : "All local operations synced"];
  const copies = storageKeys(REVIEW_PREFIX).map(key=>loadJson(key,null))
    .filter(row=>row?.owner_user_id===state.session.user.id);
  if (copies.length) {
    syncParts.push("待確認副本（唯讀） "+copies.map(row=>JSON.stringify(row.payload)).join(" · "));
  }
  if (state.lastSync) syncParts.push(`last refresh ${formatDateTime(state.lastSync)}`);
  if (state.lastReadError) syncParts.push(`read warning: ${state.lastReadError}`);
  if (state.lastWriteError) syncParts.push(`write warning: ${state.lastWriteError}`);
  const unsafeFitnessItem = pending.find(isUnsafeFitnessPendingItem);
  const queueWarning = unsafeFitnessItem ? fitnessQueueWarning(unsafeFitnessItem) : null;
  if (queueWarning && queueWarning !== state.lastWriteError) syncParts.push(`queue warning: ${queueWarning}`);
  document.getElementById("syncStatus").textContent = `${syncParts.join(" · ")}.`;
  document.getElementById("syncButton").hidden = !pendingCount;
  document.getElementById("clearLocalButton").hidden = !pendingCount;
  document.getElementById("offlineBadge").textContent = navigator.onLine ? "Online" : "Offline";
  document.getElementById("offlineState").innerHTML = [
    listCard("Pending changes", `${pendingCount} for this account`, pendingCount ? "Needs sync" : "Clear"),
    listCard("English cache", state.moduleStatus.english.updatedAt ? `Updated ${formatDateTime(state.moduleStatus.english.updatedAt)}` : "No cloud cache yet", state.moduleStatus.english.error ? "Warning" : "Local"),
    listCard("Fitness cache", state.moduleStatus.fitness.updatedAt ? `Updated ${formatDateTime(state.moduleStatus.fitness.updatedAt)}` : "No cloud cache yet", state.moduleStatus.fitness.error ? "Warning" : "Local")
  ].join("");
  document.getElementById("versionBadge").textContent = VERSION;
  document.getElementById("versionText").textContent = `Jessica Dashboard build ${VERSION}`;
  document.getElementById("setupState").innerHTML = [
    listCard("Supabase config", state.supabaseReady ? "Runtime configuration loaded" : "Demo-only configuration", state.supabaseReady ? "Ready" : "Demo"),
    listCard("English module", state.moduleStatus.english.error || "Module available", state.moduleStatus.english.ok ? "Ready" : "Check"),
    listCard("Fitness module", state.moduleStatus.fitness.error || "Module available", state.moduleStatus.fitness.ok ? "Ready" : "Check"),
    listCard("Access control", "Authenticated owner rows plus dashboard allowlist", "RLS")
  ].join("");
}

async function clearLocalQueue() {
  const visible = pendingForCurrentUser();
  if (!visible.length) return;
  if (!window.confirm("Clear unsynced changes for this account?")) return;
  const session = state.session;
  await withQueueLock(() => {
    if (state.session !== session) return;
    state.pending = state.pending.filter(item=>!visible.some(row=>JSON.stringify(row)===JSON.stringify(item)));
    saveQueue();
  });
  if (state.session !== session) return;
  state.data = loadCachedData() || emptyDashboard();
  state.lastWriteError = null;
  render();
  showToast("Local queue cleared");
}

function currentDashboard() {
  const data = clone(state.data || emptyDashboard());
  if (!state.session?.demo) applyPendingOperations(data);
  else data.fitness = recalculateFitness(data.fitness);
  return composeDashboard(data);
}

function applyPendingOperations(data) {
  const visible = pendingForCurrentUser();
  const mappings = {
    english_review_events: data.english._reviewEvents,
    english_self_checks: data.english._selfChecks,
    fitness_daily_entries: data.fitness._entries,
    fitness_workouts: data.fitness._workouts
  };
  visible.forEach((item) => {
    if (isUnsafeFitnessPendingItem(item)) return;
    if (item.table === "fitness_records_v2") {
      if (item.intent === "fitness-records/v2" && !item.conflict && globalThis.FitnessRecords?.isRequest(item.payload)) globalThis.FitnessRecords.apply(data.fitness, item.payload, true);
      return;
    }
    if (isFitnessCreateOperation(item)) {
      const daily = { ...item.payload.daily, _pending: true };
      const dailyIndex = data.fitness._entries.findIndex((row) => row.id === daily.id);
      if (dailyIndex >= 0) data.fitness._entries[dailyIndex] = daily;
      else data.fitness._entries.push(daily);
      data.fitness._workouts = data.fitness._workouts.filter((row) => row.daily_entry_id !== daily.id);
      data.fitness._workouts.push(...item.payload.workouts.map((row) => ({ ...row, _pending: true })));
      return;
    }
    const rows = mappings[item.table];
    if (!rows) return;
    const index = rows.findIndex((row) => row.id === item.row_id);
    if (item.operation === "delete") {
      if (index >= 0) rows.splice(index, 1);
    } else if (index >= 0) {
      rows[index] = { ...rows[index], ...item.payload, _pending: true };
    } else {
      rows.push({ ...item.payload, _pending: true });
    }
  });
  data.fitness = recalculateFitness(data.fitness);
}

function upsertLocalRow(table, row) {
  if (!state.data) state.data = emptyDashboard();
  const mappings = {
    english_review_events: state.data.english._reviewEvents,
    english_self_checks: state.data.english._selfChecks,
    fitness_daily_entries: state.data.fitness._entries,
    fitness_workouts: state.data.fitness._workouts
  };
  const rows = mappings[table];
  if (!rows) return;
  const index = rows.findIndex((item) => item.id === row.id);
  if (index >= 0) rows[index] = { ...rows[index], ...row };
  else rows.unshift(row);
  if (table.startsWith("fitness_")) state.data.fitness = recalculateFitness(state.data.fitness);
}

function removeLocalRow(table, id) {
  const rows = table === "fitness_workouts" ? state.data?.fitness?._workouts : null;
  if (!rows) return;
  const index = rows.findIndex((item) => item.id === id);
  if (index >= 0) rows.splice(index, 1);
}

function normalizeDemoData(raw) {
  const data = emptyDashboard();
  data.english = {
    ...data.english,
    ...(raw.english || {}),
    reviewCards: (raw.english?.reviewCards || []).map((card, index) => EnglishDomain.normalizeReviewCard({ ...card, sort_order: index + 1 })),
    _reviewEvents: (raw.english?._reviewEvents || []).map((item) => EnglishDomain.normalizeReviewEvent(item)),
    _selfChecks: (raw.english?._selfChecks || []).map((item) => EnglishDomain.normalizeSelfCheck(item)),
    jessicaReview: raw.english?.jessicaReview ? normalizeJessicaReview({ ...raw.english.jessicaReview, user_id: "demo-preview" }) : null
  };
  data.fitness = recalculateFitness({
    ...data.fitness,
    ...(raw.fitness || {}),
    _entries: (raw.fitness?._entries || []).map(normalizeFitnessEntry),
    _workouts: (raw.fitness?._workouts || []).map(normalizeWorkout),
    planTargets: raw.fitness?.planTargets || [],
    exerciseTargets: (raw.fitness?.exerciseTargets || []).map((item) => normalizeExerciseTarget({ ...item, user_id: "demo-preview" })),
    jessicaReview: raw.fitness?.jessicaReview ? normalizeJessicaReview({ ...raw.fitness.jessicaReview, user_id: "demo-preview" }) : null,
    jessicaReviews: raw.fitness?.jessicaReview ? [normalizeJessicaReview({ ...raw.fitness.jessicaReview, user_id: "demo-preview" })] : []
  });
  data._source = "demo";
  return composeDashboard(data);
}

function emptyDashboard() {
  return {
    home: { todayFocus: "No focus yet", todaySummary: "", recentUpdates: [] },
    english: {
      cefr: "No level yet",
      currentFocus: "Add a speaking focus for the next commute review.",
      tags: [],
      problems: [],
      improvementLog: [],
      reviewSentences: [],
      reviewCards: [],
      _reviewEvents: [],
      _selfChecks: [],
      jessicaReview: null,
      learningMap: emptyLearningMap("loading")
    },
    fitness: emptyFitness(),
    _source: "empty"
  };
}

function emptyFitness() {
  return {
    latestBodyweight: "--",
    weeklyAverageBodyweight: "--",
    trainingDaysThisWeek: "0",
    latestRecoveryScore: null,
    recoveryStatus: "No status yet",
    recoveryLevel: "ok",
    planTargets: [],
    exerciseTargets: [],
    jessicaReview: null,
    jessicaReviews: [],
    _entries: [],
    _workouts: [],
    _weeklyReviews: [],
    _activities: [], _versions: [], _reviewAcknowledgements: [], recordsV2Ready: false
  };
}

function normalizeFitnessEntry(item) {
  return {
    ...item,
    id: item.id || crypto.randomUUID(),
    entry_date: item.entry_date || todayISO(),
    bodyweight_kg: numberOrNull(item.bodyweight_kg),
    training_status: item.training_status || "rest",
    training_content: item.training_content || "",
    protein: item.protein || "",
    sleep_hours: numberOrNull(item.sleep_hours),
    energy_score: numberOrNull(item.energy_score),
    recovery_score: numberOrNull(item.recovery_score),
    soreness_level: item.soreness_level || "none",
    soreness_areas: normalizeArray(item.soreness_areas, []),
    source: item.source || "manual",
    notes: item.notes || "",
    created_at: item.created_at || new Date().toISOString(),
    updated_at: item.updated_at || item.created_at || new Date().toISOString(),
    _pending: Boolean(item._pending)
  };
}

function normalizeWorkout(item) {
  return {
    ...item,
    id: item.id || crypto.randomUUID(),
    daily_entry_id: item.daily_entry_id || null,
    workout_date: item.workout_date || dateOnly(item.created_at),
    plan_type: item.plan_type || inferPlanFromText(item.exercise) || "",
    exercise_key: item.exercise_key || slugify(item.exercise || "workout"),
    exercise: item.exercise || "Workout",
    weight_kg: numberOrNull(item.weight_kg ?? String(item.weight || "").replace(/[^\d.]/g, "")),
    weight: item.weight || "",
    reps_by_set: normalizeIntegerArray(item.reps_by_set, parseReps(item.reps)),
    reps: item.reps || "",
    sets: item.sets || "",
    rpe: item.rpe || "",
    completed: item.completed !== false,
    source: item.source || "manual",
    target_id: item.target_id || null,
    next_target: item.next_target || "",
    created_at: item.created_at || new Date().toISOString(),
    updated_at: item.updated_at || item.created_at || new Date().toISOString()
  };
}

function normalizeJessicaReview(item) {
  return {
    id: item.id,
    user_id: item.user_id,
    domain: item.domain,
    status: item.status,
    evidence: item.evidence || {},
    summary: item.summary || "",
    next_focus: item.next_focus || "",
    reviewed_at: item.reviewed_at || item.created_at,
    next_review_after: item.next_review_after || null
  };
}

function normalizeExerciseTarget(item) {
  return {
    id: item.id,
    user_id: item.user_id,
    review_cycle_id: item.review_cycle_id,
    plan_type: item.plan_type,
    exercise_key: item.exercise_key,
    exercise_name: item.exercise_name,
    weight_kg: numberOrNull(item.weight_kg),
    reps_by_set: normalizeIntegerArray(item.reps_by_set, []),
    instructions: item.instructions || "",
    sort_order: Number(item.sort_order || 100),
    active: item.active !== false,
    effective_from: item.effective_from || todayISO()
  };
}

function emptyLearningMap(status, error = null) {
  return { status, data: null, error };
}

function learningMapUnavailableStatus() {
  return state.session?.demo || !navigator.onLine || !state.supabaseReady ? "offline" : "loading";
}

function normalizeLearningMap(item) {
  const requiredStrings = [
    "current_stage",
    "current_main_module",
    "building_capability",
    "why_current_module",
    "recent_progress_summary",
    "repetition_note",
    "recommendation_reason",
    "updated_at"
  ];
  requiredStrings.forEach((field) => {
    if (typeof item?.[field] !== "string" || !item[field].trim()) {
      throw new Error(`Learning Map contract mismatch: ${field}`);
    }
  });

  const listFields = ["demonstrated_skills", "remaining_skills", "exit_criteria"];
  listFields.forEach((field) => {
    if (!Array.isArray(item?.[field]) || item[field].some((value) => typeof value !== "string" || !value.trim())) {
      throw new Error(`Learning Map contract mismatch: ${field}`);
    }
  });

  if (!["building", "near", "met", "exited"].includes(item.exit_readiness)) {
    throw new Error("Learning Map contract mismatch: exit_readiness");
  }
  if (item.next_main_module !== null && (typeof item.next_main_module !== "string" || !item.next_main_module.trim())) {
    throw new Error("Learning Map contract mismatch: next_main_module");
  }
  if (!["low", "elevated", "high"].includes(item.repetition_risk)) {
    throw new Error("Learning Map contract mismatch: repetition_risk");
  }
  if (!["adopted", "partially_adopted", "not_adopted", "not_provided"].includes(item.recommendation_disposition)) {
    throw new Error("Learning Map contract mismatch: recommendation_disposition");
  }
  if (!item.evidence_period || typeof item.evidence_period !== "object" || Number.isNaN(new Date(item.updated_at).getTime())) {
    throw new Error("Learning Map contract mismatch: evidence_period or updated_at");
  }

  return {
    current_stage: item.current_stage.trim(),
    current_main_module: item.current_main_module.trim(),
    building_capability: item.building_capability.trim(),
    why_current_module: item.why_current_module.trim(),
    demonstrated_skills: item.demonstrated_skills.map((value) => value.trim()),
    remaining_skills: item.remaining_skills.map((value) => value.trim()),
    exit_criteria: item.exit_criteria.map((value) => value.trim()),
    exit_readiness: item.exit_readiness,
    next_main_module: item.next_main_module === null ? null : item.next_main_module.trim(),
    recent_progress_summary: item.recent_progress_summary.trim(),
    repetition_risk: item.repetition_risk,
    repetition_note: item.repetition_note.trim(),
    recommendation_disposition: item.recommendation_disposition,
    recommendation_reason: item.recommendation_reason.trim(),
    evidence_period: item.evidence_period,
    updated_at: item.updated_at
  };
}

function formatEvidencePeriod(value) {
  if (Array.isArray(value)) return value.map(formatEvidencePeriodValue).join(" · ");
  return Object.entries(value)
    .map(([key, detail]) => `${String(key).replace(/_/g, " ")}: ${formatEvidencePeriodValue(detail)}`)
    .join(" · ");
}

function formatEvidencePeriodValue(value) {
  if (Array.isArray(value)) return value.map(formatEvidencePeriodValue).join(", ");
  if (value && typeof value === "object") return Object.entries(value).map(([key, detail]) => `${String(key).replace(/_/g, " ")}: ${formatEvidencePeriodValue(detail)}`).join(", ");
  return String(value);
}

function renderReviewCardGroup(elementId, cards, type) {
  const group = cards.filter((item) => item.type === type);
  document.getElementById(elementId).innerHTML = group.length
    ? group.map((item) => listCard(item.title, `${item.prompt}${item.answerHint ? ` Hint: ${item.answerHint}` : ""}`, item.tags.join(" / "))).join("")
    : emptyState("No cards yet", "Jessica can publish the next curated card.");
}

const EnglishDomain = (() => {
  function normalizeReviewCard(item) {
    return {
      id: item.id || null,
      type: item.card_type || item.type || "commute",
      title: item.title || "Review card",
      prompt: item.prompt || "",
      answerHint: item.answer_hint || item.answerHint || "",
      tags: normalizeArray(item.tags, []),
      sortOrder: Number(item.sort_order || item.sortOrder || 100)
    };
  }

  function normalizeReviewEvent(item, nowIso) {
    return {
      id: item.id,
      review_card_id: item.review_card_id || null,
      session_id: item.session_id,
      result: item.result,
      card_type_snapshot: item.card_type_snapshot || "commute",
      card_title_snapshot: item.card_title_snapshot || "Review card",
      tags_snapshot: normalizeArray(item.tags_snapshot, []),
      reviewed_at: item.reviewed_at || item.created_at || nowIso || new Date().toISOString()
    };
  }

  function normalizeSelfCheck(item, nowIso) {
    return {
      id: item.id,
      session_id: item.session_id || null,
      check_date: item.check_date || dateOnly(item.created_at),
      answer_chain: item.answer_chain || "",
      future_action: item.future_action || "",
      note: item.note || "",
      created_at: item.created_at || nowIso || new Date().toISOString(),
      updated_at: item.updated_at || item.created_at || nowIso || new Date().toISOString()
    };
  }

  function orderReviewCards(cards, events, now = Date.now()) {
    const latest = new Map();
    [...events].sort((a, b) => new Date(b.reviewed_at) - new Date(a.reviewed_at)).forEach((event) => {
      const key = event.review_card_id || event.card_title_snapshot;
      if (!latest.has(key)) latest.set(key, event);
    });
    return [...cards].sort((a, b) => {
      const aEvent = latest.get(a.id || a.title);
      const bEvent = latest.get(b.id || b.title);
      const score = (event) => {
        if (!event) return 1;
        if (event.result === "again") return 0;
        if (event.result === "hard") return 2;
        const ageDays = (now - new Date(event.reviewed_at).getTime()) / 86400000;
        return ageDays >= 3 ? 3 : 4;
      };
      return score(aEvent) - score(bEvent) || a.sortOrder - b.sortOrder;
    });
  }

  function progressStats(english, now = Date.now()) {
    const cutoff = now - 7 * 86400000;
    const events = (english._reviewEvents || []).filter((item) => new Date(item.reviewed_at).getTime() >= cutoff);
    const mastered = events.filter((item) => item.result === "mastered").length;
    const again = events.filter((item) => item.result === "again").length;
    const difficult = new Map();
    events.filter((item) => item.result !== "mastered").forEach((item) => {
      difficult.set(item.card_type_snapshot, (difficult.get(item.card_type_snapshot) || 0) + 1);
    });
    const difficultType = [...difficult.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]?.replace("_", " ") || "No difficult type yet";
    const latestCheck = sortedSelfChecks(english._selfChecks)[0];
    return {
      reviewed: events.length,
      masteredRate: events.length ? Math.round((mastered / events.length) * 100) : 0,
      again,
      sessions: new Set(events.map((item) => item.session_id)).size,
      difficultType,
      latestCheck: latestCheck
        ? `${latestCheck.check_date}: answer chain ${latestCheck.answer_chain || "not rated"}, future action ${latestCheck.future_action || "not rated"}.`
        : "No self-check yet.",
      nextFocus: events.length && difficultType !== "No difficult type yet"
        ? `Review ${difficultType} cards first.`
        : english.currentFocus
    };
  }

  function groupReviewEventsBySession(events) {
    const sessions = new Map();
    events.forEach((event) => {
      const session = sessions.get(event.session_id) || {
        sessionId: event.session_id,
        reviewedAt: event.reviewed_at,
        count: 0,
        mastered: 0,
        hard: 0,
        again: 0
      };
      session.count += 1;
      session[event.result] += 1;
      if (new Date(event.reviewed_at) > new Date(session.reviewedAt)) session.reviewedAt = event.reviewed_at;
      sessions.set(event.session_id, session);
    });
    return [...sessions.values()].sort((a, b) => new Date(b.reviewedAt) - new Date(a.reviewedAt));
  }

  function sortedSelfChecks(checks = []) {
    return [...checks].sort((a, b) =>
      new Date(b.updated_at || b.created_at || b.check_date) -
      new Date(a.updated_at || a.created_at || a.check_date)
    );
  }

  return {
    normalizeReviewCard,
    normalizeReviewEvent,
    normalizeSelfCheck,
    orderReviewCards,
    progressStats,
    groupReviewEventsBySession,
    sortedSelfChecks
  };
})();

function latestFitnessEntry(entries) {
  return [...(entries || [])].filter((row) => !row.withdrawn).sort((a, b) => compareDateDesc(a.entry_date, b.entry_date))[0] || null;
}

function latestBodyState(fitness) {
  const latest = latestFitnessEntry(fitness._entries);
  if (!latest) return "No body-status record yet.";
  return [
    latest.bodyweight_kg !== null ? `${formatNumber(latest.bodyweight_kg)} kg` : null,
    latest.sleep_hours !== null ? `${formatNumber(latest.sleep_hours)}h sleep` : null,
    latest.energy_score !== null ? `energy ${latest.energy_score}/5` : null,
    latest.recovery_score !== null ? `recovery ${latest.recovery_score}/5` : null
  ].filter(Boolean).join(" · ") || "Status saved without numeric measures.";
}

function latestTrainingEvidence(fitness) {
  const workouts = globalThis.FitnessRecords ? FitnessRecords.activeWorkouts(fitness) : fitness._workouts;
  const latest = [...workouts].filter((item) => !item.withdrawn && item.completed).sort((a, b) => compareDateDesc(a.workout_date, b.workout_date))[0];
  const activity = [...(fitness._activities || [])].filter((row) => !row.withdrawn).sort((a,b) => compareDateDesc(a.activity_date,b.activity_date))[0];
  if (activity && (!latest || activity.activity_date >= latest.workout_date)) return `${activity.activity_date}: ${activity.name}${latest?.workout_date === activity.activity_date ? ` · ${latest.plan_type}` : ""}.`;
  if (latest) return `${latest.workout_date}: ${latest.plan_type}, ${latest.exercise}.`;
  const legacy = [...fitness._entries].filter((item) => !item.withdrawn && item.training_status === "trained" && !fitness._workouts.some((w) => w.daily_entry_id === item.id)).sort((a, b) => compareDateDesc(a.entry_date, b.entry_date))[0];
  return legacy ? `${legacy.entry_date}: ${inferPlanFromText(legacy.training_content) || "training"} recorded.` : "No completed training evidence yet.";
}

function fitnessEntrySummary(item) {
  return [
    item.bodyweight_kg !== null ? `${formatNumber(item.bodyweight_kg)} kg` : null,
    item.sleep_hours !== null ? `sleep ${formatNumber(item.sleep_hours)}h` : null,
    item.energy_score !== null ? `energy ${item.energy_score}/5` : null,
    item.recovery_score !== null ? `recovery ${item.recovery_score}/5` : null,
    item.soreness_level !== "none" ? `${item.soreness_level} soreness${item.soreness_areas.length ? `: ${item.soreness_areas.join(", ")}` : ""}` : null,
    item.notes || null
  ].filter(Boolean).join(" · ") || "Status recorded.";
}

function metric(label, value, hint) {
  return `<div class="metric-card"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(String(value))}</div><div class="hint">${escapeHtml(hint || "")}</div></div>`;
}

function listCard(title, detail, meta) {
  return `<article class="list-card"><div class="card-topline"><h3>${escapeHtml(title)}</h3><span class="mini-status">${escapeHtml(meta || "")}</span></div><p class="card-text">${escapeHtml(detail)}</p></article>`;
}

function emptyState(title, detail) {
  return `<div class="empty-state"><h3>${escapeHtml(title)}</h3><p class="card-text">${escapeHtml(detail)}</p></div>`;
}

function problemCard(item) {
  const className = item.status === "Active" ? "active" : item.status === "Stable" ? "stable" : "";
  return `<article class="problem-card"><div class="card-topline"><h3>${escapeHtml(item.problem)}</h3><span class="tag ${className}">${escapeHtml(item.status)}</span></div><p class="card-text">Latest: ${escapeHtml(item.latestEvidence)}</p><p class="card-text">Improvement: ${escapeHtml(item.improvementLooksLike)}</p></article>`;
}

function canUseCloud() {
  return Boolean(navigator.onLine && state.supabaseReady && state.session && !state.session.demo);
}

function dataSourceLabel(data) {
  if (state.session?.demo) return "Demo data";
  if (data._source === "cloud") return "Cloud data";
  if (loadCachedData()) return "Cached data";
  return "No cloud data";
}

function pendingForCurrentUser() {
  const userId = state.session?.user?.id || null;
  return state.pending.filter((item) => (item.owner_user_id || null) === userId);
}

function adoptLegacyPendingRecords() {
  const userId = state.session?.demo ? null : state.session?.user?.id;
  if (!userId) return;
  const legacy = loadJson(LEGACY_QUEUE_KEY, []);
  if (Array.isArray(legacy) && legacy.length) {
    legacy.forEach((item) => {
      if (!WRITABLE_TABLES.has(item?.table) || !item?.payload) return;
      const rowId = item.payload.id || crypto.randomUUID();
      upsertPendingOperation({
        id: crypto.randomUUID(),
        operation: "insert",
        table: item.table,
        row_id: rowId,
        payload: { ...item.payload, id: rowId },
        owner_user_id: item.owner_user_id || userId,
        queued_at: item.queued_at || new Date().toISOString(),
        migrated_at: new Date().toISOString()
      });
    });
    localStorage.removeItem(LEGACY_QUEUE_KEY);
    saveQueue();
  }
}

function storageKeys(prefix) {
  const keys = [];
  for (let i=0; i<localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function loadBaseQueue() {
  const queue = loadJson(QUEUE_KEY, []);
  return Array.isArray(queue) ? queue : [];
}

function loadQueue() {
  return [...loadBaseQueue(), ...storageKeys(DEFERRED_PREFIX).map(key=>loadJson(key,null)).filter(Boolean)];
}

function saveQueue() {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(state.pending));
}

function loadCachedData() {
  const userId = state.session?.demo ? null : state.session?.user?.id;
  if (!userId) return null;
  const envelope = loadJson(DATA_CACHE_KEY, null);
  const cached = SessionSecurity?.readOwnedCache(envelope, userId);
  if (!cached) {
    if (envelope) localStorage.removeItem(DATA_CACHE_KEY);
    return null;
  }
  const safeCached = clone(cached);
  safeCached.english = safeCached.english || {};
  safeCached.english.learningMap = emptyLearningMap(learningMapUnavailableStatus());
  return safeCached;
}

function saveCachedData(data) {
  const userId = state.session?.demo ? null : state.session?.user?.id;
  if (!userId) return;
  const safeCached = clone(data);
  if (safeCached.english) delete safeCached.english.learningMap;
  const envelope = SessionSecurity?.createOwnedCache(safeCached, userId);
  if (envelope) localStorage.setItem(DATA_CACHE_KEY, JSON.stringify(envelope));
}

function loadJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
  } catch (error) {
    return fallback;
  }
}

function setDefaultDates() {
  const input = document.querySelector('input[name="entry_date"]');
  if (input && !input.value) input.value = todayISO();
}

function syncDefaultDate() {
  const form = document.getElementById("fitnessReportForm");
  const input = form?.elements.entry_date;
  if (!input || state.editingFitnessId || form.dataset.dateTouched === "true") return;
  const today = todayISO();
  if (input.value !== today) input.value = today;
}

function formToObject(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function getRadioValue(form, name) {
  return form.querySelector(`input[name="${name}"]:checked`)?.value || "";
}

function setRadioValue(form, name, value) {
  form.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
    input.checked = input.value === value;
  });
}

function selectedValues(form, name) {
  return Array.from(form.querySelectorAll(`input[name="${name}"]:checked`)).map((input) => input.value);
}

function setCheckedValues(form, name, values) {
  const selected = new Set(values || []);
  form.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
    input.checked = selected.has(input.value);
  });
}

function formatSupplements(values, custom) {
  return [...values, custom].filter(Boolean).join("、");
}

function splitSupplements(value) {
  return String(value || "").split(/[、+,]/).map((item) => item.trim()).filter(Boolean);
}

function parseReps(value) {
  return String(value || "").match(/\d+/g)?.map(Number).filter((item) => Number.isFinite(item)) || [];
}

function normalizeIntegerArray(value, fallback = []) {
  if (Array.isArray(value)) return value.map(Number).filter(Number.isFinite);
  return fallback;
}

function normalizeArray(value, fallback = []) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) return value.split(",").map((item) => item.trim());
  return fallback;
}

function numberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function inferPlanFromText(value) {
  const text = String(value || "");
  if (text.includes("Plan A")) return "Plan A";
  if (text.includes("Plan B")) return "Plan B";
  return "";
}

function slugify(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_").replace(/^_|_$/g, "");
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function formatCountdown(milliseconds) {
  const total = Math.ceil(milliseconds / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function formatReportDate(value) {
  const [year, month, day] = String(value).split("-");
  return year && month && day ? `${Number(month)}/${Number(day)}` : value;
}

function formatNumber(value) {
  return Number(value).toFixed(1);
}

function todayISO() {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  ].join("-");
}

function dateOnly(value) {
  return String(value || todayISO()).slice(0, 10);
}

function compareDateDesc(a, b) {
  return new Date(b || 0) - new Date(a || 0);
}

function startOfWeek(date) {
  const value = new Date(date);
  const day = value.getDay() || 7;
  value.setHours(0, 0, 0, 0);
  value.setDate(value.getDate() - day + 1);
  return value;
}

function startOfDayOffset(days) {
  const value = new Date();
  value.setHours(0, 0, 0, 0);
  value.setDate(value.getDate() + days);
  return value;
}

function avg(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatDateTime(value) {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  window.setTimeout(() => toast.classList.remove("show"), 2200);
}

async function copyText(text, successMessage) {
  if (!text) {
    showToast("Nothing to copy");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMessage);
  } catch (error) {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    document.body.appendChild(helper);
    helper.select();
    const copied = document.execCommand("copy");
    helper.remove();
    showToast(copied ? successMessage : "Copy unavailable");
  }
}

function friendlyError(error) {
  const message = String(error?.message || error || "Unknown error");
  return message.length > 180 ? `${message.slice(0, 177)}...` : message;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("service-worker.js").catch(() => {});
}

globalThis.DashboardFitnessAdapter = {
  getFitness: () => currentDashboard().fitness,
  getState: () => state,
  cloud: canUseCloud,
  select: selectRows,
  selectAll: selectAllFitnessRows,
  normalizeEntry: normalizeFitnessEntry,
  normalizeWorkout,
  send: executeOperation,
  refreshToken: refreshAccessTokenIfNeeded,
  enqueue: enqueueOperation,
  async confirmDraft(id, draft, save) {
    const owner = state.session?.user?.id;
    const confirm = async () => {
      if (!owner || state.session?.user?.id !== owner) return "session_changed";
      state.pending = loadQueue();
      if (!pendingForCurrentUser().some(item => item.row_id === id && item.conflict)) {
        preserveDraft({ owner_user_id:owner, row_id:id, table:"fitness_records_v2", payload:draft });
        throw new Error("此草稿已由另一分頁處理，已保留待確認副本");
      }
      return save();
    };
    if (!navigator.locks) {
      preserveDraft({ owner_user_id:owner, row_id:id, table:"fitness_records_v2", payload:draft });
      throw new Error("瀏覽器不支援同步鎖，已保留待確認副本");
    }
    return navigator.locks.request(QUEUE_KEY+":sync:"+owner,confirm);
  },
  removeDraft: id => withQueueLock(() => {
    state.pending = state.pending.filter(p => !(p.owner_user_id === state.session?.user?.id && p.row_id === id && p.conflict));
    saveQueue();
  }),
  saveQueue,
  refresh: () => refreshDashboardData({ silent: true }),
  render,
  toast: showToast,
  today: todayISO,
  clone,
  makeBundle: (draft) => ({ daily: draft.daily, workouts: draft.exercises }),
  renderPlanInputs: renderExerciseInputs
};
init();
