# Better Network

A standalone-window network inspector for Chrome. Click the toolbar icon to open a dedicated window (resizable, draggable to another monitor), pick a tab to capture, and inspect requests with a compact dark UI and a hand-rolled collapsible JSON tree. Built on the `chrome.debugger` API (Chrome DevTools Protocol) so it does not need the DevTools panel to be open.

## Install

1. Open `chrome://extensions` in Chrome 120+.
2. Toggle **Developer mode** on (top right).
3. Click **Load unpacked** and select the `better-network/` folder.
4. Pin the **Better Network** icon to the toolbar (puzzle-piece menu → pin).

## Usage

1. Click the **Better Network** icon on the Chrome toolbar — a separate window opens.
2. From the **Tab** dropdown at the top, pick the tab you want to capture (defaults to the tab that was active when you clicked the icon).
3. Click **● Start capture**.
4. Chrome will show a yellow banner on the target tab: *"Better Network started debugging this browser"*. Leave it open — closing it detaches the capture.
5. Interact with the page. Requests stream into the list in real time.
6. Click a row to inspect:
   - **Response** — JSON pretty-printed as a collapsible tree, or raw text otherwise.
   - **Request** — method, URL, headers, query string, and body (form-urlencoded is parsed into a table; JSON-encoded values are themselves rendered as a tree).
   - **Headers** — response status, content type, size, and headers.
7. Use the **filter** to narrow by URL substring (case-insensitive). Use **Clear** to drop the captured list. Drag the vertical divider to resize.
8. Click **■ Stop capture** (or close the window) to detach.

## Why a separate window

The standard DevTools extension API (`chrome.devtools.network`) only works while DevTools is open and is tied to one DevTools window. Better Network uses `chrome.debugger` instead so the inspector lives in its own resizable Chrome window — no DevTools required, no narrow split panes, and you can drag it to a second monitor.

Trade-off: while capturing, Chrome shows the yellow "this browser is being debugged" banner on the target tab. That's mandatory whenever any extension uses the debugger API.

## Known limitations

- WebSocket frames are not captured (only HTTP request/response cycles).
- Responses already evicted from Chrome's network buffer return "(no body)".
- Very large response bodies (>100 KB) are truncated in the view with a **Show full** button.
- Binary responses (`encoding: base64`) are shown as a placeholder, not decoded.
- Captured requests live in the panel window's memory only; closing the window resets the list. No HAR export yet.
- Only one Better Network window can capture a given tab at a time.
- The target tab cannot have Chrome DevTools attached *and* Better Network capturing at the same time (Chrome only allows one debugger client per tab).
"# better-network" 
