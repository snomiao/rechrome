import { describe, test, expect } from "bun:test";
import { parseUrl, authCheck, DEFAULT_PORT, ENV_KEY, deriveIdentity, normalizeRemote, normalizeCommandArgs, withDefaultScheme, resolveChromeProfileSelector, resolveGlobalProfile, extractGlobalProfileArg } from "./rechrome.ts";
import { isUnderDir, splitCommand, groupLabel, projectOf, isIsoSession } from "./serve.ts";
import { sandboxConnectionWarning } from "./rechrome.ts";

describe("sandbox connection warning", () => {
  test("explains restricted network access including localhost", () => {
    const warning = sandboxConnectionWarning({ CODEX_SANDBOX_NETWORK_DISABLED: "1" });
    expect(warning).toContain("even on localhost");
    expect(warning).toContain("outside the sandbox");
    expect(warning).toContain("with approval");
  });

  test("treats a detected sandbox as a possible cause, not proof", () => {
    const warning = sandboxConnectionWarning({ CODEX_SANDBOX: "seatbelt" });
    expect(warning).toContain("may block");
    expect(warning).toContain("check that the daemon is running");
  });

  test("does not warn for ordinary clients or disabled restriction flags", () => {
    expect(sandboxConnectionWarning({})).toBeNull();
    expect(sandboxConnectionWarning({ CODEX_CI: "1" })).toBeNull();
    expect(sandboxConnectionWarning({ CODEX_SANDBOX_NETWORK_DISABLED: "0" })).toBeNull();
  });
});

describe("parseUrl", () => {
  test("parses key, host, and port from an http URL", () => {
    const result = parseUrl("http://mykey@example.com:9999");
    expect(result).toMatchObject({ key: "mykey", host: "example.com", port: 9999, protocol: "http" });
  });

  test("falls back to scheme default port when port is missing", () => {
    const result = parseUrl("http://mykey@example.com");
    expect(result).toMatchObject({ key: "mykey", host: "example.com", port: 80, protocol: "http" });
  });

  test("uses 443 for https when port is missing", () => {
    const result = parseUrl("https://mykey@example.com");
    expect(result).toMatchObject({ host: "example.com", port: 443, protocol: "https" });
  });

  test("handles URL-safe base64 characters in key", () => {
    const result = parseUrl("http://ab_c-dEf12@host:8080");
    expect(result.key).toBe("ab_c-dEf12");
  });

  test("parses localhost URLs", () => {
    const result = parseUrl("http://k@localhost:13775");
    expect(result).toMatchObject({ key: "k", host: "localhost", port: 13775, protocol: "http" });
  });

  test("extracts extension_id, token, profile, user_data_dir from query params", () => {
    const result = parseUrl(
      "http://k@host:13775?extension_id=EID&token=TOK&profile=Profile%201&user_data_dir=/tmp/ud",
    );
    expect(result).toMatchObject({
      extensionId: "EID",
      extensionToken: "TOK",
      profileDirectory: "Profile 1",
      userDataDir: "/tmp/ud",
    });
  });
});

describe("authCheck", () => {
  test("returns null for valid bearer token", () => {
    const req = new Request("http://localhost/run", {
      headers: { Authorization: "Bearer secret123" },
    });
    expect(authCheck(req, "secret123")).toBeNull();
  });

  test("returns 401 for wrong bearer token", () => {
    const req = new Request("http://localhost/run", {
      headers: { Authorization: "Bearer wrong" },
    });
    const res = authCheck(req, "secret123");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
  });

  test("returns 401 when no authorization header", () => {
    const req = new Request("http://localhost/run");
    const res = authCheck(req, "secret123");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
  });

  test("returns 401 for empty bearer token", () => {
    const req = new Request("http://localhost/run", {
      headers: { Authorization: "Bearer " },
    });
    const res = authCheck(req, "secret123");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
  });
});

describe("constants", () => {
  test("ENV_KEY is RECHROME_URL", () => {
    expect(ENV_KEY).toBe("RECHROME_URL");
  });

  test("DEFAULT_PORT is 13775", () => {
    expect(DEFAULT_PORT).toBe(13775);
  });
});

