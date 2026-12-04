"""Generate docs/demo.svg: a looping, CSS-only animation of sharing a Chrome profile with an online
agent through rechrome, with subtitles. No scripts (GitHub renders README SVGs as <img>).
Usage: python3 scripts/gen-demo-svg.py docs/demo.svg"""
import sys
from html import escape

T = 26.0  # loop length, seconds
W, H = 960, 560
FADE = 0.25
css: list[str] = []
body: list[str] = []
_n = 0


def pct(t: float) -> str:
    return f"{max(0.0, min(100.0, t / T * 100)):.3f}%"


def show(start: float, end: float = T - 0.4) -> str:
    """A class that fades the element in at `start` and out at `end` (seconds), each loop."""
    global _n
    _n += 1
    name = f"s{_n}"
    if start <= 0:
        frames = f"0%,{pct(end)}{{opacity:1}}{pct(end + FADE)},100%{{opacity:0}}"
    else:
        frames = f"0%,{pct(start - FADE)}{{opacity:0}}{pct(start)},{pct(end)}{{opacity:1}}{pct(end + FADE)},100%{{opacity:0}}"
    css.append(f".{name}{{opacity:0;animation:k{name} {T}s linear infinite}}@keyframes k{name}{{{frames}}}")
    return name


def move(name: str, points: list[tuple[float, float, float]]) -> None:
    """Keyframes for translate(x,y) at times t: points = [(t, x, y), ...]."""
    frames = "".join(f"{pct(t)}{{transform:translate({x}px,{y}px)}}" for t, x, y in points)
    css.append(f".{name}{{animation:k{name} {T}s ease-in-out infinite}}@keyframes k{name}{{0%{{transform:translate({points[0][1]}px,{points[0][2]}px)}}{frames}100%{{transform:translate({points[-1][1]}px,{points[-1][2]}px)}}}}")


def text(x, y, s, cls="", size=12.5, fill="#c9d1d9", weight=400, mono=False, anchor="start", extra=""):
    fam = "m" if mono else "f"
    body.append(f'<text x="{x}" y="{y}" class="{fam} {cls}" font-size="{size}" fill="{fill}" font-weight="{weight}" text-anchor="{anchor}" {extra}>{escape(s)}</text>')


def rect(x, y, w, h, fill, rx=6, stroke="none", cls="", extra=""):
    body.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{stroke}" class="{cls}" {extra}/>')


def group(cls: str):
    body.append(f'<g class="{cls}">')


def end():
    body.append("</g>")


def window(x, y, w, h, title):
    rect(x, y, w, h, "#161b22", rx=10, stroke="#30363d")
    body.append(f'<path d="M{x} {y + 26}h{w}" stroke="#30363d"/>')
    for i, c in enumerate(("#f85149", "#d29922", "#3fb950")):
        body.append(f'<circle cx="{x + 14 + i * 14}" cy="{y + 13}" r="4.5" fill="{c}" opacity=".85"/>')
    text(x + w / 2, y + 17, title, size=11.5, fill="#8b949e", anchor="middle")


GREEN, BLUE, DIM, FG, RED = "#7ee2a8", "#58a6ff", "#8b949e", "#e6edf3", "#ff7b72"
LINK = "https://rechrome.pages.dev/share/#rech1_invite_7fQx…"

# ── frame ──────────────────────────────────────────────────────────────────────
rect(0.5, 0.5, W - 1, H - 1, "#0d1117", rx=16, stroke="#30363d")
text(24, 36, "YOUR COMPUTER", size=11, fill=GREEN, weight=600, extra='letter-spacing="2"')
text(496, 36, "AN AI AGENT'S BROWSER, ANYWHERE", size=11, fill=BLUE, weight=600, extra='letter-spacing="2"')

# ── left: terminal ─────────────────────────────────────────────────────────────
window(24, 48, 440, 176, "Terminal")
group(show(0.5)); text(38, 94, "$ rech share you@example.com --webrtc --name agent", mono=True, fill=FG); end()
group(show(1.5)); text(38, 114, 'Share "agent": you@example.com', mono=True, fill=DIM); end()
group(show(1.8)); text(38, 134, "Invite for one device:", mono=True, fill=DIM); end()
group(show(2.1)); text(38, 154, LINK, mono=True, fill=GREEN); end()
group(show(22.6)); text(38, 184, "$ rech share revoke agent", mono=True, fill=FG); end()
group(show(23.3)); text(38, 204, 'Revoked "agent": its access ends now.', mono=True, fill=DIM); end()

