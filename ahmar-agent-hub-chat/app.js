"use strict";
/* Ahmar Agent Hub Chat — frontend.
   Talks only to Supabase (Auth + Postgres RLS + Realtime + private Storage)
   and to the `admin-users` Edge Function for account management.
   The anon key is public by design; Row Level Security protects the data.
   The service-role key must never appear here. */

const CFG = window.APP_CONFIG || {};
const CONFIGURED =
  typeof CFG.SUPABASE_URL === "string" &&
  CFG.SUPABASE_URL.startsWith("https://") &&
  !CFG.SUPABASE_URL.includes("YOUR-PROJECT-REF") &&
  typeof CFG.SUPABASE_ANON_KEY === "string" &&
  CFG.SUPABASE_ANON_KEY.length > 20 &&
  !CFG.SUPABASE_ANON_KEY.includes("YOUR-ANON");

const EMAIL_DOMAIN = "ahmar-agent-hub.local";
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const TUS_CHUNK = 6 * 1024 * 1024; // Supabase resumable uploads use 6 MB chunks

const sb = CONFIGURED
  ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: "ahmar-agent-hub-auth",
      },
    })
  : null;

const state = {
  me: null,               // my profile row
  profiles: new Map(),    // user_id -> profile
  channels: [],           // summaries from get_channel_summaries()
  activeChannelId: null,
  messages: [],
  presence: new Map(),    // user_id -> presence payload
  typing: new Map(),      // `${channel_id}:${user_id}` -> {name, expires}
  pendingFile: null,
  uploadAbort: null,
  signedUrls: new Map(),  // storage_path -> {url, expires}
  liveChannel: null,
  presenceChannel: null,
  refreshTimer: null,
  pollTimer: null,
  polling: false,
  typingSentAt: 0,
  typingStopTimer: null,
};

const $ = (id) => document.getElementById(id);
const els = {};
[
  "authScreen", "appScreen", "setupNotice", "authError", "loginForm",
  "bootstrapForm", "connDot", "connText", "meAvatar",
  "meName", "meLogin", "logoutBtn", "newChatBtn", "adminBtn", "chatList",
  "backBtn", "chatAvatar", "chatTitle", "chatSubtitle", "infoBtn",
  "messages", "msgCol", "typingBar", "joinBar", "joinBtn", "attachBar",
  "attachName", "attachMeta", "uploadProgress", "attachRemoveBtn",
  "uploadCancelBtn", "composer", "attachBtn", "fileInput", "msgInput",
  "sendBtn", "modalOverlay", "toast",
].forEach((id) => { els[id] = $(id); });

/* ------------------------------ utilities ------------------------------ */

function initials(name) {
  return (name || "?").trim().split(/\s+/).slice(0, 2)
    .map((w) => w[0].toUpperCase()).join("") || "?";
}
function fmtBytes(n) {
  if (!n && n !== 0) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
function fmtListTime(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return fmtTime(iso);
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}
function fmtDateSep(iso) {
  const d = new Date(iso), now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}
let toastTimer = null;
function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 4200);
}
function showAuthError(message) {
  if (!message) { els.authError.classList.add("hidden"); return; }
  els.authError.textContent = message;
  els.authError.classList.remove("hidden");
}
function setBusy(btn, busy, label) {
  btn.disabled = busy;
  if (busy) { btn.dataset.label = btn.textContent; btn.innerHTML = '<span class="spinner"></span>'; }
  else if (label || btn.dataset.label) btn.textContent = label || btn.dataset.label;
}
function emailFor(loginId) {
  return loginId.trim().toLowerCase() + "@" + EMAIL_DOMAIN;
}
function activeChannel() {
  return state.channels.find((c) => c.id === state.activeChannelId) || null;
}
function profileName(userId) {
  if (!userId) return "Former member";
  const p = state.profiles.get(userId);
  return p ? p.display_name : "Member";
}

/* -------------------------------- modals -------------------------------- */

function openModal(build) {
  els.modalOverlay.innerHTML = "";
  const card = document.createElement("div");
  card.className = "modal";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  els.modalOverlay.appendChild(card);
  els.modalOverlay.classList.remove("hidden");
  build(card);
  const first = card.querySelector("input, button");
  if (first) first.focus();
  return card;
}
function closeModal() {
  els.modalOverlay.classList.add("hidden");
  els.modalOverlay.innerHTML = "";
}
els.modalOverlay.addEventListener("click", (e) => {
  if (e.target === els.modalOverlay) closeModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeModal();
});