describe("normalizeCommandArgs", () => {
  test("maps human-friendly tab aliases", () => {
    expect(normalizeCommandArgs(["tabs"])).toEqual(["tab-list"]);
    expect(normalizeCommandArgs(["list"])).toEqual(["tab-list"]);
  });

  test("does not mutate caller args or rewrite other commands", () => {
    const args = ["open", "https://example.com"];
    expect(normalizeCommandArgs(args)).toEqual(args);
    expect(args).toEqual(["open", "https://example.com"]);
  });

  test("gives a bare navigation target a scheme (open/goto/tab-new only)", () => {
    expect(normalizeCommandArgs(["open", "hello.com"])).toEqual(["open", "https://hello.com"]);
    expect(normalizeCommandArgs(["goto", "--headed", "a.io/x?y=1"])).toEqual(["goto", "--headed", "https://a.io/x?y=1"]);
    // A value-taking flag's value is not the target (Codex review of #22).
    expect(normalizeCommandArgs(["open", "--profile", "my-profile", "hello.com"])).toEqual(["open", "--profile", "my-profile", "https://hello.com"]);
    expect(normalizeCommandArgs(["open", "--browser=chrome", "hello.com"])).toEqual(["open", "--browser=chrome", "https://hello.com"]);
    expect(normalizeCommandArgs(["tab-new", "localhost:3000"])).toEqual(["tab-new", "http://localhost:3000"]);
    expect(normalizeCommandArgs(["open"])).toEqual(["open"]);
    expect(normalizeCommandArgs(["eval", "hello.com"])).toEqual(["eval", "hello.com"]);
  });

  test("finds the command behind options, as the CLI does (#184)", () => {
    expect(normalizeCommandArgs(["--raw", "close"])).toEqual(["close", "--raw"]);
    expect(normalizeCommandArgs(["--json", "tabs"])).toEqual(["tab-list", "--json"]);
    expect(normalizeCommandArgs(["--raw", "open", "hello.com"])).toEqual(["open", "--raw", "https://hello.com"]);
    expect(normalizeCommandArgs(["--raw", "eval", "hello.com"])).toEqual(["--raw", "eval", "hello.com"]);
    expect(normalizeCommandArgs(["-s=x", "open", "hello.com"])).toEqual(["-s=x", "open", "https://hello.com"]);
    expect(normalizeCommandArgs(["-s=x", "--raw", "open", "localhost:3000"])).toEqual(["-s=x", "open", "--raw", "http://localhost:3000"]);
    expect(normalizeCommandArgs(["-s=x", "list"])).toEqual(["-s=x", "list"]);
  });
});