# ── left: your Chrome ──────────────────────────────────────────────────────────
cx, cy, cw, ch = 24, 238, 440, 246
rect(cx, cy, cw, ch, "#161b22", rx=10, stroke="#30363d")
for i, c in enumerate(("#f85149", "#d29922", "#3fb950")):
    body.append(f'<circle cx="{cx + 14 + i * 14}" cy="{cy + 14}" r="4.5" fill="{c}" opacity=".85"/>')
rect(cx + 58, cy + 5, 96, 20, "#0d1117", rx=6); text(cx + 68, cy + 19, "Mail", size=11, fill=DIM)
rect(cx + 158, cy + 5, 70, 20, "#0d1117", rx=6); text(cx + 168, cy + 19, "Docs", size=11, fill=DIM)
group(show(16.4))
rect(cx + 234, cy + 7, 44, 16, "#238636", rx=8); text(cx + 256, cy + 19, "agent", size=10, fill="#fff", anchor="middle", weight=600)
rect(cx + 282, cy + 5, 132, 20, "#21262d", rx=6, stroke="#238636"); text(cx + 292, cy + 19, "Example Domain", size=11, fill=FG)
end()
rect(cx + 10, cy + 32, cw - 20, 22, "#0d1117", rx=11)
group(show(0, 16.2)); text(cx + 24, cy + 47, "mail.example.com", size=11.5, fill=DIM); end()
group(show(16.4)); text(cx + 24, cy + 47, "example.com", size=11.5, fill=FG); end()
group(show(11.9))
rect(cx + 1, cy + 60, cw - 2, 24, "#1f2a37", rx=0)
text(cx + 14, cy + 76, '"rechrome" started debugging this browser', size=11, fill="#a5d6ff")
end()
# page body: your mail, then example.com opened by the agent
group(show(0, 16.2))
for i in range(5):
    rect(cx + 20, cy + 98 + i * 26, 18, 18, "#21262d", rx=9)
    rect(cx + 46, cy + 100 + i * 26, 120 + (i * 37) % 90, 6, "#30363d", rx=3)
    rect(cx + 46, cy + 110 + i * 26, 220 - (i * 23) % 70, 5, "#21262d", rx=2.5)
end()
group(show(16.4))
text(cx + cw / 2, cy + 128, "Example Domain", size=20, fill=FG, weight=700, anchor="middle")
for i, wd in enumerate((300, 280, 240)):
    rect(cx + (cw - wd) / 2, cy + 146 + i * 14, wd, 6, "#30363d", rx=3)
text(cx + cw / 2, cy + 206, "Learn more", size=12, fill=BLUE, anchor="middle")
end()

# ── left, scene 5: the Audit tab ───────────────────────────────────────────────
group(show(20.6))
rect(cx, cy, cw, ch, "#161b22", rx=10, stroke="#3fb950")
text(cx + 16, cy + 24, "rechrome settings", size=11.5, fill=DIM)
text(cx + cw - 16, cy + 24, "rechrome.pages.dev/admin", size=11, fill=DIM, anchor="end")
for i, tab in enumerate(("Shares", "Profiles", "Audit")):
    on = tab == "Audit"
    rect(cx + 16 + i * 76, cy + 36, 68, 22, "#238636" if on else "#21262d", rx=11)
    text(cx + 50 + i * 76, cy + 51, tab, size=11, fill="#fff" if on else DIM, anchor="middle", weight=600 if on else 400)
rows = [("18:51:02", "connected", "web: Chrome on Linux"), ("18:51:09", "open https://example.com", "ok"),
        ("18:51:10", "screenshot", "ok"), ("18:51:12", "snapshot", "ok"), ("18:51:20", "revoked", "by you")]
for i, (t, what, res) in enumerate(rows):
    y = cy + 84 + i * 30
    body.append(f'<g class="{show(20.9 + i * 0.35 if i < 4 else 23.5)}">')
    rect(cx + 16, y - 15, cw - 32, 24, "#0d1117", rx=5)
    text(cx + 26, y + 1, t, size=11, fill=DIM, mono=True)
    text(cx + 92, y + 1, "agent · " + what, size=11.5, fill=FG if i < 4 else RED, mono=True)
    text(cx + cw - 26, y + 1, res, size=11, fill=GREEN if res == "ok" else DIM, anchor="end")
    end()
end()

