import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.cwd() + "/vendor/playwright-cli/")("playwright-core");
const base = "http://127.0.0.1:4555"; mkdirSync("shots", { recursive: true });
const browser = await chromium.launch(); let bad = 0;
const wrong = (...a) => { bad++; console.log("WRONG", ...a); };
for (const [size, width, colorScheme] of [["wide", 1000, "light"], ["dark", 1000, "dark"], ["narrow", 380, "light"]]) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
  for (const state of ["none", "one", "three", "on", "error", "left-on", "hosted", "older-daemon"]) {
    const page = await context.newPage(); page.on("pageerror", e => wrong(state, e.message));
    await page.goto(`${base}/${state}/`); await page.waitForTimeout(600);
    const tab = page.getByRole("tab", { name: "Computers" });
    if (await tab.count()) await tab.click(); else console.log("no tab in", state);
    await page.waitForTimeout(300);
    const w = await page.evaluate(() => document.documentElement.scrollWidth); if (w > width) wrong(size, state, "is", w, "wide");
    await page.screenshot({ path: `shots/${size}-${state}.png`, fullPage: true });
    await page.close();
  }
  await context.close();
}
// By keyboard only, and what is typed survives the refresh every 4 s.
const page = await (await browser.newContext({ viewport: { width: 1000, height: 900 } })).newPage();
await page.goto(`${base}/one/`); await page.waitForTimeout(600); await page.getByRole("tab", { name: "Computers" }).click();
const seen = []; await page.locator("body").press("Home");
for (let i = 0; i < 40; i++) { await page.keyboard.press("Tab"); seen.push(await page.evaluate(() => { const e = document.activeElement; return `${e.tagName.toLowerCase()} ${(e.getAttribute("aria-label") || e.labels?.[0]?.textContent || e.textContent || "").trim().slice(0, 50)} ${getComputedStyle(e).outlineStyle !== "none" || getComputedStyle(e).boxShadow !== "none" ? "" : "(no visible focus)"}`; })); }
console.log("TAB ORDER\n" + seen.join("\n"));
await page.getByRole("button", { name: /^Edit/ }).first().click(); const name = page.getByRole("textbox").first(); await name.fill("typed-by-me");
await page.screenshot({ path: "shots/edit.png", fullPage: true }); await page.waitForTimeout(9000);
if (await name.inputValue() !== "typed-by-me") wrong("the refresh wiped the name");
await page.getByRole("button", { name: "Cancel" }).first().click();
await page.getByRole("button", { name: /^Remove/ }).first().dblclick(); await page.waitForTimeout(700); await page.screenshot({ path: "shots/remove.png", fullPage: true });
await page.goto(`${base}/none/`); await page.waitForTimeout(600); await page.getByRole("tab", { name: "Computers" }).click();
await page.getByRole("button", { name: /Add a computer/ }).first().click(); await page.screenshot({ path: "shots/add.png", fullPage: true });
await browser.close(); console.log(bad ? `${bad} wrong` : "all right"); process.exit(bad ? 1 : 0);
