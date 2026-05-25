(function () {
  "use strict";

  const MAX_DISPLAY_BYTES = 100 * 1024;
  const LARGE_BODY_THRESHOLD = 1024 * 1024;

  /** @type {Array<any>} */
  const entries = [];
  /** @type {Map<string, any>} */
  const entryById = new Map();
  let selectedId = null;
  let filterText = "";

  /** @type {chrome.runtime.Port | null} */
  let port = null;
  let attached = false;
  /** @type {Map<string, (msg:any)=>void>} */
  const pendingResponseBody = new Map();
  /** @type {Map<string, (msg:any)=>void>} */
  const pendingRequestBody = new Map();
  /** @type {Map<number, (msg:any)=>void>} */
  const pendingReplay = new Map();
  let nextReplayCallId = 1;

  // -------- DOM refs --------
  const $list = document.getElementById("list");
  const $count = document.getElementById("count");
  const $filter = document.getElementById("filter-input");
  const $clearBtn = document.getElementById("clear-btn");
  const $divider = document.getElementById("divider");
  const $listPane = document.getElementById("list-pane");
  const $split = document.getElementById("split");
  const $tabs = document.querySelectorAll(".tab");
  const $panes = document.querySelectorAll(".tab-pane");
  const $tabSelect = document.getElementById("tab-select");
  const $refreshTabs = document.getElementById("refresh-tabs");
  const $toggleCap = document.getElementById("toggle-capture");
  const $capStatus = document.getElementById("capture-status");
  const $errorBanner = document.getElementById("error-banner");

  // -------- Port setup --------
  function connect() {
    port = chrome.runtime.connect({ name: "better-network-panel" });
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(function () {
      port = null;
      attached = false;
      updateCaptureUI();
      setError("Lost connection to background. Reconnecting…");
      setTimeout(function () {
        clearError();
        connect();
        port.postMessage({ type: "list-tabs" });
      }, 600);
    });
    port.postMessage({ type: "list-tabs" });
  }

  function onPortMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case "tabs":
        populateTabSelect(msg.tabs || [], msg.defaultTabId);
        return;
      case "attached":
        attached = true;
        clearError();
        updateCaptureUI();
        return;
      case "detached":
        attached = false;
        updateCaptureUI();
        if (msg.reason && msg.reason !== "manual") {
          setError("Detached: " + msg.reason);
        }
        return;
      case "attach-failed":
        attached = false;
        updateCaptureUI();
        setError("Attach failed: " + (msg.error || "unknown"));
        return;
      case "request-added":
        onRequestAdded(msg.entry);
        return;
      case "request-updated":
        onRequestUpdated(msg.id, msg.patch);
        return;
      case "response-body": {
        const cb = pendingResponseBody.get(msg.requestId);
        if (cb) {
          pendingResponseBody.delete(msg.requestId);
          cb(msg);
        }
        return;
      }
      case "request-body": {
        const cb = pendingRequestBody.get(msg.requestId);
        if (cb) {
          pendingRequestBody.delete(msg.requestId);
          cb(msg);
        }
        return;
      }
      case "replay-result": {
        const cb = pendingReplay.get(msg.callId);
        if (cb) {
          pendingReplay.delete(msg.callId);
          cb(msg);
        }
        return;
      }
      case "error":
        setError(msg.error || "error");
        return;
    }
  }

  function setError(msg) {
    $errorBanner.textContent = msg;
    $errorBanner.hidden = false;
  }
  function clearError() {
    $errorBanner.textContent = "";
    $errorBanner.hidden = true;
  }

  // -------- Tab picker & capture controls --------
  function populateTabSelect(tabs, defaultTabId) {
    const previous = $tabSelect.value;
    $tabSelect.innerHTML = "";
    if (!tabs.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(no capturable tabs)";
      $tabSelect.appendChild(opt);
      $toggleCap.disabled = true;
      return;
    }
    $toggleCap.disabled = false;
    tabs.forEach(function (t) {
      const opt = document.createElement("option");
      opt.value = String(t.id);
      const host = safeHost(t.url);
      opt.textContent = host || t.title || "(untitled)";
      opt.title = (t.title || "(untitled)") + (host ? "  —  " + host : "");
      $tabSelect.appendChild(opt);
    });
    // Pick: previously selected if still present > defaultTabId > first
    const ids = tabs.map(function (t) { return String(t.id); });
    if (previous && ids.indexOf(previous) !== -1) {
      $tabSelect.value = previous;
    } else if (defaultTabId != null && ids.indexOf(String(defaultTabId)) !== -1) {
      $tabSelect.value = String(defaultTabId);
    }
  }

  function safeHost(url) {
    try { return new URL(url).host; } catch (e) { return ""; }
  }

  function updateCaptureUI() {
    if (attached) {
      $toggleCap.textContent = "■ Stop";
      $toggleCap.classList.remove("idle");
      $toggleCap.classList.add("recording");
      $capStatus.textContent = "● REC";
      $capStatus.className = "status-rec";
      $tabSelect.disabled = true;
    } else {
      $toggleCap.textContent = "● Start";
      $toggleCap.classList.add("idle");
      $toggleCap.classList.remove("recording");
      $capStatus.textContent = "Idle";
      $capStatus.className = "status-idle";
      $tabSelect.disabled = false;
    }
  }

  $refreshTabs.addEventListener("click", function () {
    if (port) port.postMessage({ type: "list-tabs" });
  });

  $toggleCap.addEventListener("click", function () {
    if (!port) return;
    if (attached) {
      port.postMessage({ type: "detach" });
    } else {
      const tabId = parseInt($tabSelect.value, 10);
      if (!tabId) return;
      port.postMessage({ type: "attach", tabId: tabId });
    }
  });

  // -------- Entry intake --------
  function onRequestAdded(entry) {
    entries.push(entry);
    entryById.set(entry.id, entry);
    renderList();
  }

  function onRequestUpdated(id, patch) {
    const entry = entryById.get(id);
    if (!entry) return;
    // Merge top-level + response object
    if (patch.response) {
      entry.response = Object.assign({}, entry.response, patch.response);
      delete patch.response;
    }
    Object.assign(entry, patch);
    renderList();
    if (selectedId === id) renderDetail();
  }

  // -------- Filtering --------
  function filteredEntries() {
    if (!filterText) return entries;
    const q = filterText.toLowerCase();
    return entries.filter(function (e) {
      return e.request && e.request.url && e.request.url.toLowerCase().indexOf(q) !== -1;
    });
  }

  // -------- List rendering --------
  function methodClass(method) {
    if (!method) return "";
    return "method-" + method.toLowerCase();
  }

  function statusClass(status) {
    if (status >= 200 && status < 300) return "status-2xx";
    if (status >= 300 && status < 400) return "status-3xx";
    if (status >= 400 && status < 500) return "status-4xx";
    if (status >= 500 && status < 600) return "status-5xx";
    return "status-other";
  }

  function renderList() {
    const list = filteredEntries();
    $count.textContent = list.length + " request" + (list.length === 1 ? "" : "s");

    const atBottom = $list.scrollTop + $list.clientHeight >= $list.scrollHeight - 4;

    const frag = document.createDocumentFragment();
    list.forEach(function (e) {
      const row = document.createElement("div");
      row.className = "row";
      if (e.id === selectedId) row.classList.add("selected");
      row.dataset.id = String(e.id);

      const method = (e.request && e.request.method) || "?";
      const status = (e.response && e.response.status) || 0;
      const url = (e.request && e.request.url) || "";
      const dur = Math.max(0, Math.round(e.time || 0));

      const methodSpan = document.createElement("span");
      methodSpan.className = "method " + methodClass(method);
      methodSpan.textContent = method;

      const statusSpan = document.createElement("span");
      statusSpan.className = "status " + statusClass(status);
      if (e.failed) {
        statusSpan.textContent = "FAIL";
        statusSpan.classList.add("status-4xx");
      } else if (status) {
        statusSpan.textContent = String(status);
      } else if (e.done) {
        statusSpan.textContent = "—";
      } else {
        statusSpan.textContent = "…";
      }

      const urlSpan = document.createElement("span");
      urlSpan.className = "url";
      urlSpan.title = url;
      const inner = document.createElement("span");
      inner.className = "url-inner";
      inner.textContent = url;
      urlSpan.appendChild(inner);

      const durSpan = document.createElement("span");
      durSpan.className = "duration";
      durSpan.textContent = e.done ? dur + " ms" : "…";

      row.appendChild(methodSpan);
      row.appendChild(statusSpan);
      row.appendChild(urlSpan);
      row.appendChild(durSpan);

      row.addEventListener("click", function () {
        selectEntry(e.id);
      });

      frag.appendChild(row);
    });

    $list.innerHTML = "";
    $list.appendChild(frag);

    if (atBottom) $list.scrollTop = $list.scrollHeight;
  }

  // -------- Selection / detail rendering --------
  function getEntry(id) {
    return entryById.get(id) || null;
  }

  function selectEntry(id) {
    selectedId = id;
    const rows = $list.querySelectorAll(".row");
    rows.forEach(function (r) {
      r.classList.toggle("selected", r.dataset.id === String(id));
    });
    renderDetail();
  }

  function renderDetail() {
    const entry = selectedId != null ? getEntry(selectedId) : null;
    const $response = document.querySelector('.tab-pane[data-pane="response"]');
    const $request = document.querySelector('.tab-pane[data-pane="request"]');
    const $headers = document.querySelector('.tab-pane[data-pane="headers"]');
    const $try = document.querySelector('.tab-pane[data-pane="try"]');

    if (!entry) {
      $response.innerHTML = '<div class="empty-state">Select a request to view its response.</div>';
      $request.innerHTML = '<div class="empty-state">Select a request to view request details.</div>';
      $headers.innerHTML = '<div class="empty-state">Select a request to view response headers.</div>';
      $try.innerHTML = '<div class="empty-state">Select a request to try it.</div>';
      $try.dataset.entryId = "";
      return;
    }

    renderRequestPane($request, entry);
    renderHeadersPane($headers, entry);
    renderResponsePane($response, entry);

    // Only re-render Try pane when entry changes — preserve in-progress edits otherwise.
    if ($try.dataset.entryId !== String(entry.id)) {
      renderTryPane($try, entry);
      $try.dataset.entryId = String(entry.id);
    }
  }

  function renderRequestPane($el, entry) {
    const req = entry.request || {};
    const html = [];

    html.push('<div class="req-toolbar">');
    html.push('<button class="req-action" data-act="curl">Copy as cURL</button>');
    html.push('<button class="req-action" data-act="url">Copy URL</button>');
    html.push('<span class="copy-toast"></span>');
    html.push('</div>');

    html.push('<div class="meta-block">');
    html.push('<div class="meta-line"><span class="k">Method:</span>' + escapeHtml(req.method || "—") + "</div>");
    html.push('<div class="meta-line"><span class="k">URL:</span>' + escapeHtml(req.url || "—") + "</div>");
    html.push('<div class="meta-line"><span class="k">HTTP:</span>' + escapeHtml(req.httpVersion || entry.response && entry.response.httpVersion || "—") + "</div>");
    html.push("</div>");

    html.push('<div class="section-title">Request Headers</div>');
    html.push(headersTable(req.headers || []));

    if (req.queryString && req.queryString.length) {
      html.push('<div class="section-title">Query Params</div>');
      html.push(headersTable(req.queryString));
    }

    html.push('<div class="section-title">Request Body</div>');
    $el.innerHTML = html.join("");

    const bodyContainer = document.createElement("div");
    $el.appendChild(bodyContainer);
    renderRequestBody(bodyContainer, entry);

    // Wire copy buttons
    const $toast = $el.querySelector(".copy-toast");
    const $actions = $el.querySelectorAll(".req-action");
    $actions.forEach(function (btn) {
      btn.addEventListener("click", function () {
        const act = btn.dataset.act;
        if (act === "curl") {
          copyToClipboard(buildCurlBash(entry), $toast, "cURL copied");
        } else if (act === "url") {
          copyToClipboard(req.url || "", $toast, "URL copied");
        }
      });
    });
  }

  function copyToClipboard(text, $toast, successMsg) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      showToast($toast, "Clipboard unavailable", true);
      return;
    }
    navigator.clipboard.writeText(text).then(
      function () { showToast($toast, successMsg || "Copied"); },
      function (err) { showToast($toast, "Copy failed: " + (err && err.message || err), true); }
    );
  }

  function showToast($toast, msg, isError) {
    if (!$toast) return;
    $toast.textContent = msg;
    $toast.classList.toggle("error", !!isError);
    $toast.classList.add("show");
    clearTimeout($toast._t);
    $toast._t = setTimeout(function () {
      $toast.classList.remove("show");
    }, 1600);
  }

  function buildCurlBash(entry) {
    const req = entry.request || {};
    const parts = [];
    parts.push("curl " + bashQuote(req.url || ""));
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET") parts.push("-X " + method);

    (req.headers || []).forEach(function (h) {
      if (!h || !h.name) return;
      if (h.name.charAt(0) === ":") return; // HTTP/2 pseudo headers
      const lc = h.name.toLowerCase();
      if (lc === "content-length" || lc === "host") return;
      parts.push("-H " + bashQuote(h.name + ": " + h.value));
    });

    const post = req.postData;
    if (post) {
      if (post.text) {
        parts.push("--data-raw " + bashQuote(post.text));
      } else if (post.params && post.params.length) {
        const body = post.params
          .map(function (p) {
            return encodeURIComponent(p.name) + "=" + encodeURIComponent(p.value || "");
          })
          .join("&");
        parts.push("--data-raw " + bashQuote(body));
      }
    }

    parts.push("--compressed");
    return parts.join(" \\\n  ");
  }

  function bashQuote(s) {
    const v = s == null ? "" : String(s);
    return "'" + v.replace(/'/g, "'\\''") + "'";
  }

  function renderRequestBody(container, entry) {
    const req = entry.request || {};
    const post = req.postData;
    const text = post && post.text ? post.text : null;
    const ctype = (post && post.mimeType ? post.mimeType : "").toLowerCase();

    if (!text && req.hasPostData) {
      // Lazy-fetch from background
      container.innerHTML = '<div class="empty-state" style="text-align:left;padding:6px 0;">Loading body…</div>';
      const reqId = entry.id;
      pendingRequestBody.set(reqId, function (msg) {
        if (selectedId !== entry.id) return;
        if (msg && msg.postData) {
          entry.request.postData = entry.request.postData || { mimeType: ctype, text: "" };
          entry.request.postData.text = msg.postData;
          container.innerHTML = "";
          renderBodyDispatch(container, msg.postData, ctype);
        } else {
          container.innerHTML = '<div class="empty-state" style="text-align:left;padding:6px 0;">(body not captured)</div>';
        }
      });
      if (port) port.postMessage({ type: "get-request-body", requestId: reqId });
      return;
    }

    if (!text) {
      container.innerHTML = '<div class="empty-state" style="text-align:left;padding:6px 0;">(no body)</div>';
      return;
    }

    renderBodyDispatch(container, text, ctype);
  }

  function renderBodyDispatch(container, text, ctype) {
    if (
      ctype.indexOf("x-www-form-urlencoded") !== -1 ||
      (text && looksLikeFormEncoded(text) && ctype.indexOf("json") === -1)
    ) {
      renderFormParams(container, parseFormEncoded(text), text);
      return;
    }
    if (ctype.indexOf("json") !== -1 || looksLikeJson(text)) {
      container.innerHTML = "";
      drawBodyInner(container, text);
      return;
    }
    container.innerHTML = '<pre class="raw-text">' + escapeHtml(text) + "</pre>";
  }

  function looksLikeFormEncoded(text) {
    if (!text || text.length > 200000) return false;
    if (text.charAt(0) === "{" || text.charAt(0) === "[") return false;
    if (text.indexOf("=") === -1) return false;
    if (text.indexOf("\n") !== -1) return false;
    return true;
  }

  function parseFormEncoded(text) {
    if (!text) return [];
    return text.split("&").map(function (part) {
      const eq = part.indexOf("=");
      const rawK = eq === -1 ? part : part.slice(0, eq);
      const rawV = eq === -1 ? "" : part.slice(eq + 1);
      return { name: safeDecodeURI(rawK), value: safeDecodeURI(rawV) };
    });
  }

  function safeDecodeURI(s) {
    try { return decodeURIComponent(String(s).replace(/\+/g, " ")); } catch (e) { return s; }
  }

  function renderFormParams(container, params, rawText) {
    container.innerHTML = "";
    if (rawText) {
      const toolbar = document.createElement("div");
      toolbar.className = "body-toolbar";
      const tableBtn = document.createElement("button");
      tableBtn.textContent = "Parsed";
      tableBtn.className = "body-mode active";
      const rawBtn = document.createElement("button");
      rawBtn.textContent = "Raw";
      rawBtn.className = "body-mode";
      toolbar.appendChild(tableBtn);
      toolbar.appendChild(rawBtn);
      container.appendChild(toolbar);

      const view = document.createElement("div");
      container.appendChild(view);

      function showTable() {
        view.innerHTML = "";
        view.appendChild(buildFormTable(params));
        tableBtn.classList.add("active");
        rawBtn.classList.remove("active");
      }
      function showRaw() {
        view.innerHTML = "";
        const pre = document.createElement("pre");
        pre.className = "raw-text";
        pre.textContent = rawText;
        view.appendChild(pre);
        rawBtn.classList.add("active");
        tableBtn.classList.remove("active");
      }
      tableBtn.addEventListener("click", showTable);
      rawBtn.addEventListener("click", showRaw);
      showTable();
    } else {
      container.appendChild(buildFormTable(params));
    }
  }

  function buildFormTable(params) {
    if (!params || !params.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.style.textAlign = "left";
      empty.textContent = "(no params)";
      return empty;
    }
    const table = document.createElement("table");
    table.className = "kv-table";
    params.forEach(function (p) {
      const tr = document.createElement("tr");
      const tdK = document.createElement("td");
      tdK.className = "k";
      tdK.textContent = p.name;
      tr.appendChild(tdK);

      const tdV = document.createElement("td");
      tdV.className = "v";
      const v = p.value != null ? p.value : "";
      if (looksLikeJson(v)) {
        let parsed = null;
        try { parsed = JSON.parse(v); } catch (e) { parsed = null; }
        if (parsed !== null && typeof parsed === "object") {
          const tree = document.createElement("div");
          tree.className = "json-tree json-inline";
          tree.appendChild(buildJsonTree(parsed, true));
          tdV.appendChild(tree);
        } else {
          tdV.textContent = v;
        }
      } else {
        tdV.textContent = v;
      }
      tr.appendChild(tdV);
      table.appendChild(tr);
    });
    return table;
  }

  function renderHeadersPane($el, entry) {
    const res = entry.response || {};
    const html = [];
    html.push('<div class="meta-block">');
    html.push('<div class="meta-line"><span class="k">Status:</span>' + escapeHtml(String(res.status || "—")) + " " + escapeHtml(res.statusText || "") + "</div>");
    html.push('<div class="meta-line"><span class="k">HTTP:</span>' + escapeHtml(res.httpVersion || "—") + "</div>");
    if (res.content) {
      html.push('<div class="meta-line"><span class="k">Content-Type:</span>' + escapeHtml(res.content.mimeType || "—") + "</div>");
      html.push('<div class="meta-line"><span class="k">Size:</span>' + escapeHtml(formatBytes(res.content.size)) + "</div>");
    }
    if (entry.failed) {
      html.push('<div class="meta-line"><span class="k">Error:</span>' + escapeHtml(entry.errorText || "failed") + "</div>");
    }
    html.push("</div>");
    html.push('<div class="section-title">Response Headers</div>');
    html.push(headersTable(res.headers || []));
    $el.innerHTML = html.join("");
  }

  function renderResponsePane($el, entry) {
    if (!entry.done) {
      $el.innerHTML = '<div class="empty-state">Request still in flight…</div>';
      return;
    }
    if (entry.failed) {
      $el.innerHTML =
        '<div class="empty-state" style="text-align:left;">Request failed: ' +
        escapeHtml(entry.errorText || "unknown error") +
        "</div>";
      return;
    }

    $el.innerHTML = '<div class="empty-state">Loading response…</div>';
    const currentId = entry.id;

    if (entry._cached) {
      drawResponseBody($el, entry._cached.body, entry._cached.encoding);
      return;
    }
    if (!port) {
      $el.innerHTML = '<div class="empty-state">Not connected to background.</div>';
      return;
    }
    pendingResponseBody.set(currentId, function (msg) {
      if (selectedId !== currentId) return;
      entry._cached = { body: msg.body, encoding: msg.encoding || "" };
      if (msg.error && !msg.body) {
        $el.innerHTML =
          '<div class="empty-state" style="text-align:left;">(no body — ' +
          escapeHtml(msg.error) +
          ")</div>";
        return;
      }
      drawResponseBody($el, msg.body, msg.encoding || "");
    });
    port.postMessage({ type: "get-response-body", requestId: currentId });
  }

  function drawResponseBody($el, body, encoding) {
    $el.innerHTML = "";
    if (body == null || body === "") {
      $el.innerHTML = '<div class="empty-state" style="text-align:left;">(no body)</div>';
      return;
    }
    if (encoding === "base64") {
      const info = document.createElement("div");
      info.className = "empty-state";
      info.style.textAlign = "left";
      info.textContent = "(binary content, base64-encoded, " + formatBytes(body.length) + ")";
      $el.appendChild(info);
      return;
    }
    const isLarge = body.length > LARGE_BODY_THRESHOLD;
    let displayBody = body;
    let truncated = false;
    if (body.length > MAX_DISPLAY_BYTES) {
      displayBody = body.slice(0, MAX_DISPLAY_BYTES);
      truncated = true;
    }
    if (truncated) {
      const banner = document.createElement("div");
      banner.className = "truncate-banner";
      const msg = document.createElement("span");
      msg.textContent =
        "Response truncated to " +
        formatBytes(MAX_DISPLAY_BYTES) +
        " of " +
        formatBytes(body.length) +
        (isLarge ? " (very large body)" : "");
      const btn = document.createElement("button");
      btn.textContent = "Show full";
      btn.addEventListener("click", function () {
        banner.remove();
        drawBodyInner($el, body);
      });
      banner.appendChild(msg);
      banner.appendChild(btn);
      $el.appendChild(banner);
    }
    drawBodyInner($el, displayBody);
  }

  function drawBodyInner($el, text) {
    let parsed = null;
    let parsedOk = false;
    if (looksLikeJson(text)) {
      try { parsed = JSON.parse(text); parsedOk = true; } catch (e) { parsedOk = false; }
    }
    if (parsedOk) {
      const tree = document.createElement("div");
      tree.className = "json-tree";
      tree.appendChild(buildJsonTree(parsed, true));
      $el.appendChild(tree);
    } else {
      const pre = document.createElement("pre");
      pre.className = "raw-text";
      pre.textContent = text;
      $el.appendChild(pre);
    }
  }

  function looksLikeJson(text) {
    if (!text) return false;
    const t = String(text).trim();
    if (!t) return false;
    const c = t.charAt(0);
    return c === "{" || c === "[";
  }

  // -------- JSON tree --------
  function buildJsonTree(value, isRoot) {
    const wrap = document.createElement("span");
    wrap.className = "json-node";
    appendValueNode(wrap, value, isRoot ? "" : null);
    return wrap;
  }

  function appendValueNode(parent, value, keyLabel) {
    const t = typeOf(value);
    if (t === "object" || t === "array") {
      appendContainerNode(parent, value, keyLabel, t === "array");
    } else {
      appendPrimitiveNode(parent, value, keyLabel, t);
    }
  }

  function appendKeyLabel(parent, keyLabel) {
    if (keyLabel == null || keyLabel === "") return;
    const k = document.createElement("span");
    k.className = "json-key";
    k.textContent = '"' + keyLabel + '"';
    parent.appendChild(k);
    const colon = document.createElement("span");
    colon.className = "json-punct";
    colon.textContent = ": ";
    parent.appendChild(colon);
  }

  function appendContainerNode(parent, value, keyLabel, isArray) {
    const keys = isArray ? null : Object.keys(value);
    const count = isArray ? value.length : keys.length;
    const open = isArray ? "[" : "{";
    const close = isArray ? "]" : "}";

    const toggle = document.createElement("span");
    toggle.className = "json-toggle";
    toggle.textContent = "▾";
    parent.appendChild(toggle);

    appendKeyLabel(parent, keyLabel);

    const openSpan = document.createElement("span");
    openSpan.className = "json-punct";
    openSpan.textContent = open;
    parent.appendChild(openSpan);

    if (count === 0) {
      const closeEmpty = document.createElement("span");
      closeEmpty.className = "json-punct";
      closeEmpty.textContent = close;
      parent.appendChild(closeEmpty);
      toggle.textContent = " ";
      toggle.style.cursor = "default";
      return;
    }

    const summary = document.createElement("span");
    summary.className = "json-summary";
    summary.textContent = " " + count + (isArray ? " item" : " key") + (count === 1 ? "" : "s") + " ";
    summary.style.display = "none";
    parent.appendChild(summary);

    const children = document.createElement("span");
    children.className = "json-children";

    if (isArray) {
      for (let i = 0; i < value.length; i++) {
        const child = document.createElement("span");
        child.className = "json-node";
        appendValueNode(child, value[i], null);
        if (i < value.length - 1) {
          const comma = document.createElement("span");
          comma.className = "json-punct";
          comma.textContent = ",";
          child.appendChild(comma);
        }
        children.appendChild(child);
      }
    } else {
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const child = document.createElement("span");
        child.className = "json-node";
        appendValueNode(child, value[k], k);
        if (i < keys.length - 1) {
          const comma = document.createElement("span");
          comma.className = "json-punct";
          comma.textContent = ",";
          child.appendChild(comma);
        }
        children.appendChild(child);
      }
    }
    parent.appendChild(children);

    const closeSpan = document.createElement("span");
    closeSpan.className = "json-punct";
    closeSpan.textContent = close;
    parent.appendChild(closeSpan);

    function setCollapsed(collapsed) {
      children.classList.toggle("collapsed", collapsed);
      toggle.textContent = collapsed ? "▸" : "▾";
      summary.style.display = collapsed ? "inline" : "none";
    }
    toggle.addEventListener("click", function (e) {
      e.stopPropagation();
      setCollapsed(!children.classList.contains("collapsed"));
    });
    summary.addEventListener("click", function (e) {
      e.stopPropagation();
      setCollapsed(false);
    });
  }

  function appendPrimitiveNode(parent, value, keyLabel, t) {
    appendKeyLabel(parent, keyLabel);
    const v = document.createElement("span");
    if (t === "string") {
      v.className = "json-string";
      v.textContent = '"' + escapeJsonString(value) + '"';
    } else if (t === "number") {
      v.className = "json-number";
      v.textContent = String(value);
    } else if (t === "boolean") {
      v.className = "json-bool";
      v.textContent = String(value);
    } else if (t === "null") {
      v.className = "json-null";
      v.textContent = "null";
    } else {
      v.className = "json-null";
      v.textContent = String(value);
    }
    parent.appendChild(v);
  }

  function typeOf(value) {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
  }

  // -------- Helpers --------
  function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeJsonString(str) {
    return String(str)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
  }

  function headersTable(headers) {
    if (!headers || !headers.length) {
      return '<div class="empty-state" style="text-align:left;padding:4px 0;">(none)</div>';
    }
    const rows = headers
      .map(function (h) {
        return (
          "<tr><td class='k'>" +
          escapeHtml(h.name) +
          "</td><td class='v'>" +
          escapeHtml(h.value) +
          "</td></tr>"
        );
      })
      .join("");
    return "<table class='kv-table'>" + rows + "</table>";
  }

  function formatBytes(n) {
    if (n == null || n < 0 || isNaN(n)) return "—";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
  }

  // ===========================================================
  // Try (Postman-style) panel
  // ===========================================================

  const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

  // Headers that the browser controls — fetch() drops them anyway, filter at send.
  const FORBIDDEN_HEADERS = new Set([
    "accept-charset", "accept-encoding", "access-control-request-headers",
    "access-control-request-method", "connection", "content-length",
    "cookie", "cookie2", "date", "dnt", "expect", "host", "keep-alive",
    "origin", "referer", "te", "trailer", "transfer-encoding",
    "upgrade", "user-agent", "via",
  ]);
  function autoGrowTextarea(el) {
    if (!el) return;
    el.style.height = "auto";
    const h = Math.min(el.scrollHeight, 240);
    el.style.height = h + "px";
  }

  function isForbiddenHeader(name) {
    if (!name) return false;
    const lc = name.toLowerCase();
    if (lc.charAt(0) === ":") return true;
    if (lc.indexOf("sec-") === 0) return true;
    if (lc.indexOf("proxy-") === 0) return true;
    return FORBIDDEN_HEADERS.has(lc);
  }

  function splitUrl(url) {
    if (!url) return { base: "", params: [] };
    const hi = url.indexOf("#");
    const noHash = hi === -1 ? url : url.slice(0, hi);
    const qi = noHash.indexOf("?");
    if (qi === -1) return { base: noHash, params: [] };
    const base = noHash.slice(0, qi);
    const qs = noHash.slice(qi + 1);
    if (!qs) return { base, params: [] };
    const params = qs.split("&").map(function (p) {
      const ei = p.indexOf("=");
      const n = ei === -1 ? p : p.slice(0, ei);
      const v = ei === -1 ? "" : p.slice(ei + 1);
      return { enabled: true, name: safeDecodeURI(n), value: safeDecodeURI(v) };
    });
    return { base, params };
  }

  function combineUrl(base, params) {
    const en = (params || []).filter(function (p) { return p.enabled !== false && p.name; });
    if (!en.length) return base || "";
    const qs = en.map(function (p) {
      return encodeURIComponent(p.name) + "=" + encodeURIComponent(p.value == null ? "" : p.value);
    }).join("&");
    return (base || "") + "?" + qs;
  }

  function initTryState(entry) {
    if (entry._try) return entry._try;
    const req = entry.request || {};
    const split = splitUrl(req.url || "");
    const t = {
      method: (req.method || "GET").toUpperCase(),
      baseUrl: split.base,
      params: split.params,
      headers: (req.headers || [])
        .filter(function (h) { return h && h.name && h.name.charAt(0) !== ":"; })
        .map(function (h) { return { enabled: true, name: h.name, value: h.value || "" }; }),
      bodyMode: "none",
      bodyText: "",
      bodyParams: [],
      subtab: "params",
      respSubtab: "body",
      respView: "pretty",
      sending: false,
      error: null,
      response: null,
    };
    const post = req.postData;
    if (post && post.text) {
      const ct = (post.mimeType || "").toLowerCase();
      if (ct.indexOf("x-www-form-urlencoded") !== -1) {
        t.bodyMode = "form-urlencoded";
        t.bodyParams = parseFormEncoded(post.text).map(function (p) {
          return { enabled: true, name: p.name, value: p.value };
        });
      } else {
        t.bodyMode = "raw";
        t.bodyText = post.text;
      }
    }
    entry._try = t;
    return t;
  }

  function renderTryPane($el, entry) {
    const t = initTryState(entry);
    $el.innerHTML = "";

    const root = document.createElement("div");
    root.className = "try-root";

    // ---- URL bar ----
    const urlBarApi = buildTryUrlBar(t, function () { doSendReplay(t, root); });
    root.appendChild(urlBarApi.el);

    // ---- Sub-tabs ----
    const subTabsEl = document.createElement("div");
    subTabsEl.className = "try-subtabs";
    const subBtns = {};
    [["params", "Params"], ["headers", "Headers"], ["body", "Body"]].forEach(function (pair) {
      const k = pair[0];
      const b = document.createElement("button");
      b.className = "try-subtab";
      b.textContent = pair[1];
      b.addEventListener("click", function () {
        t.subtab = k;
        Object.keys(subBtns).forEach(function (kk) {
          subBtns[kk].classList.toggle("active", kk === k);
        });
        renderSubContent();
      });
      subBtns[k] = b;
      subTabsEl.appendChild(b);
    });
    subBtns[t.subtab || "params"].classList.add("active");
    root.appendChild(subTabsEl);

    // ---- Sub-content ----
    const subContent = document.createElement("div");
    subContent.className = "try-subcontent";
    root.appendChild(subContent);

    function renderSubContent() {
      subContent.innerHTML = "";
      if (t.subtab === "headers") {
        subContent.appendChild(
          buildKvEditor(t.headers, null, "header", function (row) {
            if (row.name && isForbiddenHeader(row.name)) return "browser will override";
            return null;
          })
        );
      } else if (t.subtab === "body") {
        subContent.appendChild(buildBodyEditor(t));
      } else {
        subContent.appendChild(
          buildKvEditor(t.params, function () { urlBarApi.refresh(); }, "param", null)
        );
      }
    }
    renderSubContent();

    // ---- Response section ----
    const respEl = document.createElement("div");
    respEl.className = "try-response";
    root.appendChild(respEl);
    renderTryResponse(respEl, t);

    $el.appendChild(root);
  }

  function buildTryUrlBar(t, onSend) {
    const bar = document.createElement("div");
    bar.className = "try-url-bar";

    const methodSel = document.createElement("select");
    methodSel.className = "try-method method-" + t.method.toLowerCase();
    HTTP_METHODS.forEach(function (m) {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = m;
      methodSel.appendChild(o);
    });
    methodSel.value = t.method;
    methodSel.addEventListener("change", function () {
      t.method = methodSel.value;
      methodSel.className = "try-method method-" + t.method.toLowerCase();
    });
    bar.appendChild(methodSel);

    const urlInput = document.createElement("input");
    urlInput.type = "text";
    urlInput.className = "try-url";
    urlInput.placeholder = "https://api.example.com/endpoint";
    urlInput.value = combineUrl(t.baseUrl, t.params);
    urlInput.addEventListener("input", function () {
      const parsed = splitUrl(urlInput.value);
      t.baseUrl = parsed.base;
      t.params = parsed.params;
    });
    urlInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        onSend();
      }
    });
    bar.appendChild(urlInput);

    const sendBtn = document.createElement("button");
    sendBtn.className = "try-send";
    sendBtn.textContent = "Send";
    sendBtn.addEventListener("click", onSend);
    bar.appendChild(sendBtn);

    return {
      el: bar,
      refresh: function () {
        // Update URL input to reflect t.baseUrl + t.params after edits in Params table
        urlInput.value = combineUrl(t.baseUrl, t.params);
      },
      setSending: function (sending) {
        sendBtn.disabled = sending;
        sendBtn.textContent = sending ? "Sending…" : "Send";
      },
    };
  }

  function buildKvEditor(rows, onChange, kind, warnFn) {
    const wrap = document.createElement("div");
    wrap.className = "kv-editor";

    const table = document.createElement("table");
    table.className = "kv-edit-table";
    const tbody = document.createElement("tbody");
    table.appendChild(tbody);

    function makeRow(row) {
      const tr = document.createElement("tr");
      if (row.enabled === false) tr.classList.add("disabled");

      const tdEn = document.createElement("td");
      tdEn.className = "kv-en";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = row.enabled !== false;
      cb.addEventListener("change", function () {
        row.enabled = cb.checked;
        tr.classList.toggle("disabled", !cb.checked);
        if (onChange) onChange();
      });
      tdEn.appendChild(cb);
      tr.appendChild(tdEn);

      const tdN = document.createElement("td");
      const nameI = document.createElement("input");
      nameI.type = "text";
      nameI.className = "kv-i";
      nameI.value = row.name || "";
      nameI.placeholder = "name";
      nameI.addEventListener("input", function () {
        row.name = nameI.value;
        updateWarn();
        if (onChange) onChange();
      });
      tdN.appendChild(nameI);
      tr.appendChild(tdN);

      const tdV = document.createElement("td");
      const valI = document.createElement("textarea");
      valI.className = "kv-i kv-i-val";
      valI.value = row.value || "";
      valI.placeholder = "value";
      valI.rows = 1;
      valI.spellcheck = false;
      valI.addEventListener("input", function () {
        row.value = valI.value;
        autoGrowTextarea(valI);
        if (onChange) onChange();
      });
      tdV.appendChild(valI);
      tr.appendChild(tdV);
      // Initial sizing — wait for layout so scrollHeight is correct
      requestAnimationFrame(function () { autoGrowTextarea(valI); });

      const tdA = document.createElement("td");
      tdA.className = "kv-act";
      const warnSpan = document.createElement("span");
      warnSpan.className = "kv-warn";
      tdA.appendChild(warnSpan);
      const del = document.createElement("button");
      del.className = "kv-del";
      del.title = "Remove";
      del.textContent = "×";
      del.addEventListener("click", function () {
        const i = rows.indexOf(row);
        if (i >= 0) rows.splice(i, 1);
        tr.remove();
        if (onChange) onChange();
      });
      tdA.appendChild(del);
      tr.appendChild(tdA);

      function updateWarn() {
        if (warnFn) {
          const w = warnFn(row);
          warnSpan.textContent = w || "";
          warnSpan.title = w || "";
        }
      }
      updateWarn();

      return tr;
    }

    rows.forEach(function (r) { tbody.appendChild(makeRow(r)); });
    wrap.appendChild(table);

    const addBtn = document.createElement("button");
    addBtn.className = "kv-add";
    addBtn.textContent = "+ Add " + (kind || "row");
    addBtn.addEventListener("click", function () {
      const r = { enabled: true, name: "", value: "" };
      rows.push(r);
      tbody.appendChild(makeRow(r));
      if (onChange) onChange();
    });
    wrap.appendChild(addBtn);

    return wrap;
  }

  function buildBodyEditor(t) {
    const wrap = document.createElement("div");
    wrap.className = "body-editor";

    const modeBar = document.createElement("div");
    modeBar.className = "body-mode-bar";

    const content = document.createElement("div");
    content.className = "body-content";

    function renderContent() {
      content.innerHTML = "";
      if (t.bodyMode === "raw") {
        const ta = document.createElement("textarea");
        ta.className = "body-textarea";
        ta.value = t.bodyText || "";
        ta.placeholder = '{\n  "key": "value"\n}';
        ta.spellcheck = false;
        ta.addEventListener("input", function () { t.bodyText = ta.value; });
        content.appendChild(ta);
      } else if (t.bodyMode === "form-urlencoded") {
        content.appendChild(buildKvEditor(t.bodyParams, null, "field", null));
      } else {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.style.textAlign = "left";
        empty.textContent = "No body will be sent.";
        content.appendChild(empty);
      }
    }

    [["none", "none"], ["raw", "raw"], ["form-urlencoded", "form-urlencoded"]].forEach(function (m) {
      const label = document.createElement("label");
      label.className = "body-mode-radio";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "body-mode-" + (t._radioGroup = (t._radioGroup || Math.random().toString(36).slice(2)));
      radio.value = m[0];
      radio.checked = t.bodyMode === m[0];
      radio.addEventListener("change", function () {
        if (radio.checked) {
          t.bodyMode = m[0];
          renderContent();
        }
      });
      label.appendChild(radio);
      label.appendChild(document.createTextNode(" " + m[1]));
      modeBar.appendChild(label);
    });

    wrap.appendChild(modeBar);
    wrap.appendChild(content);
    renderContent();
    return wrap;
  }

  function buildReplayPayload(t) {
    const url = combineUrl(t.baseUrl, t.params);
    const headers = (t.headers || [])
      .filter(function (h) {
        return h.enabled !== false && h.name && !isForbiddenHeader(h.name);
      })
      .map(function (h) { return { name: h.name, value: h.value || "" }; });

    let body = null;
    if (t.bodyMode === "raw") {
      body = t.bodyText || null;
    } else if (t.bodyMode === "form-urlencoded") {
      const parts = (t.bodyParams || [])
        .filter(function (p) { return p.enabled !== false && p.name; })
        .map(function (p) {
          return encodeURIComponent(p.name) + "=" + encodeURIComponent(p.value == null ? "" : p.value);
        });
      body = parts.join("&");
      if (!body) body = null;
    }
    return { method: t.method, url: url, headers: headers, body: body };
  }

  function doSendReplay(t, root) {
    const respEl = root.querySelector(".try-response");
    if (!attached) {
      t.sending = false;
      t.error = "Not attached. Click Start capture in the top bar first.";
      t.response = null;
      renderTryResponse(respEl, t);
      return;
    }
    if (!port) {
      t.error = "Not connected to background.";
      renderTryResponse(respEl, t);
      return;
    }

    const req = buildReplayPayload(t);
    if (!req.url) {
      t.error = "URL is empty.";
      renderTryResponse(respEl, t);
      return;
    }

    t.sending = true;
    t.error = null;
    renderTryResponse(respEl, t);

    const callId = nextReplayCallId++;
    pendingReplay.set(callId, function (msg) {
      t.sending = false;
      if (!msg || !msg.ok) {
        t.error = (msg && msg.error) || "Unknown error";
        t.response = null;
      } else {
        t.response = msg;
        t.error = null;
      }
      renderTryResponse(respEl, t);
    });
    port.postMessage({ type: "replay", callId: callId, request: req });
  }

  function renderTryResponse(respEl, t) {
    respEl.innerHTML = "";

    const title = document.createElement("div");
    title.className = "try-resp-title";
    title.textContent = "Response";
    respEl.appendChild(title);

    if (t.sending) {
      const loading = document.createElement("div");
      loading.className = "try-resp-loading";
      loading.textContent = "Sending…";
      respEl.appendChild(loading);
      return;
    }

    if (t.error) {
      const err = document.createElement("div");
      err.className = "try-resp-error";
      err.textContent = t.error;
      respEl.appendChild(err);
      return;
    }

    const r = t.response;
    if (!r) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.style.textAlign = "left";
      empty.style.padding = "12px";
      empty.textContent = "Click Send to test this request.";
      respEl.appendChild(empty);
      return;
    }

    // Status line
    const status = document.createElement("div");
    status.className = "try-resp-status";
    const sc = document.createElement("span");
    sc.className = "status " + statusClass(r.status);
    sc.textContent = (r.status || "?") + " " + (r.statusText || "");
    status.appendChild(sc);
    const meta = document.createElement("span");
    meta.className = "try-resp-meta";
    const bodyLen = r.body ? r.body.length : 0;
    meta.textContent = "  ·  " + Math.round(r.time || 0) + " ms  ·  " + formatBytes(bodyLen);
    status.appendChild(meta);
    respEl.appendChild(status);

    // Sub-tabs Body / Headers
    const tabs = document.createElement("div");
    tabs.className = "try-resp-tabs";
    const btns = {};
    [["body", "Body"], ["headers", "Headers"]].forEach(function (pair) {
      const k = pair[0];
      const b = document.createElement("button");
      b.className = "try-resp-tab";
      b.textContent = pair[1];
      b.addEventListener("click", function () {
        t.respSubtab = k;
        Object.keys(btns).forEach(function (kk) { btns[kk].classList.toggle("active", kk === k); });
        renderRespSub();
      });
      btns[k] = b;
      tabs.appendChild(b);
    });
    btns[t.respSubtab || "body"].classList.add("active");
    respEl.appendChild(tabs);

    const sub = document.createElement("div");
    sub.className = "try-resp-sub";
    respEl.appendChild(sub);

    function renderRespSub() {
      sub.innerHTML = "";
      if (t.respSubtab === "headers") {
        sub.innerHTML = headersTable(r.headers || []);
        return;
      }
      // Body
      const toolbar = document.createElement("div");
      toolbar.className = "body-toolbar";
      const prettyBtn = document.createElement("button");
      prettyBtn.textContent = "Pretty";
      prettyBtn.className = "body-mode";
      const rawBtn = document.createElement("button");
      rawBtn.textContent = "Raw";
      rawBtn.className = "body-mode";
      const copyBtn = document.createElement("button");
      copyBtn.textContent = "Copy";
      copyBtn.className = "body-mode";
      const toast = document.createElement("span");
      toast.className = "copy-toast";
      toolbar.appendChild(prettyBtn);
      toolbar.appendChild(rawBtn);
      toolbar.appendChild(copyBtn);
      toolbar.appendChild(toast);
      sub.appendChild(toolbar);

      const body = document.createElement("div");
      sub.appendChild(body);

      function show(view) {
        t.respView = view;
        prettyBtn.classList.toggle("active", view === "pretty");
        rawBtn.classList.toggle("active", view === "raw");
        body.innerHTML = "";
        if (!r.body) {
          const e = document.createElement("div");
          e.className = "empty-state";
          e.style.textAlign = "left";
          e.textContent = "(empty body)";
          body.appendChild(e);
          return;
        }
        if (view === "pretty" && looksLikeJson(r.body)) {
          try {
            const parsed = JSON.parse(r.body);
            const tree = document.createElement("div");
            tree.className = "json-tree";
            tree.appendChild(buildJsonTree(parsed, true));
            body.appendChild(tree);
            return;
          } catch (e) {
            /* fall through to raw */
          }
        }
        const pre = document.createElement("pre");
        pre.className = "raw-text";
        pre.textContent = r.body;
        body.appendChild(pre);
      }
      show(t.respView || "pretty");
      prettyBtn.addEventListener("click", function () { show("pretty"); });
      rawBtn.addEventListener("click", function () { show("raw"); });
      copyBtn.addEventListener("click", function () {
        copyToClipboard(r.body || "", toast, "Copied");
      });
    }
    renderRespSub();
  }

  // -------- Toolbar wiring --------
  $clearBtn.addEventListener("click", function () {
    entries.length = 0;
    entryById.clear();
    selectedId = null;
    if (port) port.postMessage({ type: "clear" });
    renderList();
    renderDetail();
  });

  $filter.addEventListener("input", function () {
    filterText = $filter.value || "";
    renderList();
  });

  $tabs.forEach(function (btn) {
    btn.addEventListener("click", function () {
      const t = btn.dataset.tab;
      $tabs.forEach(function (b) { b.classList.toggle("active", b.dataset.tab === t); });
      $panes.forEach(function (p) { p.classList.toggle("active", p.dataset.pane === t); });
    });
  });

  // Divider drag
  (function () {
    let dragging = false;
    $divider.addEventListener("mousedown", function (e) {
      dragging = true;
      $divider.classList.add("dragging");
      e.preventDefault();
    });
    document.addEventListener("mousemove", function (e) {
      if (!dragging) return;
      const rect = $split.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const min = 200;
      const max = rect.width - 200;
      const clamped = Math.max(min, Math.min(max, x));
      const pct = (clamped / rect.width) * 100;
      $listPane.style.width = pct + "%";
    });
    document.addEventListener("mouseup", function () {
      if (dragging) {
        dragging = false;
        $divider.classList.remove("dragging");
      }
    });
  })();

  updateCaptureUI();
  renderList();
  renderDetail();
  connect();
})();
