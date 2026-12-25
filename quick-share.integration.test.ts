import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { ShareClient } from "./share-client.ts";
import { exchangeKey, makeIdentity, seal, unseal } from "./quick-share-crypto.ts";
import { startSignalRelay } from "./signal-relay.ts";
import { readShares } from "./shares.ts";

test("the tray helper delivers a private link on a loopback WebRTC connection only after host approval", async () => {
  const home = await mkdtemp(join(tmpdir(), "rech-quick-rtc-"));
  const relay = startSignalRelay({ host: "127.0.0.1", port: 0 });
  const signal = `http://127.0.0.1:${relay.port}/`;
  const env = { ...process.env, HOME: home, USERPROFILE: home, RECH_ICE_SERVERS: "[]" };
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let client: ShareClient | undefined;
  try {
    await mkdir(join(home, ".rechrome"));
    await writeFile(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "fixture", token: "fixture" } }));
    await writeFile(join(home, ".rechrome", "listeners.json"), JSON.stringify({ version: 1, listeners: [{name:"local", host:"127.0.0.1", port:18123, key:"fixture-management-only", profiles:"*"}],
      rtcListeners: [{ name: "qa-rtc", kind: "webrtc", signal }] }));
    const cli = [process.execPath, join(import.meta.dir, "rechrome.ts")];
    const setting = Bun.spawn([...cli, "tray", "transport", "qa-rtc"], { cwd: home, env, stdout: "pipe", stderr: "ignore" });
    expect(await setting.exited).toBe(0);
    const helper = Bun.spawn([...cli, "tray", "quick-service"], { cwd: home, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    child = helper;
    const send = (action: object) => { helper.stdin.write(JSON.stringify(action) + "\n"); helper.stdin.flush(); };
    const lines = createInterface({ input: Readable.fromWeb(helper.stdout as any) })[Symbol.asyncIterator]();
    async function next(accept: (m: any) => boolean) {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw Error("tray helper exited early");
        const message = JSON.parse(line.value);
        if (message.error) throw Error("tray helper reported an error");
        if (accept(message)) return message;
      }
    }
    expect((await next(m => m.state)).state).toMatchObject({ via: "qa-rtc", requests: [] });
    send({ action: "invite", profile: "qa" });
    const invite = new URL((await next(m => m.invite)).invite);
    const params = new URLSearchParams(invite.hash.slice(1)), room = params.get("i")!;
    const { RTCPeerConnection } = await import("node-datachannel/polyfill");
    client = new ShareClient(room, signal, { RTCPeerConnection });
    const identity = await makeIdentity(), key = await exchangeKey(identity, params.get("host")!, room);
    const call = async (route: string, body: unknown) => client!.call("POST", route, { key: identity.publicKey, proof: await seal(key, route, body) });
    const pending = await call("/quick/request", { name: "Fixture" });
    expect(pending.status).toBe(201);
    expect((await call("/quick/status", pending.data)).data).toEqual({ state: "waiting" });
    const tray = (await next(m => m.state?.requests?.length)).state.requests[0];
    expect(tray.id).toBe(pending.data.id);
    expect(tray.label).toContain("Fixture");
    expect((await readShares(join(home, ".rechrome", "shares.json"))).shares).toHaveLength(0);
    send({ action: "approve", invite: tray.invite, id: tray.id });
    await next(m => m.state?.requests?.length === 0);
    const approved = await call("/quick/status", pending.data);
    const grant = await unseal(key, "approved", approved.data.reply);
    expect(new URL(grant.url).pathname).toBe("/share/");
    expect((await client.call("POST", "/redeem", {})).status).toBe(403);
    expect((await client.call("POST", "/run", {})).status).toBe(403);
    helper.stdin.end();
    expect(await helper.exited).toBe(0);
  } finally {
    client?.close();
    if (child && child.exitCode === null) child.kill();
    relay.stop(true); await rm(home, { recursive: true, force: true });
  }
}, 35_000);
