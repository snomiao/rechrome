var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
/*! Rechrome fork: modified by rechrome contributors (2026).
 * Playwright: Copyright (c) Microsoft Corporation; Apache-2.0.
 * See LICENSE, NOTICE, MODIFICATIONS.md and THIRD_PARTY_NOTICES.txt. */
const CLIENT_PAGES = ["/connect.html", "/session.html"];
const PASSES = new RegExp(`^(${[
  "Page\\.(enable|getFrameTree|setLifecycleEventsEnabled|createIsolatedWorld|addScriptToEvaluateOnNewDocument|setInterceptFileChooserDialog|setBypassCSP|setFontFamilies)",
  "Page\\.(navigate|getNavigationHistory|navigateToHistoryEntry|stopLoading|handleJavaScriptDialog|close)",
  "Runtime\\.(enable|addBinding|runIfWaitingForDebugger|releaseObject)",
  "Target\\.(setAutoAttach|detachFromTarget|getTargetInfo)",
  "(Log|Network)\\.enable",
  "Network\\.(set|emulate)\\w+",
  "Fetch\\.(enable|disable|continueRequest|continueWithAuth|failRequest)",
  "Emulation\\.\\w+",
  "Security\\.setIgnoreCertificateErrors",
  "Browser\\.getWindowForTarget"
].join("|")})$`);
async function isForPersons(tabId) {
  var _a;
  const tab = tabId === void 0 ? void 0 : await chrome.tabs.get(tabId).catch(() => void 0);
  if (!((_a = tab == null ? void 0 : tab.url) == null ? void 0 : _a.startsWith(chrome.runtime.getURL(""))))
    return false;
  return !CLIENT_PAGES.includes(new URL(tab.url).pathname);
}
async function sendCommand(target, method, ...params) {
  if (await isForPersons(target == null ? void 0 : target.tabId) && !PASSES.test(method))
    return refuse(method);
  const result = await chrome.debugger.sendCommand(target, method, ...params);
  return method === "Page.captureScreenshot" && await isForPersons(target.tabId) ? refuse(method) : result;
}
function refuse(method) {
  const message = `This is the extension's own page. Only a person can use it.`;
  if (!/^Runtime\.(evaluate|callFunctionOn)$/.test(method))
    throw new Error(message);
  const exception = { type: "object", subtype: "error", className: "Error", description: `Error: ${message}` };
  return { result: exception, exceptionDetails: { exceptionId: 0, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception } };
}
class ProtocolV1Handler {
  constructor(context) {
    __publicField(this, "_context");
    __publicField(this, "_selectedTabPromise");
    __publicField(this, "_selectedTabResolve");
    this._context = context;
    this._selectedTabPromise = new Promise((resolve) => this._selectedTabResolve = resolve);
  }
  async handleCommand(message) {
    if (message.method === "attachToTab") {
      const tabId = await this._selectedTabPromise;
      const debuggee = { tabId };
      await chrome.debugger.attach(debuggee, "1.3");
      this._context.notifyTabAttached(tabId);
      const result = await chrome.debugger.sendCommand(debuggee, "Target.getTargetInfo");
      return { targetInfo: result == null ? void 0 : result.targetInfo };
    }
    if (message.method === "forwardCDPCommand") {
      const { sessionId, method, params } = message.params;
      if (method === "Target.createTarget")
        throw new Error("Tab creation is not supported yet. Update Playwright MCP or CLI to the latest version.");
      const tabId = [...this._context.attachedTabs][0];
      if (tabId === void 0)
        throw new Error("No tab is connected");
      const debuggerSession = { tabId, sessionId };
      return await sendCommand(debuggerSession, method, params);
    }
    throw new Error(`Unknown method: ${message.method}`);
  }
  forwardChromeEvent(fullMethod, args) {
    if (fullMethod !== "chrome.debugger.onEvent")
      return;
    const [source, method, params] = args;
    this._context.sendMessage({
      method: "forwardCDPEvent",
      params: { sessionId: source.sessionId, method, params }
    });
  }
  onUserAttachRequest(tab) {
    if (tab.id !== void 0)
      this._selectedTabResolve(tab.id);
  }
  onUserDetachRequest(_tabId) {
  }
  didInitialize() {
  }
}
const ALLOWED_CHROME_COMMANDS = /* @__PURE__ */ new Set([
  "chrome.debugger.attach",
  "chrome.debugger.detach",
  "chrome.debugger.sendCommand",
  "chrome.tabs.create",
  "chrome.tabs.remove"
]);
const NO_SERVICE_WORKERS = [{ type: "service_worker", exclude: true }, { type: "browser", exclude: true }, { type: "tab", exclude: true }, {}];
class ProtocolV2Handler {
  constructor(context) {
    __publicField(this, "_context");
    this._context = context;
  }
  async handleCommand(message) {
    if (ALLOWED_CHROME_COMMANDS.has(message.method)) {
      const args = message.params ?? [];
      if (message.method === "chrome.debugger.sendCommand" && args[1] === "Target.setAutoAttach" && args[2] && !args[2].filter)
        args[2] = { ...args[2], filter: NO_SERVICE_WORKERS };
      if (message.method === "chrome.tabs.remove")
        this._context.notifyTabsRemoving(args[0]);
      const result = message.method === "chrome.debugger.sendCommand" ? await sendCommand(args[0], args[1], ...args.slice(2)) : await invokeChromeMethod(message.method, args);
      if (message.method === "chrome.tabs.create" && (result == null ? void 0 : result.id) !== void 0)
        this._context.notifyTabCreated(result.id);
      if (message.method === "chrome.debugger.attach") {
        const target = args[0];
        if ((target == null ? void 0 : target.tabId) !== void 0)
          this._context.notifyTabAttached(target.tabId);
      }
      return result ?? {};
    }
    throw new Error(`Unknown method: ${message.method}`);
  }
  forwardChromeEvent(fullMethod, args) {
    this._context.sendMessage({ method: fullMethod, params: args });
  }
  onUserAttachRequest(tab) {
    this._context.sendMessage({ method: "chrome.tabs.onCreated", params: [tab] });
  }
  didInitialize(params = []) {
    this._context.sendMessage({ method: "extension.initialized", params });
  }
  onUserDetachRequest(tabId) {
    this._context.sendMessage({
      method: "chrome.debugger.onDetach",
      params: [{ tabId }, "target_closed"]
    });
  }
}
function resolveChromeMember(fullMethod) {
  const parts = fullMethod.split(".");
  if (parts[0] !== "chrome" || parts.length < 3)
    throw new Error(`Invalid chrome method: ${fullMethod}`);
  let obj = chrome;
  for (let i = 1; i < parts.length - 1; i++) {
    obj = obj == null ? void 0 : obj[parts[i]];
    if (obj === void 0)
      throw new Error(`Unknown chrome path: ${parts.slice(0, i + 1).join(".")}, calling ${fullMethod}`);
  }
  return { obj, name: parts[parts.length - 1] };
}
async function invokeChromeMethod(fullMethod, args) {
  const { obj, name } = resolveChromeMember(fullMethod);
  const fn = obj[name];
  if (typeof fn !== "function")
    throw new Error(`Not a function: ${fullMethod}`);
  return await fn.apply(obj, args);
}
function debugLog(...args) {
  {
    console.log("[Extension]", ...args);
  }
}
const CHROME_EVENT_METHODS = [
  "chrome.debugger.onEvent",
  "chrome.debugger.onDetach",
  "chrome.tabs.onCreated",
  "chrome.tabs.onRemoved"
];
const ACTIONS = /^(Input\.|Runtime\.(evaluate|callFunctionOn)$|Page\.(navigate|navigateToHistoryEntry|reload|handleJavaScriptDialog)$)/;
const ACTION_WINDOW_MS = 6e3;
const FINISHES = /^(Input|Page)\./;
async function answerInTime(connection, close, ms = 5e3) {
  return await new Promise((resolve, reject) => {
    const answer = async (result) => {
      resolve(result);
      const end = Date.now() + ms;
      while (!connection.closed && Date.now() < end)
        await new Promise((next) => setTimeout(next, 20));
    };
    close(answer).then(resolve, reject);
  });
}
class RelayConnection {
  constructor(ws, protocolVersion) {
    __publicField(this, "_ws");
    __publicField(this, "_handler");
    // Tabs whose debugger we have explicitly attached for this connection.
    __publicField(this, "_attachedTabs", /* @__PURE__ */ new Set());
    // Once we've attached at least one tab, detaching the last one closes the connection.
    __publicField(this, "_hasEverAttached", false);
    __publicField(this, "_eventListeners", []);
    __publicField(this, "_closed", false);
    __publicField(this, "_keepAliveInterval");
    // rechrome: tabs the client is closing, to tell them from tabs closed in Chrome.
    __publicField(this, "_removing", /* @__PURE__ */ new Set());
    __publicField(this, "_actionsRunning", 0);
    __publicField(this, "_lastActionAt", 0);
    // rechrome: while set, the connection outlives its last tab, so that the answer to "close the
    // tabs" still gets through.
    __publicField(this, "keepOpen", false);
    // rechrome: whether the client hears of tabs that Chrome says its tabs opened. Chrome names the tab in front as the opener,
    // which may be another session's in the same group.
    __publicField(this, "forwardsCreated", true);
    __publicField(this, "onclose");
    __publicField(this, "ontabattached");
    __publicField(this, "ontabdetached");
    __publicField(this, "ontabcreated");
    // rechrome: whether this is the client's own tab group.
    __publicField(this, "isOurGroup");
    // rechrome: a tab has started a download, with what the debugger says about it.
    __publicField(this, "ondownload");
    // rechrome: commands of our own, `rechrome.*`.
    __publicField(this, "oncommand");
    this._ws = ws;
    const context = {
      attachedTabs: this._attachedTabs,
      sendMessage: (msg) => this._sendMessage(msg),
      notifyTabAttached: (tabId) => this._notifyTabAttached(tabId),
      notifyTabDetached: (tabId) => this._notifyTabDetached(tabId),
      notifyTabsRemoving: (tabIds) => [tabIds].flat().forEach((tabId) => this._removing.add(tabId)),
      notifyTabCreated: (tabId) => {
        var _a;
        return (_a = this.ontabcreated) == null ? void 0 : _a.call(this, tabId);
      }
    };
    this._handler = protocolVersion === 1 ? new ProtocolV1Handler(context) : new ProtocolV2Handler(context);
    this._installEventForwarders();
    this._ws.onmessage = this._onMessage.bind(this);
    this._ws.onclose = () => this._onClose();
    this._keepAliveInterval = setInterval(() => {
      this._sendMessage({ method: "extension.keepalive", params: [] });
    }, 2e4);
  }
  get closed() {
    return this._closed;
  }
  get attachedTabs() {
    return this._attachedTabs;
  }
  // rechrome: the client is doing something in its tabs, or just did. A tab that one of them opens now
  // comes from the client; otherwise the user clicked there.
  get isActing() {
    return this._actionsRunning > 0 || Date.now() < this._lastActionAt + ACTION_WINDOW_MS;
  }
  // Signals the end of the initial-tab handshake — call after the initial
  // round of `attachTab` invocations. For v2 this sends `extension.initialized`
  // so the relay can unblock Playwright CDP traffic; v1 has no handshake.
  didInitialize(params) {
    this._handler.didInitialize(params);
  }
  close(message) {
    this._ws.close(1e3, message);
    this._onClose();
  }
  // Called when the UI adds a tab to the Playwright group. The handler asks
  // the relay to attach; the normal command path fires ontabattached.
  attachTab(tab) {
    if (this._closed || this._attachedTabs.has(tab.id))
      return;
    this._handler.onUserAttachRequest(tab);
  }
  // Called when the UI removes a tab from the Playwright group. We detach the
  // debugger and update bookkeeping; the handler emits the wire-level detach
  // notification for protocols that have one.
  detachTab(tabId) {
    if (this._closed || !this._attachedTabs.has(tabId))
      return;
    chrome.debugger.detach({ tabId }).catch((error) => {
      debugLog("Error detaching tab:", error);
    });
    this._notifyTabDetached(tabId);
    this._handler.onUserDetachRequest(tabId);
    this._checkLastTabDetached("its last tab was taken out of the tab group in Chrome");
  }
  _notifyTabAttached(tabId) {
    var _a;
    if (this._closed) {
      chrome.debugger.detach({ tabId }).catch(() => {
      });
      return;
    }
    this._attachedTabs.add(tabId);
    this._hasEverAttached = true;
    (_a = this.ontabattached) == null ? void 0 : _a.call(this, tabId);
  }
  _notifyTabDetached(tabId) {
    var _a;
    this._attachedTabs.delete(tabId);
    (_a = this.ontabdetached) == null ? void 0 : _a.call(this, tabId);
  }
  _installEventForwarders() {
    for (const fullMethod of CHROME_EVENT_METHODS) {
      const target = resolveChromeMember(fullMethod);
      const listener = (...args) => this._onChromeEvent(fullMethod, args);
      target.obj[target.name].addListener(listener);
      this._eventListeners.push({
        remove: () => target.obj[target.name].removeListener(listener)
      });
    }
  }
  _onClose() {
    var _a;
    if (this._closed)
      return;
    this._closed = true;
    clearInterval(this._keepAliveInterval);
    for (const l of this._eventListeners)
      l.remove();
    this._eventListeners = [];
    for (const tabId of [...this._attachedTabs]) {
      chrome.debugger.detach({ tabId }).catch(() => {
      });
      this._notifyTabDetached(tabId);
    }
    (_a = this.onclose) == null ? void 0 : _a.call(this);
  }
  // `reason` goes to the relay, which has rech log it.
  _checkLastTabDetached(reason) {
    if (this._hasEverAttached && this._attachedTabs.size === 0 && !this.keepOpen)
      this.close(reason);
  }
  // Filters chrome.* events to attached tabs, delegates wire formatting to the
  // handler, then runs shared detach bookkeeping.
  _onChromeEvent(fullMethod, args) {
    var _a;
    const tabId = this._tabIdForEventArgs(fullMethod, args);
    if (tabId === void 0 || !this._attachedTabs.has(tabId))
      return;
    this._handler.forwardChromeEvent(fullMethod, args);
    if (fullMethod === "chrome.debugger.onEvent" && args[1] === "Page.downloadWillBegin")
      (_a = this.ondownload) == null ? void 0 : _a.call(this, tabId, args[2]);
    if (fullMethod === "chrome.debugger.onDetach") {
      this._notifyTabDetached(tabId);
      this._checkLastTabDetached(args[1] === "canceled_by_user" ? "debugging was cancelled in Chrome" : this._removing.has(tabId) ? "its last tab was closed by command" : "its last tab was closed in Chrome");
    }
  }
  // Returns the tabId an event refers to, for filtering by _attachedTabs.
  _tabIdForEventArgs(fullMethod, args) {
    var _a;
    switch (fullMethod) {
      case "chrome.debugger.onEvent":
      case "chrome.debugger.onDetach":
        return (_a = args[0]) == null ? void 0 : _a.tabId;
      case "chrome.tabs.onCreated": {
        if (!this.forwardsCreated)
          return void 0;
        const tab = args[0];
        if (tab.groupId > -1 && this.isOurGroup && !this.isOurGroup(tab.groupId))
          return void 0;
        if ((tab.pendingUrl || tab.url || "").startsWith(chrome.runtime.getURL("")))
          return void 0;
        return tab.openerTabId;
      }
      case "chrome.tabs.onRemoved":
        return args[0];
    }
    return void 0;
  }
  _onMessage(event) {
    this._onMessageAsync(event).catch((e) => debugLog("Error handling message:", e));
  }
  async _onMessageAsync(event) {
    var _a, _b, _c, _d;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      debugLog(`Error parsing message ${event.data}:`, error);
      this._sendError(-32700, `Error parsing message: ${error.message}`);
      return;
    }
    const response = {
      id: message.id
    };
    const isAction = message.method === "chrome.debugger.sendCommand" && ACTIONS.test((_a = message.params) == null ? void 0 : _a[1]);
    const finishes = isAction && FINISHES.test((_b = message.params) == null ? void 0 : _b[1]);
    if (isAction)
      this._lastActionAt = Date.now();
    if (finishes)
      ++this._actionsRunning;
    try {
      if (this.oncommand && ((_c = message.method) == null ? void 0 : _c.startsWith("rechrome.")))
        response.result = await this.oncommand(message.method, ((_d = message.params) == null ? void 0 : _d[0]) ?? {});
      else
        response.result = await this._handler.handleCommand(message);
    } catch (error) {
      debugLog(`Error handling command ${JSON.stringify(message)}:`, error);
      response.error = error.message;
    } finally {
      if (finishes) {
        --this._actionsRunning;
        this._lastActionAt = Date.now();
      }
    }
    this._sendMessage(response);
  }
  // rechrome: an event of our own. A client that doesn't know it takes no notice.
  notify(method, ...params) {
    this._sendMessage({ method, params });
  }
  _sendError(code, message) {
    this._sendMessage({
      error: {
        code,
        message
      }
    });
  }
  _sendMessage(message) {
    if (this._ws.readyState === WebSocket.OPEN)
      this._ws.send(JSON.stringify(message));
  }
}
class EagerPending {
  constructor(connection) {
    __publicField(this, "_connection");
    __publicField(this, "onclose");
    this._connection = connection;
    this._connection.onclose = () => {
      var _a;
      return (_a = this.onclose) == null ? void 0 : _a.call(this);
    };
  }
  static async create(mcpRelayUrl, protocolVersion) {
    const connection = await openRelayConnection(mcpRelayUrl, protocolVersion);
    return new EagerPending(connection);
  }
  async connect() {
    return this._connection;
  }
  close(reason) {
    this._connection.close(reason);
  }
  // rechrome: it is off the list as soon as its client is gone.
  async isGone() {
    return false;
  }
}
class DeferredPending {
  constructor(_mcpRelayUrl, _protocolVersion) {
    this._mcpRelayUrl = _mcpRelayUrl;
    this._protocolVersion = _protocolVersion;
  }
  async connect() {
    return openRelayConnection(this._mcpRelayUrl, this._protocolVersion);
  }
  close(_reason) {
  }
  // rechrome: whether nobody listens at the client's port any more. A relay that is there lets everybody in, and sends
  // them away again when they come for another path.
  async isGone() {
    const socket = new WebSocket(new URL("/", this._mcpRelayUrl));
    const isGone = await new Promise((resolve) => {
      socket.onopen = () => resolve(false);
      socket.onerror = () => resolve(true);
      setTimeout(resolve, 1e3, false);
    });
    socket.close();
    return isGone;
  }
}
class PendingConnections {
  constructor() {
    __publicField(this, "_map", /* @__PURE__ */ new Map());
    __publicField(this, "_gone", /* @__PURE__ */ new WeakSet());
    chrome.tabs.onRemoved.addListener(this._onTabRemoved.bind(this));
  }
  // rechrome: whether a client may still connect through one of the pages. How long that takes is up to the user.
  get isWaiting() {
    return [...this._map.values()].some((entry) => !this._gone.has(entry));
  }
  // rechrome: a page doesn't hear that its client is gone, and stays open.
  async findGone() {
    await Promise.all([...this._map.values()].map(async (entry) => {
      if (await entry.isGone())
        this._gone.add(entry);
    }));
  }
  // v1 opens the relay WS eagerly — the daemon expects a prompt connection.
  // v2 records only the descriptor; the WS opens lazily in `take` once the
  // user clicks Allow.
  async create(selectorTabId, mcpRelayUrl, protocolVersion) {
    if (protocolVersion !== 1) {
      this._map.set(selectorTabId, new DeferredPending(mcpRelayUrl, protocolVersion));
      return;
    }
    const entry = await EagerPending.create(mcpRelayUrl, protocolVersion);
    entry.onclose = () => {
      if (this._map.get(selectorTabId) !== entry)
        return;
      this._map.delete(selectorTabId);
      chrome.tabs.sendMessage(selectorTabId, { type: "pendingConnectionClosed" }).catch(() => {
      });
    };
    this._map.set(selectorTabId, entry);
  }
  async take(selectorTabId) {
    const entry = this._map.get(selectorTabId);
    if (!entry)
      return void 0;
    this._map.delete(selectorTabId);
    return entry.connect();
  }
  _onTabRemoved(tabId) {
    const entry = this._map.get(tabId);
    if (!entry)
      return;
    this._map.delete(tabId);
    entry.close("Browser tab closed");
  }
}
async function openRelayConnection(mcpRelayUrl, protocolVersion) {
  let socket;
  let timer;
  try {
    socket = new WebSocket(mcpRelayUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("WebSocket error"));
      timer = setTimeout(() => reject(new Error("Connection timeout")), 5e3);
    });
    return new RelayConnection(socket, protocolVersion);
  } catch (error) {
    socket == null ? void 0 : socket.close();
    const message = `Failed to connect to MCP relay: ${error.message}`;
    debugLog(message);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}