function modalHeader(card, title, sub) {
  const h = document.createElement("h2"); h.textContent = title; card.appendChild(h);
  if (sub) { const p = document.createElement("p"); p.className = "sub"; p.textContent = sub; card.appendChild(p); }
}
function modalActions(card, buttons) {
  const row = document.createElement("div"); row.className = "actions";
  buttons.forEach((b) => row.appendChild(b));
  card.appendChild(row);
  return row;
}
function makeBtn(label, cls, onClick) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "btn " + (cls || ""); b.textContent = label;
  if (onClick) b.addEventListener("click", onClick);
  return b;
}
function confirmModal(title, body, confirmLabel) {
  return new Promise((resolve) => {
    openModal((card) => {
      modalHeader(card, title, body);
      modalActions(card, [
        makeBtn("Cancel", "ghost", () => { closeModal(); resolve(false); }),
        makeBtn(confirmLabel || "Confirm", "danger", () => { closeModal(); resolve(true); }),
      ]);
    });
  });
}
function promptModal(title, sub, label, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    openModal((card) => {
      modalHeader(card, title, sub);
      const field = document.createElement("div"); field.className = "field";
      const lab = document.createElement("label"); lab.textContent = label;
      const input = document.createElement("input");
      input.type = opts.type || "text";
      if (opts.placeholder) input.placeholder = opts.placeholder;
      if (opts.minLength) input.minLength = opts.minLength;
      field.append(lab, input);
      if (opts.hint) {
        const hint = document.createElement("div");
        hint.className = "hint"; hint.textContent = opts.hint; field.appendChild(hint);
      }
      card.appendChild(field);
      const submit = () => {
        const v = input.value.trim();
        if (opts.minLength && v.length < opts.minLength) {
          toast("Please enter at least " + opts.minLength + " characters.");
          return;
        }
        closeModal(); resolve(v || null);
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      modalActions(card, [
        makeBtn("Cancel", "ghost", () => { closeModal(); resolve(null); }),
        makeBtn(opts.confirmLabel || "Save", "", submit),
      ]);
    });
  });
}

/* --------------------------------- auth --------------------------------- */

function showAuthForm(which) {
  els.loginForm.classList.toggle("hidden", which !== "login");
  els.bootstrapForm.classList.toggle("hidden", which !== "bootstrap");
}

async function callAdminUsers(payload) {
  const { data, error } = await sb.functions.invoke("admin-users", { body: payload });
  if (error) {
    let message = null;
    try {
      const body = await error.context.json();
      if (body && body.error) message = body.error;
    } catch (_) { /* generic below */ }
    throw new Error(message || "Request could not be completed. Please try again.");
  }
  if (data && data.error) throw new Error(data.error);
  return data;
}

async function syncRealtimeAuth() {
  if (!sb) return;
  const { data } = await sb.auth.getSession();
  const token = data.session && data.session.access_token;
  if (token && sb.realtime && sb.realtime.setAuth) {
    try { await sb.realtime.setAuth(token); } catch (_) {}
  }
}

if (sb) {
  sb.auth.onAuthStateChange(async (_event, session) => {
    if (session && session.access_token && sb.realtime && sb.realtime.setAuth) {
      try { await sb.realtime.setAuth(session.access_token); } catch (_) {}
    }
  });
}

async function initAuth() {
  if (!CONFIGURED) {
    els.setupNotice.classList.remove("hidden");
    showAuthForm("login");
    return;
  }
  const { data: sessionData } = await sb.auth.getSession();
  if (sessionData.session) {
    await afterSignIn();
    return;
  }
  try {
    const status = await callAdminUsers({ action: "status" });
    showAuthForm(status.needsBootstrap ? "bootstrap" : "login");
  } catch (_) {
    showAuthForm("login");
    showAuthError("Could not reach the server. Check your connection and reload the page.");
  }
}

async function afterSignIn() {
  const { data: userData } = await sb.auth.getUser();
  if (!userData.user) { showAuthForm("login"); return; }
  const { data: profile, error } = await sb
    .from("profiles").select("*").eq("id", userData.user.id).maybeSingle();
  if (error || !profile) {
    await sb.auth.signOut();
    showAuthForm("login");
    showAuthError("This account is not set up for the chat. Please contact the admin.");
    return;
  }
  if (profile.disabled) {
    await sb.auth.signOut();
    showAuthForm("login");
    showAuthError("This Login ID has been disabled. Please contact the admin.");
    return;
  }
  state.me = profile;
  await syncRealtimeAuth();
  await enterApp();
}

els.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!CONFIGURED) return;
  showAuthError(null);
  const btn = $("loginBtn"); setBusy(btn, true);
  const { error } = await sb.auth.signInWithPassword({
    email: emailFor($("loginId").value),
    password: $("loginPassword").value,
  });
  setBusy(btn, false, "Sign in");
  if (error) {
    showAuthError("Wrong Login ID or password. Please check and try again.");
    return;
  }
  $("loginPassword").value = "";
  await afterSignIn();
});

els.bootstrapForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!CONFIGURED) return;
  showAuthError(null);
  const btn = $("bootBtn"); setBusy(btn, true);
  const loginId = $("bootLoginId").value.trim().toLowerCase();
  const password = $("bootPassword").value;
  try {
    await callAdminUsers({
      action: "bootstrap",
      displayName: $("bootName").value.trim(),
      loginId,
      password,
    });
  } catch (err) {
    setBusy(btn, false, "Create admin account");
    showAuthError(err.message);
    return;
  }
  const { error } = await sb.auth.signInWithPassword({
    email: emailFor(loginId), password,
  });
  setBusy(btn, false, "Create admin account");
  if (error) {
    showAuthForm("login");
    showAuthError("Admin account created. Please sign in.");
    return;
  }
  await afterSignIn();
});

els.logoutBtn.addEventListener("click", async () => {
  try { if (state.presenceChannel) await state.presenceChannel.untrack(); } catch (_) {}
  if (state.liveChannel) sb.removeChannel(state.liveChannel);
  if (state.presenceChannel) sb.removeChannel(state.presenceChannel);
  await sb.auth.signOut();
  location.reload();
});

/* ------------------------------- app core ------------------------------- */

