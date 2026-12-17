import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopAgentProgram, desktopAppMatches, desktopUp, bindDesktop, ensureDesktopTaskSpace, projectDesktopBinding, registeredDesktopBinding, showDesktopBinding, unbindDesktop, type DesktopClient, type DesktopTerminal } from "../scripts/lib/runtime/desktop.ts";
import { callerSpace, managedContext } from "../scripts/lib/runtime/context.ts";
import { loadProject } from "../scripts/lib/team/project.ts";
import { makeProject, writeRole } from "./helpers.ts";

test("the Desktop adapter recognizes Claude, Codex, Antigravity (agy), and Grok programs and status apps", () => {
  expect(desktopAgentProgram({ address: "t1", state: "live", argv: ["/usr/local/bin/agy"], cwd: "/demo", labels: {} })).toBe("agy");
  expect(desktopAgentProgram({ address: "t2", state: "live", argv: ["/usr/local/bin/grok"], cwd: "/demo", labels: {} })).toBe("grok");
  expect(desktopAgentProgram({ address: "t3", state: "live", argv: ["/bin/zsh"], cwd: "/demo", labels: {} })).toBeUndefined();
  expect(desktopAppMatches("agy", "antigravity")).toBe(true);
  expect(desktopAppMatches("agy", "agy")).toBe(true);
  expect(desktopAppMatches("claude", "claude-code")).toBe(true);
  expect(desktopAppMatches("grok", "grok")).toBe(true);
  expect(desktopAppMatches("agy", "codex")).toBe(false);
});