# ── right: the agent's browser ─────────────────────────────────────────────────
rx_, ry, rw, rh = 496, 48, 440, 436
rect(rx_, ry, rw, rh, "#161b22", rx=10, stroke="#30363d")
for i, c in enumerate(("#f85149", "#d29922", "#3fb950")):
    body.append(f'<circle cx="{rx_ + 14 + i * 14}" cy="{ry + 14}" r="4.5" fill="{c}" opacity=".85"/>')
rect(rx_ + 58, ry + 4, rw - 70, 20, "#0d1117", rx=10)
group(show(0, 9.8)); text(rx_ + 70, ry + 18, "agent.example.ai", size=11, fill=DIM); end()
group(show(10.0, 20.4)); text(rx_ + 70, ry + 18, "rechrome.pages.dev/share/", size=11, fill=FG); end()
group(show(20.6)); text(rx_ + 70, ry + 18, "agent.example.ai", size=11, fill=DIM); end()

# chat (scenes 1-2 and 5)
def bubble(x, y, w, lines, fill, color=FG, mono_idx=()):
    rect(x, y, w, 16 + 17 * len(lines), fill, rx=10)
    for i, s in enumerate(lines):
        text(x + 12, y + 20 + i * 17, s, size=12, fill=color if i not in mono_idx else "#cde4ff", mono=i in mono_idx)


group(show(0, 9.8))
text(rx_ + rw / 2, ry + 70, "What can I do for you?", size=15, fill=DIM, anchor="middle")
end()
group(show(5.0, 9.8))
bubble(rx_ + 70, ry + 96, 356, ["Here's a link to my Chrome:", "…/share/#rech1_invite_7fQx…", "Open example.com there and tell me", "the page title."], "#1f6feb", "#fff", mono_idx=(1,))
end()
group(show(6.6, 9.8))
bubble(rx_ + 14, ry + 196, 300, ["Opening your link in my browser…"], "#21262d")
end()
group(show(20.6))
bubble(rx_ + 70, ry + 52, 356, ["Here's a link to my Chrome:", "…/share/#rech1_invite_7fQx…", "Open example.com there and tell me", "the page title."], "#1f6feb", "#fff", mono_idx=(1,))
bubble(rx_ + 14, ry + 152, 330, ['Done. The page title is "Example Domain".', "I opened it in your Chrome over rechrome."], "#21262d")
end()
group(show(23.6))
rect(rx_ + 14, ry + 214, 412, 30, "#2d1416", rx=8, stroke="#f8514966")
text(rx_ + 26, ry + 234, "rechrome: this link was revoked. Access ended.", size=12, fill=RED)
end()

# share page (scene 3)
group(show(10.0, 14.8))
text(rx_ + 20, ry + 56, "RECHROME", size=10, fill=GREEN, weight=600, extra='letter-spacing="2"')
text(rx_ + 20, ry + 84, "Someone shared a Chrome with you", size=18, fill=FG, weight=700)
for i, s in enumerate(["This link controls the Chrome profile", "you@example.com on the computer \"my-mac\".", "It needs a real browser with JavaScript and WebRTC."]):
    text(rx_ + 20, ry + 110 + i * 18, s, size=12, fill=DIM)
rect(rx_ + 20, ry + 176, 400, 30, "#0d1117", rx=6, stroke="#30363d")
text(rx_ + 32, ry + 196, "Name for this browser: web: Chrome on Linux", size=11.5, fill=DIM)
rect(rx_ + 20, ry + 220, 88, 32, "#0f2a1a", rx=6, stroke="#3fb950"); text(rx_ + 64, ry + 241, "Connect", size=13, fill=GREEN, anchor="middle", weight=600)
end()
group(show(11.8, 14.8))
rect(rx_ + 20, ry + 270, 260, 28, "#0f2a1a", rx=14); text(rx_ + 34, ry + 289, "● Connected (end-to-end encrypted)", size=12, fill=GREEN)
end()