async function enterApp() {
  els.authScreen.classList.add("hidden");
  els.appScreen.classList.remove("hidden");
  els.meAvatar.textContent = initials(state.me.display_name);
  els.meName.textContent = state.me.display_name;
  els.meLogin.textContent =
    "@" + state.me.login_id + (state.me.role === "admin" ? " · Admin" : "");
  els.adminBtn.classList.toggle("hidden", state.me.role !== "admin");

  await loadProfiles();
  await loadChannels();
  subscribeLive();
  subscribePresence();
  startPolling();

  const main = state.channels.find((c) => c.type === "main");
  if (main) await selectChannel(main.id, false);
}

async function loadProfiles() {
  const { data } = await sb.from("profiles").select("*").order("display_name");
  state.profiles = new Map((data || []).map((p) => [p.id, p]));
  if (state.me && state.profiles.has(state.me.id)) {
    state.me = state.profiles.get(state.me.id);
    if (state.me.disabled) {
      toast("This Login ID has been disabled. Signing out.");
      await sb.auth.signOut();
      location.reload();
    }
  }
}

async function loadChannels() {
  const { data, error } = await sb.rpc("get_channel_summaries");
  if (error) { toast("Chats could not be loaded. Please reload."); return; }
  state.channels = data || [];
  renderChatList();
  updateHeader();
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(async () => {
    await loadProfiles();
    await loadChannels();
  }, 350);
}

async function refreshActiveMessages() {
  const channelId = state.activeChannelId;
  if (!channelId || !state.me) return;
  const c = state.channels.find((x) => x.id === channelId);
  if (c && !c.is_member) return;
  const { data, error } = await sb
    .from("messages").select("*")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error || channelId !== state.activeChannelId) return;
  const fresh = (data || []).reverse();
  const same = fresh.length === state.messages.length &&
    fresh.every((m, i) => state.messages[i] && state.messages[i].id === m.id);
  if (same) return;
  const stick = nearBottom();
  const hadNewFromOthers = fresh.some((m) =>
    m.sender_id !== state.me.id &&
    !state.messages.some((x) => x.id === m.id));
  state.messages = fresh;
  renderMessages();
  if (stick) scrollToBottom(true);
  if (hadNewFromOthers) markRead(channelId);
}

function startPolling() {
  if (state.pollTimer) return;
  // Live fallback: even if the realtime socket is blocked or drops,
  // new messages appear on their own within about two seconds.
  state.pollTimer = setInterval(async () => {
    if (document.hidden || state.polling || !state.me) return;
    state.polling = true;
    try {
      await refreshActiveMessages();
      await loadChannels();
    } catch (_) {} finally {
      state.polling = false;
    }
  }, 2000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.me) {
      refreshActiveMessages();
      loadChannels();
    }
  });
  window.addEventListener("focus", () => {
    if (state.me) {
      refreshActiveMessages();
      loadChannels();
    }
  });
}

function previewText(c) {
  if (!c.is_member) return "Tap to view and join";
  if (!c.last_at) return "No messages yet";
  const who = c.last_sender ? c.last_sender.split(" ")[0] + ": " : "";
  if (c.last_kind === "photo") return who + "Photo" + (c.last_body ? " · " + c.last_body : "");
  if (c.last_kind === "video") return who + "Video" + (c.last_body ? " · " + c.last_body : "");
  if (c.last_kind === "file") return who + "File" + (c.last_body ? " · " + c.last_body : "");
  return who + (c.last_body || "");
}

function renderChatList() {
  els.chatList.innerHTML = "";
  if (!state.channels.length) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No chats yet.";
    els.chatList.appendChild(p);
    return;
  }
  state.channels.forEach((c) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "chat-item" + (c.id === state.activeChannelId ? " active" : "");
    item.setAttribute("role", "listitem");

    const av = document.createElement("div");
    av.className = "avatar";
    av.textContent = c.type === "main" ? "AH" : initials(c.name);

    const meta = document.createElement("div"); meta.className = "meta";
    const top = document.createElement("div"); top.className = "top";
    const name = document.createElement("span"); name.className = "name"; name.textContent = c.name;
    const time = document.createElement("span");
    time.className = "time" + (Number(c.unread_count) > 0 ? " unread" : "");
    time.textContent = fmtListTime(c.last_at || c.created_at);
    top.append(name, time);
    if (c.type === "side") {
      const tag = document.createElement("span"); tag.className = "tag"; tag.textContent = "Side chat";
      top.insertBefore(tag, time);
    }
    const preview = document.createElement("div");
    preview.className = "preview"; preview.textContent = previewText(c);
    meta.append(top, preview);
    item.append(av, meta);

    if (Number(c.unread_count) > 0) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = Number(c.unread_count) > 99 ? "99+" : String(c.unread_count);
      item.appendChild(badge);
    }
    item.addEventListener("click", () => selectChannel(c.id, true));
    els.chatList.appendChild(item);
  });
}

function onlineCount() { return state.presence.size; }

function updateHeader() {
  const c = activeChannel();
  if (!c) return;
  els.chatTitle.textContent = c.name;
  els.chatAvatar.textContent = c.type === "main" ? "AH" : initials(c.name);
  const typingNames = typingIn(c.id);
  if (typingNames.length) {
    els.chatSubtitle.textContent =
      typingNames.join(", ") + (typingNames.length === 1 ? " is typing…" : " are typing…");
  } else {
    els.chatSubtitle.textContent =
      c.member_count + (Number(c.member_count) === 1 ? " member" : " members") +
      " · " + onlineCount() + " online";
  }
  els.joinBar.classList.toggle("hidden", !!c.is_member);
  els.composer.classList.toggle("hidden", !c.is_member);
  renderTypingBar();
}

