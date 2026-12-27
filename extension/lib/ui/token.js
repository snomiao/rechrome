/*! Rechrome fork: modified by rechrome contributors (2026).
 * Playwright: Copyright (c) Microsoft Corporation; Apache-2.0.
 * See LICENSE, NOTICE, MODIFICATIONS.md and THIRD_PARTY_NOTICES.txt. */
(function polyfill() {
  const relList = document.createElement("link").relList;
  if (relList && relList.supports && relList.supports("modulepreload"))
    return;
  for (const link of document.querySelectorAll('link[rel="modulepreload"]'))
    processPreload(link);
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type !== "childList")
        continue;
      for (const node of mutation.addedNodes)
        if (node.tagName === "LINK" && node.rel === "modulepreload")
          processPreload(node);
    }
  }).observe(document, { childList: true, subtree: true });
  function getFetchOpts(link) {
    const fetchOpts = {};
    if (link.integrity)
      fetchOpts.integrity = link.integrity;
    if (link.referrerPolicy)
      fetchOpts.referrerPolicy = link.referrerPolicy;
    if (link.crossOrigin === "use-credentials")
      fetchOpts.credentials = "include";
    else if (link.crossOrigin === "anonymous")
      fetchOpts.credentials = "omit";
    else
      fetchOpts.credentials = "same-origin";
    return fetchOpts;
  }
  function processPreload(link) {
    if (link.ep)
      return;
    link.ep = true;
    const fetchOpts = getFetchOpts(link);
    fetch(link.href, fetchOpts);
  }
})();
const KEY = "auth-token";
function generateAuthToken() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return btoa(String.fromCharCode.apply(null, Array.from(array))).replace(/[+/=]/g, (match) => {
    switch (match) {
      case "+":
        return "-";
      case "/":
        return "_";
      case "=":
        return "";
      default:
        return match;
    }
  });
}
function renewAuthToken() {
  const token = generateAuthToken();
  localStorage.setItem(KEY, token);
  return token;
}
const getOrCreateAuthToken = () => localStorage.getItem(KEY) || renewAuthToken();
export {
  getOrCreateAuthToken as g,
  renewAuthToken as r
};
