var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
/*! Rechrome fork: modified by rechrome contributors (2026).
 * Playwright: Copyright (c) Microsoft Corporation; Apache-2.0.
 * See LICENSE, NOTICE, MODIFICATIONS.md and THIRD_PARTY_NOTICES.txt. */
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
      return await chrome.debugger.sendCommand(debuggerSession, method, params);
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
      const result = await invokeChromeMethod(message.method, args);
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
    __publicField(this, "onclose");
    __publicField(this, "ontabattached");
    __publicField(this, "ontabdetached");
    __publicField(this, "ontabcreated");
    // rechrome: whether this is the client's own tab group.
    __publicField(this, "isOurGroup");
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
    const tabId = this._tabIdForEventArgs(fullMethod, args);
    if (tabId === void 0 || !this._attachedTabs.has(tabId))
      return;
    this._handler.forwardChromeEvent(fullMethod, args);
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
}
class PendingConnections {
  constructor() {
    __publicField(this, "_map", /* @__PURE__ */ new Map());
    chrome.tabs.onRemoved.addListener(this._onTabRemoved.bind(this));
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
const PLAYWRIGHT_GROUP_TITLE = "pw";
const PLAYWRIGHT_GROUP_COLOR = "green";
const MAX_GROUP_TITLE_LEN = 7;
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
async function cleanupStalePlaywrightGroups(ownedTabs) {
  try {
    await ownedTabs.ready;
    const groups = await chrome.tabGroups.query({ color: PLAYWRIGHT_GROUP_COLOR });
    const tabsPerGroup = await Promise.all(groups.map((g) => chrome.tabs.query({ groupId: g.id })));
    const tabIds = tabsPerGroup.flat().map((t) => t.id).filter((id) => id !== void 0 && !ownedTabs.has(id));
    if (tabIds.length)
      await chrome.tabs.ungroup(tabIds);
  } catch (error) {
    debugLog("Error cleaning up stale groups:", error);
  }
}
class ConnectedTabGroup {
  constructor(connection, selectedTabs, clientName, owner, _options = {}) {
    __publicField(this, "_connection");
    __publicField(this, "_groupId", null);
    __publicField(this, "_groupTabIds", /* @__PURE__ */ new Set());
    __publicField(this, "_onTabUpdatedListener");
    __publicField(this, "_onTabRemovedListener");
    __publicField(this, "_onPageOpenedTabListener");
    __publicField(this, "_groupTitle");
    __publicField(this, "_selectedTabIds");
    // The tabs this connection put on the list. Another connection of the same session has its own.
    __publicField(this, "_recorded", /* @__PURE__ */ new Set());
    __publicField(this, "_closed", false);
    // One tab at a time: tabs that are attached together would each get a group of their own.
    __publicField(this, "_grouping", Promise.resolve());
    __publicField(this, "onclose");
    this.owner = owner;
    this._options = _options;
    this._connection = connection;
    this._groupTitle = groupTitle(clientName, selectedTabs[0].url);
    this._selectedTabIds = new Set(selectedTabs.map((tab) => tab.id));
    this._connection.onclose = () => this._onConnectionClose();
    this._connection.isOurGroup = (groupId) => groupId === this._groupId;
    this._connection.ontabcreated = (tabId) => this._recordTab(tabId);
    this._connection.ontabattached = (tabId) => this._onTabAttached(tabId);
    this._connection.ontabdetached = (tabId) => this._onTabDetached(tabId);
    this._onTabUpdatedListener = this._onTabUpdated.bind(this);
    this._onTabRemovedListener = this._onTabRemoved.bind(this);
    this._onPageOpenedTabListener = this._onPageOpenedTab.bind(this);
    chrome.tabs.onUpdated.addListener(this._onTabUpdatedListener);
    chrome.tabs.onRemoved.addListener(this._onTabRemovedListener);
    for (const tab of selectedTabs) {
      if (!_options.pickedByUser)
        this._recordTab(tab.id);
      this._connection.attachTab(tab);
    }
    if (this.owner || _options.frontTabs)
      chrome.webNavigation.onCreatedNavigationTarget.addListener(this._onPageOpenedTabListener);
    if (!this.owner) {
      this._connection.didInitialize();
      return;
    }
    this._connection.oncommand = (method, params) => this._onCommand(method, params);
    this._connection.didInitialize([{
      version: chrome.runtime.getManifest().version,
      graceMs: this.owner.session.graceMs,
      tookBack: _options.tookBack ? selectedTabs.length : 0
    }]);
  }
  async _onCommand(method, params) {
    if (method !== "rechrome.endTabs" || !this.owner)
      throw new Error(`Unknown method: ${method}`);
    const { tabs, session } = this.owner;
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
      const report = await tabs.close(tabIds, {
        attached: (tabId) => this._connection.attachedTabs.has(tabId),
        policy: params.policy,
        skipVisible: params.skipVisible,
        // The connection may end before this is done, and the session may open again and take back what is left.
        check: (tab) => this._closed && !tabs.isWaiting(tab.id) ? "theirs" : void 0
      });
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
      this.owner.tabs.setGroup(tabId, this._groupId);
    if (this._closed)
      void this.owner.tabs.lost(this.owner.session.session, [tabId], this._groupId ?? void 0);
  }
  // A page opened a tab: a popup, or a link with target=_blank. Chrome puts it in the page's own group,
  // so it looks like one the user dragged in, and names the tab in front as its opener, so only this
  // event says where it came from.
  _onPageOpenedTab({ sourceTabId, tabId }) {
    var _a;
    if (!this._connection.attachedTabs.has(sourceTabId) || !this._connection.isActing)
      return;
    this._recordTab(tabId);
    void this._noticeGroup(tabId);
    void ((_a = this._options.frontTabs) == null ? void 0 : _a.giveBack(tabId, sourceTabId));
  }
  // A tab that Chrome creates right in the group need not get an event about it, or got it before it was recorded.
  async _noticeGroup(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => void 0);
    if (tab && !this._closed && this._groupId !== null && tab.groupId === this._groupId && !this._groupTabIds.has(tabId))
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
    var _a;
    const inOurGroup = this._groupId !== null && tab.groupId === this._groupId;
    const wasInGroup = this._groupTabIds.has(tabId);
    if (inOurGroup === wasInGroup)
      return;
    if (inOurGroup) {
      this._groupTabIds.add(tabId);
      (_a = this.owner) == null ? void 0 : _a.tabs.setGroup(tabId, tab.groupId);
      if (!isNonDebuggableUrl(tab.url))
        this._connection.attachTab(tab);
    } else {
      this._groupTabIds.delete(tabId);
      void this._onTabLeftGroup(tabId);
    }
  }
  // rechrome: Chrome also takes a tab out of its group when it closes it. The tab is gone by now then,
  // and the debugger's detach event reports it.
  async _onTabLeftGroup(tabId) {
    var _a;
    if (!await chrome.tabs.get(tabId).catch(() => void 0) || this._groupTabIds.has(tabId))
      return;
    this._recorded.delete(tabId);
    (_a = this.owner) == null ? void 0 : _a.tabs.keep(tabId);
    if (this._connection.attachedTabs.has(tabId))
      this._connection.detachTab(tabId);
  }
  _onTabRemoved(tabId) {
    this._groupTabIds.delete(tabId);
  }
  _onTabAttached(tabId) {
    void this._updateBadge(tabId, CONNECTED_BADGE);
    this._grouping = this._grouping.then(() => this._addTabToGroup(tabId));
  }
  // The debugger detached (drag-out, tab close, or external action). Clear the
  // badge but leave the tab in the group — the user's intent is still there,
  // and a subsequent navigation will re-attach via _onTabUpdated.
  _onTabDetached(tabId) {
    void this._updateBadge(tabId, { text: "" });
  }
  _onConnectionClose() {
    var _a, _b, _c;
    this._closed = true;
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
    void ((_b = this.owner) == null ? void 0 : _b.tabs.lost(this.owner.session.session, this._recorded, this._groupId ?? void 0));
    if (groupTabs.length) {
      this._retryOnDrag(() => chrome.tabs.ungroup(groupTabs)).catch((error) => {
        debugLog("Error ungrouping tabs on close:", error);
      });
    }
    (_c = this.onclose) == null ? void 0 : _c.call(this);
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
  // Moves an already-attached tab into our Chrome tab group, creating it on
  // first use. `_groupTabIds` is updated after the await so an onUpdated event
  // that arrives concurrently (`_groupId` still null, wasInGroup still false)
  // becomes a harmless no-op rather than taking the drag-out branch.
  async _addTabToGroup(tabId) {
    var _a;
    if (this._closed || this._groupTabIds.has(tabId))
      return;
    try {
      const isNew = this._groupId === null;
      await this._retryOnDrag(async () => {
        if (this._groupId === null) {
          this._groupId = await chrome.tabs.group({ tabIds: [tabId] });
          await chrome.tabGroups.update(this._groupId, { color: PLAYWRIGHT_GROUP_COLOR, title: this._groupTitle });
        } else {
          await chrome.tabs.group({ groupId: this._groupId, tabIds: [tabId] });
        }
      });
      if (this._closed && this._recorded.has(tabId)) {
        await this.owner.tabs.lostWhileGrouping(tabId, this.owner.session, this._groupId);
        return;
      }
      this._groupTabIds.add(tabId);
      (_a = this.owner) == null ? void 0 : _a.tabs.setGroup(tabId, this._groupId);
      for (const tab of isNew ? await chrome.tabs.query({ groupId: this._groupId }) : []) {
        if (!this._closed)
          this._onTabGroupChanged(tab.id, tab);
      }
    } catch (error) {
      debugLog("Error adding tab to group:", error);
    }
  }
  // Chrome throws "user may be dragging a tab" while a drag is in progress.
  // Retry with backoff until it clears (or we give up).
  async _retryOnDrag(fn) {
    var _a;
    const delays = [0, 100, 200, 400, 800];
    let lastError;
    for (const delay of delays) {
      if (delay)
        await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await fn();
        return;
      } catch (error) {
        if (!((_a = error == null ? void 0 : error.message) == null ? void 0 : _a.includes("user may be dragging a tab")))
          throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}
const STORE_KEY$1 = "rechTabs";
const ALARM = "rech-lost-tabs";
const NO_GROUP = -1;
const CLOSING_GROUP = { color: "grey", title: "closing" };
const RETRY_MS = 3e4;
const AWAY_SECONDS = 120;
const LET_GO = " (closed)";
const LOAD_SETTLE_MS = 5e3;
const TYPING_SETTLE_MS = 1e3;
const ANSWER_MS = 5e3;
const PATIENCE_MS = 15e3;
const USER_TRANSITIONS = /* @__PURE__ */ new Set(["address_bar", "auto_bookmark", "generated", "keyword", "keyword_generated"]);
const CONNECT_MS = 3e4;
function rechParams(url) {
  try {
    const value = JSON.parse(new URL(url).searchParams.get("rech"));
    if (typeof value.task === "string")
      return { task: value.task };
    const background = value.background === true;
    if (typeof value.session !== "string" || !/^[\w-]{8,64}$/.test(value.session) || !Number.isFinite(value.graceMs) || value.graceMs < 0)
      return { background };
    const policy = value.policy === "all" || value.policy === "keep-last" ? value.policy : "auto";
    return { session: { session: value.session, graceMs: value.graceMs, policy, fresh: value.fresh === true }, background };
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
const isDebugged = async (tabId) => (await chrome.debugger.getTargets()).some((target) => target.tabId === tabId && target.attached);
const isInDevTools = async (tabId) => await isDebugged(tabId) && (await chrome.debugger.getTargets()).some((target) => target.url.startsWith("devtools://"));
async function askFrames(tabId, func, allFrames, ms = ANSWER_MS) {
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
async function blankTab(tabId, attached) {
  await answeringDialogs(tabId, attached, async () => {
    await within(chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => void 0), 2e3);
  });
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
    __publicField(this, "_saving", Promise.resolve());
    __publicField(this, "_timer");
    __publicField(this, "_sweeping");
    // Tabs that are closing right now. Their session doesn't get them back.
    __publicField(this, "_going", /* @__PURE__ */ new Set());
    __publicField(this, "_sweptAt", 0);
    __publicField(this, "ready");
    __publicField(this, "_updatedListener", (tabId, change, tab) => void this.ready.then(() => this._onTabUpdated(tabId, change, tab)));
    // The user moved on, or another tab opened: a tab that had to wait may go now.
    __publicField(this, "_recheckListener", () => void this.ready.then(() => {
      if ([...this._tabs.values()].some((t) => t.lostAt !== void 0 && Date.now() >= t.lostAt + t.graceMs))
        this._wake(1e3);
    }));
    this._isConnected = _isConnected;
    this._isComingBack = _isComingBack;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM)
        void this._sweep();
    });
    chrome.runtime.onStartup.addListener(() => void this.ready.then(() => {
      this._tabs.clear();
      this._kept.clear();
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
        if (this._going.has(removed))
          this._going.add(added);
        this._forget(removed);
      });
    });
    this._listen(true);
    this.ready = this._load().catch((error) => debugLog("Error reading the tab list:", error)).then(() => this._listen(!!this._tabs.size));
  }
  // Chrome wakes the worker for these events whenever the user does something with any tab, so they are
  // off while there is no tab to look after.
  _listen(on) {
    const method = on ? "addListener" : "removeListener";
    chrome.tabs.onUpdated[method](this._updatedListener);
    chrome.tabs.onActivated[method](this._recheckListener);
    chrome.tabs.onCreated[method](this._recheckListener);
  }
  // A worker that starts has no connection yet, so every recorded session is lost.
  async _load() {
    var _a;
    const stored = (await chrome.storage.local.get(STORE_KEY$1))[STORE_KEY$1];
    const now = Date.now();
    const lost = [];
    for (const record of (stored == null ? void 0 : stored.tabs) ?? []) {
      const tab = await getTab$1(record.tabId);
      if (!tab)
        continue;
      await detachFormerWorker(record.tabId);
      if (tab.groupId !== record.groupId) {
        this._kept.add(record.tabId);
        continue;
      }
      if (record.lostAt === void 0)
        lost.push(record);
      this._tabs.set(record.tabId, { ...record, lostAt: record.lostAt ?? now });
    }
    for (const tabId of (stored == null ? void 0 : stored.kept) ?? []) {
      if (await getTab$1(tabId))
        this._kept.add(tabId);
    }
    if (!((_a = stored == null ? void 0 : stored.tabs) == null ? void 0 : _a.length))
      return;
    this._save();
    this._schedule();
    void this._startWaiting(lost);
  }
  _save() {
    this._listen(!!this._tabs.size);
    const value = { tabs: [...this._tabs.values()], kept: [...this._kept] };
    this._saving = this._saving.then(() => chrome.storage.local.set({ [STORE_KEY$1]: value })).catch((error) => debugLog("Error saving the tab list:", error));
  }
  _forget(tabId) {
    if (this._tabs.delete(tabId) || this._kept.delete(tabId))
      this._save();
  }
  // ─── Used by a connected session ─────────────────────────────────────────
  add(tabId, { session, graceMs, policy }) {
    const known = this._tabs.get(tabId);
    this._kept.delete(tabId);
    this._tabs.set(tabId, { session, graceMs, policy, tabId, groupId: (known == null ? void 0 : known.groupId) ?? NO_GROUP, openedAt: (known == null ? void 0 : known.openedAt) ?? Date.now() });
    this._save();
    this._schedule();
  }
  setGroup(tabId, groupId) {
    const tab = this._tabs.get(tabId);
    if (!tab || tab.groupId === groupId)
      return;
    tab.groupId = groupId;
    this._save();
  }
  // The tab is the user's: it is never closed, nor listed as left behind.
  keep(tabId) {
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
  async takeBack(session) {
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
      const [answers, typedIn] = tab && !tab.discarded ? await Promise.all([askPage(lostTab.tabId, () => true), this._wasTypedIn(lostTab.tabId, lostTab.lostAt, ANSWER_MS)]) : [];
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
    await this._releaseOthers(lost.map((t) => t.groupId));
    return back.sort((a, b) => lastUsed(b) - lastUsed(a));
  }
  async close(tabIds, options) {
    return reportOf(await this._closeTabs(tabIds, options));
  }
  async _closeTabs(tabIds, options) {
    const outcomes = /* @__PURE__ */ new Map();
    const tabs = await Promise.all(tabIds.map(async (id) => {
      var _a;
      return { id, active: !!((_a = await getTab$1(id)) == null ? void 0 : _a.active) };
    }));
    tabs.sort((a, b) => Number(a.active) - Number(b.active));
    for (const { id } of tabs)
      outcomes.set(id, await this._closeOne(id, tabIds, options));
    for (const [id, outcome] of outcomes) {
      if (outcome === "failed" && !await getTab$1(id))
        outcomes.set(id, "closed");
    }
    return outcomes;
  }
  async _closeOne(id, all, options) {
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
    const stays = this._kept.has(tabId) || this._going.has(tabId) ? "theirs" : (_c = options.check) == null ? void 0 : _c.call(options, tab);
    if (stays)
      return stays;
    this._going.add(tabId);
    try {
      if (mustStay) {
        await blankTab(tabId, options.attached(tabId));
        const record = this._tabs.get(tabId);
        if (policy === "keep-last")
          this.keep(tabId);
        else if (record)
          record.blank = true;
        this._save();
        return "blanked";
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
  // Whether no session has the tab and the user didn't take it over, by pinning it or putting it in a group.
  // `closingGroups` are those a restart of Chrome brought back.
  // Until when a lost session can still come back for this tab.
  _waitsUntil(tabId) {
    const record = this._tabs.get(tabId);
    const until = (record == null ? void 0 : record.lostAt) === void 0 || record.session.endsWith(LET_GO) ? 0 : record.lostAt + record.graceMs;
    return until > Date.now() ? until : void 0;
  }
  _isNobodys(tab, closingGroups) {
    const tabId = tab.id;
    if (tab.pinned || this._kept.has(tabId) || this._going.has(tabId) || this._isConnected(tabId))
      return false;
    const record = this._tabs.get(tabId);
    if (record)
      return record.lostAt !== void 0 && tab.groupId === record.groupId && !this._isComingBack(record.session);
    return tab.groupId === NO_GROUP || !!(closingGroups == null ? void 0 : closingGroups.has(tab.groupId));
  }
  // ─── Lost sessions ───────────────────────────────────────────────────────
  _onTabUpdated(tabId, change, tab) {
    const record = this._tabs.get(tabId);
    if ((record == null ? void 0 : record.lostAt) === void 0)
      return;
    if (change.groupId !== void 0 && change.groupId !== record.groupId)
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
    await Promise.all([
      ...tabs.map((t) => askFrames(t.tabId, watchTyping, true)),
      ...[...new Set(tabs.map((t) => t.groupId))].filter((groupId) => groupId !== NO_GROUP).map((groupId) => chrome.tabGroups.update(groupId, { ...CLOSING_GROUP }).catch(() => {
      }))
    ]);
    await this._releaseOthers(tabs.map((t) => t.groupId));
  }
  // A tab of the user's in a "closing" group is not closing.
  async _releaseOthers(groupIds) {
    for (const groupId of new Set(groupIds)) {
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
        void chrome.alarms.create(ALARM, { delayInMinutes: 1 });
      else
        void chrome.alarms.clear(ALARM);
      return;
    }
    const next = Math.min(...waiting.map((t) => t.lostAt + t.graceMs).map((due) => due > this._sweptAt ? due : this._sweptAt + RETRY_MS));
    this._wake(Math.max(next - Date.now(), 0));
  }
  // The timer is exact but dies with the worker, which Chrome stops after 30 idle seconds. The alarm
  // wakes the worker again.
  _wake(ms) {
    ms = Math.min(ms, 2 ** 31 - 1);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => void this._sweep(), ms);
    void chrome.alarms.create(ALARM, { when: Date.now() + ms + 500 });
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
            const typedIn = await this._tookOverByTyping(tabId, lostAt, hangs.has(tabId) ? 1e3 : ANSWER_MS);
            if (typedIn)
              return "theirs";
            return typedIn === void 0 && !hangs.has(tabId) || await this._isLookedAt(tabId) ? "visible" : void 0;
          },
          check: (tab) => !this._isNobodys(tab) ? "theirs" : lastUsed(tab) !== usedAt.get(tab.id) ? "visible" : void 0
        });
      }
      await this._releaseOthers(due.map((t) => t.groupId));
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
  // extension's own connect page as the first entry of their history. A tab the session opened as a
  // second one (`tab-new`) starts at about:blank, like any other, so it can't be told apart.
  // Reading a tab's history takes the debugger, so this runs only when rech asks for it.
  // `askingTabId` is rech's page that asks, and `behind` the tab it covers. With `close`, closes them.
  async leftovers(askingTabId, behind, close) {
    await this.ready;
    const closingGroups = new Set((await chrome.tabGroups.query(CLOSING_GROUP)).map((group) => group.id));
    const isNobodys = (tab) => this._isNobodys(tab, closingGroups);
    const look = (tabId) => within(this._leftover(tabId, isNobodys, behind), 5e3);
    const candidates = (await chrome.tabs.query({})).filter((tab) => tab.id !== void 0 && tab.id !== askingTabId && isNobodys(tab));
    const usedAtStart = new Map(candidates.map((tab) => [tab.id, lastUsed(tab)]));
    const tabs = [];
    for (let i = 0; i < candidates.length; i += 8)
      tabs.push(...(await Promise.all(candidates.slice(i, i + 8).map((tab) => look(tab.id)))).filter((tab) => !!tab));
    tabs.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
    if (!close)
      return { tabs };
    const waits = (tabId) => close === "all" && this._waitsUntil(tabId) !== void 0;
    const asked = new Map(tabs.filter((tab) => close === "all" ? tab.closesAt === void 0 : close.includes(tab.id)).map((tab) => [tab.id, tab]));
    const picked = [...asked.values()].filter((tab) => close !== "all" || !tab.inUse);
    const usedSince = (tab, before) => lastUsed(tab) !== usedAtStart.get(before.id);
    const outcomes = await this._closeTabs(picked.map((tab) => tab.id), {
      attached: () => false,
      ask: async (tabId) => {
        const now = await look(tabId);
        if (now === null)
          return "theirs";
        return !now || now.inUse && !asked.get(tabId).inUse ? "visible" : void 0;
      },
      check: (tab) => !isNobodys(tab) || waits(tab.id) ? "theirs" : usedSince(tab, picked.find(({ id }) => currentId(id) === tab.id)) ? "visible" : void 0
    });
    for (const id of asked.keys()) {
      if (!outcomes.has(id))
        outcomes.set(id, "visible");
      else if (outcomes.get(id) === "theirs")
        asked.delete(id);
    }
    return { tabs: [...asked.values()].map((tab) => ({ ...tab, closed: outcomes.get(tab.id) === "closed" })), report: reportOf(outcomes) };
  }
  // What leftovers() says about a tab. Null if rech didn't open it, or if it is somebody's.
  async _leftover(id, isNobodys, behind) {
    var _a;
    const tab = await getTab$1(id);
    if (!tab || !isNobodys(tab))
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
    if (url.protocol !== "chrome-extension:" || url.host !== chrome.runtime.id || url.pathname !== "/connect.html" || !url.searchParams.get("mcpRelayUrl") || !/^[0-9a-f-]{36}$/.test(url.searchParams.get("attempt") ?? ""))
      return void 0;
    return Math.max(Number(url.searchParams.get("expires")) - CONNECT_MS, 0) || 0;
  } catch {
    return void 0;
  }
}
const STORE_KEY = "rechFrontTabs";
const REMEMBER = 10;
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
    const [stored, active] = await Promise.all([chrome.storage.session.get(STORE_KEY), chrome.tabs.query({ active: true })]);
    for (const [windowId, tabs] of stored[STORE_KEY] ?? [])
      this._fronts.set(windowId, tabs);
    for (const { id, windowId } of active) {
      if (id !== void 0 && !this._fronts.has(windowId))
        this._fronts.set(windowId, [id]);
    }
  }
  _then(change) {
    this._queue = this._queue.then(async () => {
      if (change())
        await chrome.storage.session.set({ [STORE_KEY]: [...this._fronts] });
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
  _forget(tabId) {
    for (const [windowId, tabs] of this._fronts)
      this._fronts.set(windowId, tabs.filter((id) => id !== tabId));
    return true;
  }
}
function asksNothing(connectUrl) {
  if (!(connectUrl == null ? void 0 : connectUrl.startsWith(chrome.runtime.getURL("connect.html"))) || !new URL(connectUrl).searchParams.get("token"))
    return false;
  const { task, background } = rechParams(connectUrl);
  return !!task || !!background;
}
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
    // rechrome: the tabs of clients that are just connecting: the connect page, and the tab picked in it.
    __publicField(this, "_connecting", /* @__PURE__ */ new Set());
    // rechrome: the sessions that are just connecting and don't have their waiting tabs back yet.
    __publicField(this, "_comingBack", /* @__PURE__ */ new Set());
    // rechrome: the tabs rech opened. Closes those of lost sessions.
    __publicField(this, "_ownedTabs", new OwnedTabs((tabId) => this._isConnected(tabId), (session) => [...this._comingBack].some((s) => s.session === session)));
    // rechrome: what the user looks at, for the sessions that work in the background.
    __publicField(this, "_frontTabs", new FrontTabs());
    chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
    chrome.tabs.onCreated.addListener((tab) => {
      if (asksNothing(tab.pendingUrl || tab.url))
        void this._frontTabs.giveBack(tab.id);
    });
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
          if (message.recoveryAttempt) await this._retireSupersededPages(sender);
          await this._pendingConnections.create(sender.tab.id, message.mcpRelayUrl, message.protocolVersion);
        })().then(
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
    if (current.protocol !== "chrome-extension:" || current.host !== chrome.runtime.id || current.pathname !== "/connect.html" || !/^[0-9a-f-]{36}$/.test(attempt || "") || !relay) return;
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async (tab) => {
      var _a2;
      if (tab.id === void 0 || tab.id === ((_a2 = sender.tab) == null ? void 0 : _a2.id) || this._isConnected(tab.id) || !tab.url) return;
      const other = new URL(tab.url);
      if (other.protocol !== current.protocol || other.host !== current.host || other.pathname !== current.pathname || other.searchParams.get("attempt") !== attempt || other.searchParams.get("mcpRelayUrl") !== relay) return;
      const latest = await chrome.tabs.get(tab.id).catch(() => void 0);
      if ((latest == null ? void 0 : latest.url) === tab.url) await chrome.tabs.remove(tab.id).catch(() => {
      });
    }));
  }
  async _connectTab(selectorTabId, tab, clientName, connectUrl, pickedByUser) {
    const { session, task, background } = rechParams(connectUrl);
    const inBackground = background && !pickedByUser;
    const connecting = [selectorTabId, tab.id];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    try {
      if (inBackground)
        await this._frontTabs.giveBack(selectorTabId);
      await Promise.race([
        this._cleanupPromise ?? (this._cleanupPromise = cleanupStalePlaywrightGroups(this._ownedTabs)),
        new Promise((resolve) => setTimeout(resolve, 2e3))
      ]);
      const connection = await this._pendingConnections.take(selectorTabId);
      if (!connection)
        throw new Error("Pending client connection closed");
      if (task === "leftovers") {
        await this._listLeftovers(connection, selectorTabId);
        return;
      }
      let tabs = [tab];
      let tookBack = false;
      const relayUrl = new URL(connectUrl || "about:blank").searchParams.get("mcpRelayUrl") ?? "";
      if (session && !pickedByUser) {
        const taken = await this._takeBack(session, relayUrl);
        tookBack = !!taken.length;
        if (tookBack) {
          tabs = taken;
          tab = taken[0];
        }
        this._comingBack.delete(session);
        if (connection.closed) {
          void this._ownedTabs.lost(session.session, taken.map((t) => t.id));
          await chrome.tabs.remove(selectorTabId).catch(() => {
          });
        }
      }
      if (connection.closed)
        throw new Error("The client went away");
      const group = new ConnectedTabGroup(connection, tabs, clientName, session && { tabs: this._ownedTabs, session, relayUrl }, { pickedByUser, tookBack, frontTabs: inBackground ? this._frontTabs : void 0 });
      group.onclose = () => {
        this._activeGroups.delete(group);
        this._clientNames.delete(group);
      };
      this._activeGroups.add(group);
      this._clientNames.set(group, clientName);
      if (!inBackground) {
        await Promise.all([
          chrome.tabs.update(tab.id, { active: true }),
          chrome.windows.update(tab.windowId, { focused: true })
        ]).catch(() => {
        });
      }
      if (tab.id !== selectorTabId)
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
  // rechrome: a session that opens again gets the tabs its lost connection left waiting. When the
  // earlier connection of the same session is still up, it goes first. A second page for the same
  // relay is only a retry of the first one and must not end it.
  async _takeBack({ session, fresh }, relayUrl) {
    var _a;
    for (const group of [...this._activeGroups]) {
      if (((_a = group.owner) == null ? void 0 : _a.session.session) !== session)
        continue;
      if (group.owner.relayUrl === relayUrl)
        return [];
      group.close("replaced by a new connection of the same session");
    }
    if (fresh) {
      await this._ownedTabs.letGo(session);
      return [];
    }
    return await this._ownedTabs.takeBack(session);
  }
  // rechrome: `rech session leftovers` opened this page. It gets no tab to drive, only answers.
  async _listLeftovers(connection, selectorTabId) {
    const behind = await this._frontTabs.before(selectorTabId);
    await this._frontTabs.giveBack(selectorTabId);
    connection.onclose = () => void chrome.tabs.remove(selectorTabId).catch(() => {
    });
    if (connection.closed)
      return connection.onclose();
    connection.oncommand = async (method, { close }) => {
      if (method !== "rechrome.leftovers")
        throw new Error(`Unknown method: ${method}`);
      return await this._ownedTabs.leftovers(selectorTabId, behind, close);
    };
    connection.didInitialize([{ version: chrome.runtime.getManifest().version, leftovers: true }]);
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