function typingIn(channelId) {
  const now = Date.now();
  const names = [];
  state.typing.forEach((t, key) => {
    if (t.expires <= now) { state.typing.delete(key); return; }
    if (t.channelId === channelId && t.userId !== state.me.id) names.push(t.name);
  });
  return [...new Set(names)];
}
function renderTypingBar() {
  const c = activeChannel();
  if (!c) { els.typingBar.textContent = ""; return; }
  const names = typingIn(c.id);
  els.typingBar.textContent = names.length
    ? names.join(", ") + (names.length === 1 ? " is typing…" : " are typing…")
    : "";
}

async function selectChannel(channelId, openOnMobile) {
  state.activeChannelId = channelId;
  if (openOnMobile) document.body.classList.add("chat-open");
  renderChatList();
  updateHeader();
  const c = activeChannel();
  if (!c) return;
  if (!c.is_member) {
    state.messages = [];
    els.msgCol.innerHTML = "";
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "Join this side chat to see its messages and take part.";
    els.msgCol.appendChild(p);
    return;
  }
  await loadMessages(channelId);
  await markRead(channelId);
}

async function markRead(channelId) {
  await sb.rpc("mark_channel_read", { p_channel_id: channelId });
  const c = state.channels.find((x) => x.id === channelId);
  if (c) { c.unread_count = 0; renderChatList(); }
}

async function loadMessages(channelId) {
  // Latest 300 messages, shown oldest-first. Full history stays in the
  // database permanently; raise this limit if the team needs deeper scroll.
  const { data, error } = await sb
    .from("messages").select("*")
    .eq("channel_id", channelId)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) { toast("Messages could not be loaded."); return; }
  state.messages = (data || []).reverse();
  renderMessages();
  scrollToBottom(false);
}

function scrollToBottom(smooth) {
  requestAnimationFrame(() => {
    els.messages.scrollTo({
      top: els.messages.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  });
}
function nearBottom() {
  return els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 220;
}

function renderMessages() {
  els.msgCol.innerHTML = "";
  if (!state.messages.length) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = "No messages yet. Say hello to the team.";
    els.msgCol.appendChild(p);
    return;
  }
  let lastDate = "";
  state.messages.forEach((m) => {
    const sep = fmtDateSep(m.created_at);
    if (sep !== lastDate) {
      lastDate = sep;
      const d = document.createElement("div");
      d.className = "date-sep"; d.textContent = sep;
      els.msgCol.appendChild(d);
    }
    els.msgCol.appendChild(messageBubble(m));
  });
  hydrateMedia();
}

function messageBubble(m) {
  const own = m.sender_id === state.me.id;
  const bubble = document.createElement("div");
  bubble.className = "bubble" + (own ? " own" : "");
  bubble.dataset.messageId = m.id;

  if (!own) {
    const sender = document.createElement("div");
    sender.className = "sender";
    sender.textContent = profileName(m.sender_id);
    bubble.appendChild(sender);
  }

  if (m.storage_path && m.kind === "photo") {
    const img = document.createElement("img");
    img.alt = m.file_name || "Photo";
    img.loading = "lazy";
    img.dataset.storagePath = m.storage_path;
    bubble.appendChild(img);
  } else if (m.storage_path && m.kind === "video") {
    const video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.dataset.storagePath = m.storage_path;
    bubble.appendChild(video);
  } else if (m.storage_path) {
    const card = document.createElement("a");
    card.className = "file-card";
    card.target = "_blank";
    card.rel = "noopener";
    card.dataset.storagePath = m.storage_path;
    const icon = document.createElement("span");
    icon.className = "fi";
    icon.innerHTML = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    const meta = document.createElement("span");
    const b = document.createElement("b"); b.textContent = m.file_name || "File";
    const s = document.createElement("span");
    s.textContent = fmtBytes(m.size_bytes) + " · Tap to download";
    meta.append(b, document.createElement("br"), s);
    card.append(icon, meta);
    bubble.appendChild(card);
  }

  if (m.body) {
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = m.body;
    bubble.appendChild(text);
  }
  const stamp = document.createElement("div");
  stamp.className = "stamp";
  stamp.textContent = fmtTime(m.created_at);
  bubble.appendChild(stamp);
  return bubble;
}

async function signedUrl(path) {
  const cached = state.signedUrls.get(path);
  if (cached && cached.expires > Date.now()) return cached.url;
  const { data, error } = await sb.storage
    .from("chat-files").createSignedUrl(path, 3600);
  if (error || !data) return null;
  state.signedUrls.set(path, { url: data.signedUrl, expires: Date.now() + 55 * 60 * 1000 });
  return data.signedUrl;
}

async function hydrateMedia() {
  const nodes = els.msgCol.querySelectorAll("[data-storage-path]");
  for (const node of nodes) {
    if (node.dataset.hydrated) continue;
    node.dataset.hydrated = "1";
    const url = await signedUrl(node.dataset.storagePath);
    if (!url) continue;
    if (node.tagName === "IMG" || node.tagName === "VIDEO") node.src = url;
    else node.href = url;
  }
}

/* ------------------------- realtime + presence -------------------------- */

function subscribeLive() {
  state.liveChannel = sb
    .channel("hub-live")
    .on("postgres_changes",
      { event: "INSERT", schema: "public", table: "messages" },
      async (payload) => {
        const m = payload.new;
        if (m.channel_id === state.activeChannelId &&
            !state.messages.some((x) => x.id === m.id)) {
          const stick = nearBottom() || m.sender_id === state.me.id;
          state.messages.push(m);
          renderMessages();
          if (stick) scrollToBottom(true);
          if (m.sender_id !== state.me.id) markRead(m.channel_id);
        }
        scheduleRefresh();
      })
    .on("postgres_changes",
      { event: "DELETE", schema: "public", table: "messages" },
      (payload) => {
        state.messages = state.messages.filter((x) => x.id !== payload.old.id);
        renderMessages();
        scheduleRefresh();
      })
    .on("postgres_changes",
      { event: "*", schema: "public", table: "channels" }, scheduleRefresh)
    .on("postgres_changes",
      { event: "*", schema: "public", table: "channel_members" }, scheduleRefresh)
    .on("postgres_changes",
      { event: "*", schema: "public", table: "profiles" }, scheduleRefresh)
    .subscribe();
}

function subscribePresence() {
  const channel = sb.channel("hub-presence", {
    config: { presence: { key: state.me.id }, broadcast: { self: false } },
  });
  state.presenceChannel = channel;

  channel
    .on("presence", { event: "sync" }, () => {
      const presenceState = channel.presenceState();
      state.presence = new Map();
      Object.values(presenceState).flat().forEach((p) => {
        if (p.user_id) state.presence.set(p.user_id, p);
      });
      updateHeader();
    })
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (!payload || payload.user_id === state.me.id) return;
      const key = payload.channel_id + ":" + payload.user_id;
      if (payload.typing) {
        state.typing.set(key, {
          channelId: payload.channel_id,
          userId: payload.user_id,
          name: payload.display_name || "Someone",
          expires: Date.now() + 4000,
        });
      } else {
        state.typing.delete(key);
      }
      updateHeader();
      setTimeout(updateHeader, 4200);
    })
    .subscribe(async (status) => {
      const connected = status === "SUBSCRIBED";
      els.connDot.classList.toggle("on", connected);
      els.connText.textContent = connected ? "Connected" : "Reconnecting…";
      if (connected) {
        await channel.track({
          user_id: state.me.id,
          login_id: state.me.login_id,
          display_name: state.me.display_name,
          online_at: new Date().toISOString(),
        });
      }
    });
}

