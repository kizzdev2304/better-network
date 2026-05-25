// Better Network — service worker
// Owns chrome.debugger attach/detach and relays Network.* events to panel windows.

/** @type {Map<number, Session>} tabId -> Session */
const sessionsByTab = new Map();
/** @type {Set<Session>} all live sessions */
const allSessions = new Set();

/** The tab that was active when the user clicked the toolbar icon — used as default in the picker. */
let pendingDefaultTabId = null;

const DEBUGGER_VERSION = "1.3";

// -------- Action click -> open popup window --------
chrome.action.onClicked.addListener(async (activeTab) => {
  pendingDefaultTabId = activeTab && activeTab.id;
  try {
    await chrome.windows.create({
      url: chrome.runtime.getURL("panel.html"),
      type: "popup",
      width: 1400,
      height: 900,
      focused: true,
    });
  } catch (e) {
    // ignore
  }
});

// -------- Port connection from panel window --------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "better-network-panel") return;

  const session = {
    port,
    tabId: null,
    attached: false,
    /** @type {Map<string, any>} */
    requestMap: new Map(),
  };
  allSessions.add(session);

  port.onMessage.addListener(async (msg) => {
    try {
      await handleMessage(session, msg);
    } catch (e) {
      safePost(port, { type: "error", error: errMsg(e) });
    }
  });

  port.onDisconnect.addListener(async () => {
    if (session.attached && session.tabId != null) {
      try {
        await chrome.debugger.detach({ tabId: session.tabId });
      } catch (e) {}
    }
    if (session.tabId != null) sessionsByTab.delete(session.tabId);
    allSessions.delete(session);
  });
});

async function handleMessage(session, msg) {
  switch (msg && msg.type) {
    case "list-tabs":
      await sendTabList(session);
      return;
    case "attach":
      await attachSession(session, msg.tabId);
      return;
    case "detach":
      await detachSession(session);
      return;
    case "clear":
      session.requestMap.clear();
      return;
    case "get-response-body":
      await fetchResponseBody(session, msg.requestId);
      return;
    case "get-request-body":
      await fetchRequestBody(session, msg.requestId);
      return;
    case "replay":
      await handleReplay(session, msg);
      return;
  }
}

async function handleReplay(session, msg) {
  const callId = msg.callId;
  const req = msg.request || {};
  if (!session.attached || session.tabId == null) {
    safePost(session.port, {
      type: "replay-result",
      callId,
      ok: false,
      error: "Not attached. Click Start capture first.",
    });
    return;
  }
  const expression = buildReplayExpression(req);
  try {
    const result = await chrome.debugger.sendCommand(
      { tabId: session.tabId },
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        allowUnsafeEvalBlockedByCSP: true,
        userGesture: true,
      }
    );
    if (result && result.exceptionDetails) {
      const ex = result.exceptionDetails;
      const text =
        (ex.text || "Page exception") +
        (ex.exception ? ": " + (ex.exception.description || ex.exception.value || "") : "");
      safePost(session.port, { type: "replay-result", callId, ok: false, error: text });
      return;
    }
    const value = result && result.result && result.result.value;
    if (value && typeof value === "object") {
      safePost(session.port, Object.assign({ type: "replay-result", callId }, value));
    } else {
      safePost(session.port, { type: "replay-result", callId, ok: false, error: "Empty result from page" });
    }
  } catch (e) {
    safePost(session.port, { type: "replay-result", callId, ok: false, error: errMsg(e) });
  }
}

function buildReplayExpression(req) {
  const data = JSON.stringify({
    method: (req.method || "GET").toUpperCase(),
    url: req.url || "",
    headers: req.headers || [],
    body: req.body == null ? null : String(req.body),
  });
  return (
    "(async () => {\n" +
    "  const __req = " + data + ";\n" +
    "  const __t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();\n" +
    "  try {\n" +
    "    const __h = {};\n" +
    "    for (const h of (__req.headers || [])) {\n" +
    "      if (h && h.name) __h[h.name] = h.value == null ? '' : String(h.value);\n" +
    "    }\n" +
    "    const __init = { method: __req.method, headers: __h, credentials: 'include' };\n" +
    "    if (__req.body != null && __req.body !== '' && __init.method !== 'GET' && __init.method !== 'HEAD') {\n" +
    "      __init.body = __req.body;\n" +
    "    }\n" +
    "    const __r = await fetch(__req.url, __init);\n" +
    "    const __text = await __r.text();\n" +
    "    const __hdrs = [];\n" +
    "    __r.headers.forEach((v, k) => __hdrs.push({ name: k, value: v }));\n" +
    "    const __t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();\n" +
    "    return { ok: true, status: __r.status, statusText: __r.statusText, headers: __hdrs, body: __text, time: __t1 - __t0 };\n" +
    "  } catch (e) {\n" +
    "    const __t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();\n" +
    "    return { ok: false, error: String((e && e.message) || e), time: __t1 - __t0 };\n" +
    "  }\n" +
    "})()"
  );
}

