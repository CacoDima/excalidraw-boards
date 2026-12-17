// The done-when list: a second account, a group of viewers, an editor removed,
// a single-board grant, and a public link that can be turned off.
import { execFile } from "node:child_process";
import { type AddressInfo } from "node:net";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server/index.ts";

const PASSWORD = "correct-horse";

type Jar = { cookie?: string };
type Step = { status: number; data: any };

const el = (id: string, version: number) => ({
  id,
  type: "rectangle",
  version,
  versionNonce: 1,
  isDeleted: false,
  updated: 1,
});

describe("accounts, groups, projects and public links", () => {
  let dir: string;
  let base: string;
  let close: () => Promise<void>;
  const owner: Jar = {};
  const guest: Jar = {};
  let ownerToken = "";
  let guestToken = "";
  let guestId = "";
  let projectId = "";

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "access-"));
    const app = await createApp({ dataDir: dir, publicUrl: "http://127.0.0.1:3779" });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    expect((await call({}, "GET", "/api/tree")).status).toBe(401);
    const created = await call(owner, "POST", "/api/signup", { email: "owner@example.com", password: PASSWORD });
    expect(created.status).toBe(201);
    expect(created.data.serverOwner).toBe(true);
    const other = await call(guest, "POST", "/api/signup", { email: "guest@example.com", password: PASSWORD });
    expect(other.data.serverOwner).toBe(false);
    guestId = other.data.id;

    const tree = await call(owner, "GET", "/api/tree");
    projectId = tree.data.projects[0].id;
    expect(tree.data.projects[0].name).toBe("Personal");
    expect(tree.data.projects[0].boards.map((b: { id: string }) => b.id)).toEqual(["Untitled"]);

    ownerToken = (await call(owner, "POST", "/api/tokens", { name: "agent" })).data.token;
    guestToken = (await call(guest, "POST", "/api/tokens", { name: "agent" })).data.token;
  }, 30_000);

  afterAll(async () => {
    await close?.();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  async function call(jar: Jar, method: string, url: string, body?: unknown): Promise<Step> {
    const res = await fetch(base + url, {
      method,
      headers: {
        "x-client-id": "test",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(jar.cookie ? { cookie: jar.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const lines = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
    for (const line of lines) {
      const match = /session=([^;]*)/.exec(line);
      if (match) jar.cookie = match[1] ? `session=${match[1]}` : undefined;
    }
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }

  async function listen(url: string, jar: Jar, during: () => Promise<void>) {
    const ctrl = new AbortController();
    const res = await fetch(base + url, { headers: jar.cookie ? { cookie: jar.cookie } : {}, signal: ctrl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const events: { type: string; projectId?: string; id?: string }[] = [];
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = raw.split("\n").find((l) => l.startsWith("data:"));
            if (line) events.push(JSON.parse(line.slice(5).trim()));
          }
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") throw err;
      }
    })();
    await during();
    await new Promise((r) => setTimeout(r, 80));
    ctrl.abort();
    await pump;
    return events;
  }

  it("hides an unshared project from the other account, the event stream and MCP", async () => {
    const tree = await call(guest, "GET", "/api/tree");
    expect(tree.data.projects.map((p: { id: string }) => p.id)).not.toContain(projectId);
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(404);
    expect((await call({}, "GET", "/api/library")).status).toBe(401);

    await call(owner, "PUT", "/api/library", { libraryItems: [{ id: "icon", elements: [] }] });
    expect((await call(guest, "GET", "/api/library")).data.libraryItems).toEqual([]);
    expect((await call(owner, "GET", "/api/library")).data.libraryItems).toHaveLength(1);

    const hidden = await listen("/api/events", guest, async () => {
      const saved = await call(owner, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [el("1", 1)] });
      expect(saved.status).toBe(200);
    });
    expect(hidden.filter((e) => e.projectId === projectId)).toEqual([]);

    const seen = await listen("/api/events", owner, async () => {
      await call(owner, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [el("1", 2)] });
    });
    expect(seen.some((e) => e.type === "board" && e.id === "Untitled")).toBe(true);

    const anon = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(anon.status).toBe(401);

    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${guestToken}` } } }));
    const listed = await client.callTool({ name: "list_boards", arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(textOf(listed)).not.toContain(projectId);
    const read = await client.callTool({ name: "read_board", arguments: { project: projectId, board: "Untitled" } });
    expect(read.isError).toBe(true);
    await client.close();
  }, 20_000);

  it("lets a group of viewers open every board and blocks their saves", async () => {
    const group = await call(owner, "POST", "/api/groups", { name: "Reviewers" });
    expect((await call(owner, "POST", `/api/groups/${group.data.id}/members`, { email: "guest@example.com" })).status).toBe(204);
    // Membership alone opens nothing.
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(404);
    expect((await call(owner, "PUT", `/api/projects/${projectId}/shares`, { kind: "group", groupId: group.data.id, role: "viewer" })).status).toBe(204);

    const tree = await call(guest, "GET", "/api/tree");
    const shared = tree.data.projects.find((p: { id: string }) => p.id === projectId);
    expect(shared.role).toBe("viewer");
    expect(shared.boards.map((b: { id: string }) => b.id)).toContain("Untitled");
    const read = await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`);
    expect(read.status).toBe(200);
    expect(read.data.role).toBe("viewer");
    expect((await call(guest, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [el("1", 3)] })).status).toBe(403);
    expect((await call(guest, "POST", "/api/boards", { project: projectId, folder: "", name: "Nope" })).status).toBe(403);

    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${guestToken}` } } }));
    const denied = await client.callTool({ name: "add_elements", arguments: { project: projectId, board: "Untitled", elements: [{ type: "rectangle", id: "x" }] } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toMatch(/view/i);
    await client.close();

    const removed = await listen("/api/events", guest, async () => {
      expect((await call(owner, "DELETE", `/api/groups/${group.data.id}/members/${guestId}`)).status).toBe(204);
    });
    expect(removed.some((e) => e.type === "access" && e.projectId === projectId)).toBe(true);
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(404);
    expect((await call(guest, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [el("1", 4)] })).status).toBe(404);
  }, 20_000);

  it("lets an editor draw, merges with the owner, and drops them on the next request", async () => {
    expect((await call(owner, "PUT", `/api/projects/${projectId}/shares`, { kind: "account", email: "guest@example.com", role: "editor" })).status).toBe(204);
    expect((await call(guest, "POST", "/api/boards", { project: projectId, folder: "", name: "Scratch" })).status).toBe(201);
    expect((await call(guest, "POST", "/api/move", { project: projectId, kind: "board", from: "Scratch", to: "Notes" })).status).toBe(200);
    expect((await call(guest, "PUT", `/api/projects/${projectId}/shares`, { kind: "account", email: "owner@example.com", role: "viewer" })).status).toBe(403);

    const baseSave = await call(owner, "PUT", `/api/board?project=${projectId}&id=Notes`, { elements: [el("1", 1)] });
    expect(baseSave.status).toBe(200);
    await call(owner, "PUT", `/api/board?project=${projectId}&id=Notes`, { elements: [el("1", 1), el("2", 1)] });
    const merged = await call(guest, "PUT", `/api/board?project=${projectId}&id=Notes`, { elements: [el("1", 2)] });
    expect(merged.status).toBe(200);
    expect(merged.data.merged.elements.map((e: { id: string }) => e.id).sort()).toEqual(["1", "2"]);

    expect((await call(owner, "DELETE", `/api/projects/${projectId}/shares?kind=account&id=${guestId}`)).status).toBe(204);
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Notes`)).status).toBe(404);
    expect((await call(guest, "PUT", `/api/board?project=${projectId}&id=Notes`, { elements: [el("1", 3)] })).status).toBe(404);
  });

  it("grants one board without the rest of the project", async () => {
    expect((await call(owner, "PUT", `/api/projects/${projectId}/board-shares`, { board: "Notes", kind: "account", email: "guest@example.com", role: "editor" })).status).toBe(204);
    const tree = await call(guest, "GET", "/api/tree");
    const shared = tree.data.projects.find((p: { id: string }) => p.id === projectId);
    expect(shared.role).toBe("board");
    expect(shared.boards.map((b: { id: string }) => b.id)).toEqual(["Notes"]);
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(404);
    expect((await call(guest, "PUT", `/api/board?project=${projectId}&id=Notes`, { elements: [el("9", 1)] })).status).toBe(200);
    expect((await call(guest, "POST", "/api/boards", { project: projectId, folder: "", name: "Extra" })).status).toBe(403);

    const second = await call(owner, "POST", "/api/projects", { name: "Other" });
    expect((await call(guest, "POST", "/api/move", { project: projectId, kind: "board", from: "Notes", to: "Notes", toProject: second.data.id })).status).toBe(403);
    expect((await call(owner, "POST", "/api/move", { project: projectId, kind: "board", from: "Notes", to: "Notes", toProject: second.data.id })).status).toBe(200);
    const after = await call(owner, "GET", "/api/tree");
    const moved = after.data.projects.find((p: { id: string }) => p.id === second.data.id);
    expect(moved.boards.map((b: { id: string }) => b.id)).toContain("Notes");
  });

  it("opens one board from a public link and makes the url dead when the link is turned off", async () => {
    const created = await call(owner, "POST", `/api/projects/${projectId}/link`, { board: "Untitled" });
    expect(created.status).toBe(201);
    const token = created.data.url.split("/v/")[1];

    const pub = await call({}, "GET", `/api/public/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.data.name).toBe("Untitled");
    expect(pub.data.scene.elements.map((e: { id: string }) => e.id)).toEqual(["1"]);
    expect(pub.data.projects).toBeUndefined();
    expect((await call({}, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(401);
    expect((await call({}, "GET", "/api/tree")).status).toBe(401);
    expect((await call({}, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [] })).status).toBe(401);

    const asBearer = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(asBearer.status).toBe(401);
    expect(((await asBearer.json()) as { error: string }).error).toMatch(/public link/);

    const live = await listen(`/api/public/${token}/events`, {}, async () => {
      await call(owner, "PUT", `/api/board?project=${projectId}&id=Untitled`, { elements: [el("1", 5)] });
    });
    expect(live.some((e) => e.type === "board")).toBe(true);

    const revoked = await listen(`/api/public/${token}/events`, {}, async () => {
      expect((await call(owner, "DELETE", `/api/projects/${projectId}/link?board=Untitled`)).status).toBe(204);
    });
    expect(revoked.some((e) => e.type === "revoked")).toBe(true);
    expect((await call({}, "GET", `/api/public/${token}`)).status).toBe(404);
    expect((await call({}, "GET", `/api/public/${token}/events`)).status).toBe(404);
  });
});

describe("legacy boards become the first account's project", () => {
  let dir: string;
  let base: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-"));
    await fs.mkdir(path.join(dir, "boards"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "boards", "Legacy.excalidraw"),
      JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements: [], appState: {}, files: {} }),
    );
    await fs.writeFile(path.join(dir, "library.excalidrawlib"), JSON.stringify({ type: "excalidrawlib", version: 2, libraryItems: [{ id: "kept" }] }));
    const app = await createApp({ dataDir: dir, publicUrl: "http://127.0.0.1:3779" });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterAll(async () => {
    await close?.();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it("moves the old tree and library onto the server owner", async () => {
    const jar: Jar = {};
    const res = await fetch(base + "/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "owner@example.com", password: PASSWORD }),
    });
    const cookie = (typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""]).join(";");
    const match = /session=([^;]*)/.exec(cookie);
    jar.cookie = match ? `session=${match[1]}` : undefined;
    const treeRes = await fetch(base + "/api/tree", { headers: { cookie: jar.cookie ?? "" } });
    const tree = (await treeRes.json()) as { projects: { id: string; name: string; boards: { id: string }[] }[] };
    expect(tree.projects[0].name).toBe("Boards");
    expect(tree.projects[0].boards.map((b) => b.id)).toContain("Legacy");
    const me = await fetch(base + "/api/me", { headers: { cookie: jar.cookie ?? "" } });
    expect(((await me.json()) as { legacyProjectId: string }).legacyProjectId).toBe(tree.projects[0].id);
    const library = await fetch(base + "/api/library", { headers: { cookie: jar.cookie ?? "" } });
    expect(((await library.json()) as { libraryItems: unknown[] }).libraryItems).toEqual([{ id: "kept" }]);
    await expect(fs.stat(path.join(dir, "boards"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("reset-password", () => {
  it("replaces the password from the shell once the server is stopped", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reset-"));
    const start = async () => {
      const app = await createApp({ dataDir: dir, publicUrl: "http://127.0.0.1:3779" });
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const stop = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      return { url, stop };
    };
    const first = await start();
    const signup = await fetch(first.url + "/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ada@example.com", password: PASSWORD }),
    });
    expect(signup.status).toBe(201);
    await first.stop();

    await promisify(execFile)(process.execPath, ["scripts/reset-password.mjs", "ada@example.com", "replacement-password"], {
      env: { ...process.env, DATA_DIR: dir },
    });

    const second = await start();
    const oldLogin = await fetch(second.url + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ada@example.com", password: PASSWORD }),
    });
    expect(oldLogin.status).toBe(401);
    const login = await fetch(second.url + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ada@example.com", password: "replacement-password" }),
    });
    expect(login.status).toBe(200);
    await second.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }, 30_000);
});

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}