function broadcastTyping(typing) {
  if (!state.presenceChannel || !state.activeChannelId) return;
  state.presenceChannel.send({
    type: "broadcast",
    event: "typing",
    payload: {
      channel_id: state.activeChannelId,
      user_id: state.me.id,
      display_name: state.me.display_name,
      typing,
    },
  });
}

/* ------------------------- composer + uploads --------------------------- */

els.backBtn.addEventListener("click", () => document.body.classList.remove("chat-open"));

els.msgInput.addEventListener("input", () => {
  els.msgInput.style.height = "auto";
  els.msgInput.style.height = Math.min(els.msgInput.scrollHeight, 130) + "px";
  const now = Date.now();
  if (now - state.typingSentAt > 2000) {
    state.typingSentAt = now;
    broadcastTyping(true);
  }
  clearTimeout(state.typingStopTimer);
  state.typingStopTimer = setTimeout(() => broadcastTyping(false), 3000);
});
els.msgInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

function fileKind(file) {
  if (file.type.startsWith("image/")) return "photo";
  if (file.type.startsWith("video/")) return "video";
  return "file";
}

els.attachBtn.addEventListener("click", () => els.fileInput.click());
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files[0];
  els.fileInput.value = "";
  if (!file) return;
  if (file.size > MAX_FILE_BYTES) {
    toast("File is larger than 50 MB. Please send a file up to 50 MB.");
    return;
  }
  if (file.size === 0) { toast("That file is empty."); return; }
  state.pendingFile = file;
  els.attachName.textContent = file.name;
  els.attachMeta.textContent =
    fileKind(file)[0].toUpperCase() + fileKind(file).slice(1) +
    " · " + fmtBytes(file.size) + " · Add a caption below if you like";
  els.attachBar.classList.remove("hidden");
  els.msgInput.focus();
});
function clearPendingFile() {
  state.pendingFile = null;
  els.attachBar.classList.add("hidden");
  els.uploadProgress.classList.add("hidden");
  els.uploadProgress.querySelector("i").style.width = "0";
  els.uploadCancelBtn.classList.add("hidden");
  els.attachRemoveBtn.classList.remove("hidden");
}
els.attachRemoveBtn.addEventListener("click", clearPendingFile);
els.uploadCancelBtn.addEventListener("click", () => {
  if (state.uploadAbort) state.uploadAbort.abort();
});

function b64(value) {
  return btoa(unescape(encodeURIComponent(value)));
}
function safeFileName(name) {
  const cleaned = name.replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, "_").slice(-120);
  return cleaned || "file";
}

/* Resumable (tus) upload straight to Supabase Storage so large videos show
   real progress and can be cancelled. Path convention required by the
   storage RLS policies: <channel_id>/<user_id>/<random>-<file name> */