function fixture() {
  const project = makeProject();
  writeRole(project.root, "lead", { kind: "codex" });
  writeRole(project.root, "developer", { kind: "codex", worktree: true });
  let document: any = null, version = 0;
  const terminals: DesktopTerminal[] = [];
  const calls: { method: string; params: Record<string, any> }[] = [];
  const space = { id: "space-one", machine: null, tabs: [{ terminals: [{ terminal: "caller" }] }] };
  const client: DesktopClient = {
    spaces: () => [space],
    executable: kind => `/bin/${kind}`,
    park() { throw new Error("Unexpected native detach"); },
    closeEmptyTaskSpace() { throw new Error("Unexpected native space close"); },
    rpc<T>(method: string, params: Record<string, any>): T {
      calls.push({ method, params });
      if (method === "doc.get") return structuredClone({ value: document, version }) as T;
      if (method === "doc.set") {
        if (params.version !== version) throw new Error("conflict");
        document = structuredClone(params.value); version++;
        return { version } as T;
      }
      if (method === "terminal.list") return { terminals } as T;
      if (method === "terminal.run") {
        const terminal = { address: `t${terminals.length + 1}`, state: "live", argv: params.argv,
          cwd: params.cwd, labels: params.labels, status: null };
        terminals.push(terminal);
        return terminal as T;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };
  return { ...project, client, terminals, calls, space };
}

describe("verified runtime context", () => {
  const terminal: DesktopTerminal = { address: "caller", state: "live", argv: ["codex"], cwd: "/project", labels: { "herdr.space": "space-one" } };
  test("uses live runtime evidence and rejects stale, missing or ambiguous contexts", () => {
    const probes = { core: () => terminal, tui: () => "w1:p1" };
    expect(managedContext({ HC_TERMINAL_ID: "caller" }, probes).kind).toBe("desktop");
    expect(managedContext({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, probes).kind).toBe("tui");
    expect(() => managedContext({}, probes)).toThrow("Cannot verify");
    expect(() => managedContext({ HC_TERMINAL_ID: "stale" }, probes)).toThrow("Cannot verify");
    expect(() => managedContext({ HERDR_ENV: "1", HERDR_PANE_ID: "wrong" }, probes)).toThrow("Cannot verify");
    expect(() => managedContext({ HC_TERMINAL_ID: "caller", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, probes)).toThrow("Two managed");
    expect(() => managedContext({ HC_TERMINAL_ID: "caller" }, { ...probes, core: () => ({ ...terminal, state: "finished" }) })).toThrow("Cannot verify");
  });
  test("uses explicit Core opt-in before UI attachment and rejects conflicting ownership", () => {
    const f = fixture();
    try {
      expect(callerSpace(terminal, f.client)).toBe("space-one");
      expect(callerSpace({ ...terminal, address: "newly-created" }, f.client)).toBe("space-one");
      expect(() => callerSpace({ ...terminal, labels: {} }, f.client)).toThrow("no space binding");
      const list = f.client.spaces;
      f.client.spaces = () => [...list(), { ...f.space, id: "other-space" }];
      expect(() => callerSpace(terminal, f.client)).toThrow("conflicting space ownership");
    } finally { f.cleanup(); }
  });
});

test("up binds persistently, reuses one resident, defers isolated roles and leaves task files alone", () => {
  const f = fixture();
  try {
    const project = loadProject(f.root);
    const initial = desktopUp(project, f.client, { space: "space-one" });
    expect(initial.roles.map(role => [role.role, role.action])).toEqual([["developer", "deferred"], ["lead", "started"]]);
    const saved = initial.binding;
    expect(showDesktopBinding(f.client, "space-one")).toEqual(saved);
    expect(projectDesktopBinding(project, f.client)).toEqual(saved);
    expect(existsSync(join(f.root, ".herdr/desktop.json"))).toBe(false);
    expect(f.terminals[0]!.argv).toContain("--no-daemon");
    const trust = f.terminals[0]!.argv.find(arg => arg.startsWith("projects="))!;
    expect(Bun.TOML.parse(trust)).toEqual({ projects: { [saved.root]: { trust_level: "trusted" } } });
    expect(f.terminals[0]!.labels["team.project"]).toBe(saved.root);
    expect(f.terminals[0]!.labels["herdr.space"]).toBe("space-one");
    expect(f.calls.find(call => call.method === "terminal.run")!.params.no_parent).toBe(true);
    expect(f.calls.find(call => call.method === "terminal.run")!.params.env.PATH).toBe(process.env["PATH"]);
    expect(desktopUp(project, f.client).roles.find(role => role.role === "lead")!.action).toBe("reused");
    expect(f.calls.filter(call => call.method === "terminal.run")).toHaveLength(1);
    expect(loadProject(f.root).tasks).toEqual([]);
    expect(() => unbindDesktop(project, f.client)).toThrow("still live");
    f.terminals[0]!.argv = ["/bin/zsh"];
    expect(desktopUp(project, f.client).roles.find(role => role.role === "lead")!.action).toBe("failed");
    expect(f.calls.filter(call => call.method === "terminal.run")).toHaveLength(1);
    f.terminals[0]!.state = "finished";
    unbindDesktop(project, f.client);
    expect(showDesktopBinding(f.client, "space-one")).toBeNull();
  } finally { f.cleanup(); }
});

test("different Cores bind clones independently even with a copied Desktop binding file", () => {
  const f = fixture(), other = fixture();
  try {
    other.space.id = "space-two";
    const first = bindDesktop(f, f.client, f.space.id);
    const legacy = join(other.root, ".herdr/desktop.json");
    const original = JSON.stringify(first);
    writeFileSync(legacy, original);

    expect(projectDesktopBinding(other, other.client)).toBeNull();
    const second = bindDesktop(other, other.client, other.space.id);
    expect(projectDesktopBinding(other, other.client)).toEqual(second);
    expect(projectDesktopBinding(f, f.client)).toEqual(first);
    expect(second.root).not.toBe(first.root);
    expect(second.space).not.toBe(first.space);
    unbindDesktop(other, other.client);
    expect(projectDesktopBinding(other, other.client)).toBeNull();
    expect(projectDesktopBinding(f, f.client)).toEqual(first);
    expect(readFileSync(legacy, "utf8")).toBe(original);
  } finally { f.cleanup(); other.cleanup(); }
});

test("Desktop up binds an initialized project with no roles and launches no agents", () => {
  const runtime = fixture(), project = makeProject("without-roles");
  try {
    const result = desktopUp(loadProject(project.root), runtime.client, { space: runtime.space.id });
    expect(result.binding.space).toBe(runtime.space.id);
    expect(result.roles).toEqual([]);
    expect(runtime.calls.some(call => call.method === "terminal.run")).toBe(false);
  } finally { runtime.cleanup(); project.cleanup(); }
});

test("Desktop up leaves Codex's default trust checks when a role starts outside the bound project", () => {
  const f = fixture(), other = makeProject("outside");
  try {
    symlinkSync(other.root, join(f.root, "outside"));
    writeRole(f.root, "lead", { kind: "codex", cwd: "outside" });
    desktopUp(loadProject(f.root), f.client, { space: "space-one" });
    expect(f.terminals[0]!.argv).toContain("--no-daemon");
    expect(f.terminals[0]!.argv.some(arg => arg.startsWith("projects="))).toBe(false);
  } finally { f.cleanup(); other.cleanup(); }
});

test("another project cannot take over a bound space and absent spaces are never guessed", () => {
  const f = fixture(), other = makeProject("other");
  try {
    bindDesktop({ root: f.root }, f.client, "space-one");
    expect(() => bindDesktop({ root: other.root }, f.client, "space-one")).toThrow("already bound");
    expect(() => bindDesktop({ root: other.root }, f.client, "display-name")).toThrow("No local Desktop space");
    expect(f.calls.filter(call => call.method === "terminal.run")).toHaveLength(0);
  } finally { f.cleanup(); other.cleanup(); }
});

test("an explicit Core-only binding uses the verified terminal's Space without a window", () => {
  const f = fixture();
  const caller: DesktopTerminal = { address: "caller", state: "live", argv: ["sh"], cwd: f.root, labels: { "herdr.space": "space-one" } };
  f.client.spaces = () => { throw new Error("No window on this host"); };
  try {
    expect(() => bindDesktop(f, f.client, "other-space", caller)).toThrow("intended Space");
    expect(() => bindDesktop(f, f.client, undefined, { ...caller, address: "other/caller" })).toThrow("intended Space");
    expect(() => bindDesktop(f, f.client, undefined, { ...caller, labels: {} })).toThrow("No space binding");
    const binding = bindDesktop(f, f.client, undefined, caller);
    expect(registeredDesktopBinding(f.client, "space-one")).toEqual(binding);
    expect(registeredDesktopBinding(f.client, "other-space")).toBeNull();
    expect(f.calls.filter(call => call.method === "doc.set")).toHaveLength(1);
  } finally { f.cleanup(); }
});

test("concurrent binding conflict stops before any resident launch", () => {
  const f = fixture();
  try {
    const rpc = f.client.rpc;
    f.client.rpc = (method, params) => { if (method === "doc.set") throw new Error("conflict"); return rpc(method, params); };
    expect(() => desktopUp(loadProject(f.root), f.client, { space: "space-one" })).toThrow("conflict");
    expect(f.terminals).toEqual([]);
  } finally { f.cleanup(); }
});

test("Desktop resident launch passes --settings trustedWorkspaces, --prompt-interactive and --model for agy roles", () => {
  const f = fixture();
  try {
    writeRole(f.root, "lead", { kind: "agy", model: "gemini-3.5-pro", args: ["--mode", "accept-edits"] });
    const started = desktopUp(loadProject(f.root), f.client, { space: "space-one" });
    expect(started.roles.find(role => role.role === "lead")?.action).toBe("started");
    const argv = f.terminals[0]!.argv;
    expect(argv[0]).toBe("/bin/agy");
    expect(argv[1]).toBe("--settings");
    const settings = JSON.parse(argv[2]!);
    expect(settings.trustedWorkspaces).toContain(started.binding.root);
    expect(argv.slice(3, 8)).toEqual(["--mode", "accept-edits", "--model", "gemini-3.5-pro", "--prompt-interactive"]);
    expect(argv[8]).toContain("Role: lead");
    expect(desktopUp(loadProject(f.root), f.client).roles.find(role => role.role === "lead")?.action).toBe("reused");
  } finally { f.cleanup(); }
});

test("Desktop agy launch merges trustedWorkspaces into existing inline --settings", () => {
  const f = fixture();
  try {
    writeRole(f.root, "lead", { kind: "agy", args: ["--settings", "{\"agentMode\":\"auto\"}"] });
    const started = desktopUp(loadProject(f.root), f.client, { space: "space-one" });
    const argv = f.terminals[0]!.argv;
    expect(argv.filter(arg => arg === "--settings")).toHaveLength(1);
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
    expect(settings.agentMode).toBe("auto");
    expect(settings.trustedWorkspaces).toContain(started.binding.root);
  } finally { f.cleanup(); }
});

test("bindDesktop refuses child task spaces and managed worktree checkouts without corrupting the registry", () => {
  const f = fixture(), worktree = makeProject("managed-wt");
  try {
    const parent = bindDesktop({ root: f.root }, f.client, "space-one");
    const taskSpace = ensureDesktopTaskSpace({ root: f.root }, f.client, parent, "sync@v0.1", worktree.root);
    const spaces = [
      f.space,
      { id: taskSpace.space, machine: null, tabs: [{ terminals: [{ terminal: "wt-caller" }] }] },
      { id: "space-fresh", machine: null, tabs: [{ terminals: [{ terminal: "fresh-caller" }] }] },
    ];
    f.client.spaces = () => spaces;

    // Attempting to bind either the parent project or the worktree project onto the child task space fails.
    expect(() => bindDesktop({ root: f.root }, f.client, taskSpace.space)).toThrow("child task space");
    expect(() => bindDesktop({ root: worktree.root }, f.client, taskSpace.space)).toThrow("child task space");
    // Attempting to bind the managed worktree checkout onto any other space also fails.
    expect(() => bindDesktop({ root: worktree.root }, f.client, "space-fresh")).toThrow("managed worktree checkout");

    // Registry stays valid and intact after rejected binds.
    expect(showDesktopBinding(f.client, "space-one")).toEqual(parent);
    expect(showDesktopBinding(f.client, taskSpace.space)?.feature).toBe("sync@v0.1");
    expect(projectDesktopBinding({ root: worktree.root }, f.client)).toBeNull();
  } finally { f.cleanup(); worktree.cleanup(); }
});

test("desktopUp warns when the bound Space's first terminal or folder points outside the project root", () => {
  const f = fixture(), other = makeProject("other-repo");
  try {
    const subdir = join(f.root, "packages", "sub");
    mkdirSync(subdir, { recursive: true });

    // Case 1: first live terminal cwd points to a different directory -> warning emitted.
    f.terminals.push({ address: "caller", state: "live", argv: ["/bin/zsh"], cwd: other.root, labels: { "herdr.space": "space-one" } });
    const mismatched = desktopUp(loadProject(f.root), f.client, { space: "space-one" });
    expect(mismatched.warnings).toHaveLength(1);
    expect(mismatched.warnings![0]).toContain("first terminal");
    expect(mismatched.warnings![0]).toContain("outside project root");

    // Case 2: first live terminal foreground cwd moves into a subdirectory of the project root -> no warning.
    f.terminals[0]!.foreground = { cwd: subdir, argv: ["zsh"] };
    const matched = desktopUp(loadProject(f.root), f.client);
    expect(matched.warnings).toBeUndefined();

    // Case 3: no live terminal in space.tabs, falls back to space.folder outside root -> warning emitted.
    f.terminals[0]!.state = "finished";
    (f.space as { folder?: string }).folder = other.root;
    const folderMismatch = desktopUp(loadProject(f.root), f.client);
    expect(folderMismatch.warnings).toHaveLength(1);
    expect(folderMismatch.warnings![0]).toContain("folder");

    // Case 4: space.folder matches project root -> no warning.
    (f.space as { folder?: string }).folder = f.root;
    const folderMatched = desktopUp(loadProject(f.root), f.client);
    expect(folderMatched.warnings).toBeUndefined();
  } finally { f.cleanup(); other.cleanup(); }
});
