/*! Rechrome fork: modified by rechrome contributors (2026).
 * Playwright: Copyright (c) Microsoft Corporation; Apache-2.0.
 * See LICENSE, NOTICE, MODIFICATIONS.md and THIRD_PARTY_NOTICES.txt. */
import { g as getOrCreateAuthToken } from "./token.js";
import { r as reactExports, j as jsxRuntimeExports, c as clientExports, B as Button, T as TabItem, A as AuthTokenSection } from "./authToken.js";
const PROTOCOL = "rech-setup-1";
const TIMEOUT_MS = 1e4;
const NOT_IN_NAMES = new RegExp("[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]|(?! )\\p{Zs}", "u");
const NAME_LENGTH = 64;
function setupAddress(search) {
  const value = new URLSearchParams(search).get("setup");
  if (value === null)
    return void 0;
  const [, port, hash] = /^(\d{1,5})\.([\w-]{43})$/.exec(value) ?? [];
  return hash && +port > 0 && +port < 65536 ? { port: +port, hash } : null;
}
const bytesOf = (text) => new TextEncoder().encode(text);
const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
const decode = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hashOf = (...parts) => crypto.subtle.digest("SHA-256", bytesOf([PROTOCOL, ...parts].join("\n")));
const isName = (name) => typeof name === "string" && !!name && [...name].length <= NAME_LENGTH && !NOT_IN_NAMES.test(name);
async function post(port, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}/handover/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    // as text/plain, so that Chrome doesn't ask first whether it may
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok)
    throw new Error(`Setup answered ${response.status}`);
  return response;
}
async function openSetupRequest({ port, hash }) {
  const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const page = encode(await crypto.subtle.exportKey("raw", keys.publicKey));
  const { setup: setup2, computer, profile } = await (await post(port, "hello", { page })).json();
  if (typeof setup2 !== "string" || !isName(computer) || !isName(profile))
    throw new Error("Not an answer of setup");
  if (encode(await hashOf(setup2, computer, profile)) !== hash)
    throw new Error("Another setup than the one in the address");
  const setupKey = await crypto.subtle.importKey("raw", decode(setup2), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const transcript = await hashOf(setup2, page, computer, profile);
  const code = String(new DataView(transcript).getUint32(0) % 1e6).padStart(6, "0");
  return {
    computer,
    profile,
    code: `${code.slice(0, 3)} ${code.slice(3)}`,
    allow: async (token) => {
      const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: setupKey }, keys.privateKey, 256);
      const key = await crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: transcript, info: bytesOf(`${PROTOCOL} token`) },
        await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]),
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt"]
      );
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytesOf(JSON.stringify({ token })));
      await post(port, "answer", { page, iv: encode(iv), sealed: encode(sealed) });
    }
  };
}
const IN_FRONT_MS = 1e3;
function useSettled(isShown) {
  const [isSettled, setSettled] = reactExports.useState(false);
  reactExports.useEffect(() => {
    if (!isShown)
      return;
    let timer;
    const look = () => {
      clearTimeout(timer);
      setSettled(false);
      if (document.visibilityState === "visible" && document.hasFocus())
        timer = setTimeout(() => setSettled(true), IN_FRONT_MS);
    };
    look();
    window.addEventListener("focus", look);
    window.addEventListener("blur", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", look);
      window.removeEventListener("blur", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [isShown]);
  return isSettled;
}
const SetupCard = ({ address }) => {
  const [state, setState] = reactExports.useState({ type: address ? "asking" : "gone" });
  const isSettled = useSettled(state.type === "open");
  reactExports.useEffect(() => {
    document.title = "Allow rech setup?";
    if (address)
      openSetupRequest(address).then((request2) => setState({ type: "open", request: request2 }), () => setState({ type: "gone" }));
  }, [address]);
  if (state.type === "asking")
    return /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "setup-card", role: "status", children: "Asking rech setup…" });
  if (state.type === "gone")
    return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "setup-card", role: "status", children: [
      "This setup isn't waiting any more. If your terminal has opened another page, use that one. Otherwise run ",
      /* @__PURE__ */ jsxRuntimeExports.jsx("code", { children: "rech setup" }),
      " again."
    ] });
  if (state.type === "done")
    return /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "setup-card", role: "status", children: "Setup has it. Go back to the terminal." });
  const { request } = state;
  const onAllow = async (event) => {
    if (!event.isTrusted || !isSettled || state.type !== "open")
      return;
    setState({ type: "sending", request });
    await request.allow(getOrCreateAuthToken()).then(() => setState({ type: "done" }), () => setState({ type: "gone" }));
  };
  return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "setup-card", children: [
    /* @__PURE__ */ jsxRuntimeExports.jsx("h1", { children: "Allow rech setup to use this Chrome profile?" }),
    /* @__PURE__ */ jsxRuntimeExports.jsxs("p", { children: [
      "A program asks for this profile's token. It says that it is ",
      /* @__PURE__ */ jsxRuntimeExports.jsx("code", { children: "rech setup" }),
      " on ",
      /* @__PURE__ */ jsxRuntimeExports.jsx(Name, { children: request.computer }),
      ". Is that this computer?"
    ] }),
    /* @__PURE__ */ jsxRuntimeExports.jsxs("p", { children: [
      "It asked for the profile ",
      /* @__PURE__ */ jsxRuntimeExports.jsx(Name, { children: request.profile }),
      ". This page can't tell whether this window is that profile. Check it at the top right of Chrome."
    ] }),
    /* @__PURE__ */ jsxRuntimeExports.jsx("p", { children: "Your terminal must show the same code:" }),
    /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "setup-code", children: request.code }),
    /* @__PURE__ */ jsxRuntimeExports.jsx("p", { children: "With the token, programs can use everything in this profile, including the sites where you are signed in, until you make a new token on this page." }),
    /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "setup-actions", children: [
      /* @__PURE__ */ jsxRuntimeExports.jsx("button", { className: "button setup-allow", disabled: !isSettled || state.type !== "open", onClick: onAllow, children: "Allow" }),
      /* @__PURE__ */ jsxRuntimeExports.jsx("span", { children: "Not you, or another code? Close this tab." })
    ] })
  ] });
};
const Name = ({ children }) => /* @__PURE__ */ jsxRuntimeExports.jsx("strong", { children: /* @__PURE__ */ jsxRuntimeExports.jsx("bdi", { children }) });
const StatusApp = () => {
  const [connectedTabs, setConnectedTabs] = reactExports.useState([]);
  const [clientName, setClientName] = reactExports.useState(void 0);
  reactExports.useEffect(() => {
    void loadStatus();
  }, []);
  const loadStatus = async () => {
    const { connectedTabIds, clientName: clientName2 } = await chrome.runtime.sendMessage({ type: "getConnectionStatus" });
    const tabs = await Promise.all((connectedTabIds ?? []).map((tabId) => chrome.tabs.get(tabId)));
    setConnectedTabs(tabs);
    setClientName(clientName2);
  };
  const openTab = async (tabId) => {
    await chrome.tabs.update(tabId, { active: true });
    window.close();
  };
  const disconnect = async () => {
    await chrome.runtime.sendMessage({ type: "disconnect" });
    window.close();
  };
  return /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "app-container", children: /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "content-wrapper", children: [
    connectedTabs.length > 0 ? /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { children: [
      /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "connection-header", children: [
        /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "client-info", children: [
          "Connected to ",
          /* @__PURE__ */ jsxRuntimeExports.jsxs("strong", { children: [
            '"',
            clientName || "unknown",
            '"'
          ] })
        ] }),
        /* @__PURE__ */ jsxRuntimeExports.jsx(Button, { variant: "primary", onClick: disconnect, children: "Disconnect" })
      ] }),
      /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "tab-section-title", children: connectedTabs.length === 1 ? "Accessible page:" : "Accessible pages:" }),
      /* @__PURE__ */ jsxRuntimeExports.jsx("div", { children: connectedTabs.map((tab) => /* @__PURE__ */ jsxRuntimeExports.jsx(
        TabItem,
        {
          tab,
          onClick: () => openTab(tab.id)
        },
        tab.id
      )) })
    ] }) : /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "status-banner", children: "No clients are currently connected. You can connect from the Playwright CLI or MCP server by passing the --extension flag." }),
    /* @__PURE__ */ jsxRuntimeExports.jsx(AuthTokenSection, {})
  ] }) });
};
const setup = window.top === window ? setupAddress(window.location.search) : void 0;
const SetupApp = ({ address }) => {
  const [showsToken, setShowsToken] = reactExports.useState(false);
  return /* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "app-container", children: /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "content-wrapper", children: [
    /* @__PURE__ */ jsxRuntimeExports.jsx(SetupCard, { address }),
    showsToken ? /* @__PURE__ */ jsxRuntimeExports.jsx(AuthTokenSection, {}) : /* @__PURE__ */ jsxRuntimeExports.jsx(Button, { variant: "default", onClick: () => setShowsToken(true), children: "Show the token" })
  ] }) });
};
const container = document.getElementById("root");
if (container) {
  const root = clientExports.createRoot(container);
  root.render(setup === void 0 ? /* @__PURE__ */ jsxRuntimeExports.jsx(StatusApp, {}) : /* @__PURE__ */ jsxRuntimeExports.jsx(SetupApp, { address: setup }));
}