async function uploadFileTus(file, channelId, onProgress) {
  const { data: sessionData } = await sb.auth.getSession();
  const token = sessionData.session && sessionData.session.access_token;
  if (!token) throw new Error("Your session expired. Please sign in again.");

  const objectName =
    channelId + "/" + state.me.id + "/" +
    Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10) +
    "-" + safeFileName(file.name);

  const controller = new AbortController();
  state.uploadAbort = controller;
  const baseHeaders = {
    Authorization: "Bearer " + token,
    apikey: CFG.SUPABASE_ANON_KEY,
    "tus-resumable": "1.0.0",
  };

  const createRes = await fetch(CFG.SUPABASE_URL + "/storage/v1/upload/resumable", {
    method: "POST",
    signal: controller.signal,
    headers: {
      ...baseHeaders,
      "x-upsert": "false",
      "Upload-Length": String(file.size),
      "Upload-Metadata": [
        "bucketName " + b64("chat-files"),
        "objectName " + b64(objectName),
        "contentType " + b64(file.type || "application/octet-stream"),
        "cacheControl " + b64("3600"),
      ].join(","),
    },
  });
  if (!createRes.ok) throw new Error("Upload could not start. Please try again.");
  let location = createRes.headers.get("Location");
  if (!location) throw new Error("Upload could not start. Please try again.");
  if (location.startsWith("/")) location = CFG.SUPABASE_URL + location;

  try {
    let offset = 0;
    while (offset < file.size) {
      const chunk = file.slice(offset, Math.min(offset + TUS_CHUNK, file.size));
      const patchRes = await fetch(location, {
        method: "PATCH",
        signal: controller.signal,
        headers: {
          ...baseHeaders,
          "Upload-Offset": String(offset),
          "Content-Type": "application/offset+octet-stream",
        },
        body: chunk,
      });
      if (!patchRes.ok) throw new Error("Upload failed part-way. Please try again.");
      offset += chunk.size;
      onProgress(Math.round((offset / file.size) * 100));
    }
  } catch (err) {
    // Best-effort cleanup of the partial upload on cancel/failure.
    fetch(location, { method: "DELETE", headers: baseHeaders }).catch(() => {});
    throw err;
  } finally {
    state.uploadAbort = null;
  }
  return objectName;
}

els.composer.addEventListener("submit", async (e) => {
  e.preventDefault();
  const channel = activeChannel();
  if (!channel || !channel.is_member) return;
  const body = els.msgInput.value.trim();
  const file = state.pendingFile;
  if (!body && !file) return;

  els.sendBtn.disabled = true;
  broadcastTyping(false);
  try {
    let attachment = {};
    if (file) {
      els.attachRemoveBtn.classList.add("hidden");
      els.uploadCancelBtn.classList.remove("hidden");
      els.uploadProgress.classList.remove("hidden");
      const bar = els.uploadProgress.querySelector("i");
      bar.style.width = "0";
      els.attachMeta.textContent = "Uploading… 0%";
      const path = await uploadFileTus(file, channel.id, (pct) => {
        bar.style.width = pct + "%";
        els.attachMeta.textContent = "Uploading… " + pct + "%";
      });
      attachment = {
        storage_path: path,
        file_name: file.name.slice(0, 255),
        mime_type: (file.type || "application/octet-stream").slice(0, 127),
        size_bytes: file.size,
        kind: fileKind(file),
      };
    }
    const { data, error } = await sb.from("messages").insert({
      channel_id: channel.id,
      sender_id: state.me.id,
      body,
      ...attachment,
    }).select().single();
    if (error) throw error;

    els.msgInput.value = "";
    els.msgInput.style.height = "auto";
    clearPendingFile();
    if (data && !state.messages.some((m) => m.id === data.id)) {
      state.messages.push(data);
      renderMessages();
      scrollToBottom(true);
    }
    markRead(channel.id);
    scheduleRefresh();
  } catch (err) {
    if (err && err.name === "AbortError") {
      toast("Upload cancelled.");
      clearPendingFile();
    } else {
      toast((err && err.message) || "Message could not be sent. Please try again.");
      els.uploadCancelBtn.classList.add("hidden");
      els.attachRemoveBtn.classList.remove("hidden");
    }
  } finally {
    els.sendBtn.disabled = false;
    els.msgInput.focus();
  }
});

els.joinBtn.addEventListener("click", async () => {
  const channel = activeChannel();
  if (!channel) return;
  const { error } = await sb.from("channel_members").insert({
    channel_id: channel.id, user_id: state.me.id,
  });
  if (error) { toast("Could not join this chat. Please try again."); return; }
  await loadChannels();
  await selectChannel(channel.id, false);
  toast("You joined " + channel.name + ".");
});

/* --------------------------- side chats --------------------------------- */

els.newChatBtn.addEventListener("click", async () => {
  const name = await promptModal(
    "New side chat",
    "Side chats run in parallel with the main group — one per task. The whole team can see it in the list and join.",
    "Side chat name",
    { placeholder: "e.g. Daraz pins — January", confirmLabel: "Create side chat" },
  );
  if (!name) return;
  const { data, error } = await sb.from("channels")
    .insert({ name, type: "side", created_by: state.me.id })
    .select().single();
  if (error || !data) { toast("Side chat could not be created."); return; }
  const { error: memberError } = await sb.from("channel_members").insert({
    channel_id: data.id, user_id: state.me.id, member_role: "owner",
  });
  if (memberError) { toast("Side chat created, but joining it failed. Tap it in the list to join."); }
  await loadChannels();
  await selectChannel(data.id, true);
});