async function sendTabList(session) {
  const tabs = await chrome.tabs.query({});
  const list = tabs
    .filter((t) => isCapturable(t))
    .map((t) => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      windowId: t.windowId,
      favIconUrl: t.favIconUrl || "",
    }));

  // If our popup window has its own tab (it shouldn't for type:"popup", but defensive), exclude it.
  const filtered = list;
  const defaultTabId = pendingDefaultTabId;
  pendingDefaultTabId = null;
  safePost(session.port, { type: "tabs", tabs: filtered, defaultTabId });
}

function isCapturable(tab) {
  if (!tab || !tab.url) return false;
  if (tab.url.startsWith("chrome://")) return false;
  if (tab.url.startsWith("chrome-extension://")) return false;
  if (tab.url.startsWith("devtools://")) return false;
  if (tab.url.startsWith("edge://")) return false;
  return true;
}

async function attachSession(session, tabId) {
  if (session.attached) await detachSession(session);
  if (tabId == null) {
    safePost(session.port, { type: "attach-failed", error: "No tab selected" });
    return;
  }
  // If another session of ours already attached to this tab, refuse.
  if (sessionsByTab.has(tabId)) {
    safePost(session.port, {
      type: "attach-failed",
      error: "This tab is already being captured by another Better Network window.",
    });
    return;
  }
  session.tabId = tabId;
  sessionsByTab.set(tabId, session);
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    session.attached = true;
    safePost(session.port, { type: "attached", tabId });
  } catch (e) {
    sessionsByTab.delete(tabId);
    session.tabId = null;
    safePost(session.port, { type: "attach-failed", error: errMsg(e) });
  }
}

async function detachSession(session) {
  if (!session.attached || session.tabId == null) {
    if (session.tabId != null) sessionsByTab.delete(session.tabId);
    session.tabId = null;
    safePost(session.port, { type: "detached", reason: "manual" });
    return;
  }
  const tabId = session.tabId;
  session.attached = false;
  sessionsByTab.delete(tabId);
  session.tabId = null;
  try {
    await chrome.debugger.detach({ tabId });
  } catch (e) {}
  safePost(session.port, { type: "detached", reason: "manual" });
}

async function fetchResponseBody(session, requestId) {
  if (!session.attached || session.tabId == null) {
    safePost(session.port, {
      type: "response-body",
      requestId,
      body: null,
      encoding: "",
      error: "Not attached",
    });
    return;
  }
  try {
    const res = await chrome.debugger.sendCommand(
      { tabId: session.tabId },
      "Network.getResponseBody",
      { requestId }
    );
    safePost(session.port, {
      type: "response-body",
      requestId,
      body: res && res.body != null ? res.body : null,
      encoding: res && res.base64Encoded ? "base64" : "",
    });
  } catch (e) {
    safePost(session.port, {
      type: "response-body",
      requestId,
      body: null,
      encoding: "",
      error: errMsg(e),
    });
  }
}

async function fetchRequestBody(session, requestId) {
  if (!session.attached || session.tabId == null) {
    safePost(session.port, { type: "request-body", requestId, postData: null, error: "Not attached" });
    return;
  }
  try {
    const res = await chrome.debugger.sendCommand(
      { tabId: session.tabId },
      "Network.getRequestPostData",
      { requestId }
    );
    safePost(session.port, { type: "request-body", requestId, postData: (res && res.postData) || null });
  } catch (e) {
    safePost(session.port, { type: "request-body", requestId, postData: null, error: errMsg(e) });
  }
}

// -------- Debugger events --------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const session = sessionsByTab.get(source.tabId);
  if (!session) return;
  try {
    handleNetworkEvent(session, method, params);
  } catch (e) {
    // swallow
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const session = sessionsByTab.get(source.tabId);
  if (!session) return;
  session.attached = false;
  sessionsByTab.delete(source.tabId);
  session.tabId = null;
  safePost(session.port, { type: "detached", reason: String(reason || "unknown") });
});