describe("withDefaultScheme", () => {
  test("adds https:// to a bare host and http:// to loopback", () => {
    expect(withDefaultScheme("hello.com")).toBe("https://hello.com");
    expect(withDefaultScheme("example.com:8443/a")).toBe("https://example.com:8443/a");
    expect(withDefaultScheme("127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
    expect(withDefaultScheme("[::1]:8080")).toBe("http://[::1]:8080");
    // Loopback is matched by exact hostname, not prefix (Codex review of #22).
    expect(withDefaultScheme("localhost.example.com")).toBe("https://localhost.example.com");
    expect(withDefaultScheme("127.example.com/x")).toBe("https://127.example.com/x");
    expect(withDefaultScheme("localhost")).toBe("http://localhost");
    expect(withDefaultScheme("127.0.0.1")).toBe("http://127.0.0.1");
  });

  test("leaves URLs with a scheme and file paths alone", () => {
    for (const u of ["https://a.com", "http://a.com", "about:blank", "file:///tmp/x", "data:text/html,hi", "./page.html", "/tmp/x.html", "C:\\x.html"])
      expect(withDefaultScheme(u)).toBe(u);
  });
});

describe("resolveChromeProfileSelector", () => {
  const profiles: Array<[string, { user_name?: string; name?: string }]> = [
    ["Default", { user_name: "person@example.com", name: "Work" }],
    ["Profile 1", { user_name: "other@example.com", name: "Personal" }],
    ["Profile 2", { name: "Guest" }],
  ];

  test("resolves exact email before profile name and folder", () => {
    const conflicting: typeof profiles = [
      ["Default", { user_name: "work", name: "Default profile" }],
      ["Profile 1", { user_name: "other@example.com", name: "work" }],
      ["work", { name: "Folder match" }],
    ];
    expect(resolveChromeProfileSelector(conflicting, "WORK")?.[0]).toBe("Default");
  });

  test("falls back to exact profile name, then exact folder name", () => {
    expect(resolveChromeProfileSelector(profiles, "personal")?.[0]).toBe("Profile 1");
    expect(resolveChromeProfileSelector(profiles, "profile 2")?.[0]).toBe("Profile 2");
  });

  test("does not accept partial email matches", () => {
    expect(resolveChromeProfileSelector(profiles, "person")).toBeNull();
  });

  test("rejects bare menu numbers", () => {
    expect(() => resolveChromeProfileSelector(profiles, "1")).toThrow("no longer accepts menu numbers");
  });

  test("allows numbered profile folder names when written in full", () => {
    expect(resolveChromeProfileSelector(profiles, "Profile 1")?.[0]).toBe("Profile 1");
  });
});

describe("isUnderDir", () => {
  test("relative file under base is contained", () => {
    expect(isUnderDir("/work", "out/a.png")).toBe(true);
  });
  test("parent-escape is not contained", () => {
    expect(isUnderDir("/work", "../etc/passwd")).toBe(false);
  });
  test("base itself is not 'under'", () => {
    expect(isUnderDir("/work", ".")).toBe(false);
  });
  test("a different absolute path is not contained", () => {
    // On POSIX an absolute candidate resolves outside; on Windows a different drive does too.
    const other = process.platform === "win32" ? "D:/x.png" : "/other/x.png";
    expect(isUnderDir("/work", other)).toBe(false);
  });
});

describe("splitCommand", () => {
  test("splits a plain command on spaces", () => {
    expect(splitCommand("node /repo/cli.js")).toEqual(["node", "/repo/cli.js"]);
  });
  test("keeps a double-quoted path with spaces intact", () => {
    expect(splitCommand('"C:\\Program Files\\nodejs\\node.exe" C:/repo/cli.js'))
      .toEqual(["C:\\Program Files\\nodejs\\node.exe", "C:/repo/cli.js"]);
  });
  test("empty string yields no tokens", () => {
    expect(splitCommand("")).toEqual([]);
  });
});

describe("normalizeRemote", () => {
  test("ssh remote -> host/owner/repo", () => {
    expect(normalizeRemote("git@github.com:snomiao/rechrome.git")).toBe("github.com/snomiao/rechrome");
  });
  test("https remote drops scheme/.git", () => {
    expect(normalizeRemote("https://github.com/snomiao/rechrome.git")).toBe("github.com/snomiao/rechrome");
  });
  test("strips embedded credentials", () => {
    expect(normalizeRemote("https://user:tok@github.com/snomiao/rechrome.git")).toBe("github.com/snomiao/rechrome");
  });
});

describe("deriveIdentity", () => {
  const base = { host: "mac", remote: "github.com/o/repo" };

  test("worktree mode keys on the worktree root path, not the branch", () => {
    const a = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a", root: "/wt/a", branch: "main" });
    const b = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a/sub", root: "/wt/a", branch: "main" });
    // cd-ing into a subdir keeps the same key (key is the worktree root, not cwd)
    expect(a.key).toBe(b.key);
    expect(a.key).toBe("worktree:/wt/a");
  });

  test("collision fix: two worktrees on the SAME branch get DIFFERENT keys", () => {
    const a = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a", root: "/wt/a", branch: "main" });
    const b = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/b", root: "/wt/b", branch: "main" });
    expect(a.key).not.toBe(b.key);
  });

  test("mutable fix: switching branch in the same worktree keeps the key", () => {
    const before = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a", root: "/wt/a", branch: "main" });
    const after = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a", root: "/wt/a", branch: "feature" });
    expect(before.key).toBe(after.key);
    // ...but the human label still reflects the current branch
    expect(after.label).toBe("github.com/o/repo#a@feature");
  });

  test("detached HEAD does not degrade the key (no branch in key)", () => {
    const detached = deriveIdentity({ ...base, mode: "worktree", cwd: "/wt/a", root: "/wt/a", branch: "a1b2c3d" });
    expect(detached.key).toBe("worktree:/wt/a");
  });

  test("branch mode restores the legacy <remote>/tree/<branch> key", () => {
    const id = deriveIdentity({ ...base, mode: "branch", cwd: "/wt/a", root: "/wt/a", branch: "main" });
    expect(id.key).toBe("https://github.com/o/repo/tree/main");
  });

  test("cwd mode keys on the exact directory", () => {
    const id = deriveIdentity({ ...base, mode: "cwd", cwd: "/wt/a/sub", root: "/wt/a", branch: "main" });
    expect(id.key).toBe("cwd:/wt/a/sub");
  });

  test("non-git falls back to host:cwd for both key and label", () => {
    const id = deriveIdentity({ host: "mac", mode: "worktree", cwd: "/tmp/x", root: null, remote: null, branch: null });
    expect(id.key).toBe("worktree:/tmp/x");
    expect(id.label).toBe("mac:/tmp/x");
  });
});

describe("groupLabel", () => {
  test("a session with a name shows that", () => {
    expect(groupLabel("github.com/o/repo#main@main", "iso_login")).toBe("login");
    expect(groupLabel("github.com/o/repo#main@main", "checkout")).toBe("checkout");
    expect(groupLabel("github.com/o/repo#main@main", "iso_check-the-prices-of-tomorrow")).toBe("check-the-prices-of-tom…");
  });
  test("any other one shows its project", () => {
    expect(groupLabel("github.com/o/repo#main@main")).toBe("repo");
    expect(groupLabel("github.com/o/repo#main@main", "iso-deadbeef")).toBe("repo");
    expect(groupLabel("github.com/o/repo#dir@feat/x")).toBe("repo:feat/x");
    expect(groupLabel("github.com/o/repo#repo")).toBe("repo");
    expect(groupLabel("dir@master")).toBe("dir");
    // A "#" in the branch, or in the folder.
    expect(groupLabel("github.com/o/repo#main@fix/#12")).toBe("repo:fix/#12");
    expect(groupLabel("dir@fix/#12")).toBe("dir:fix/#12");
    expect(groupLabel("github.com/o/repo#fix-#12@main")).toBe("repo");
    expect(groupLabel("fix-#12@main")).toBe("fix-#12");
  });
  test("older clients and folders without git", () => {
    expect(groupLabel("https://github.com/o/repo/tree/branch")).toBe("repo:branch");
    expect(groupLabel("mac:/path/to/dir")).toBe("dir");
    expect(groupLabel("mac:/path/to/user@dir")).toBe("user@dir");
    expect(groupLabel("192.168.0.7")).toBe("192.168.0.7");
    expect(groupLabel("")).toBe("");
  });
});

describe("projectOf", () => {
  const socketRoot = "/tmp/pw-1/cli", remote = "github.com/o/repo";
  const of = (label: string, key: string, more: { scope?: string; share?: string } = {}) => projectOf({ label, key, socketRoot, ...more });
  const at = (root: string, branch: string, remote?: string) => {
    const { label, key } = deriveIdentity({ mode: "worktree", host: "mac", cwd: root, root, branch, remote });
    return of(label, key);
  };
  test("the worktrees of a repository are one project", () => {
    const main = at("/ws/repo/tree/main", "main", remote);
    expect(main).toEqual({ key: expect.stringMatching(/^[0-9a-f]{20}$/), name: "repo" });
    expect(at("/ws/repo/tree/fix", "fix/#12", remote)).toEqual(main);
    expect(at("/ws/repo/tree/fix-#12", "a@b", remote)).toEqual(main);
    expect(of(`https://${remote}/tree/fix/#12`, `https://${remote}/tree/fix/#12`)).toEqual(main); // an older client
    expect(at("/ws/repo/tree/main", "main", "github.com/other/repo").key).not.toBe(main.key);
    expect(projectOf({ label: `${remote}#main@main`, key: "worktree:/ws", socketRoot: "/tmp/pw-2/cli" }).key).not.toBe(main.key);
  });
  test("without a repository's address, the folder is the project", () => {
    const [a, b] = [at("/ws/a/tree/main", "main"), at("/ws/b/tree/main", "main")];
    expect(a.name).toBe("main");
    expect(b.key).not.toBe(a.key);
    expect(at("/ws/a", "main", "../origin").key).not.toBe(at("/ws/b", "main", "../origin").key);
    expect(at("/ws/user@dir", "main").name).toBe("user@dir");
    expect(of("mac:/tmp/x", "worktree:/tmp/x").name).toBe("x");
    // Older clients send no key of their own.
    expect(of("mac:/tmp/x", "mac:/tmp/x").key).not.toBe(of("mac:/tmp/y", "mac:/tmp/y").key);
    expect(of("mac:/", "worktree:/").name).not.toBe("");
    expect(of("a", `worktree:/${"n".repeat(100)}`).name).toHaveLength(64);
  });
  test("a guest never shares the owner's, nor another guest's", () => {
    const label = `${remote}#main@main`, key = "worktree:/ws/repo";
    const guest = (device: string, claims: string, key: string) => of(claims, `share:s1:${device}:${key}`, { scope: `share:s1:${device}`, share: "alice" });
    const all = [of(label, key), of(label, `scoped:${key}`, { scope: "listener:lan" }), guest("d1", "alice", key), guest("d2", "alice", key)];
    expect(new Set(all.map(project => project.key)).size).toBe(4);
    // Whatever it says that it works on.
    expect(guest("d1", label, "worktree:/elsewhere")).toEqual(all[2]!);
    expect(all[2]!.name).toBe("alice");
  });
});

describe("isIsoSession", () => {
  test("matches a namespaced --isolate session", () => {
    expect(isIsoSession("a1b2c3d4-iso-deadbeefdeadbeef")).toBe(true);
  });
  test("matches a bare iso session", () => {
    expect(isIsoSession("iso-deadbeef")).toBe(true);
  });
  test("does not match a normal session key hash", () => {
    expect(isIsoSession("a1b2c3d4")).toBe(false);
  });
  test("does not match a non-iso named session", () => {
    expect(isIsoSession("a1b2c3d4-myflow")).toBe(false);
  });
});

describe("resolveGlobalProfile", () => {
  const registry = {
    "you@example.com": { extensionId: "abc123", token: "tok001", profileDir: "Profile 1" },
    "other@example.com": { extensionId: "def456", token: "tok002", profileDir: "Default", userDataDir: "/tmp/ud" },
  };
  const cache = {
    "Default": { user_name: "other@example.com", name: "Work" },
    "Profile 1": { user_name: "you@example.com", name: "Personal" },
    "Profile 2": { name: "Guest" },
  };

  test("resolves by exact registry email key (case-insensitive)", async () => {
    const result = await resolveGlobalProfile(registry, null, "You@Example.com");
    expect(result.email).toBe("you@example.com");
    expect(result.entry.profileDir).toBe("Profile 1");
    expect(result.entry.token).toBe("tok001");
  });

  test("resolves by Chrome profile name via cache → email → registry", async () => {
    const result = await resolveGlobalProfile(registry, cache, "Personal");
    expect(result.email).toBe("you@example.com");
    expect(result.entry.profileDir).toBe("Profile 1");
  });

  test("resolves by Chrome profile folder name via cache → email → registry", async () => {
    const result = await resolveGlobalProfile(registry, cache, "Profile 1");
    expect(result.email).toBe("you@example.com");
    expect(result.entry.extensionId).toBe("abc123");
  });

  test("resolves by email via cache when not a direct registry key", async () => {
    const result = await resolveGlobalProfile(registry, cache, "other@example.com");
    expect(result.email).toBe("other@example.com");
    expect(result.entry.profileDir).toBe("Default");
    expect(result.entry.userDataDir).toBe("/tmp/ud");
  });

  test("throws when cache is null and registry key not found", async () => {
    await expect(resolveGlobalProfile(registry, null, "Unknown"))
      .rejects.toThrow("does not match any registered email");
  });

  test("throws when profile not found in cache", async () => {
    await expect(resolveGlobalProfile(registry, cache, "Nonexistent"))
      .rejects.toThrow("does not match any Chrome profile");
  });

  test("throws when profile has no email", async () => {
    await expect(resolveGlobalProfile(registry, cache, "Guest"))
      .rejects.toThrow("has no email associated");
  });

  test("throws when email from cache is not in registry", async () => {
    const noReg = { "you@example.com": { extensionId: "a", token: "t", profileDir: "Default" } };
    await expect(resolveGlobalProfile(noReg, cache, "other@example.com"))
      .rejects.toThrow("is not registered");
  });

  test("throws for empty selector", async () => {
    await expect(resolveGlobalProfile(registry, cache, ""))
      .rejects.toThrow("requires a non-empty value");
  });

  test("throws for ambiguous profile name match", async () => {
    const dupCache = {
      "Profile 1": { user_name: "a@x.com", name: "Work" },
      "Profile 2": { user_name: "b@x.com", name: "Work" },
    };
    await expect(resolveGlobalProfile(registry, dupCache, "Work"))
      .rejects.toThrow("matches multiple profiles");
  });

  test("rejects bare menu numbers", async () => {
    await expect(resolveGlobalProfile(registry, cache, "1"))
      .rejects.toThrow("no longer accepts menu numbers");
  });
});

describe("extractGlobalProfileArg", () => {
  test("extracts --profile <val> from the leading flags", () => {
    const { args, selector } = extractGlobalProfileArg(
      ["--profile", "you@example.com", "open", "https://example.com"],
    );
    expect(selector).toBe("you@example.com");
    expect(args).toEqual(["open", "https://example.com"]);
  });

  test("extracts --profile=<val> from the leading flags", () => {
    const { args, selector } = extractGlobalProfileArg(
      ["--profile=you@example.com", "eval", "() => document.title"],
    );
    expect(selector).toBe("you@example.com");
    expect(args).toEqual(["eval", "() => document.title"]);
  });

  test("keeps a --profile placed after the subcommand (playwright-cli's own flag)", () => {
    const { args, selector } = extractGlobalProfileArg(
      ["open", "--profile", "/tmp/my-user-data-dir", "https://example.com"],
    );
    expect(selector).toBeUndefined();
    expect(args).toEqual(["open", "--profile", "/tmp/my-user-data-dir", "https://example.com"]);
  });

  test("keeps other leading flags (e.g. -s=...) alongside --profile", () => {
    const { args, selector } = extractGlobalProfileArg(
      ["-s=iso-deadbeef", "--profile", "other@example.com", "open", "about:blank"],
    );
    expect(selector).toBe("other@example.com");
    expect(args).toEqual(["-s=iso-deadbeef", "open", "about:blank"]);
  });

  test("last occurrence of --profile wins", () => {
    const { args, selector } = extractGlobalProfileArg(
      ["--profile", "a@x.com", "--profile=b@x.com", "open", "about:blank"],
    );
    expect(selector).toBe("b@x.com");
    expect(args).toEqual(["open", "about:blank"]);
  });

  test("throws when --profile is missing its value", () => {
    expect(() => extractGlobalProfileArg(["--profile"])).toThrow("requires a value");
    expect(() => extractGlobalProfileArg(["--profile", "--isolate", "open"])).toThrow("requires a value");
  });

  test("returns undefined selector when no --profile flag is present", () => {
    const { args, selector } = extractGlobalProfileArg(["open", "https://example.com"]);
    expect(selector).toBeUndefined();
    expect(args).toEqual(["open", "https://example.com"]);
  });
});

describe("keepProfileParam", () => {
  test("rewriting RECHROME_URL for a new key keeps the saved ?profile=", async () => {
    const { keepProfileParam } = await import("./rechrome.ts");
    expect(keepProfileParam("http://newkey@127.0.0.1:13775/", "http://old@127.0.0.1:13775/?profile=you%40example.com"))
      .toBe("http://newkey@127.0.0.1:13775/?profile=you%40example.com");
    expect(keepProfileParam("http://newkey@127.0.0.1:13775/?profile=b", "http://old@127.0.0.1:13775/?profile=a"))
      .toBe("http://newkey@127.0.0.1:13775/?profile=b");
    expect(keepProfileParam("http://newkey@127.0.0.1:13775/", undefined)).toBe("http://newkey@127.0.0.1:13775/");
    expect(keepProfileParam("http://newkey@127.0.0.1:13775/", `"http://old@127.0.0.1:13775/?profile=work"`))
      .toBe("http://newkey@127.0.0.1:13775/?profile=work");
    expect(keepProfileParam("http://newkey@127.0.0.1:13775/", "not a url")).toBe("http://newkey@127.0.0.1:13775/");
  });
});