# control panel (scene 4)
group(show(15.0, 20.4))
text(rx_ + 20, ry + 60, "Shared Chrome", size=18, fill=FG, weight=700)
text(rx_ + 20, ry + 82, "● Connected (end-to-end encrypted) · you@example.com", size=11.5, fill=GREEN)
text(rx_ + 20, ry + 108, "Address", size=11, fill=DIM, weight=600)
rect(rx_ + 20, ry + 116, 330, 28, "#0d1117", rx=6, stroke="#30363d")
rect(rx_ + 358, ry + 116, 62, 28, "#0f2a1a", rx=6, stroke="#3fb950"); text(rx_ + 389, ry + 135, "Open", size=12, fill=GREEN, anchor="middle", weight=600)
end()
group(show(15.5, 20.4)); text(rx_ + 30, ry + 135, "https://example.com", size=12, fill=FG, mono=True); end()
group(show(16.6, 20.4))
text(rx_ + 20, ry + 172, "Current page", size=11, fill=DIM, weight=600)
text(rx_ + 20, ry + 192, "Title", size=12.5, fill=DIM); text(rx_ + 60, ry + 192, "Example Domain", size=12.5, fill=FG)
end()
group(show(17.1, 20.4))
text(rx_ + 20, ry + 222, "Screenshot", size=11, fill=DIM, weight=600)
rect(rx_ + 20, ry + 230, 200, 130, "#0d1117", rx=6, stroke="#30363d")
text(rx_ + 120, ry + 286, "Example Domain", size=12, fill=FG, weight=700, anchor="middle")
for i, wd in enumerate((150, 130)):
    rect(rx_ + 120 - wd / 2, ry + 298 + i * 10, wd, 4, "#30363d", rx=2)
text(rx_ + 120, ry + 336, "Learn more", size=9, fill=BLUE, anchor="middle")
end()
group(show(17.6, 20.4))
text(rx_ + 236, ry + 222, "Elements on the page", size=11, fill=DIM, weight=600)
rect(rx_ + 236, ry + 230, 184, 30, "#0d1117", rx=6, stroke="#30363d")
text(rx_ + 246, ry + 250, "e13", size=11.5, fill=GREEN, mono=True)
text(rx_ + 274, ry + 250, "link  Learn more", size=11.5, fill=FG)
end()

# the link travelling from your terminal to the agent (end of scene 1)
group(show(3.6, 5.1)); group("fly")
rect(0, 0, 150, 22, "#0f2a1a", rx=11, stroke="#3fb950")
text(75, 15, "rech1_invite_7fQx…", size=11, fill=GREEN, mono=True, anchor="middle")
end(); end()
move("fly", [(3.6, 150, 140), (4.9, 630, 150)])

# the agent's pointer: Connect (scene 3), Open (scene 4)
group(show(10.4, 16.4)); group("ptr")
body.append('<path d="M0 0 L0 18 L5 13 L9 21 L12 20 L8 12 L15 12 Z" fill="#fff" stroke="#0d1117" stroke-width="1"/>')
end(); end()
move("ptr", [(10.4, 720, 420), (11.2, 556, 288), (11.5, 556, 288), (15.0, 556, 288), (15.9, 885, 180), (16.4, 885, 180)])
css.append(".ptr>path{transform-box:fill-box}")

# ── subtitles ──────────────────────────────────────────────────────────────────
rect(24, 498, W - 48, 44, "#161b22", rx=10)
subs = [(0, 5.0, "1  On the computer with Chrome, make a share link for one profile"),
        (5.0, 10.0, "2  Paste the link to an AI agent that has a real browser"),
        (10.0, 15.0, "3  The agent opens it and connects, end-to-end encrypted over WebRTC"),
        (15.0, 20.6, "4  It drives your signed-in Chrome: open pages, click, type, read the screen"),
        (20.6, T - 0.4, "5  You see every action in the Audit tab, and revoking the link ends it")]
for a, b, s in subs:
    group(show(a, b - FADE if b < T - 0.4 else b))
    num, rest = s.split("  ", 1)
    text(48, 526, num, size=16, fill=GREEN, weight=700)
    text(70, 526, rest, size=16, fill=FG, weight=500)
    end()

svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-labelledby="t d">
<title id="t">rechrome: let an online AI agent use your Chrome</title>
<desc id="d">1. On the computer with Chrome, run rech share to make a share link for one profile. 2. Paste the link to an AI agent that has a real browser. 3. The agent opens the link and connects, end-to-end encrypted over WebRTC. 4. It drives your signed-in Chrome: it opens example.com in a new tab group in your Chrome and reads the title. 5. Every action shows in the Audit tab of the rechrome settings, and rech share revoke ends the agent's access.</desc>
<style>.f{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}}.m{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}}
{"".join(css)}
@media (prefers-reduced-motion:reduce){{*{{animation-delay:-17.8s!important;animation-play-state:paused!important}}}}</style>
{chr(10).join(body)}
</svg>
"""
open(sys.argv[1], "w").write(svg)
print(f"wrote {sys.argv[1]} ({len(svg)} bytes)")
