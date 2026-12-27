# Rechrome extension modifications

Derived from microsoft/playwright, Apache-2.0. Upstream extension baseline:
`bb6c00957` (extension 0.2.1); audited fork revision: `62472742d`.

Modified by rechrome contributors:

- `manifest.json`: version, and permissions for tab groups and for closing the tabs
  of a lost session (storage, alarms, idle, scripting, webNavigation), and for finding
  the files that a session's pages download (downloads), and for the process's priority and
  the token (offscreen).
- `src/ownedTabs.ts` (added): the list of tabs a rech session opened; closes them after
  a grace period when the session is lost, and gives them back when it returns, also after a
  reload of the extension.
- `src/projectGroups.ts` (added): one tab group for all sessions of a project.
- `src/frontTabs.ts` (added): which tab the user has in front, so that they keep it when a
  session works in the background.
- `src/downloads.ts` (added): where Chrome puts a file that a session's page downloads.
- `src/daemonLink.ts` (added): a standing link to the rech daemon, over which a session opens
  without a start of Chrome, and the extension reloads itself for a newer version.
- `src/ui/session.html` (added): the empty page where such a session's tab starts.
- `src/priority.ts`, `src/ui/offscreen.html`, `src/ui/offscreen.ts` (added): keep the extension's
  process out of the background priority, or Chrome stops the worker on a busy computer, and make
  the token right after the installation.
- `src/version.ts` (added): which version of the worker runs. `vite.sw.config.mts` builds it in.
- `src/background.ts`, `src/connectedTabGroup.ts`, `src/pendingConnection.ts`,
  `src/relayConnection.ts`: concurrent clients, client tab groups, shorter titles,
  recovery from stalled relay connections, whose tab is whose, and why a connection ends.
- `src/protocolHandlers.ts`: says when the client opens or closes a tab, and keeps clients out of the
  status page, which has the token.
- `src/ui/authToken.tsx`: tells the worker about a new token. What makes tokens moved to
  `src/ui/token.ts`.
- `src/ui/setupRequest.ts`, `src/ui/setupCard.tsx` (added), `src/ui/status.tsx`,
  `src/ui/connect.css`: `rech setup` asks for the token, and gets it after a click on Allow.
- `src/ui/connect.tsx`: client name forwarding on token-bypass connections and
  recovery from a stalled extension service worker.
- `vite.config.mts`, `vite.sw.config.mts`: ship licensing documents and retain
  modification notices in generated bundles through `licensePlugin.ts`.

Generated JavaScript and the manifest in the shipped extension incorporate these
changes. Upstream copyright and license notices remain applicable. Rechrome's
root MIT license does not replace the Apache-2.0 terms for inherited code.
