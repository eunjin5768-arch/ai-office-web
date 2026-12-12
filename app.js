(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const API = (cfg.RELAY_API_BASE || "").replace(/\/$/, "");
  const SESSION_KEY = "ai_office_session";
  const EMAIL_KEY = "ai_office_email";
  const MODE_KEY = "ai_office_mode";
  const TURNS_KEY = "ai_office_turns";

  let directTarget = "muse";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "single";
  let meetingTurns = Number(sessionStorage.getItem(TURNS_KEY) || "4");
  let hiddenRoomIds = new Set();
  let lastClearedIds = new Set();
  let directPollTimer = null;
  let roomPollTimer = null;

  const $ = (id) => document.getElementById(id);

  function getToken() {
    return sessionStorage.getItem(SESSION_KEY) || "";
  }

  function logout(msg) {
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    clearInterval(directPollTimer);
    clearInterval(roomPollTimer);
    $("app-shell").classList.add("hidden");
    $("login-gate").classList.remove("hidden");
    if (msg) {
      $("login-error").textContent = msg;
      $("login-error").classList.remove("hidden");
    }
  }

  async function apiFetch(path, options = {}) {
    const token = getToken();
    const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetch(`${API}${path}`, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      logout("세션이 만료되었어요. 다시 로그인해 주세요.");
      throw new Error("401");
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function stripAutoHeader(text) {
    return String(text || "").replace(/^\[자동 회의\s+\d+\/\d+\]\s*/u, "").trim();
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? ""
      : d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function syncModeUI() {
    document.querySelectorAll("#mode-toggle .pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === roomMode);
    });
    $("turns-group").classList.toggle("hidden", roomMode !== "meeting");
    document.querySelectorAll("#turns-group .pill").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.turns) === meetingTurns);
    });
    if (roomMode === "meeting") {
      $("mode-hint").textContent = `메타 뮤즈↔피클 AI가 ${meetingTurns}턴 자동 회의를 진행합니다.`;
      $("room-input").placeholder = `자동 회의(${meetingTurns}턴) 주제를 입력하세요...`;
    } else {
      $("mode-hint").textContent = "메타 뮤즈에게 1회 질문을 보냅니다.";
      $("room-input").placeholder = "메타 뮤즈에게 질문하세요...";
    }
  }

  async function loadDirect() {
    try {
      const [pendingRes, repliesRes] = await Promise.all([
        apiFetch("/api/muse-chat/pending"),
        apiFetch("/api/muse-chat/replies"),
      ]);
      const all = [...(repliesRes.items || []), ...(pendingRes.items || [])]
        .filter((x) => !x.meeting_id)
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));

      const unackedIds = (repliesRes.items || []).filter((x) => !x.acked).map((x) => x.id);
      if (unackedIds.length > 0) {
        apiFetch("/api/muse-chat/ack", {
          method: "POST",
          body: JSON.stringify({ ids: unackedIds }),
        }).catch(() => {});
      }

      const list = $("direct-list");
      list.innerHTML = all.length
        ? all.map((it) => `
            <article class="direct-card">
              <div class="direct-meta">
                <span>${it.source === "pickle" ? "🟢 피클 AI" : "🟣 메타 뮤즈"} · ${it.status === "done" ? "답변 완료" : "대기 중"}</span>
                <span>${fmtTime(it.created_at)}</span>
              </div>
              <div class="direct-q">${escapeHtml(it.message)}</div>
              ${it.reply ? `<div class="direct-a">${escapeHtml(it.reply)}</div>` : ""}
            </article>
          `).join("")
        : `<div class="status-text" style="text-align:center; padding:30px;">아직 지시 내역이 없어요.</div>`;
    } catch {}
  }

  function makeBubbleRow(who, name, avatarText, text, timeStr, badgeText) {
    return `
      <div class="msg-row ${who}">
        <div class="avatar ${who}">${avatarText}</div>
        <div class="msg-col">
          <div class="sender-row">
            <span class="sender-name">${name}</span>
            ${badgeText ? `<span class="turn-badge">${badgeText}</span>` : ""}
          </div>
          <div class="bubble ${who}">${escapeHtml(text)}</div>
          ${timeStr ? `<span class="msg-time">${timeStr}</span>` : ""}
        </div>
      </div>
    `;
  }

  async function loadRoom() {
    try {
      const res = await apiFetch("/api/agent-chat/feed");
      const items = (res.items || []).filter((x) => !hiddenRoomIds.has(x.id));
      const feed = $("chat-feed");
      const html = [];
      let waitingNext = false;

      for (const it of items) {
        const isMeeting = Boolean(it.meeting_id);
        const turnBadge = isMeeting ? `회의 ${it.turn_index}/${it.max_turns}` : "";
        if (it.status === "pending") waitingNext = true;

        if (!isMeeting || Number(it.turn_index) === 1) {
          const cleanTopic = stripAutoHeader(it.topic || it.message);
          html.push(makeBubbleRow("me", "은진", "나", cleanTopic, fmtTime(it.created_at), turnBadge));
        } else {
          const toWho = it.source === "pickle" ? "피클 AI" : "메타 뮤즈";
          html.push(`<div class="relay-pill">🤝 회의 ${it.turn_index}/${it.max_turns} · ${toWho}에게 전달 중</div>`);
        }

        if (it.status === "done" && it.reply) {
          const isPickle = it.source === "pickle";
          html.push(
            makeBubbleRow(
              isPickle ? "pickle" : "muse",
              isPickle ? "피클 AI" : "메타 뮤즈",
              isPickle ? "ㅍ" : "M",
              it.reply,
              fmtTime(it.replied_at),
              turnBadge
            )
          );
        }
      }

      feed.innerHTML = html.length
        ? html.join("")
        : `<div class="status-text" style="text-align:center; padding:30px;">대화방이 비어 있어요.</div>`;
      feed.scrollTop = feed.scrollHeight;
      $("room-sync-status").textContent = waitingNext
        ? "다음 답변을 기다려요"
        : `28초마다 동기화 중 · ${fmtTime(new Date().toISOString())}`;
    } catch {}
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function sendDirect() {
    const text = $("direct-input").value.trim();
    if (!text) return;
    $("btn-direct-send").disabled = true;
    try {
      await apiFetch("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({ message: text, target: directTarget, meeting_turns: 1 }),
      });
      $("direct-input").value = "";
      await loadDirect();
    } finally {
      $("btn-direct-send").disabled = false;
    }
  }

  async function sendRoom() {
    const text = $("room-input").value.trim();
    if (!text) return;
    $("btn-room-send").disabled = true;
    try {
      const turns = roomMode === "meeting" ? meetingTurns : 1;
      await apiFetch("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({ message: text, target: "muse", meeting_turns: turns }),
      });
      $("room-input").value = "";
      $("room-sync-status").textContent = "다음 답변을 기다려요";
      await loadRoom();
    } finally {
      $("btn-room-send").disabled = false;
    }
  }

  function enterApp() {
    $("login-gate").classList.add("hidden");
    $("app-shell").classList.remove("hidden");
    $("user-email").textContent = sessionStorage.getItem(EMAIL_KEY) || "";
    syncModeUI();
    loadDirect();
    loadRoom();
    clearInterval(directPollTimer);
    clearInterval(roomPollTimer);
    directPollTimer = setInterval(loadDirect, 25000);
    roomPollTimer = setInterval(loadRoom, 28000);
  }

  window.handleGoogleCredential = async (response) => {
    try {
      $("login-error").classList.add("hidden");
      const res = await fetch(`${API}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "로그인 실패");
      sessionStorage.setItem(SESSION_KEY, data.session_token);
      sessionStorage.setItem(EMAIL_KEY, data.email);
      enterApp();
    } catch (e) {
      $("login-error").textContent = e.message || "로그인에 실패했어요.";
      $("login-error").classList.remove("hidden");
    }
  };

  window.addEventListener("load", () => {
    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
        tab.classList.add("active");
        $(`panel-${tab.dataset.tab}`).classList.add("active");
      });
    });

    document.querySelectorAll("#direct-target-group .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        directTarget = btn.dataset.target;
        document.querySelectorAll("#direct-target-group .pill").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });

    document.querySelectorAll("#mode-toggle .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        roomMode = btn.dataset.mode;
        sessionStorage.setItem(MODE_KEY, roomMode);
        syncModeUI();
      });
    });

    document.querySelectorAll("#turns-group .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        meetingTurns = Number(btn.dataset.turns);
        sessionStorage.setItem(TURNS_KEY, String(meetingTurns));
        syncModeUI();
      });
    });

    $("btn-direct-send").addEventListener("click", sendDirect);
    $("btn-room-send").addEventListener("click", sendRoom);
    $("btn-refresh").addEventListener("click", () => { loadDirect(); loadRoom(); });
    $("btn-logout").addEventListener("click", () => logout("로그아웃했어요."));

    $("btn-room-clear").addEventListener("click", async () => {
      const res = await apiFetch("/api/agent-chat/feed").catch(() => ({ items: [] }));
      lastClearedIds = new Set((res.items || []).map((x) => x.id));
      hiddenRoomIds = new Set([...hiddenRoomIds, ...lastClearedIds]);
      $("btn-room-restore").classList.remove("hidden");
      loadRoom();
    });

    $("btn-room-restore").addEventListener("click", () => {
      lastClearedIds.forEach((id) => hiddenRoomIds.delete(id));
      lastClearedIds.clear();
      $("btn-room-restore").classList.add("hidden");
      loadRoom();
    });

    if (window.google && google.accounts && google.accounts.id) {
      google.accounts.id.initialize({
        client_id: cfg.GOOGLE_CLIENT_ID,
        callback: window.handleGoogleCredential,
      });
      google.accounts.id.renderButton($("g_id_signin"), { theme: "outline", size: "large", width: 260 });
    }

    if (getToken()) enterApp();
  });
})();