els.infoBtn.addEventListener("click", async () => {
  const channel = activeChannel();
  if (!channel) return;
  const { data: members } = await sb
    .from("channel_members").select("*").eq("channel_id", channel.id);
  const memberIds = new Set((members || []).map((m) => m.user_id));
  const canManage = channel.type === "side" &&
    (state.me.role === "admin" || channel.created_by === state.me.id);

  openModal((card) => {
    modalHeader(card, channel.name,
      (channel.type === "main" ? "Main group" : "Side chat") +
      " · " + memberIds.size + (memberIds.size === 1 ? " member" : " members") +
      " · Private — only Login ID holders can enter");

    const title = document.createElement("div");
    title.className = "section-title"; title.textContent = "Participants";
    card.appendChild(title);

    [...state.profiles.values()]
      .filter((p) => memberIds.has(p.id))
      .sort((a, b) => a.display_name.localeCompare(b.display_name))
      .forEach((p) => {
        const row = document.createElement("div"); row.className = "person";
        const av = document.createElement("div"); av.className = "avatar";
        av.textContent = initials(p.display_name);
        const pres = document.createElement("span");
        pres.className = "pres" + (state.presence.has(p.id) ? " on" : "");
        av.appendChild(pres);
        const who = document.createElement("div"); who.className = "who";
        const b = document.createElement("b");
        b.textContent = p.display_name + (p.id === state.me.id ? " (you)" : "");
        const s = document.createElement("span");
        s.textContent = "@" + p.login_id +
          (p.role === "admin" ? " · Admin" : "") +
          (state.presence.has(p.id) ? " · Online" : " · Offline") +
          (p.disabled ? " · Disabled" : "");
        who.append(b, s);
        row.append(av, who);
        if (canManage && p.id !== state.me.id && p.role !== "admin") {
          const ops = document.createElement("div"); ops.className = "ops";
          ops.appendChild(makeBtn("Remove", "ghost small", async () => {
            const ok = await confirmModal("Remove participant",
              "Remove " + p.display_name + " from " + channel.name + "?",
              "Remove");
            if (!ok) return;
            await sb.from("channel_members").delete()
              .eq("channel_id", channel.id).eq("user_id", p.id);
            closeModal(); scheduleRefresh(); toast("Participant removed.");
          }));
          row.appendChild(ops);
        }
        card.appendChild(row);
      });

    if (channel.type === "side" && channel.is_member) {
      const notMembers = [...state.profiles.values()]
        .filter((p) => !memberIds.has(p.id) && !p.disabled);
      if (notMembers.length && canManage) {
        const addTitle = document.createElement("div");
        addTitle.className = "section-title"; addTitle.textContent = "Add participant";
        card.appendChild(addTitle);
        const field = document.createElement("div"); field.className = "field";
        const select = document.createElement("select");
        select.style.cssText = "width:100%;padding:11px;border:1px solid var(--line);border-radius:10px;background:#fbfdfc";
        notMembers.forEach((p) => {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = p.display_name + " (@" + p.login_id + ")";
          select.appendChild(opt);
        });
        field.appendChild(select);
        card.appendChild(field);
        card.appendChild(makeBtn("Add to chat", "ghost small", async () => {
          const { error } = await sb.from("channel_members").insert({
            channel_id: channel.id, user_id: select.value,
          });
          if (error) { toast("Could not add participant."); return; }
          closeModal(); scheduleRefresh(); toast("Participant added.");
        }));
      }
    }

    const actions = [];
    if (channel.type === "side" && channel.is_member) {
      actions.push(makeBtn("Leave chat", "ghost", async () => {
        const ok = await confirmModal("Leave side chat",
          "Leave " + channel.name + "? You can rejoin from the chat list.",
          "Leave");
        if (!ok) return;
        await sb.from("channel_members").delete()
          .eq("channel_id", channel.id).eq("user_id", state.me.id);
        closeModal();
        await loadChannels();
        const main = state.channels.find((c) => c.type === "main");
        if (main) selectChannel(main.id, false);
        document.body.classList.remove("chat-open");
      }));
    }
    if (canManage) {
      actions.push(makeBtn("Rename", "ghost", async () => {
        const name = await promptModal("Rename side chat", "", "New name",
          { placeholder: channel.name, confirmLabel: "Rename" });
        if (!name) return;
        const { error } = await sb.from("channels")
          .update({ name }).eq("id", channel.id);
        if (error) { toast("Rename failed."); return; }
        closeModal(); scheduleRefresh();
      }));
      actions.push(makeBtn("Delete chat", "danger", async () => {
        const ok = await confirmModal("Delete side chat",
          "Delete " + channel.name + " and all its messages permanently?",
          "Delete");
        if (!ok) return;
        const { error } = await sb.from("channels").delete().eq("id", channel.id);
        if (error) { toast("Delete failed."); return; }
        closeModal();
        await loadChannels();
        const main = state.channels.find((c) => c.type === "main");
        if (main) selectChannel(main.id, false);
        document.body.classList.remove("chat-open");
      }));
    }
    actions.push(makeBtn("Close", "", closeModal));
    modalActions(card, actions);
  });
});