function handleNetworkEvent(session, method, params) {
  if (method === "Network.requestWillBeSent") {
    const req = params.request || {};
    const entry = {
      id: params.requestId,
      startedDateTime:
        params.wallTime && isFinite(params.wallTime)
          ? new Date(params.wallTime * 1000).toISOString()
          : new Date().toISOString(),
      _startTs: params.timestamp,
      time: 0,
      request: {
        method: req.method || "",
        url: req.url || "",
        httpVersion: "",
        headers: headersToArray(req.headers),
        queryString: parseQueryString(req.url || ""),
        postData: req.postData
          ? {
              mimeType: pickMime(req.headers, "content-type"),
              text: req.postData,
            }
          : null,
        hasPostData: !!req.hasPostData,
      },
      response: {
        status: 0,
        statusText: "",
        httpVersion: "",
        headers: [],
        content: { mimeType: "", size: 0 },
      },
      done: false,
    };
    session.requestMap.set(params.requestId, entry);
    safePost(session.port, { type: "request-added", entry: publicEntry(entry) });
    return;
  }

  if (method === "Network.responseReceived") {
    const entry = session.requestMap.get(params.requestId);
    if (!entry) return;
    const r = params.response || {};
    entry.response.status = r.status || 0;
    entry.response.statusText = r.statusText || "";
    entry.response.httpVersion = r.protocol || "";
    entry.response.headers = headersToArray(r.headers);
    entry.response.content.mimeType = r.mimeType || "";
    safePost(session.port, {
      type: "request-updated",
      id: params.requestId,
      patch: { response: entry.response },
    });
    return;
  }

  if (method === "Network.loadingFinished") {
    const entry = session.requestMap.get(params.requestId);
    if (!entry) return;
    entry.time = Math.max(0, (params.timestamp - entry._startTs) * 1000);
    entry.response.content.size = params.encodedDataLength || 0;
    entry.done = true;
    safePost(session.port, {
      type: "request-updated",
      id: params.requestId,
      patch: { time: entry.time, done: true, response: entry.response },
    });
    return;
  }

  if (method === "Network.loadingFailed") {
    const entry = session.requestMap.get(params.requestId);
    if (!entry) return;
    entry.time = Math.max(0, (params.timestamp - entry._startTs) * 1000);
    entry.done = true;
    entry.failed = true;
    entry.errorText = params.errorText || "";
    safePost(session.port, {
      type: "request-updated",
      id: params.requestId,
      patch: { time: entry.time, done: true, failed: true, errorText: entry.errorText },
    });
    return;
  }
}

// -------- Helpers --------
function headersToArray(headers) {
  if (!headers || typeof headers !== "object") return [];
  return Object.keys(headers).map((k) => ({ name: k, value: String(headers[k]) }));
}

function pickMime(headers, lowerName) {
  if (!headers) return "";
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lowerName) {
      const v = String(headers[k]);
      return v.split(";")[0].trim();
    }
  }
  return "";
}

function parseQueryString(url) {
  try {
    const u = new URL(url);
    const out = [];
    u.searchParams.forEach((v, k) => out.push({ name: k, value: v }));
    return out;
  } catch (e) {
    return [];
  }
}

function publicEntry(entry) {
  const out = {};
  for (const k of Object.keys(entry)) {
    if (k.charAt(0) === "_") continue;
    out[k] = entry[k];
  }
  return out;
}

function safePost(port, msg) {
  try {
    port.postMessage(msg);
  } catch (e) {
    // port closed
  }
}

function errMsg(e) {
  if (!e) return "unknown error";
  if (typeof e === "string") return e;
  return e.message ? e.message : String(e);
}

// Refresh tab list on tab events — push to all sessions automatically.
chrome.tabs.onCreated.addListener(broadcastTabs);
chrome.tabs.onRemoved.addListener(broadcastTabs);
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.title || changeInfo.url || changeInfo.favIconUrl) broadcastTabs();
});

async function broadcastTabs() {
  if (allSessions.size === 0) return;
  const tabs = await chrome.tabs.query({});
  const list = tabs
    .filter((t) => isCapturable(t))
    .map((t) => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      windowId: t.windowId,
      favIconUrl: t.favIconUrl || "",
    }));
  for (const s of allSessions) {
    safePost(s.port, { type: "tabs", tabs: list, defaultTabId: null });
  }
}
