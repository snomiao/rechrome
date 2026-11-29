# Secret transfer safety

Implemented in this change: `read-secret ... --exec <command> [args...]` first completes
an authorized, nonempty read, then starts the trusted command directly and sends the value
only on stdin. Denied/empty reads do not start it. This does not widen permissions. A started
sink may already have written remotely before a timeout or failure; inspect the destination
before retrying. An authorized sink can deliberately encode or transmit its input.

The daemon also scrubs recognized provider tokens and secret-labelled snapshot controls in
its output, logs, text artifacts and served files. Known-value/password masking remains.
This is heuristic protection, not a guarantee for unknown opaque strings, encodings or pixels.
Playwright can briefly write an original artifact before the post-command scrub; this change
does not alter its fork or claim pre-serialization redaction. No existing runtime is restarted.

## Proposed browser-to-browser authorization — DESIGN ONLY, NOT IMPLEMENTED

A separate transfer-only operation would fill one pinned destination field without exporting
the value to the caller or the system clipboard. It must not reuse a listener-wide raw-read
grant or expose a reusable management credential to the shared client.

This limits the transfer operation and reduces accidental disclosure; it is not isolation
from a client that already has arbitrary source-profile UI, screenshot or eval access. Such
a client may deliberately reveal or capture visible secrets, including unmasked screenshot
pixels. Any stronger isolation also needs narrower source-profile/session access policy.

An authenticated local operator must review source and destination origins, tabs and fields.
The resulting one-use capability must bind exact share/device identity, transport audience,
profile, both session/tab/document generations, exact origins and field references, operation
and byte limit. Pending requests do not authorize, enumerate tabs or read anything. Outstanding
requests/grants are bounded, have a short TTL, and are atomically reserved/consumed before
asynchronous work. Cancel, disconnect and navigation revoke the authorization; replay,
wrong-device and simultaneous use are denied. Refs cannot be reinterpreted on a new document.

The trusted daemon would revalidate those bindings, read and require a nonempty value through
the source's existing page-scoped socket, and revalidate/fill the exact destination through
its own page-scoped socket. No clipboard, cross-origin page fetch, raw stdout, value-bearing
log, correlatable digest or agent-visible secret snapshot participates. Source and destination
remain independent origin-checked operations; they do not grant arbitrary cross-origin eval.
Temporary buffers should be released without claiming guaranteed erasure in a GC runtime.

Default completion fills only. Submitting or overwriting a remote secret needs a separately
explicit action. Return sanitized status/metadata. A failed destination validation causes no
write; failures after fill are reported as indeterminate or filled-not-submitted, without
replaying the one-use grant. Exactly-once remote writes need destination idempotency support.

Before implementation, synthetic multi-origin tests must cover replay/TTL/wrong identity,
wrong generation/origin/ref, cancellation races and navigation, empty-source no-write,
unchanged non-target fields, untouched clipboard, no automatic submit, and clean logs/artifacts.
This design is not currently an available command and does not change share/listener policy.