/* ----------------------------- admin panel ------------------------------ */

function generateTempPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => chars[b % chars.length]).join("");
}

els.adminBtn.addEventListener("click", () => {
  openModal((card) => {
    modalHeader(card, "Login IDs",
      "Only you can create accounts. The Login ID and password you set " +
      "stay fixed: agents cannot change them. Only you can reset a " +
      "password. Share passwords privately, never in the group chat.");

    const formTitle = document.createElement("div");
    formTitle.className = "section-title"; formTitle.textContent = "Create agent Login ID";
    card.appendChild(formTitle);

    const fields = {};
    [["name", "Agent name", "text", "e.g. Jani"],
     ["loginId", "Login ID", "text", "e.g. jani"],
     ["password", "Password (fixed, set by you)", "text", "At least 10 characters"]]
      .forEach(([key, label, type, placeholder]) => {
        const field = document.createElement("div"); field.className = "field";
        const lab = document.createElement("label"); lab.textContent = label;
        const input = document.createElement("input");
        input.type = type; input.placeholder = placeholder;
        input.autocapitalize = "none"; input.autocomplete = "off";
        fields[key] = input;
        field.append(lab, input);
        card.appendChild(field);
      });
    fields.password.value = generateTempPassword();

    const createRow = document.createElement("div");
    createRow.style.cssText = "display:flex;gap:9px;flex-wrap:wrap";
    createRow.append(
      makeBtn("Generate password", "ghost small", () => {
        fields.password.value = generateTempPassword();
      }),
      makeBtn("Create Login ID", "small", async (e) => {
        const btn = e.currentTarget;
        setBusy(btn, true);
        try {
          await callAdminUsers({
            action: "create",
            displayName: fields.name.value.trim(),
            loginId: fields.loginId.value.trim().toLowerCase(),
            password: fields.password.value,
          });
          toast("Login ID created. Share the temporary password with the agent privately.");
          closeModal();
          scheduleRefresh();
        } catch (err) {
          setBusy(btn, false, "Create Login ID");
          toast(err.message);
        }
      }),
    );
    card.appendChild(createRow);

    const listTitle = document.createElement("div");
    listTitle.className = "section-title"; listTitle.textContent = "Team accounts";
    card.appendChild(listTitle);

    [...state.profiles.values()]
      .sort((a, b) => a.display_name.localeCompare(b.display_name))
      .forEach((p) => {
        const row = document.createElement("div"); row.className = "person";
        const av = document.createElement("div"); av.className = "avatar";
        av.textContent = initials(p.display_name);
        const who = document.createElement("div"); who.className = "who";
        const b = document.createElement("b"); b.textContent = p.display_name;
        const s = document.createElement("span");
        s.textContent = "@" + p.login_id +
          (p.role === "admin" ? " · Admin" : " · Agent") +
          (p.disabled ? " · Disabled" : "");
        who.append(b, s);
        row.append(av, who);

        if (p.role !== "admin") {
          const ops = document.createElement("div"); ops.className = "ops";
          ops.appendChild(makeBtn("Reset password", "ghost small", async () => {
            const pw = await promptModal("Reset password",
              "Set a new password for " + p.display_name +
              " (@" + p.login_id + "). It stays fixed until you reset it again.",
              "New password",
              { minLength: 10, confirmLabel: "Reset password",
                hint: "Suggested: " + generateTempPassword() });
            if (!pw) return;
            try {
              await callAdminUsers({ action: "reset", loginId: p.login_id, password: pw });
              toast("Password reset for @" + p.login_id + ". Share it privately.");
              scheduleRefresh();
            } catch (err) { toast(err.message); }
          }));
          ops.appendChild(makeBtn(p.disabled ? "Enable" : "Disable", "ghost small", async () => {
            const ok = await confirmModal(
              p.disabled ? "Enable Login ID" : "Disable Login ID",
              p.disabled
                ? "Allow " + p.display_name + " to sign in again?"
                : "Block " + p.display_name + " from signing in and reading messages immediately?",
              p.disabled ? "Enable" : "Disable");
            if (!ok) return;
            try {
              await callAdminUsers({
                action: p.disabled ? "enable" : "disable", loginId: p.login_id,
              });
              toast(p.disabled ? "Login ID enabled." : "Login ID disabled.");
              closeModal(); scheduleRefresh();
            } catch (err) { toast(err.message); }
          }));
          ops.appendChild(makeBtn("Delete", "danger small", async () => {
            const ok = await confirmModal("Delete Login ID",
              "Delete " + p.display_name + " (@" + p.login_id +
              ") permanently? Their past messages stay, shown as “Former member”.",
              "Delete");
            if (!ok) return;
            try {
              await callAdminUsers({ action: "delete", loginId: p.login_id });
              toast("Login ID deleted.");
              closeModal(); scheduleRefresh();
            } catch (err) { toast(err.message); }
          }));
          row.appendChild(ops);
        }
        card.appendChild(row);
      });

    modalActions(card, [makeBtn("Close", "", closeModal)]);
  });
});

/* --------------------------------- init --------------------------------- */

window.addEventListener("online", () => {
  els.connText.textContent = "Connected";
  els.connDot.classList.add("on");
});
window.addEventListener("offline", () => {
  els.connText.textContent = "Offline — reconnecting…";
  els.connDot.classList.remove("on");
});

initAuth();