const GROUP_COLOR = "green";
const MAX_GROUP_TITLE_LEN = 24;
const STEP_MS = 5e3;
const TITLE_MS = 2e3;
const LATER_MS = 5e3;
const TOO_LONG = "Chrome takes too long";
const DRAGGING = "user may be dragging a tab";
const VANISHED = "No group with id";
const CLOSED = "No tab with id";
const says = (error, ...messages) => messages.some((message) => {
  var _a;
  return (_a = error == null ? void 0 : error.message) == null ? void 0 : _a.includes(message);
});
async function retryOnDrag(fn, ...alsoOn) {
  const delays = [0, 100, 200, 400, 800];
  let lastError;
  for (const delay of delays) {
    if (delay)
      await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await fn();
      return;
    } catch (error) {
      if (!says(error, DRAGGING, ...alsoOn))
        throw error;
      lastError = error;
    }
  }
  throw lastError;
}
class ProjectGroups {
  constructor(_store) {
    __publicField(this, "_members", /* @__PURE__ */ new Set());
    __publicField(this, "_queue", Promise.resolve());
    // What we called a group. One with another title was renamed by the user.
    __publicField(this, "_titles", /* @__PURE__ */ new Map());
    // Groups that we made for waiting tabs. Chrome may not show it yet.
    __publicField(this, "_closing", /* @__PURE__ */ new Set());
    // Those of them that don't look like it yet.
    __publicField(this, "_unmarked", /* @__PURE__ */ new Set());
    // What is on its way, the oldest first. One that Chrome has not answered in time may still happen.
    __publicField(this, "_moves", /* @__PURE__ */ new Set());
    this._store = _store;
  }
  join(member) {
    this._members.add(member);
  }
  // Its own tabs are the business of toClosing().
  leave(member) {
    this._members.delete(member);
    this.letGivenGo(member.session.session);
    this._settleLater(member.session.session, () => member.groupId);
  }
  isLive(session) {
    return [...this._members].some((m) => m.session.session === session && !m.closed);
  }
  // Without a connection, nothing but the group says that a session had these tabs. They are only the user's again.
  letGivenGo(session) {
    if (this.isLive(session))
      return;
    const groups = /* @__PURE__ */ new Set();
    for (const [tabId, given] of [...this._store.given]) {
      if (given.session !== session)
        continue;
      groups.add(given.groupId);
      this._store.keep(tabId);
    }
    groups.delete(NO_GROUP);
    for (const groupId of groups)
      this._settleLater(session, () => groupId);
  }
  // The sessions that are in the group, or will be again.
  sessionsIn(groupId) {
    return /* @__PURE__ */ new Set([
      ...[...this._members].filter((m) => !m.closed && m.groupId === groupId).map((m) => m.session.session),
      ...this._entries().filter((t) => t.groupId === groupId).map((t) => t.session)
    ]);
  }
  // Puts the session's tab into the project's group. `out`: Chrome doesn't let us now, but may later. `theirs`: the user
  // took it, so the session has to let go of it. The answer comes in one go with the last look at the tab.
  async put(member, tabId) {
    const { session } = member.session;
    const isOurs = () => !member.closed && this._store.driverOf(tabId) === session;
    let from;
    let moved = false;
    let left;
    let isRefused = false;
    await this._run((isCurrent) => retryOnDrag(async () => {
      var _a;
      const tab2 = await getTab$1(tabId);
      if (!tab2 || !isOurs())
        return;
      from = tab2.groupId;
      const isGroupOurs = from !== NO_GROUP && ((_a = this._entry(tabId)) == null ? void 0 : _a.groupId) === from;
      const target = await this._find(member, tab2);
      if (!isCurrent())
        return;
      if (target !== void 0 && target === tab2.groupId) {
        member.groupId = target;
      } else {
        await this._move([tabId], target, tab2.windowId, isCurrent, (now) => now.groupId === from && isOurs(), (groupId, isLate) => {
          if (isLate)
            return;
          member.groupId = groupId;
          moved = true;
          left = isGroupOurs ? from : void 0;
        });
      }
    }, VANISHED)).catch((error) => {
      isRefused = !says(error, DRAGGING, TOO_LONG, VANISHED);
      debugLog("Error adding tab to group:", error);
    });
    if (member.groupId !== null) {
      const { groupId } = member;
      void this._do(() => this._retitle(groupId));
    }
    if (left !== void 0) {
      const groupId = left;
      this._settleLater(session, () => groupId);
    }
    const tab = await getTab$1(tabId);
    if (!tab || member.closed)
      return void 0;
    if (!isOurs())
      return "theirs";
    if (tab.groupId === member.groupId) {
      this._store.setGroup(tabId, tab.groupId);
      return "in";
    }
    const entry = this._entry(tabId);
    const isOurDoing = tab.groupId !== NO_GROUP && ((entry == null ? void 0 : entry.moving) || (entry == null ? void 0 : entry.groupId) === tab.groupId);
    if (!moved && (from === void 0 || tab.groupId === from || isOurDoing))
      return isRefused ? void 0 : "out";
    this._store.keep(tabId);
    return "theirs";
  }
  // Tabs of a lost session go to a "closing" group of its own, one per window. The others in the project's group stay.
  async toClosing(lost) {
    const asked2 = lost.map(({ tabId, lostAt }) => ({ tabId, lostAt }));
    const left = /* @__PURE__ */ new Map();
    await this._do((isCurrent) => retryOnDrag(async () => {
      var _a;
      const isWaiting = (tab) => {
        const record = this._store.tabs.get(tab.id);
        return (record == null ? void 0 : record.lostAt) !== void 0 && asked2.some((t) => currentId(t.tabId) === tab.id && t.lostAt === record.lostAt) && record.groupId === tab.groupId && !tab.pinned && !this._store.going.has(tab.id);
      };
      const parts = /* @__PURE__ */ new Map();
      for (const { tabId, lostAt } of asked2) {
        const tab = await getTab$1(tabId);
        const record = tab && this._store.tabs.get(tab.id);
        if (!tab || !record || tab.groupId === NO_GROUP)
          continue;
        if (record.groupId === NO_GROUP && record.lostAt === lostAt && this._groupsOf((_a = record.project) == null ? void 0 : _a.key).includes(tab.groupId))
          this._store.setGroup(tab.id, tab.groupId);
        if (!isWaiting(tab) || await this._isClosing(tab.groupId))
          continue;
        const { session } = record;
        left.set(`${session} ${tab.groupId}`, { session, groupId: tab.groupId });
        const part = `${session} ${tab.windowId}`;
        if (!parts.has(part))
          parts.set(part, { session, windowId: tab.windowId, tabIds: [] });
        parts.get(part).tabIds.push(tab.id);
      }
      for (const { session, windowId, tabIds } of parts.values()) {
        const target = await this._closingGroupOf(session, windowId);
        if (!isCurrent())
          return;
        await this._move(tabIds, target, windowId, isCurrent, isWaiting, (groupId) => {
          this._closing.add(groupId);
          this._unmarked.add(groupId);
        });
      }
      for (const groupId of this._unmarked) {
        await within(chrome.tabGroups.update(groupId, { color: "grey", title: "closing" }), TITLE_MS).catch((error) => {
          if (says(error, DRAGGING))
            throw error;
        });
        this._unmarked.delete(groupId);
      }
      for (const { session, groupId } of left.values()) {
        if (isCurrent())
          await this._settle(session, groupId);
      }
    }, VANISHED, CLOSED));
  }
  _entries() {
    return [...this._store.tabs.values(), ...this._store.given.values()];
  }
  // Never by title or colour: the user may have a group that looks the same. Those of connected sessions come first, and
  // the ones where only `self` has tabs last.
  _groupsOf(key, self) {
    if (key === void 0)
      return [];
    return [
      ...[...this._members].filter((m) => {
        var _a;
        return ((_a = m.session.project) == null ? void 0 : _a.key) === key;
      }).map((m) => m.groupId ?? NO_GROUP),
      ...[...this._store.tabs.values()].filter((t) => {
        var _a;
        return ((_a = t.project) == null ? void 0 : _a.key) === key;
      }).sort((a, b) => Number(a.session === self) - Number(b.session === self)).map((t) => t.groupId)
    ].filter((groupId) => groupId !== NO_GROUP);
  }
  // A session stays in its group, wherever the user puts that. One that starts goes to the project's group in its tab's window.
  async _find(member, tab) {
    var _a;
    const home = member.groupId;
    const isAtHome = this._entries().some((t) => t.session === member.session.session && t.groupId === home);
    const others = [...new Set(this._groupsOf((_a = member.session.project) == null ? void 0 : _a.key, member.session.session))].filter((groupId) => groupId !== home);
    for (const groupId of home === null ? others : isAtHome ? [home, ...others] : [...others, home]) {
      const group = await chrome.tabGroups.get(groupId).catch(() => void 0);
      if (group && !this._closing.has(groupId) && !isClosingGroup(group) && (groupId === home || group.windowId === tab.windowId))
        return groupId;
    }
  }
  async _closingGroupOf(session, windowId) {
    for (const groupId of new Set([...this._store.tabs.values()].filter((t) => t.session === session && t.lostAt !== void 0).map((t) => t.groupId))) {
      const group = groupId === NO_GROUP ? void 0 : await chrome.tabGroups.get(groupId).catch(() => void 0);
      if ((group == null ? void 0 : group.windowId) === windowId && await this._isClosing(groupId))
        return groupId;
    }
  }
  async _isClosing(groupId) {
    if (this._closing.has(groupId))
      return true;
    const group = await chrome.tabGroups.get(groupId).catch(() => void 0);
    return !!group && isClosingGroup(group);
  }
  // Without `target`, into a new group. `isStillSo` has the last word on each tab, `onMoved` hears the group's id at once.
  // If Chrome answers after the step was given up, this still sees to where the tabs are now.
  async _move(tabIds, target, windowId, isCurrent, isStillSo, onMoved) {
    const move = { tabIds: [...tabIds], isCalled: false };
    this._moves.add(move);
    for (const tabId of tabIds) {
      const entry = this._entry(tabId);
      if (entry)
        entry.moving = true;
    }
    await this._store.save();
    const tabs = await Promise.all(tabIds.map(getTab$1));
    if (!isCurrent())
      return;
    const ready = tabs.filter((tab) => !!tab).filter(isStillSo).map((tab) => tab.id);
    let groupId;
    let failed;
    move.isCalled = true;
    try {
      if (ready.length)
        groupId = await chrome.tabs.group(target === void 0 ? { tabIds: ready, createProperties: { windowId } } : { tabIds: ready, groupId: target });
    } catch (error) {
      failed = { error };
    }
    const isLate = !isCurrent();
    if (groupId !== void 0)
      onMoved(groupId, isLate);
    const lost = [];
    const left = /* @__PURE__ */ new Map();
    for (const tabId of tabIds) {
      const tab = await getTab$1(tabId);
      if (!move.tabIds.includes(tabId))
        continue;
      this._drop(move, tabId);
      if (tab && groupId !== void 0 && ready.includes(tab.id)) {
        for (const earlier of [...this._moves].slice(0, [...this._moves].indexOf(move)))
          this._drop(earlier, tabId);
      }
      const entry = this._entry(tabId);
      if (!entry)
        continue;
      const isMoving = this._isMoving(tabId);
      if (!isMoving)
        delete entry.moving;
      if (!tab)
        continue;
      if (groupId !== void 0 && tab.groupId === groupId) {
        if (entry.groupId !== NO_GROUP)
          left.set(entry.groupId, entry.session);
        left.set(groupId, entry.session);
        if ("lostAt" in entry && entry.lostAt !== void 0)
          lost.push({ tabId: tab.id, lostAt: entry.lostAt });
        entry.groupId = groupId;
      } else if (!isMoving && (groupId !== void 0 && ready.includes(tab.id) || "lostAt" in entry && entry.lostAt !== void 0 && tab.groupId !== entry.groupId)) {
        this._store.keep(tab.id);
      }
    }
    this._moves.delete(move);
    void this._store.save();
    if (failed)
      throw failed.error;
    if (isLate) {
      void this.toClosing(lost);
      for (const [leftId, session] of left)
        this._settleLater(session, () => leftId);
    }
  }
  _isMoving(tabId) {
    return [...this._moves].some((move) => move.tabIds.some((id) => currentId(id) === currentId(tabId)));
  }
  _drop(move, tabId) {
    move.tabIds = move.tabIds.filter((id) => currentId(id) !== currentId(tabId));
  }
  _entry(tabId) {
    const id = currentId(tabId);
    return this._store.tabs.get(id) ?? this._store.given.get(id);
  }
  _settleLater(session, group) {
    void this._do(() => retryOnDrag(async () => {
      const groupId = group();
      if (groupId !== null)
        await this._settle(session, groupId);
    }, CLOSED));
  }
  // After a session has left the group: what it had of the user's goes out, and with the last session everything does.
  // In a "closing" group, nothing of the user's stays.
  async _settle(session, groupId) {
    const isClosing = await this._isClosing(groupId);
    const tabs = await chrome.tabs.query({ groupId });
    const isUsed = !!this.sessionsIn(groupId).size;
    const theirs = tabs.map((tab) => tab.id).filter((tabId) => this._store.driverOf(tabId) === void 0 && (isClosing || !isUsed || this._store.keptFrom.get(tabId) === session));
    if (theirs.length)
      await chrome.tabs.ungroup(theirs);
    if (isUsed && !isClosing)
      void this._do(() => this._retitle(groupId));
  }
  async _retitle(groupId) {
    await retryOnDrag(async () => {
      const group = await chrome.tabGroups.get(groupId).catch(() => void 0);
      const known = this._titles.get(groupId);
      if (!group || isClosingGroup(group) || known !== void 0 && group.title !== known)
        return;
      const title = this._titleOf(groupId);
      if (title === void 0 || title === known)
        return;
      await within(chrome.tabGroups.update(groupId, known === void 0 ? { color: GROUP_COLOR, title } : { title }), TITLE_MS);
      this._titles.set(groupId, title);
    });
  }
  _titleOf(groupId) {
    var _a, _b;
    const count = this.sessionsIn(groupId).size;
    const members = [...this._members].filter((m) => !m.closed && m.groupId === groupId);
    if (count < 2)
      return (_a = members[0]) == null ? void 0 : _a.title;
    const { project } = ((_b = members[0]) == null ? void 0 : _b.session) ?? [...this._store.tabs.values()].find((t) => t.groupId === groupId) ?? {};
    const suffix = ` (${count})`;
    return project && project.name.slice(0, MAX_GROUP_TITLE_LEN - suffix.length) + suffix;
  }
  // One step after the other. When one takes too long, the next one starts, and `isCurrent` tells the late one to stop.
  async _run(step) {
    const done = this._queue.then(async () => {
      var _a;
      let isCurrent = true;
      try {
        if (!await within(step(() => isCurrent).then(() => true), STEP_MS))
          throw new Error(TOO_LONG);
      } finally {
        isCurrent = false;
        for (const move of [...this._moves].filter((m) => !m.isCalled)) {
          this._moves.delete(move);
          for (const tabId of move.tabIds.filter((id) => !this._isMoving(id)))
            (_a = this._entry(tabId)) == null ? true : delete _a.moving;
        }
      }
    });
    this._queue = done.catch(() => {
    });
    await done;
  }
  // For what no session waits for. If the user drags a tab all the while, once more a little later.
  async _do(step, isAgain = false) {
    await this._run(step).catch((error) => {
      if (!isAgain && says(error, DRAGGING, TOO_LONG))
        setTimeout(() => void this._do(step, true), LATER_MS);
      else
        debugLog("Error updating the tab groups:", error);
    });
  }
}
const STORE_KEY$2 = "rechTabs";
const ALARM$1 = "rech-lost-tabs";
const NO_GROUP = -1;
const CLOSING_GROUP = { color: "grey", title: "closing" };
const isClosingGroup = ({ color, title }) => color === CLOSING_GROUP.color && title === CLOSING_GROUP.title;
const BACK_MS = 1e4;
const RETRY_MS$1 = 3e4;
const AWAY_SECONDS = 120;
const LET_GO = " (closed)";
const LOAD_SETTLE_MS = 5e3;
const TYPING_SETTLE_MS = 1e3;
const ANSWER_MS$1 = 5e3;
const PATIENCE_MS = 15e3;
const USER_TRANSITIONS = /* @__PURE__ */ new Set(["address_bar", "auto_bookmark", "generated", "keyword", "keyword_generated"]);
const CONNECT_MS = 3e4;
const startPage = () => chrome.runtime.getURL(`session.html?opened=${Date.now()}`);
function rechParams(url) {
  try {
    const value = JSON.parse(new URL(url).searchParams.get("rech"));
    if (typeof value.task === "string")
      return { task: value.task };
    const background = value.background === true;
    if (typeof value.session !== "string" || !/^[\w-]{8,64}$/.test(value.session) || !Number.isFinite(value.graceMs) || value.graceMs < 0)
      return { background };
    const policy = value.policy === "all" || value.policy === "keep-last" ? value.policy : "auto";
    const { key, name } = value.project ?? {};
    const project = typeof key === "string" && /^[\w-]{8,64}$/.test(key) && typeof name === "string" && name ? { key, name: name.slice(0, 64) } : void 0;
    return { session: { session: value.session, graceMs: value.graceMs, policy, fresh: value.fresh === true, ...project && { project } }, background };
  } catch {
    return {};
  }
}
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => timer = setTimeout(() => resolve(void 0), ms))]);
  } finally {
    clearTimeout(timer);
  }
}
const newIds = /* @__PURE__ */ new Map();
const currentId = (tabId) => newIds.has(tabId) ? currentId(newIds.get(tabId)) : tabId;
const getTab$1 = (tabId) => chrome.tabs.get(currentId(tabId)).catch(() => void 0);
const lastUsed = (tab) => tab.lastAccessed ?? 0;
const isOwnPage = (tab) => (tab.pendingUrl || tab.url || "").startsWith(chrome.runtime.getURL(""));
const isDebugged = async (tabId) => (await chrome.debugger.getTargets()).some((target) => target.tabId === tabId && target.attached);
const isInDevTools = async (tabId) => await isDebugged(tabId) && (await chrome.debugger.getTargets()).some((target) => target.url.startsWith("devtools://"));
async function askFrames(tabId, func, allFrames, ms = ANSWER_MS$1) {
  const answers = chrome.scripting.executeScript({ target: { tabId, allFrames }, func, injectImmediately: true }).then((r) => r.map((frame) => frame.result), () => []);
  return await within(answers, ms);
}
const askPage = async (tabId, func, ms) => {
  var _a;
  return (_a = await askFrames(tabId, func, false, ms)) == null ? void 0 : _a[0];
};
function watchTyping() {
  const scope = globalThis;
  if (scope.rechTypedAt !== void 0)
    return;
  scope.rechTypedAt = 0;
  addEventListener("input", (event) => {
    if (event.isTrusted)
      scope.rechTypedAt = Date.now();
  }, { capture: true, passive: true });
}
async function removeTab(tabId, ms) {
  await within(chrome.tabs.remove(currentId(tabId)).catch(() => {
  }), ms);
  return !await getTab$1(tabId);
}
async function answeringDialogs(tabId, attached, action) {
  const target = { tabId };
  const answer = (accept) => chrome.debugger.sendCommand(target, "Page.handleJavaScriptDialog", { accept }).catch(() => {
  });
  if (!attached) {
    try {
      await chrome.debugger.attach(target, "1.3");
    } catch {
      return await action();
    }
    await within(chrome.debugger.sendCommand(target, "Page.enable").catch(() => {
    }), 1e3);
  }
  const onEvent = (source, method, params) => {
    if (source.tabId === tabId && method === "Page.javascriptDialogOpening")
      void answer((params == null ? void 0 : params.type) === "beforeunload");
  };
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await within(answer(false), 1e3);
    return await action();
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    if (!attached)
      await chrome.debugger.detach(target).catch(() => {
      });
  }
}
async function activateNeighbour(tab) {
  const others = (await chrome.tabs.query({ windowId: tab.windowId })).filter((t) => t.id !== tab.id);
  const next = others.find((t) => t.id === tab.openerTabId) ?? others.find((t) => t.index > tab.index) ?? others[others.length - 1];
  if ((next == null ? void 0 : next.id) === void 0)
    return false;
  return !!await chrome.tabs.update(next.id, { active: true }).catch(() => void 0);
}
async function closeTab(tabId, attached) {
  var _a;
  const tab = await getTab$1(tabId);
  if (!tab)
    return true;
  if (!attached && !await isDebugged(tabId) && (!tab.active || await activateNeighbour(tab))) {
    const discarded = await within(chrome.tabs.discard(tabId).catch(() => void 0), 2e3);
    if ((discarded == null ? void 0 : discarded.id) !== void 0 && discarded.id !== tabId)
      newIds.set(tabId, discarded.id);
    if (((_a = await getTab$1(tabId)) == null ? void 0 : _a.discarded) !== false && await removeTab(tabId, 2e3))
      return true;
  }
  return await answeringDialogs(currentId(tabId), attached, () => removeTab(tabId, 5e3));
}
const detachFormerWorker = (tabId) => within(chrome.debugger.detach({ tabId }).catch(() => {
}), 1e3);
class OwnedTabs {
  // `_isConnected` says whether a client has a tab, or is about to get it, and `_isComingBack` whether a lost session
  // is just connecting.
  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor(_isConnected, _isComingBack = () => false) {
    __publicField(this, "_tabs", /* @__PURE__ */ new Map());
    // Tabs that were rech's and that the user, or `rech close --keep-tabs`, decided to keep.
    __publicField(this, "_kept", /* @__PURE__ */ new Set());
    // Tabs of the user's that sessions of a project work in.
    __publicField(this, "_given", /* @__PURE__ */ new Map());
    // Which session had a tab that is the user's now. Only that one gets it again when the user drags it into a group.
    __publicField(this, "_keptFrom", /* @__PURE__ */ new Map());
    // The group that Chrome created a tab in. The user didn't put it there: a page, or another program, opened it.
    __publicField(this, "_bornIn", /* @__PURE__ */ new Map());
    __publicField(this, "_saving", Promise.resolve());
    __publicField(this, "_timer");
    __publicField(this, "_sweeping");
    // Tabs that are closing right now. Their session doesn't get them back.
    __publicField(this, "_going", /* @__PURE__ */ new Set());
    __publicField(this, "_sweptAt", 0);
    __publicField(this, "projects", new ProjectGroups({
      tabs: this._tabs,
      given: this._given,
      keptFrom: this._keptFrom,
      going: this._going,
      driverOf: (tabId) => this.driverOf(tabId),
      setGroup: (tabId, groupId) => this.setGroup(tabId, groupId),
      keep: (tabId) => this.keep(tabId),
      save: () => this._save()
    }));
    __publicField(this, "ready");
    __publicField(this, "_updatedListener", (tabId, change, tab) => {
      if (change.groupId !== void 0 && change.groupId !== this._bornIn.get(tabId))
        this._bornIn.delete(tabId);
      void this.ready.then(() => this._onTabUpdated(tabId, change, tab));
    });
    __publicField(this, "_createdListener", (tab) => {
      if (tab.groupId > NO_GROUP)
        this._bornIn.set(tab.id, tab.groupId);
      this._recheckListener();
    });
    // The user moved on, or another tab opened: a tab that had to wait may go now.
    __publicField(this, "_recheckListener", () => void this.ready.then(() => {
      if ([...this._tabs.values()].some((t) => t.lostAt !== void 0 && Date.now() >= t.lostAt + t.graceMs))
        this._wake(1e3);
    }));
    this._isConnected = _isConnected;
    this._isComingBack = _isComingBack;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM$1)
        void this._sweep();
    });
    chrome.runtime.onStartup.addListener(() => void this.ready.then(() => {
      this._tabs.clear();
      this._kept.clear();
      this._given.clear();
      this._keptFrom.clear();
      this._save();
    }));
    chrome.tabs.onRemoved.addListener((tabId) => void this.ready.then(() => this._forget(tabId)));
    chrome.tabs.onReplaced.addListener((added, removed) => {
      newIds.set(removed, added);
      void this.ready.then(() => {
        const tab = this._tabs.get(removed);
        if (tab)
          this._tabs.set(added, { ...tab, tabId: added });
        if (this._kept.has(removed))
          this._kept.add(added);
        for (const map of [this._given, this._keptFrom, this._bornIn]) {
          if (map.has(removed))
            map.set(added, map.get(removed));
        }
        if (this._going.has(removed))
          this._going.add(added);
        this._forget(removed);
      });
    });
    this._listen(true);
    this.ready = this._load().catch((error) => debugLog("Error reading the tab list:", error)).then(() => this._listen(this._isUsed()));
    void this.ready.then(() => {
      for (const { session } of [...this._given.values()]) {
        if (!this.ofSession(session).length)
          this.projects.letGivenGo(session);
      }
    });
  }
  // Chrome wakes the worker for these events whenever the user does something with any tab, so they are
  // off while there is no tab to look after.
  _listen(on) {
    const method = on ? "addListener" : "removeListener";
    chrome.tabs.onUpdated[method](this._updatedListener);
    chrome.tabs.onActivated[method](this._recheckListener);
    chrome.tabs.onCreated[method](this._createdListener);
  }
  _isUsed() {
    return !!this._tabs.size || !!this._given.size;
  }
  // A worker that starts has no connection yet, so every recorded session is lost.
  async _load() {
    var _a, _b;
    const stored = (await chrome.storage.local.get(STORE_KEY$2))[STORE_KEY$2];
    const now = Date.now();
    const isTheirs = (tab, { groupId, moving }) => tab.groupId !== groupId && !(moving && tab.groupId !== NO_GROUP);
    for (const { moving, ...record } of (stored == null ? void 0 : stored.tabs) ?? []) {
      const tab = await getTab$1(record.tabId);
      if (!tab)
        continue;
      await detachFormerWorker(record.tabId);
      if (isTheirs(tab, { ...record, moving })) {
        this._kept.add(record.tabId);
        this._keptFrom.set(record.tabId, record.session);
        continue;
      }
      this._tabs.set(record.tabId, { ...record, groupId: tab.groupId, lostAt: record.lostAt ?? now });
    }
    for (const [tabId, given] of (stored == null ? void 0 : stored.given) ?? []) {
      const tab = await getTab$1(tabId);
      if (!tab)
        continue;
      this._given.set(tabId, { session: given.session, groupId: tab.groupId });
      if (isTheirs(tab, given))
        this.keep(tabId);
    }
    for (const [tabId, session] of (stored == null ? void 0 : stored.keptFrom) ?? []) {
      if (await getTab$1(tabId))
        this._keptFrom.set(tabId, session);
    }
    for (const tabId of (stored == null ? void 0 : stored.kept) ?? []) {
      if (await getTab$1(tabId))
        this._kept.add(tabId);
    }
    if (!((_a = stored == null ? void 0 : stored.tabs) == null ? void 0 : _a.length) && !((_b = stored == null ? void 0 : stored.given) == null ? void 0 : _b.length))
      return;
    this._save();
    this._schedule();
    const lost = [...this._tabs.values()].filter((tab) => tab.project || tab.lostAt > now - BACK_MS).map((tab) => ({ ...tab }));
    for (const { tabId } of lost)
      void askFrames(tabId, watchTyping, true);
    for (const session of new Set(lost.map((tab) => tab.session))) {
      const own = lost.filter((tab) => tab.session === session);
      setTimeout(() => {
        const waiting = own.map(({ tabId, lostAt }) => [this._tabs.get(currentId(tabId)), lostAt]).filter(([tab, lostAt]) => (tab == null ? void 0 : tab.lostAt) === lostAt).map(([tab]) => tab);
        if (waiting.length)
          void this._startWaiting(waiting);
        else if (!this.ofSession(session).length)
          this.projects.letGivenGo(session);
      }, Math.min(BACK_MS, ...own.map((tab) => tab.graceMs)));
    }
  }
  _save() {
    this._listen(this._isUsed());
    const value = structuredClone({ tabs: [...this._tabs.values()], kept: [...this._kept], given: [...this._given], keptFrom: [...this._keptFrom] });
    return this._saving = this._saving.then(() => chrome.storage.local.set({ [STORE_KEY$2]: value })).catch((error) => debugLog("Error saving the tab list:", error));
  }
  _forget(tabId) {
    this._bornIn.delete(tabId);
    const known = [this._tabs, this._kept, this._given, this._keptFrom].map((list) => list.delete(tabId));
    if (known.includes(true))
      this._save();
  }
  // ─── Used by a connected session ─────────────────────────────────────────
  add(tabId, { session, graceMs, policy, project }) {
    const known = this._tabs.get(tabId);
    this._kept.delete(tabId);
    this._given.delete(tabId);
    this._keptFrom.delete(tabId);
    this._tabs.set(tabId, { session, graceMs, policy, ...project && { project }, tabId, groupId: (known == null ? void 0 : known.groupId) ?? NO_GROUP, openedAt: (known == null ? void 0 : known.openedAt) ?? Date.now(), ...(known == null ? void 0 : known.moving) && { moving: true } });
    this._save();
    this._schedule();
  }
  // The session that works in the tab, or that the tab waits for.
  driverOf(tabId) {
    var _a;
    const id = currentId(tabId);
    return (_a = this._tabs.get(id) ?? this._given.get(id)) == null ? void 0 : _a.session;
  }
  // Whether we are putting it into another group, or Chrome may still do so.
  isMoving(tabId) {
    var _a;
    const id = currentId(tabId);
    return !!((_a = this._tabs.get(id) ?? this._given.get(id)) == null ? void 0 : _a.moving);
  }
  // Whether a connected session has it.
  isTaken(tabId) {
    const record = this._tabs.get(tabId);
    const given = this._given.get(tabId);
    return record ? record.lostAt === void 0 : !!given && this.projects.isLive(given.session);
  }
  // The user gives a session one of their tabs. A lost session loses it that way.
  give(tabId, { session }) {
    if (this.isTaken(tabId))
      return;
    const known = this._tabs.get(tabId) ?? this._given.get(tabId);
    this._tabs.delete(tabId);
    this._kept.delete(tabId);
    this._keptFrom.delete(tabId);
    this._given.set(tabId, { session, groupId: (known == null ? void 0 : known.groupId) ?? NO_GROUP });
    this._save();
    this._schedule();
  }
  async givenTo(session) {
    const tabs = await Promise.all([...this._given].filter(([, given]) => given.session === session).map(([tabId]) => getTab$1(tabId)));
    return tabs.filter((tab) => !!tab);
  }
  // Whether the user gives the session a tab by putting it into its group. When several sessions are in there, nobody
  // can tell which one is meant.
  mayTake(tab, session) {
    const tabId = tab.id;
    if (this.driverOf(tabId) !== void 0 || this._isConnected(tabId) || this._bornIn.get(tabId) === tab.groupId || isOwnPage(tab))
      return false;
    const from = this._keptFrom.get(tabId);
    if (from !== void 0)
      return from === session;
    return [...this.projects.sessionsIn(tab.groupId)].every((other) => other === session);
  }
  setGroup(tabId, groupId) {
    const tab = this._tabs.get(tabId) ?? this._given.get(tabId);
    if (!tab || tab.groupId === groupId)
      return;
    tab.groupId = groupId;
    this._save();
  }
  // The tab is the user's: it is never closed, nor listed as left behind.
  keep(tabId) {
    const driver = this.driverOf(tabId);
    if (driver !== void 0)
      this._keptFrom.set(tabId, driver);
    this._given.delete(tabId);
    this._tabs.delete(tabId);
    this._kept.add(tabId);
    this._save();
  }
  has(tabId) {
    return this._tabs.has(tabId);
  }
  isWaiting(tabId) {
    var _a;
    return ((_a = this._tabs.get(tabId)) == null ? void 0 : _a.lostAt) !== void 0;
  }
  ofSession(session) {
    return [...this._tabs.values()].filter((t) => t.session === session).map((t) => t.tabId);
  }
  // The session's connection ended without `rech close`: its tabs start waiting. Only `own`, the ones this connection
  // had: the relay refuses a second connection of a session, and the first one goes on.
  // `groupId`: the session's group. A popup that Chrome had just created in it may not be recorded there yet, and would
  // look like one the user put somewhere.
  async lost(session, own, groupId) {
    await this.ready;
    const ids = new Set([...own].map(currentId));
    const tabs = [...this._tabs.values()].filter((t) => t.session === session && t.lostAt === void 0 && ids.has(t.tabId));
    for (const tab of tabs)
      tab.lostAt = Date.now();
    await Promise.all(tabs.filter((t) => t.groupId === NO_GROUP).map(async (record) => {
      var _a;
      if (groupId !== void 0 && ((_a = await getTab$1(record.tabId)) == null ? void 0 : _a.groupId) === groupId)
        record.groupId = groupId;
    }));
    this._save();
    this._schedule();
    await this._startWaiting(tabs);
  }
  // The connection ended while Chrome was putting this tab into its group. That looks like the user's doing.
  async lostWhileGrouping(tabId, session, groupId) {
    const tab = await getTab$1(tabId);
    if (!tab || tab.pinned || tab.groupId !== groupId || this._tabs.has(tab.id) && !this.isWaiting(tab.id))
      return;
    if (!this._tabs.has(tab.id))
      this.add(tab.id, session);
    const record = this._tabs.get(tab.id);
    record.lostAt ?? (record.lostAt = Date.now());
    record.groupId = groupId;
    this._save();
    this._schedule();
    await this._startWaiting([record]);
  }
  // The session was closed while its tabs were waiting. They close when their time is up, whatever a new session of
  // the same name does.
  async letGo(session) {
    await this.ready;
    for (const tab of this._tabs.values()) {
      if (tab.session === session && tab.lostAt !== void 0)
        tab.session = `${session}${LET_GO}`;
    }
    this._save();
  }
  // A lost session is back: its tabs that still answer, the last used first. One that the user typed in is
  // theirs. One that hangs, sleeps or shows a dialog would block the new connection: its time is up.
  // `again`: for the session it was only this extension that was away. It gets all that are there, whatever is in them, and the
  // user's tabs stay in its group.
  async takeBack(session, again = false) {
    await this.ready;
    const lost = [...this._tabs.values()].filter((t) => t.session === session && t.lostAt !== void 0 && !this._going.has(t.tabId)).map((t) => ({ ...t }));
    for (const { tabId } of lost) {
      const record = this._tabs.get(tabId);
      delete record.lostAt;
      delete record.blank;
    }
    this._save();
    const back = [];
    await Promise.all(lost.map(async (lostTab) => {
      const tab = await getTab$1(lostTab.tabId);
      const [answers, typedIn] = again ? [!!tab && !tab.discarded, false] : tab && !tab.discarded ? await Promise.all([askPage(lostTab.tabId, () => true), this._wasTypedIn(lostTab.tabId, lostTab.lostAt, ANSWER_MS$1)]) : [];
      const record = this._tabs.get(lostTab.tabId);
      if (answers && typedIn)
        await this._handOver(lostTab.tabId);
      else if (answers)
        back.push({ ...tab, id: tab.id });
      else if (record)
        Object.assign(record, { lostAt: lostTab.lostAt, graceMs: 0 });
    }));
    this._save();
    void this._sweep();
    if (!again) {
      this.projects.letGivenGo(session);
      await this._releaseOthers(lost);
    }
    return back.sort((a, b) => lastUsed(b) - lastUsed(a));
  }
  async close(tabIds, options, beforeTheLast) {
    return reportOf(await this._closeTabs(tabIds, options, beforeTheLast && ((outcomes) => beforeTheLast(reportOf(outcomes)))));
  }
  async _closeTabs(tabIds, options, beforeTheLast) {
    const outcomes = /* @__PURE__ */ new Map();
    const tabs = await Promise.all(tabIds.map(async (id) => {
      var _a;
      return { id, active: !!((_a = await getTab$1(id)) == null ? void 0 : _a.active) };
    }));
    tabs.sort((a, b) => Number(a.active) - Number(b.active));
    for (const [i, { id }] of tabs.entries()) {
      outcomes.set(id, await this._closeOne(id, tabIds, options, beforeTheLast && (async () => {
        const left = tabs.slice(i).map((tab) => [tab.id, "closed"]);
        const before = [...outcomes].map(([tabId, outcome]) => [tabId, outcome === "failed" ? "closed" : outcome]);
        await beforeTheLast(new Map([...before, ...left]));
      })));
    }
    for (const [id, outcome] of outcomes) {
      if (outcome === "failed" && !await getTab$1(id))
        outcomes.set(id, "closed");
    }
    return outcomes;
  }
  async _closeOne(id, all, options, beforeTheLast) {
    var _a, _b, _c;
    if (options.skipVisible && await this._isVisible(currentId(id)))
      return "visible";
    const reason = await ((_a = options.ask) == null ? void 0 : _a.call(options, id));
    if (reason)
      return reason;
    const policy = options.policy ?? ((_b = this._tabs.get(currentId(id))) == null ? void 0 : _b.policy) ?? "auto";
    const mustStay = await this._mustStay(currentId(id), all, policy);
    const tab = await getTab$1(id);
    if (!tab)
      return "closed";
    const tabId = tab.id;
    const reasonToStay = (current) => {
      var _a2;
      return this._kept.has(current.id) ? "theirs" : (_a2 = options.check) == null ? void 0 : _a2.call(options, current);
    };
    const stays = this._going.has(tabId) ? "theirs" : reasonToStay(tab);
    if (stays)
      return stays;
    this._going.add(tabId);
    try {
      if (mustStay)
        return ((_c = this._tabs.get(tabId)) == null ? void 0 : _c.blank) || await this._replaceWithBlank(tab, options.attached(tabId), policy) ? "blanked" : "failed";
      if (beforeTheLast && !(await chrome.tabs.query({})).some((other) => other.id !== tabId && !this._going.has(other.id))) {
        await beforeTheLast();
        if (options.skipVisible && await this._isVisible(currentId(tabId)))
          return "visible";
        const current = await getTab$1(tabId);
        const staysNow = current && reasonToStay(current);
        if (staysNow)
          return staysNow;
      }
      if (!await closeTab(tabId, options.attached(tabId)))
        return "failed";
      this._forget(tabId);
      return "closed";
    } finally {
      this._going.delete(tabId);
      this._going.delete(currentId(tabId));
    }
  }
  // A new tab takes its place. If we sent this one to about:blank, that page would be the extension's, and Chrome would close it
  // when the extension is reloaded.
  async _replaceWithBlank({ id, windowId, index, active }, attached, policy) {
    const record = this._tabs.get(id);
    const blank = await chrome.tabs.create({ windowId, index, active, url: "about:blank" }).catch(() => void 0);
    if (!blank)
      return false;
    if (!await closeTab(id, attached)) {
      await removeTab(blank.id, 2e3);
      return false;
    }
    if (policy === "keep-last")
      this._kept.add(blank.id);
    else if (record)
      this._tabs.set(blank.id, { ...record, tabId: blank.id, groupId: blank.groupId, lostAt: record.lostAt ?? Date.now(), blank: true });
    this._tabs.delete(id);
    this._save();
    return true;
  }
  // Until when a lost session can still come back for this tab.
  _waitsUntil(tabId) {
    const record = this._tabs.get(tabId);
    const until = (record == null ? void 0 : record.lostAt) === void 0 || record.session.endsWith(LET_GO) ? 0 : record.lostAt + record.graceMs;
    return until > Date.now() ? until : void 0;
  }
  // Whether no session has the tab and the user didn't take it over, by pinning it or putting it in a group.
  // `closingGroups` are those a restart of Chrome brought back.
  _isNobodys(tab, closingGroups) {
    const tabId = tab.id;
    if (tab.pinned || this._kept.has(tabId) || this._given.has(tabId) || this._isConnected(tabId))
      return false;
    const record = this._tabs.get(tabId);
    if (record)
      return record.lostAt !== void 0 && tab.groupId === record.groupId && !this._isComingBack(record.session);
    return tab.groupId === NO_GROUP || !!(closingGroups == null ? void 0 : closingGroups.has(tab.groupId));
  }
  // ─── Lost sessions ───────────────────────────────────────────────────────
  _onTabUpdated(tabId, change, tab) {
    const given = this._given.get(tabId);
    if (given && change.groupId !== void 0 && change.groupId !== given.groupId && !given.moving && !this.projects.isLive(given.session))
      this.keep(tabId);
    const record = this._tabs.get(tabId);
    if ((record == null ? void 0 : record.lostAt) === void 0)
      return;
    if (change.groupId !== void 0 && change.groupId !== record.groupId && !record.moving)
      this.keep(tabId);
    else if (change.url !== void 0 && !record.blank && tab.active && Date.now() > record.lostAt + LOAD_SETTLE_MS)
      void this._isLookedAt(tabId).then(async (looking) => looking && await this._handOver(tabId));
    else if (change.url !== void 0 && record.blank && change.url !== "about:blank")
      void this._handOver(tabId);
    else if (change.status === "complete")
      void askFrames(tabId, watchTyping, true);
  }
  async _handOver(tabId) {
    this.keep(tabId);
    await chrome.tabs.ungroup(tabId).catch(() => {
    });
  }
  async _startWaiting(tabs) {
    const inProjects = tabs.filter((t) => t.project);
    const alone = tabs.filter((t) => !t.project);
    for (const session of new Set(inProjects.map((t) => t.session)))
      this.projects.letGivenGo(session);
    await Promise.all([
      ...tabs.map((t) => askFrames(t.tabId, watchTyping, true)),
      ...inProjects.length ? [this.projects.toClosing(inProjects)] : [],
      ...[...new Set(alone.map((t) => t.groupId))].filter((groupId) => groupId !== NO_GROUP).map((groupId) => chrome.tabGroups.update(groupId, { ...CLOSING_GROUP }).catch(() => {
      }))
    ]);
    await this._releaseOthers(alone);
  }
  // A tab of the user's in a "closing" group is not closing.
  async _releaseOthers(waiting) {
    for (const [groupId, { project }] of new Map(waiting.map((t) => [t.groupId, t]))) {
      if (project && !await within(chrome.tabGroups.get(groupId).then(isClosingGroup, () => false), 2e3))
        continue;
      const tabs = groupId === NO_GROUP ? [] : await chrome.tabs.query({ groupId });
      const others = tabs.map((t) => t.id).filter((tabId) => !this._tabs.has(tabId));
      if (others.length)
        await chrome.tabs.ungroup(others).catch(() => {
        });
    }
  }
  // By the user, since the session was lost. Undefined when the page doesn't say in time. The page itself is
  // also asked alone, because one frame that hangs holds up the answer of all.
  async _wasTypedIn(tabId, lostAt, ms) {
    const typedAt = () => globalThis.rechTypedAt ?? 0;
    const [page, frames] = await Promise.all([false, true].map((allFrames) => askFrames(tabId, typedAt, allFrames, ms)));
    if (page || frames)
      return [...page ?? [], ...frames ?? []].some((at) => at > lostAt + TYPING_SETTLE_MS);
  }
  // The same, and the tab is the user's then, unless its session got it back meanwhile.
  async _tookOverByTyping(tabId, lostAt, ms) {
    var _a;
    const typedIn = await this._wasTypedIn(tabId, lostAt, ms);
    if (typedIn && ((_a = this._tabs.get(tabId)) == null ? void 0 : _a.lostAt) !== void 0)
      await this._handOver(tabId);
    return typedIn;
  }
  _schedule() {
    const tabs = [...this._tabs.values()];
    const waiting = tabs.filter((t) => t.lostAt !== void 0 && !t.blank);
    clearTimeout(this._timer);
    if (!waiting.length) {
      if (tabs.some((t) => t.lostAt === void 0))
        void chrome.alarms.create(ALARM$1, { delayInMinutes: 1 });
      else
        void chrome.alarms.clear(ALARM$1);
      return;
    }
    const next = Math.min(...waiting.map((t) => t.lostAt + t.graceMs).map((due) => due > this._sweptAt ? due : this._sweptAt + RETRY_MS$1));
    this._wake(Math.max(next - Date.now(), 0));
  }
  // The timer is exact but dies with the worker, which Chrome stops after 30 idle seconds. The alarm
  // wakes the worker again.
  _wake(ms) {
    ms = Math.min(ms, 2 ** 31 - 1);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => void this._sweep(), ms);
    void chrome.alarms.create(ALARM$1, { when: Date.now() + ms + 500 });
  }
  async _sweep() {
    await this.ready;
    this._sweeping ?? (this._sweeping = (async () => {
      this._sweptAt = Date.now();
      const due = [...this._tabs.values()].filter((t) => t.lostAt !== void 0 && Date.now() >= t.lostAt + t.graceMs);
      const hangs = /* @__PURE__ */ new Set();
      await Promise.all(due.map(async ({ tabId, lostAt }) => {
        if (await this._wasTypedIn(tabId, lostAt, PATIENCE_MS) === void 0)
          hangs.add(tabId);
      }));
      const usedAt = /* @__PURE__ */ new Map();
      for (const session of new Set(due.map((t) => t.session))) {
        await this.close(due.filter((t) => t.session === session).map((t) => t.tabId), {
          attached: () => false,
          ask: async (tabId) => {
            var _a;
            const now = await getTab$1(tabId);
            const lostAt = (_a = this._tabs.get(tabId)) == null ? void 0 : _a.lostAt;
            if (!now || lostAt === void 0)
              return "theirs";
            usedAt.set(now.id, lastUsed(now));
            const typedIn = await this._tookOverByTyping(tabId, lostAt, hangs.has(tabId) ? 1e3 : ANSWER_MS$1);
            if (typedIn)
              return "theirs";
            return typedIn === void 0 && !hangs.has(tabId) || await this._isLookedAt(tabId) ? "visible" : void 0;
          },
          check: (tab) => !this._isNobodys(tab) ? "theirs" : lastUsed(tab) !== usedAt.get(tab.id) ? "visible" : void 0
        });
      }
      const inUse = new Set([...this._tabs.values()].filter((t) => t.lostAt === void 0).map((t) => t.groupId));
      await this._releaseOthers(due.filter((t) => !inUse.has(t.groupId)));
    })().catch((error) => debugLog("Error closing the tabs of a lost session:", error)).finally(() => {
      this._sweeping = void 0;
      this._schedule();
    }));
    await this._sweeping;
  }
  async _isVisible(tabId, ms) {
    var _a;
    const tab = await getTab$1(tabId);
    if (!(tab == null ? void 0 : tab.active) || ((_a = await chrome.windows.get(tab.windowId).catch(() => void 0)) == null ? void 0 : _a.state) === "minimized")
      return false;
    return await askPage(tabId, () => document.visibilityState, ms) !== "hidden";
  }
  async _isLookedAt(tabId) {
    return await isInDevTools(tabId) || await this._isVisible(tabId) && await chrome.idle.queryState(AWAY_SECONDS) === "active";
  }
  // Whether closing this tab, the last of `closing`, breaks the policy.
  async _mustStay(tabId, closing, policy) {
    if (policy === "all")
      return false;
    if (policy === "keep-last") {
      const others = closing.filter((id) => currentId(id) !== tabId);
      return !(await Promise.all(others.map(getTab$1))).some((tab) => !!tab);
    }
    if ((await chrome.runtime.getPlatformInfo()).os === "mac")
      return false;
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
    return !windows.some((w) => {
      var _a;
      return (_a = w.tabs) == null ? void 0 : _a.some((t) => t.id !== tabId);
    });
  }
  // ─── Tabs left behind before there was a list ────────────────────────────
  // Tabs that provably came from rech and belong to no session: on the list and lost, or with this
  // extension's own connect page, or startPage(), as the first entry of their history. A tab the session
  // opened as a second one (`tab-new`) starts at about:blank, like any other, so it can't be told apart.
  // Reading a tab's history takes the debugger, so this runs only when rech asks for it.
  // `askingTabId` is rech's page that asks, and `behind` the tab it covers. With `close`, closes them.
  async leftovers(askingTabId, behind, close, beforeTheLast) {
    await this.ready;
    const closingGroups = new Set((await chrome.tabGroups.query(CLOSING_GROUP)).map((group) => group.id));
    const isNobodys = (tab) => this._isNobodys(tab, closingGroups);
    const isLeft = (tab) => !this._going.has(tab.id) && isNobodys(tab);
    const look = (tabId) => within(this._leftover(tabId, isLeft, behind), 5e3);
    const candidates = (await chrome.tabs.query({})).filter((tab) => tab.id !== void 0 && tab.id !== askingTabId && isLeft(tab));
    const usedAtStart = new Map(candidates.map((tab) => [tab.id, lastUsed(tab)]));
    const tabs = [];
    for (let i = 0; i < candidates.length; i += 8)
      tabs.push(...(await Promise.all(candidates.slice(i, i + 8).map((tab) => look(tab.id)))).filter((tab) => !!tab));
    tabs.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
    if (!close)
      return { tabs };
    const waits = (tabId) => close === "all" && this._waitsUntil(tabId) !== void 0;
    const asked2 = new Map(tabs.filter((tab) => close === "all" ? tab.closesAt === void 0 : close.includes(tab.id)).map((tab) => [tab.id, tab]));
    const picked = [...asked2.values()].filter((tab) => close !== "all" || !tab.inUse);
    const usedSince = (tab, before) => lastUsed(tab) !== usedAtStart.get(before.id);
    const resultOf = (outcomes) => {
      const all = new Map([...asked2.keys()].map((id) => [id, outcomes.get(id) ?? "visible"]));
      const found = [...asked2.values()].filter((tab) => all.get(tab.id) !== "theirs");
      return { tabs: found.map((tab) => ({ ...tab, closed: all.get(tab.id) === "closed" })), report: reportOf(all) };
    };
    return resultOf(await this._closeTabs(picked.map((tab) => tab.id), {
      attached: () => false,
      ask: async (tabId) => {
        const now = await look(tabId);
        if (now === null)
          return "theirs";
        return !now || now.inUse && !asked2.get(tabId).inUse ? "visible" : void 0;
      },
      check: (tab) => !isNobodys(tab) || waits(tab.id) ? "theirs" : usedSince(tab, picked.find(({ id }) => currentId(id) === tab.id)) ? "visible" : void 0
    }, beforeTheLast && ((outcomes) => beforeTheLast(resultOf(outcomes)))));
  }
  // What leftovers() says about a tab. Null if rech didn't open it, or if it is somebody's.
  async _leftover(id, isLeft, behind) {
    var _a;
    const tab = await getTab$1(id);
    if (!tab || !isLeft(tab))
      return null;
    const tabId = tab.id;
    const record = this._tabs.get(tabId);
    const openedAt = record ? record.openedAt : await connectPageTime(tab);
    if (openedAt === void 0)
      return null;
    const [typedIn, inUse] = await Promise.all([
      record && !tab.discarded ? this._tookOverByTyping(tabId, record.lostAt, 2e3) : false,
      isInDevTools(tabId).then((inDevTools) => inDevTools || this._isVisible(tabId, 2e3))
    ]);
    if (typedIn)
      return null;
    const own = !!((_a = tab.url) == null ? void 0 : _a.startsWith(chrome.runtime.getURL("")));
    return {
      id,
      url: own ? tab.url.replace(/[?#].*/, "") : tab.url ?? "",
      title: own ? "" : tab.title ?? "",
      openedAt: openedAt || void 0,
      lastUsedAt: lastUsed(tab) || void 0,
      // A page that doesn't say whether the user typed in it may be in use.
      inUse: id === behind || inUse || typedIn === void 0,
      closesAt: this._waitsUntil(tabId)
    };
  }
}
function reportOf(outcomes) {
  const count = (outcome) => [...outcomes.values()].filter((o) => o === outcome).length;
  return { total: outcomes.size - count("theirs"), closed: count("closed"), failed: count("failed"), visible: count("visible"), blanked: !!count("blanked") };
}
async function connectPageTime(tab) {
  var _a;
  const own = connectTime(tab.url);
  if (own !== void 0)
    return Date.now() > own + CONNECT_MS ? own : void 0;
  if (!tab.url || !/^(https?|file|about|data|blob):/.test(tab.url))
    return void 0;
  const target = { tabId: tab.id };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch {
    return void 0;
  }
  try {
    const history = await chrome.debugger.sendCommand(target, "Page.getNavigationHistory");
    const entries = (history == null ? void 0 : history.entries) ?? [];
    return entries.some((entry) => USER_TRANSITIONS.has(entry.transitionType)) ? void 0 : connectTime((_a = entries[0]) == null ? void 0 : _a.url);
  } catch {
    return void 0;
  } finally {
    await chrome.debugger.detach(target).catch(() => {
    });
  }
}
function connectTime(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "chrome-extension:" || url.host !== chrome.runtime.id)
      return void 0;
    if (url.pathname === "/session.html")
      return Number(url.searchParams.get("opened")) || 0;
    if (url.pathname !== "/connect.html" || !url.searchParams.get("mcpRelayUrl") || !/^[0-9a-f-]{36}$/.test(url.searchParams.get("attempt") ?? ""))
      return void 0;
    return Math.max(Number(url.searchParams.get("expires")) - CONNECT_MS, 0) || 0;
  } catch {
    return void 0;
  }
}
const workerVersion = () => "0.3.2";
const PLAYWRIGHT_GROUP_TITLE = "pw";
const NON_DEBUGGABLE_SCHEMES = ["chrome:", "edge:", "devtools:"];
const CONNECTED_BADGE = { text: "✓", color: "#4CAF50", title: "Connected to Playwright client" };
function isNonDebuggableUrl(url) {
  return !!url && NON_DEBUGGABLE_SCHEMES.some((s) => url.startsWith(s));
}
function urlDomain(url) {
  if (!url)
    return void 0;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:")
      return void 0;
    return u.hostname.replace(/^www\./, "").split(".")[0];
  } catch {
    return void 0;
  }
}
function groupTitle(clientName, seedUrl) {
  return (clientName || urlDomain(seedUrl) || PLAYWRIGHT_GROUP_TITLE).slice(0, MAX_GROUP_TITLE_LEN);
}
async function cleanupStalePlaywrightGroups(ownedTabs, isConnected) {
  try {
    await ownedTabs.ready;
    const groups = await chrome.tabGroups.query({ color: GROUP_COLOR });
    const tabsPerGroup = await Promise.all(groups.map((g) => chrome.tabs.query({ groupId: g.id })));
    const stale = tabsPerGroup.filter((tabs) => !tabs.some((tab) => ownedTabs.driverOf(tab.id) !== void 0));
    const tabIds = stale.flat().map((t) => t.id).filter((id) => id !== void 0 && !isConnected(id));
    if (tabIds.length)
      await chrome.tabs.ungroup(tabIds);
  } catch (error) {
    debugLog("Error cleaning up stale groups:", error);
  }
}
class ConnectedTabGroup {
  constructor(connection, selectedTabs, clientName, owner, _options = {}) {
    __publicField(this, "_connection");
    __publicField(this, "groupId", null);
    __publicField(this, "_groupTabIds", /* @__PURE__ */ new Set());
    __publicField(this, "_onTabUpdatedListener");
    __publicField(this, "_onTabRemovedListener");
    __publicField(this, "_onPageOpenedTabListener");
    __publicField(this, "title");
    __publicField(this, "_selectedTabIds");
    // The tabs this connection put on the list. Another connection of the same session has its own.
    __publicField(this, "_recorded", /* @__PURE__ */ new Set());
    __publicField(this, "closed", false);
    // One tab at a time: tabs that are attached together would each get a group of their own.
    __publicField(this, "_grouping", Promise.resolve());
    __publicField(this, "onclose");
    this.owner = owner;
    this._options = _options;
    const { waitingGroup } = _options;
    const project = owner == null ? void 0 : owner.session.project;
    this._connection = connection;
    this.title = groupTitle(clientName, selectedTabs[0].url);
    this._selectedTabIds = new Set(selectedTabs.map((tab) => tab.id));
    if (project) {
      owner.tabs.projects.join(this);
      connection.forwardsCreated = false;
    } else if (waitingGroup) {
      this.groupId = waitingGroup.id;
      this._groupTabIds = new Set([...selectedTabs.filter((tab) => tab.groupId === waitingGroup.id), ...waitingGroup.theirs].map((tab) => tab.id));
      void retryOnDrag(() => this._endWaiting(waitingGroup.id)).catch((error) => debugLog("Error updating the group:", error));
    }
    this._connection.onclose = () => this._onConnectionClose();
    this._connection.isOurGroup = (groupId) => groupId === this.groupId;
    this._connection.ontabcreated = (tabId) => this._recordTab(tabId);
    this._connection.ontabattached = (tabId) => this._onTabAttached(tabId);
    this._connection.ontabdetached = (tabId) => this._onTabDetached(tabId);
    this._connection.ondownload = (tabId, download) => this._onDownload(tabId, download);
    this._onTabUpdatedListener = this._onTabUpdated.bind(this);
    this._onTabRemovedListener = this._onTabRemoved.bind(this);
    this._onPageOpenedTabListener = this._onPageOpenedTab.bind(this);
    chrome.tabs.onUpdated.addListener(this._onTabUpdatedListener);
    chrome.tabs.onRemoved.addListener(this._onTabRemovedListener);
    for (const tab of selectedTabs) {
      if (!_options.pickedByUser)
        this._recordTab(tab.id);
      else if (project)
        owner.tabs.give(tab.id, owner.session);
      this._connection.attachTab(tab);
    }
    for (const tab of (waitingGroup == null ? void 0 : waitingGroup.theirs) ?? []) {
      if (project && owner.tabs.driverOf(tab.id) !== owner.session.session)
        continue;
      if (!isNonDebuggableUrl(tab.url))
        this._connection.attachTab(tab);
      else if (project)
        this._addToGroup(tab.id);
    }
    if (this.owner || _options.frontTabs)
      chrome.webNavigation.onCreatedNavigationTarget.addListener(this._onPageOpenedTabListener);
    this._connection.oncommand = (method, params) => this._onCommand(method, params);
    if (!this.owner) {
      this._connection.didInitialize();
      return;
    }
    this._connection.didInitialize([{
      version: workerVersion(),
      graceMs: this.owner.session.graceMs,
      tookBack: _options.tookBack ? selectedTabs.length : 0
    }]);
  }
  static async waitingFor(tabs, ownedTabs, session) {
    var _a;
    if (session == null ? void 0 : session.project) {
      const theirs = await ownedTabs.givenTo(session.session);
      return tabs.length && theirs.length ? { id: theirs[0].groupId, theirs } : void 0;
    }
    const id = (_a = tabs.find((tab) => tab.groupId > -1)) == null ? void 0 : _a.groupId;
    if (id === void 0)
      return void 0;
    if ([...ownedTabs.projects.sessionsIn(id)].some((other) => other !== (session == null ? void 0 : session.session)))
      return void 0;
    return { id, theirs: (await chrome.tabs.query({ groupId: id })).filter((tab) => ownedTabs.driverOf(tab.id) === void 0) };
  }
  // Only a session of rech's is in a project.
  get session() {
    return this.owner.session;
  }
  async _onCommand(method, params) {
    if (method === "rechrome.link" && this._options.takeLink)
      return await this._options.takeLink(params);
    if (method === "rechrome.endTabs" && this.owner)
      return await this._endTabs(this.owner, params);
    throw new Error(`Unknown method: ${method}`);
  }
  async _endTabs({ tabs, session }, params) {
    const tabIds = tabs.ofSession(session.session);
    const yours = [...this._groupTabIds].filter((tabId) => !tabs.has(tabId)).length;
    if (params.keep) {
      this._recorded.clear();
      for (const tabId of tabIds)
        tabs.keep(tabId);
      return { total: tabIds.length, closed: 0, failed: 0, visible: 0, blanked: false, yours, kept: tabIds.length };
    }
    this._connection.keepOpen = true;
    try {
      const report = await answerInTime(this._connection, (beforeTheLast) => tabs.close(tabIds, {
        attached: (tabId) => this._connection.attachedTabs.has(tabId),
        policy: params.policy,
        skipVisible: params.skipVisible,
        // The connection may end before this is done, and the session may open again and take back what is left.
        check: (tab) => this.closed && !tabs.isWaiting(tab.id) ? "theirs" : void 0
      }, beforeTheLast));
      return { ...report, yours, kept: 0 };
    } finally {
      this._connection.keepOpen = false;
      setTimeout(() => {
        if (!this._connection.attachedTabs.size)
          this.close("closed by command");
      }, 2e3);
    }
  }
  // The user disconnected on the status page: what is open is theirs to keep.
  keepTabs() {
    var _a, _b;
    this._recorded.clear();
    for (const tabId of ((_a = this.owner) == null ? void 0 : _a.tabs.ofSession(this.owner.session.session)) ?? [])
      (_b = this.owner) == null ? void 0 : _b.tabs.keep(tabId);
  }
  connectedTabIds() {
    return [...this._groupTabIds];
  }
  // Whether the session gets its tabs back after a reload of the extension. One that the user picked isn't on the list.
  get comesBack() {
    return !this._options.pickedByUser && !!this._recorded.size;
  }
  // Whether this client has the tab. Unlike connectedTabIds(), from the start: attaching and grouping take a moment.
  holds(tabId) {
    return this._selectedTabIds.has(tabId) || this._groupTabIds.has(tabId) || this._connection.attachedTabs.has(tabId);
  }
  close(reason) {
    this._connection.close(reason);
  }
  _recordTab(tabId) {
    if (!this.owner)
      return;
    this._recorded.add(tabId);
    this.owner.tabs.add(tabId, this.owner.session);
    if (this._groupTabIds.has(tabId))
      this.owner.tabs.setGroup(tabId, this.groupId);
    if (this.closed)
      void this.owner.tabs.lost(this.owner.session.session, [tabId], this.groupId ?? void 0);
  }
  // A page opened a tab: a popup, or a link with target=_blank. Chrome puts it in the page's own group,
  // so it looks like one the user dragged in, and names the tab in front as its opener, so only this
  // event says where it came from.
  _onPageOpenedTab({ sourceTabId, tabId, url }) {
    var _a;
    const { owner, _connection: { attachedTabs, isActing } } = this;
    const project = owner == null ? void 0 : owner.session.project;
    if (!attachedTabs.has(sourceTabId) && !(project && owner.tabs.driverOf(sourceTabId) === owner.session.session && !owner.tabs.isWaiting(sourceTabId)))
      return;
    if (project) {
      if (!isActing)
        owner.tabs.give(tabId, owner.session);
      void this._attachOpened(tabId);
    }
    if (!isActing)
      return;
    void this._onTabForDownload(sourceTabId, tabId, url);
    this._recordTab(tabId);
    if (!project)
      void this._noticeGroup(tabId);
    void ((_a = this._options.frontTabs) == null ? void 0 : _a.giveBack(tabId, sourceTabId));
  }
  async _attachOpened(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => void 0);
    if (!tab || this.closed || isOwnPage(tab) || this.owner.tabs.driverOf(tabId) !== this.session.session)
      return;
    if (isNonDebuggableUrl(tab.url))
      this._addToGroup(tabId);
    else
      this._connection.attachTab(tab);
  }
  // Playwright gets a file from the browser itself, which an extension can't have. So the client is told where Chrome puts it.
  _onDownload(tabId, download) {
    const { downloads } = this._options;
    if (!downloads)
      return;
    void this._tellDownload(tabId, download, downloads.ofTab(tabId, download.url).then((id) => downloads.fileOf(id, () => this.closed)));
  }
  async _onTabForDownload(sourceTabId, tabId, url) {
    const { downloads } = this._options;
    const id = await (downloads == null ? void 0 : downloads.ofNewTab(tabId, url));
    if (!downloads || id === void 0)
      return;
    const suggestedFilename = await downloads.nameOf(id, () => this.closed).catch(() => "download");
    await this._tellDownload(sourceTabId, { guid: crypto.randomUUID(), url, suggestedFilename }, downloads.fileOf(id, () => this.closed));
  }
  async _tellDownload(tabId, download, file) {
    this._connection.notify("rechrome.downloadStarted", { tabId, ...download });
    const end = await file.then((path) => ({ path }), (error) => ({ error: error.message }));
    this._connection.notify("rechrome.downloadEnded", { guid: download.guid, ...end });
  }
  // A tab that Chrome creates right in the group need not get an event about it, or got it before it was recorded.
  async _noticeGroup(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => void 0);
    if (tab && !this.closed && this.groupId !== null && tab.groupId === this.groupId && !this._groupTabIds.has(tabId))
      this._onTabGroupChanged(tabId, tab);
  }
  _onTabUpdated(tabId, changeInfo, tab) {
    if (changeInfo.groupId !== void 0)
      this._onTabGroupChanged(tabId, tab);
    if (changeInfo.url === void 0)
      return;
    if (this._connection.attachedTabs.has(tabId))
      void this._updateBadge(tabId, CONNECTED_BADGE);
    else if (this._groupTabIds.has(tabId) && !isNonDebuggableUrl(changeInfo.url))
      this._connection.attachTab(tab);
  }
  // Single entry point for group membership changes, whether the user dragged
  // or we grouped the tab ourselves. Attaches on entry (if debuggable) and
  // detaches on exit; a chrome:// tab stays in the group until it navigates
  // (handled in _onTabUpdated).
  _onTabGroupChanged(tabId, tab) {
    var _a, _b;
    const inOurGroup = this.groupId !== null && tab.groupId === this.groupId;
    const wasInGroup = this._groupTabIds.has(tabId);
    if (inOurGroup === wasInGroup)
      return;
    if (inOurGroup) {
      if (this.owner && !this._mayEnter(this.owner, tab))
        return;
      this._groupTabIds.add(tabId);
      (_a = this.owner) == null ? void 0 : _a.tabs.setGroup(tabId, tab.groupId);
      if (!isNonDebuggableUrl(tab.url))
        this._connection.attachTab(tab);
    } else {
      this._groupTabIds.delete(tabId);
      if (((_b = this.owner) == null ? void 0 : _b.session.project) && tab.groupId > -1 && this.owner.tabs.isMoving(tabId))
        this._addToGroup(tabId);
      else
        void this._onTabLeftGroup(tabId);
    }
  }
  // rechrome: no session gets the tab of another one because it is in its group.
  _mayEnter({ tabs, session }, tab) {
    if (session.project && tabs.mayTake(tab, session.session))
      tabs.give(tab.id, session);
    const driver = tabs.driverOf(tab.id);
    return driver === session.session || driver === void 0 && !session.project;
  }
  // rechrome: Chrome also takes a tab out of its group when it closes it. The tab is gone by now then,
  // and the debugger's detach event reports it.
  async _onTabLeftGroup(tabId) {
    if (!await chrome.tabs.get(tabId).catch(() => void 0) || this._groupTabIds.has(tabId))
      return;
    this._letGo(tabId);
  }
  // The user took the tab.
  _letGo(tabId) {
    var _a, _b, _c, _d;
    this._recorded.delete(tabId);
    if ((_a = this.owner) == null ? void 0 : _a.session.project)
      this._selectedTabIds.delete(tabId);
    if ([void 0, (_b = this.owner) == null ? void 0 : _b.session.session].includes((_c = this.owner) == null ? void 0 : _c.tabs.driverOf(tabId)))
      (_d = this.owner) == null ? void 0 : _d.tabs.keep(tabId);
    if (this._connection.attachedTabs.has(tabId))
      this._connection.detachTab(tabId);
  }
  _onTabRemoved(tabId) {
    this._recorded.delete(tabId);
    this._groupTabIds.delete(tabId);
  }
  _onTabAttached(tabId) {
    void this._updateBadge(tabId, CONNECTED_BADGE);
    this._addToGroup(tabId);
  }
  _addToGroup(tabId) {
    this._grouping = this._grouping.then(() => {
      var _a;
      return ((_a = this.owner) == null ? void 0 : _a.session.project) ? this._addTabToProject(this.owner, tabId) : this._addTabToGroup(tabId);
    });
  }
  // The debugger detached (drag-out, tab close, or external action). Clear the
  // badge but leave the tab in the group — the user's intent is still there,
  // and a subsequent navigation will re-attach via _onTabUpdated.
  _onTabDetached(tabId) {
    void this._updateBadge(tabId, { text: "" });
  }
  _onConnectionClose() {
    var _a, _b, _c, _d, _e;
    this.closed = true;
    chrome.tabs.onUpdated.removeListener(this._onTabUpdatedListener);
    chrome.tabs.onRemoved.removeListener(this._onTabRemovedListener);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(this._onPageOpenedTabListener);
    const groupTabs = [...this._groupTabIds].filter((tabId) => {
      var _a2;
      return !((_a2 = this.owner) == null ? void 0 : _a2.tabs.has(tabId));
    });
    for (const tabId of groupTabs)
      (_a = this.owner) == null ? void 0 : _a.tabs.keep(tabId);
    this._groupTabIds.clear();
    if ((_b = this.owner) == null ? void 0 : _b.session.project)
      this.owner.tabs.projects.leave(this);
    void ((_c = this.owner) == null ? void 0 : _c.tabs.lost(this.owner.session.session, this._recorded, this.groupId ?? void 0));
    if (groupTabs.length && !((_d = this.owner) == null ? void 0 : _d.session.project)) {
      retryOnDrag(() => chrome.tabs.ungroup(groupTabs)).catch((error) => {
        debugLog("Error ungrouping tabs on close:", error);
      });
    }
    (_e = this.onclose) == null ? void 0 : _e.call(this);
  }
  async _endWaiting(groupId) {
    if (isClosingGroup(await chrome.tabGroups.get(groupId)))
      await chrome.tabGroups.update(groupId, { color: GROUP_COLOR, title: this.title });
  }
  async _updateBadge(tabId, { text, color, title }) {
    try {
      await Promise.all([
        chrome.action.setBadgeText({ tabId, text }),
        chrome.action.setTitle({ tabId, title: title || "" }),
        color ? chrome.action.setBadgeBackgroundColor({ tabId, color }) : Promise.resolve()
      ]);
    } catch (error) {
    }
  }
  async _addTabToProject({ tabs }, tabId) {
    if (this.closed || this._groupTabIds.has(tabId))
      return;
    const place = await tabs.projects.put(this, tabId);
    if (this.closed)
      return;
    if (place === "in")
      this._groupTabIds.add(tabId);
    else if (place === "theirs")
      this._letGo(tabId);
    else if (place === "out")
      setTimeout(() => void this._addTabToProject({ tabs }, tabId), 5e3);
  }
  // Moves an already-attached tab into our Chrome tab group, creating it on
  // first use. `_groupTabIds` is updated after the await so an onUpdated event
  // that arrives concurrently (`groupId` still null, wasInGroup still false)
  // becomes a harmless no-op rather than taking the drag-out branch.
  async _addTabToGroup(tabId) {
    var _a;
    if (this.closed || this._groupTabIds.has(tabId))
      return;
    try {
      const isNew = this.groupId === null;
      await retryOnDrag(async () => {
        if (this.groupId === null) {
          const { windowId } = await chrome.tabs.get(tabId);
          this.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
          await chrome.tabGroups.update(this.groupId, { color: GROUP_COLOR, title: this.title });
        } else {
          await chrome.tabs.group({ groupId: this.groupId, tabIds: [tabId] });
        }
      });
      if (this.closed && this._recorded.has(tabId)) {
        await this.owner.tabs.lostWhileGrouping(tabId, this.owner.session, this.groupId);
        return;
      }
      this._groupTabIds.add(tabId);
      (_a = this.owner) == null ? void 0 : _a.tabs.setGroup(tabId, this.groupId);
      for (const tab of isNew ? await chrome.tabs.query({ groupId: this.groupId }) : []) {
        if (!this.closed)
          this._onTabGroupChanged(tab.id, tab);
      }
    } catch (error) {
      debugLog("Error adding tab to group:", error);
    }
  }
}
const EXPECT_MS = 1e4;
const ASK_MS = 2e4;
const HELD_BACK = ["file", "url", "content", "uncommon", "host", "unwanted", "accountCompromise", "promptForScanning", "promptForLocalPasswordScanning"];
function question(item) {
  if (!item.filename)
    return "where to save it";
  if (item.totalBytes > 0 && item.bytesReceived === item.totalBytes && !/^async/.test(item.danger))
    return "whether to keep it";
}
class Downloads {
  constructor(_expectMs = EXPECT_MS, _askMs = ASK_MS) {
    __publicField(this, "_expected", []);
    __publicField(this, "_watchers", /* @__PURE__ */ new Set());
    this._expectMs = _expectMs;
    this._askMs = _askMs;
    const onChange = (id) => this._watchers.forEach((watcher) => watcher(id));
    chrome.downloads.onCreated.addListener((item) => {
      const index = this._expected.findIndex((expected) => expected.isIt(item));
      if (index !== -1)
        this._expected.splice(index, 1)[0].found(item.id);
    });
    chrome.downloads.onChanged.addListener(({ id }) => onChange(id));
    chrome.downloads.onErased.addListener(onChange);
  }
  /** The download that a tab's event has just announced. */
  async ofTab(tabId, finalUrl) {
    this._expected = this._expected.filter((expected) => expected.newTab !== tabId);
    const id = await this._next({ isIt: (item) => item.finalUrl === finalUrl });
    if (id === void 0)
      throw new Error("Chrome does not have it in its list of downloads");
    return id;
  }
  /** The download that a tab was opened for, if it was. */
  async ofNewTab(tabId, url) {
    return await this._next({ newTab: tabId, isIt: (item) => item.url === url });
  }
  /** What Chrome calls the file. */
  async nameOf(id, isOver) {
    return (await this._when(id, (item) => !!item.filename, isOver)).filename.split(/[\\/]/).pop();
  }
  /** Where the file is, once it is complete. */
  async fileOf(id, isOver) {
    return (await this._when(id, (item) => item.state === "complete", isOver)).filename;
  }
  _next(expected) {
    return new Promise((resolve) => {
      const entry = { ...expected, found: resolve };
      this._expected.push(entry);
      setTimeout(() => {
        this._expected = this._expected.filter((other) => other !== entry);
        resolve(void 0);
      }, this._expectMs);
    });
  }
  async _when(id, isTrue, isOver) {
    let asksSince;
    while (!isOver()) {
      const changed = this._change(id);
      const [item] = await chrome.downloads.search({ id });
      if (!item)
        throw new Error("it was removed from the list of downloads in Chrome");
      if (item.state === "interrupted")
        throw new Error(item.error === "USER_CANCELED" ? "it was canceled in Chrome" : `Chrome could not finish it (${item.error})`);
      if (isTrue(item))
        return item;
      if (HELD_BACK.includes(item.danger))
        throw new Error("Chrome takes it for dangerous and asks on its screen whether to keep it");
      const asks = question(item);
      asksSince = asks ? asksSince ?? Date.now() : void 0;
      if (Date.now() >= asksSince + this._askMs)
        throw new Error(`Chrome asks on its screen ${asks}`);
      await changed;
    }
    throw new Error("the session has ended");
  }
  /** Something about this download changes, or a second has gone by. */
  _change(id) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this._watchers.delete(watcher);
        resolve();
      };
      const watcher = (changed) => changed === id && done();
      const timer = setTimeout(done, 1e3);
      this._watchers.add(watcher);
    });
  }
}
const STORE_KEY$1 = "rechFrontTabs";
const REMEMBER = 10;
const RESTORE_MS = 3e4;
const getTab = (tabId) => chrome.tabs.get(tabId).catch(() => void 0);
const isConnectPage = (tab) => [tab.url, tab.pendingUrl].some((url) => url == null ? void 0 : url.startsWith(chrome.runtime.getURL("connect.html")));
class FrontTabs {
  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor() {
    // By window, the latest first.
    __publicField(this, "_fronts", /* @__PURE__ */ new Map());
    // By tab: it comes up by itself once. After that, it is in front because the user went to it.
    __publicField(this, "_givenBack", /* @__PURE__ */ new Map());
    // Those that are just doing so. Chrome says they are in front, but the user didn't go there.
    __publicField(this, "_comingUp", /* @__PURE__ */ new Set());
    // One event after the other, in the order Chrome sent them.
    __publicField(this, "_queue");
    chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
      if (!this._comingUp.has(tabId))
        this._then(() => this._cameToFront(tabId, windowId));
    });
    chrome.tabs.onReplaced.addListener((added, removed) => this._then(() => {
      for (const [windowId, tabs] of this._fronts)
        this._fronts.set(windowId, tabs.map((tabId) => tabId === removed ? added : tabId));
      return true;
    }));
    chrome.windows.onRemoved.addListener((windowId) => this._then(() => this._fronts.delete(windowId)));
    this._queue = this._load().catch((error) => debugLog("Error reading the tabs in front:", error));
  }
  async _load() {
    const [stored, active] = await Promise.all([chrome.storage.session.get(STORE_KEY$1), chrome.tabs.query({ active: true })]);
    for (const [windowId, tabs] of stored[STORE_KEY$1] ?? [])
      this._fronts.set(windowId, tabs);
    for (const { id, windowId } of active) {
      if (id !== void 0 && !this._fronts.has(windowId))
        this._fronts.set(windowId, [id]);
    }
  }
  _then(change) {
    this._queue = this._queue.then(async () => {
      if (change())
        await chrome.storage.session.set({ [STORE_KEY$1]: [...this._fronts] });
    }).catch((error) => debugLog("Error keeping the tabs in front:", error));
  }
  _cameToFront(tabId, windowId) {
    const tabs = this._fronts.get(windowId) ?? [];
    if (tabs[0] === tabId)
      return false;
    this._fronts.set(windowId, [tabId, ...tabs.filter((id) => id !== tabId)].slice(0, REMEMBER));
    return true;
  }
  // The tab the user had in front until this one came up in its window.
  async before(tabId) {
    var _a;
    await this._queue;
    const windowId = (_a = await getTab(tabId)) == null ? void 0 : _a.windowId;
    for (const id of this._fronts.get(windowId) ?? []) {
      const other = id === tabId ? void 0 : await getTab(id);
      if (other && other.windowId === windowId && !isConnectPage(other))
        return id;
    }
  }
  // `tabId` came up by itself: puts the tab in front again that was there before, except when that is `unless`.
  giveBack(tabId, unless) {
    let done = this._givenBack.get(tabId);
    if (!done) {
      this._comingUp.add(tabId);
      done = this._giveBack(tabId, unless).finally(() => this._comingUp.delete(tabId));
      this._givenBack.set(tabId, done);
    }
    return done;
  }
  async _giveBack(tabId, unless) {
    var _a;
    const before = await this.before(tabId);
    if (before !== void 0 && before !== unless && ((_a = await getTab(tabId)) == null ? void 0 : _a.active))
      await chrome.tabs.update(before, { active: true }).catch(() => {
      });
    const tab = await getTab(tabId);
    this._then(() => (tab == null ? void 0 : tab.active) ? this._cameToFront(tabId, tab.windowId) : this._forget(tabId));
  }
  // The extension opened a window for this tab, the profile's first one. If the user goes on where they left off, Chrome
  // adds their tabs from last time to it, but leaves the one in front that is there. This puts theirs in front again.
  giveWay({ id, windowId }, openedAt) {
    const look = async () => {
      const tabs = await chrome.tabs.query({ windowId });
      const [theirs] = tabs.filter((tab) => lastUsed(tab) && lastUsed(tab) < openedAt).sort((a, b) => lastUsed(b) - lastUsed(a));
      if (!theirs)
        return;
      stop();
      if (tabs.some((tab) => tab.id === id && tab.active))
        await chrome.tabs.update(theirs.id, { active: true });
    };
    const lookAgain = () => void look().catch((error) => debugLog("Error looking for the tabs from last time:", error));
    const stop = () => {
      clearTimeout(timer);
      chrome.tabs.onCreated.removeListener(lookAgain);
    };
    const timer = setTimeout(stop, RESTORE_MS);
    chrome.tabs.onCreated.addListener(lookAgain);
    lookAgain();
  }
  _forget(tabId) {
    for (const [windowId, tabs] of this._fronts)
      this._fronts.set(windowId, tabs.filter((id) => id !== tabId));
    return true;
  }
}
let asked;
let last = Promise.resolve();
function inTurn(task) {
  const result = last.then(task);
  last = result.catch(() => {
  });
  return result;
}
async function open(reason, justification) {
  if (await chrome.offscreen.hasDocument())
    return false;
  await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: [reason], justification });
  return true;
}
function keepPriority() {
  return asked ?? (asked = inTurn(async () => {
    await open("WORKERS", "Keeps the connection to the rech daemon while the computer is busy.");
  }).catch((error) => {
    debugLog("Error keeping the priority:", error);
    asked = void 0;
  }));
}
function ensureToken() {
  return inTurn(async () => {
    if (await open("LOCAL_STORAGE", "Makes the token with which programs on this computer connect.") && !asked)
      await chrome.offscreen.closeDocument();
  }).catch((error) => {
    debugLog("Error making the token:", error);
  });
}
const STORE_KEY = "rechLinks";
const RELOAD_KEY = "rechReloadedFor";
const PROOF_KEY = "rechProof";
const ALARM = "rechLinks";
const KEEPALIVE_MS = 2e4;
const ANSWER_MS = 5e3;
const RETRY_MS = [500, 1e3, 2e3, 4e3, 8e3];
const ALARM_MINUTES = 0.125;
const AWAY_ALARM_MINUTES = 5;
const AWAY_MS = 10 * 6e4;
const FORGET_MS = 30 * 24 * 60 * 6e4;
const MAX_LINKS = 4;
const UNKNOWN_KEY = 4401;
const isLink = (link) => /^[\w-]{8,64}$/.test(link == null ? void 0 : link.id) && /^[\w-]{32,128}$/.test(link == null ? void 0 : link.key) && /^ws:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}\/link$/.test(link == null ? void 0 : link.url);
async function sign(link, what, parts) {
  const bytes = (text) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey("raw", bytes(link.key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, bytes(["rech-link", what, link.id, link.url, ...parts].join("\n")));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
class DaemonLinks {
  // `_open` starts the session that a connect page with this address would start. If it needs a window for that and
  // there is none, it says so, unless it may open the first one. `_inTheWay`: why the extension can't reload now. That
  // ends every connection, and only these sessions come back after it. `_getReady`: what has to be done before
  // that. It returns how to undo it, if the extension doesn't reload after all.
  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor(_open, _inTheWay, _getReady = async () => {
  }) {
    __publicField(this, "_links", []);
    // The connections, also those that are not up yet. By link id.
    __publicField(this, "_sockets", /* @__PURE__ */ new Map());
    __publicField(this, "_retries", /* @__PURE__ */ new Map());
    __publicField(this, "_ready");
    // Whether this worker runs because the daemon had the extension reloaded: every client is one of rech's then.
    __publicField(this, "afterUpdate");
    this._open = _open;
    this._inTheWay = _inTheWay;
    this._getReady = _getReady;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM)
        void this._ready.then(() => this._links.forEach((link) => this._connect(link)));
    });
    chrome.runtime.onStartup.addListener(() => {
    });
    chrome.runtime.onInstalled.addListener(() => {
    });
    this.afterUpdate = this._reloadedFor().then((version) => version === workerVersion()).catch(() => false);
    this._ready = this._load().catch((error) => debugLog("Error reading the links:", error));
  }
  async _load() {
    const stored = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY];
    this._links = (Array.isArray(stored) ? stored : []).filter(isLink);
    this._links.forEach((link) => this._connect(link));
    this._setAlarm();
    if (await this.afterUpdate)
      await chrome.storage.local.remove(RELOAD_KEY);
  }
  _save() {
    void chrome.storage.local.set({ [STORE_KEY]: this._links }).catch((error) => debugLog("Error keeping the links:", error));
    this._setAlarm();
  }
  _setAlarm() {
    if (!this._links.length) {
      void chrome.alarms.clear(ALARM);
      return;
    }
    const isAway = this._links.every((link) => link.lostAt && Date.now() > link.lostAt + AWAY_MS);
    void chrome.alarms.create(ALARM, { periodInMinutes: isAway ? AWAY_ALARM_MINUTES : ALARM_MINUTES });
  }
  // A session's relay says where its daemon is. The relay was let in with the extension's token.
  async add(link) {
    await this._ready;
    if (!isLink(link))
      throw new Error("Not a link");
    const { id, url, key } = link;
    const known = this._links.find((other) => other.id === id);
    if ((known == null ? void 0 : known.url) === url && known.key === key) {
      this._connect(known);
      return;
    }
    this._drop(id);
    this._links.slice(MAX_LINKS - 1).forEach((link2) => this._drop(link2.id));
    this._links = [{ id, url, key }, ...this._links];
    this._save();
    this._connect(this._links[0]);
  }
  // The user made a new token: whoever had the old one is out, over the links as well.
  async clear() {
    await this._ready;
    for (const { id } of this._links)
      this._drop(id);
    this._save();
  }
  _drop(id) {
    this._links = this._links.filter((link) => link.id !== id);
    this._retries.delete(id);
    const socket = this._sockets.get(id);
    this._sockets.delete(id);
    socket == null ? void 0 : socket.close();
  }
  _connect(link) {
    if (this._sockets.has(link.id) || !this._links.includes(link))
      return;
    let socket;
    try {
      socket = new WebSocket(link.url);
    } catch (error) {
      debugLog("Error connecting to the daemon:", error);
      return;
    }
    this._sockets.set(link.id, socket);
    const mine = crypto.randomUUID();
    let isUp = false;
    let theirs = "";
    const answered = /* @__PURE__ */ new Set();
    const tooLate = setTimeout(() => socket.close(), ANSWER_MS);
    const keepAlive = setInterval(() => isUp && socket.send(JSON.stringify({ method: "ping" })), KEEPALIVE_MS);
    const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
    socket.onopen = () => send({ method: "hello", params: { id: link.id, nonce: mine, version: workerVersion(), manifest: chrome.runtime.getManifest().version } });
    socket.onmessage = async (event) => {
      const message = JSON.parse(event.data);
      if (!isUp) {
        const { nonce, signature } = message.params ?? {};
        if (message.method !== "hello" || typeof nonce !== "string" || signature !== await sign(link, "daemon", [mine, nonce])) {
          debugLog("Whoever answers at the address of the daemon is not the daemon");
          socket.close();
          return;
        }
        isUp = true;
        theirs = nonce;
        void keepPriority();
        clearTimeout(tooLate);
        send({ method: "ready", params: { signature: await sign(link, "extension", [nonce, mine]) } });
        this._retries.delete(link.id);
        if (link.lostAt) {
          delete link.lostAt;
          this._save();
        }
        return;
      }
      if (typeof message.request !== "string" || message.signature !== await sign(link, "request", [mine, theirs, message.request])) {
        debugLog("Somebody sits between the daemon and this extension");
        socket.close();
        return;
      }
      const { id, method, params } = JSON.parse(message.request);
      if (answered.has(id) || this._sockets.get(link.id) !== socket)
        return;
      answered.add(id);
      try {
        send({ id, result: await this._do(method, params) });
      } catch (error) {
        send({ id, error: error.message });
      }
    };
    socket.onclose = (event) => {
      clearTimeout(tooLate);
      clearInterval(keepAlive);
      if (this._sockets.get(link.id) !== socket)
        return;
      this._sockets.delete(link.id);
      this._onLost(link, event.code);
    };
  }
  async _do(method, params) {
    if (method === "open")
      return await this._open(params.url, { firstWindow: params.firstWindow === true, again: params.again === true });
    if (method === "prove")
      await chrome.storage.local.set({ [PROOF_KEY]: params.proof });
    else if (method === "reload")
      await this._reload(params.version, params.sessions ?? [], params.until);
    else
      throw new Error(`Unknown method: ${method}`);
    return {};
  }
  async _reloadedFor() {
    return (await chrome.storage.local.get(RELOAD_KEY))[RELOAD_KEY];
  }
  // Until `until`, the sessions have their commands wait for it.
  async _reload(version, sessions, until = Infinity) {
    var _a;
    if (version === workerVersion())
      throw new Error(`Version ${version} is running`);
    const { version: inFolder, minimum_chrome_version: chromeNeeded } = await (await fetch(chrome.runtime.getURL("manifest.json"))).json();
    if (inFolder !== version)
      throw new Error(`Version ${inFolder} is in the folder`);
    if (parseInt(chromeNeeded, 10) > Number((_a = navigator.userAgent.match(/Chrome\/(\d+)/)) == null ? void 0 : _a[1]))
      throw new Error(`Version ${version} needs Chrome ${chromeNeeded}`);
    if (await this._reloadedFor() === version)
      throw new Error(`After a reload for ${version}, ${workerVersion()} was still running`);
    const undo = await this._getReady();
    await chrome.storage.local.set({ [RELOAD_KEY]: version });
    const problem = Date.now() > until ? "It took too long" : this._inTheWay(sessions);
    if (!problem)
      return chrome.runtime.reload();
    await Promise.all([chrome.storage.local.remove(RELOAD_KEY), undo == null ? void 0 : undo()]);
    throw new Error(problem);
  }
  _onLost(link, code) {
    if (code === UNKNOWN_KEY || Date.now() > (link.lostAt ?? Infinity) + FORGET_MS) {
      this._drop(link.id);
      this._save();
      return;
    }
    if (!link.lostAt) {
      link.lostAt = Date.now();
      this._save();
    } else {
      this._setAlarm();
    }
    const retry = this._retries.get(link.id) ?? 0;
    this._retries.set(link.id, retry + 1);
    if (retry < RETRY_MS.length)
      setTimeout(() => this._connect(link), RETRY_MS[retry]);
  }
}
function asksNothing(connectUrl) {
  if (!(connectUrl == null ? void 0 : connectUrl.startsWith(chrome.runtime.getURL("connect.html"))) || !new URL(connectUrl).searchParams.get("token"))
    return false;
  const { task, background } = rechParams(connectUrl);
  return !!task || !!background;
}
const SAVED_MS = 15e3;
const RESTORED_MS = 5e3;
class PlaywrightExtension {
  constructor() {
    // Multiple concurrent clients can share one Chrome profile — each connection gets
    // its own ConnectedTabGroup (its own Chrome tab group), so a new client no longer
    // evicts existing ones. Tabs stay isolated by per-group _groupId / attachedTabs.
    __publicField(this, "_activeGroups", /* @__PURE__ */ new Set());
    __publicField(this, "_clientNames", /* @__PURE__ */ new Map());
    __publicField(this, "_pendingConnections", new PendingConnections());
    // Service worker restarts lose all connection state, so any existing
    // Playwright groups are stale. Connections wait on this before reconciling.
    // rechrome: this starts with the first connection. The worker now also starts for tab events and
    // alarms, and the cleanup ungroups every green group, the user's own included.
    __publicField(this, "_cleanupPromise");
    // rechrome: when it has to run once more, for the groups that came back with the first window.
    __publicField(this, "_cleanUpAt", Infinity);
    // rechrome: the tabs of clients that are just connecting: the connect page, and the tab picked in it.
    __publicField(this, "_connecting", /* @__PURE__ */ new Set());
    // rechrome: the sessions that are just connecting and don't have their waiting tabs back yet.
    __publicField(this, "_comingBack", /* @__PURE__ */ new Set());
    // rechrome: the tabs rech opened. Closes those of lost sessions.
    __publicField(this, "_ownedTabs", new OwnedTabs((tabId) => this._isConnected(tabId), (session) => [...this._comingBack].some((s) => s.session === session)));
    // rechrome: what the user looks at, for the sessions that work in the background.
    __publicField(this, "_frontTabs", new FrontTabs());
    // rechrome: where the files go that the sessions' pages download. Chrome has no such list without the permission.
    __publicField(this, "_downloads", chrome.downloads ? new Downloads() : void 0);
    // rechrome: while the first window of the profile opens: other sessions that start meanwhile go there.
    __publicField(this, "_firstWindow");
    // rechrome: when the last window closed, and whether it may have had pinned tabs. If only its last tab closed, Chrome
    // notes that there are none.
    __publicField(this, "_lastClosed", { at: 0, pinned: false });
    // rechrome: the daemon opens sessions over these, without the connect page.
    __publicField(this, "_daemonLinks", new DaemonLinks((connectUrl, options) => this._openForDaemon(connectUrl, options), (sessions) => this._inTheWay(sessions), () => this._getReadyToReload()));
    __publicField(this, "_tokenChanges", 0);
    // rechrome: the connections of `rech session leftovers`.
    __publicField(this, "_listing", /* @__PURE__ */ new Set());
    // rechrome: connect pages that have not said yet what they are here for, and when they opened.
    __publicField(this, "_loading", /* @__PURE__ */ new Map());
    chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
    chrome.runtime.onInstalled.addListener(() => void ensureToken());
    chrome.runtime.onStartup.addListener(() => void ensureToken());
    chrome.tabs.onCreated.addListener((tab) => {
      const url = tab.pendingUrl || tab.url;
      if (url == null ? void 0 : url.startsWith(chrome.runtime.getURL("connect.html")))
        this._loading.set(tab.id, Date.now());
      if (asksNothing(url))
        void this._frontTabs.giveBack(tab.id);
    });
    let emptied;
    chrome.tabs.onRemoved.addListener((_tabId, { windowId, isWindowClosing }) => {
      emptied = isWindowClosing ? void 0 : windowId;
    });
    chrome.windows.onRemoved.addListener((windowId) => {
      this._lastClosed = { at: Date.now(), pinned: windowId !== emptied };
    }, { windowTypes: ["normal"] });
    chrome.action.onClicked.addListener(this._onActionClicked.bind(this));
  }
  _isConnected(tabId) {
    return [...this._connecting].flat().includes(tabId) || [...this._activeGroups].some((group) => group.holds(tabId));
  }
  // Promise-based message handling is not supported in Chrome: https://issues.chromium.org/issues/40753031
  _onMessage(message, sender, sendResponse) {
    switch (message.type) {
      case "connectionRequested":
        (async () => {
          if (message.recoveryAttempt)
            await this._retireSupersededPages(sender);
          await this._pendingConnections.create(sender.tab.id, message.mcpRelayUrl, message.protocolVersion);
        })().finally(() => this._loading.delete(sender.tab.id)).then(
          () => sendResponse({ success: true }),
          (error) => sendResponse({ success: false, error: error.message })
        );
        return true;
      case "getTabs":
        this._getTabs().then(
          (tabs) => {
            var _a;
            return sendResponse({ success: true, tabs, currentTabId: (_a = sender.tab) == null ? void 0 : _a.id });
          },
          (error) => sendResponse({ success: false, error: error.message })
        );
        return true;
      case "connectToTab": {
        const selectedTab = message.tab ?? sender.tab;
        this._connectTab(sender.tab.id, selectedTab, message.clientName, sender.url, !!message.tab).then(
          () => sendResponse({ success: true }),
          (error) => sendResponse({ success: false, error: error.message })
        );
        return true;
      }
      case "getConnectionStatus":
        sendResponse({
          connectedTabIds: [...this._activeGroups].flatMap((group) => group.connectedTabIds()),
          clientName: [...this._clientNames.values()].filter(Boolean).join(", ") || void 0
        });
        return false;
      case "disconnect":
        try {
          this._disconnect("User disconnected");
          sendResponse({ success: true });
        } catch (error) {
          sendResponse({ success: false, error: error.message });
        }
        return true;
      case "keepalive":
        return false;
      case "tokenChanged":
        ++this._tokenChanges;
        void this._daemonLinks.clear();
        return false;
    }
  }
  // The single worker coordinates recovery within this profile. It never reloads
  // itself or touches live groups: only sibling connect pages for the same relay
  // attempt can be retired. A different lane/attempt is outside this ownership.
  async _retireSupersededPages(sender) {
    var _a;
    const current = new URL(sender.url || ((_a = sender.tab) == null ? void 0 : _a.url) || "about:blank");
    const attempt = current.searchParams.get("attempt");
    const relay = current.searchParams.get("mcpRelayUrl");
    if (current.protocol !== "chrome-extension:" || current.host !== chrome.runtime.id || current.pathname !== "/connect.html" || !/^[0-9a-f-]{36}$/.test(attempt || "") || !relay)
      return;
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async (tab) => {
      var _a2;
      if (tab.id === void 0 || tab.id === ((_a2 = sender.tab) == null ? void 0 : _a2.id) || this._isConnected(tab.id) || !tab.url)
        return;
      const other = new URL(tab.url);
      if (other.protocol !== current.protocol || other.host !== current.host || other.pathname !== current.pathname || other.searchParams.get("attempt") !== attempt || other.searchParams.get("mcpRelayUrl") !== relay)
        return;
      const latest = await chrome.tabs.get(tab.id).catch(() => void 0);
      if ((latest == null ? void 0 : latest.url) === tab.url)
        await chrome.tabs.remove(tab.id).catch(() => {
        });
    }));
  }
  async _connectTab(selectorTabId, tab, clientName, connectUrl, pickedByUser) {
    const { session, task, background } = rechParams(connectUrl);
    const inBackground = background && !pickedByUser;
    const takeLink = this._linkTaker();
    const connecting = [selectorTabId, tab.id];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    try {
      if (inBackground)
        await this._frontTabs.giveBack(selectorTabId);
      await this._cleanedUp();
      const connection = await this._pendingConnections.take(selectorTabId);
      if (!connection)
        throw new Error("Pending client connection closed");
      if (task === "leftovers") {
        await this._listLeftovers(connection, selectorTabId);
        return;
      }
      if (session == null ? void 0 : session.project)
        await this._ownedTabs.ready;
      const relayUrl = new URL(connectUrl || "about:blank").searchParams.get("mcpRelayUrl") ?? "";
      const back = session && !pickedByUser ? await this._takeBack(session, relayUrl) : [];
      const waitingGroup = await ConnectedTabGroup.waitingFor(back, this._ownedTabs, session);
      const first = await this._startSession(connection, { tabs: back.length ? back : [tab], tookBack: !!back.length, waitingGroup, relayUrl, clientName, session, background: inBackground, pickedByUser, takeLink }).catch(async (error) => {
        if (connection.closed && session && !pickedByUser)
          await chrome.tabs.remove(selectorTabId).catch(() => {
          });
        throw error;
      });
      if (first.id !== selectorTabId)
        await chrome.tabs.remove(selectorTabId).catch(() => {
        });
    } catch (error) {
      debugLog(`Failed to connect tab ${tab.id}:`, error.message);
      throw error;
    } finally {
      this._connecting.delete(connecting);
      if (session)
        this._comingBack.delete(session);
    }
  }
  // rechrome: starts the session that the connect page with this address would start, without that page. Only a
  // daemon that got its key through the connect page can ask for this. If the session needs a window and the profile
  // has none, nothing happens, unless this may open the first one.
  async _openForDaemon(connectUrl, { firstWindow, again }) {
    const params = new URL(connectUrl).searchParams;
    const { session, task, background } = rechParams(connectUrl);
    const takeLink = this._linkTaker();
    const relayUrl = params.get("mcpRelayUrl") ?? "";
    if (!["127.0.0.1", "[::1]"].includes(new URL(relayUrl).hostname))
      throw new Error("Only programs on this computer can connect");
    const clientName = JSON.parse(params.get("client") ?? "{}").name;
    let opened;
    const connecting = [];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    try {
      await this._cleanedUp();
      if (task === "leftovers") {
        await this._listLeftovers(await openRelayConnection(relayUrl, 2));
        return {};
      }
      const back = session ? await this._takeBack(session, relayUrl, again) : [];
      const waitingGroup = await ConnectedTabGroup.waitingFor(back, this._ownedTabs, session);
      await Promise.all((waitingGroup == null ? void 0 : waitingGroup.theirs.map((tab) => detachFormerWorker(tab.id))) ?? []);
      if (!back.length) {
        if (again) {
          if (this._ownedTabs.ofSession(session.session).some((tabId) => !this._ownedTabs.isWaiting(tabId)))
            throw new Error("An earlier connection is just taking the tabs");
          return { noTabs: true };
        }
        opened = await this._openTab(!background, firstWindow);
        if (!opened)
          return { windowless: true };
        connecting.push(opened.id);
      }
      const connection = await openRelayConnection(relayUrl, 2).catch((error) => {
        this._waitAgain(session, back);
        throw error;
      });
      await this._startSession(connection, { tabs: opened ? [opened] : back, tookBack: !opened, waitingGroup, again, relayUrl, clientName, session, background, takeLink });
      return {};
    } catch (error) {
      debugLog("Failed to open a session for the daemon:", error.message);
      if (opened)
        await chrome.tabs.remove(opened.id).catch(() => {
        });
      throw error;
    } finally {
      this._connecting.delete(connecting);
      if (session)
        this._comingBack.delete(session);
    }
  }
  // rechrome: opens no tab if the profile has no window and there may be pinned tabs to bring back, which only Chrome's
  // own start does. `firstWindow`: rech found none in Chrome's files. For a while, those don't know the last ones yet.
  async _openTab(active, firstWindow) {
    const url = startPage();
    let tab;
    if ((await chrome.windows.getAll({ windowTypes: ["normal"] })).length) {
      tab = await chrome.tabs.create({ url, active });
    } else if (this._firstWindow) {
      tab = await chrome.tabs.create({ url, active, windowId: (await this._firstWindow).id });
    } else if (!firstWindow || this._lastClosed.pinned && Date.now() < this._lastClosed.at + SAVED_MS) {
      return void 0;
    } else {
      const openedAt = Date.now();
      this._firstWindow = chrome.windows.create({ url, focused: active }).finally(() => this._firstWindow = void 0);
      tab = (await this._firstWindow).tabs[0];
      this._cleanUpAt = Date.now() + RESTORED_MS;
      if (!active)
        this._frontTabs.giveWay(tab, openedAt);
    }
    for (const end = Date.now() + 5e3; tab.url !== url && Date.now() < end; tab = await chrome.tabs.get(tab.id))
      await new Promise((resolve) => setTimeout(resolve, 20));
    return tab;
  }
  // rechrome: why the extension can't reload now. A client that the daemon doesn't name, such as one of plain Playwright
  // or of another daemon, would lose its connection for good.
  _inTheWay(sessions) {
    const isLoading = [...this._loading.values()].some((openedAt) => Date.now() - openedAt < 3e4);
    if (isLoading || this._connecting.size || this._comingBack.size || this._pendingConnections.isWaiting)
      return "A session is just starting";
    const isKnown = (group) => group.comesBack && sessions.includes(group.owner.session.session);
    return [...this._activeGroups].every(isKnown) && !this._listing.size ? void 0 : "Another client is connected";
  }
  // rechrome: Chrome closes the extension's pages with it. When there is no other one, a blank tab keeps the last window open:
  // without a window Chrome quits (not on macOS).
  async _getReadyToReload() {
    await this._pendingConnections.findGone();
    const tabs = await chrome.tabs.query({ windowType: "normal" });
    if (!tabs.length || !tabs.every(({ url }) => url == null ? void 0 : url.startsWith(chrome.runtime.getURL(""))))
      return void 0;
    const spare = await chrome.tabs.create({ windowId: tabs[0].windowId, url: "about:blank", active: false });
    return () => chrome.tabs.remove(spare.id);
  }
  // rechrome: takes the link that a client leaves, as long as the token is the one that let it in.
  _linkTaker() {
    const changes = this._tokenChanges;
    return async (link) => {
      if (changes !== this._tokenChanges)
        throw new Error("The token has changed");
      await this._daemonLinks.add(link);
    };
  }
  // Stale-group cleanup is best-effort. A Chrome tabGroups API call can remain pending
  // after a daemon/restart storm; never let it block all future connection messages.
  async _cleanedUp() {
    const cleanUp = () => cleanupStalePlaywrightGroups(this._ownedTabs, (tabId) => this._isConnected(tabId));
    if (Date.now() > this._cleanUpAt) {
      this._cleanUpAt = Infinity;
      this._cleanupPromise = cleanUp();
    }
    await Promise.race([
      // rechrome: an update leaves no stale groups. The user's own green ones would be all that is found.
      this._cleanupPromise ?? (this._cleanupPromise = this._daemonLinks.afterUpdate.then((isUpdate) => isUpdate ? void 0 : cleanUp())),
      new Promise((resolve) => setTimeout(resolve, 2e3))
    ]);
  }
  // Returns the first tab of the session.
  async _startSession(connection, { tabs, tookBack, waitingGroup, again, relayUrl, clientName, session, background, pickedByUser, takeLink }) {
    void keepPriority();
    if (connection.closed) {
      if (tookBack)
        this._waitAgain(session, tabs);
      throw new Error("The client went away");
    }
    if (pickedByUser && (session == null ? void 0 : session.project) && this._ownedTabs.isTaken(tabs[0].id)) {
      const reason = "Another session is using this tab";
      connection.close(reason);
      throw new Error(reason);
    }
    if (session && !pickedByUser)
      this._endEarlier(session, relayUrl);
    const group = new ConnectedTabGroup(connection, tabs, clientName, session && { tabs: this._ownedTabs, session, relayUrl }, {
      pickedByUser,
      tookBack,
      waitingGroup,
      frontTabs: background ? this._frontTabs : void 0,
      downloads: this._downloads,
      // Whoever has the token may open sessions anyway. A user who allows one tab doesn't allow more than that.
      takeLink: pickedByUser ? void 0 : takeLink
    });
    group.onclose = () => {
      this._activeGroups.delete(group);
      this._clientNames.delete(group);
    };
    this._activeGroups.add(group);
    this._clientNames.set(group, clientName);
    if (!background && !again) {
      await Promise.all([
        chrome.tabs.update(tabs[0].id, { active: true }),
        chrome.windows.update(tabs[0].windowId, { focused: true })
      ]).catch(() => {
      });
    }
    return tabs[0];
  }
  // rechrome: a session that opens again gets the tabs its lost connection left waiting.
  async _takeBack(session, relayUrl, again = false) {
    try {
      if (!this._endEarlier(session, relayUrl, again))
        return [];
      if (!session.fresh)
        return await this._ownedTabs.takeBack(session.session, again);
      await this._ownedTabs.letGo(session.session);
      return [];
    } finally {
      this._comingBack.delete(session);
    }
  }
  // rechrome: when an earlier connection of the same session is still up, it goes first. A second page for the same
  // relay is only a retry of the first one and must not end it. `again`: the relay says that it has none any more.
  _endEarlier({ session }, relayUrl, again = false) {
    var _a;
    for (const group of [...this._activeGroups]) {
      if (((_a = group.owner) == null ? void 0 : _a.session.session) !== session)
        continue;
      if (group.owner.relayUrl === relayUrl && !again)
        return false;
      group.close("replaced by a new connection of the same session");
    }
    return true;
  }
  // rechrome: the session didn't come back for its tabs after all.
  _waitAgain(session, tabs) {
    if (session && tabs.length)
      void this._ownedTabs.lost(session.session, tabs.map((tab) => tab.id));
  }
  // rechrome: what `rech session leftovers` connects for. It gets no tab to drive, only answers. Without a link to
  // the daemon, it opened the connect page for this.
  async _listLeftovers(connection, selectorTabId) {
    let behind;
    if (selectorTabId !== void 0) {
      behind = await this._frontTabs.before(selectorTabId);
      await this._frontTabs.giveBack(selectorTabId);
    }
    this._listing.add(connection);
    connection.onclose = () => {
      this._listing.delete(connection);
      if (selectorTabId !== void 0)
        void chrome.tabs.remove(selectorTabId).catch(() => {
        });
    };
    if (connection.closed)
      return connection.onclose();
    connection.oncommand = async (method, { close }) => {
      if (method !== "rechrome.leftovers")
        throw new Error(`Unknown method: ${method}`);
      return await answerInTime(connection, (beforeTheLast) => this._ownedTabs.leftovers(selectorTabId, behind, close, beforeTheLast));
    };
    connection.didInitialize([{ version: workerVersion(), leftovers: true }]);
  }
  async _getTabs() {
    const tabs = await chrome.tabs.query({});
    return tabs.filter((tab) => !isNonDebuggableUrl(tab.url));
  }
  async _onActionClicked() {
    await chrome.tabs.create({
      url: chrome.runtime.getURL("status.html"),
      active: true
    });
  }
  // Closes every active group's connection. ConnectedTabGroup's onclose handles
  // per-group state cleanup (connectedTabIds, badges, reconcile).
  _disconnect(reason) {
    for (const group of this._activeGroups) {
      group.keepTabs();
      group.close(reason);
    }
    this._activeGroups.clear();
    this._clientNames.clear();
  }
}
new PlaywrightExtension();
export {
  PlaywrightExtension
};
