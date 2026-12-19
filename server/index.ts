// HTTP server: the built web app, the board API, live updates (SSE) and the MCP endpoint.
// Every route except a public board link, sign-in and health requires an account.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import compression from "compression";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createConverter } from "./convert.ts";
import { type Account, type SubjectKind, Directory } from "./directory.ts";
import { HttpError } from "./errors.ts";
import { OidcClient, oidcFromEnv, safeReturnTo, type OidcConfig } from "./oidc.ts";
import { createMcpServer } from "./mcp.ts";
import { discard, relocate } from "./mutate.ts";
import { assertUuid, cleanFolder, cleanId, joinId, nameOf, parentOf } from "./paths.ts";
import { isElementList } from "./scene.ts";
import { type Kind, Store, type StoreEvent } from "./store.ts";

const PORT = Number(process.env.PORT ?? 3779);
const COOKIE = "session";
const OIDC_COOKIE = "oidc";
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const OIDC_COOKIE_MAX_AGE = 10 * 60;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_LIMIT = 20;

type Sub = {
  kind: "account" | "public";
  accountId: string;
  token: string;
  closed: boolean;
  send: (data: unknown) => void;
  close: () => void;
};

export async function createApp(options?: { dataDir?: string; publicUrl?: string; oidc?: OidcConfig | null }): Promise<Express> {
  const dataDir = path.resolve(options?.dataDir ?? process.env.DATA_DIR ?? "data");
  const publicUrl = (options?.publicUrl ?? process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");
  const oidcConfig = options && "oidc" in options ? options.oidc ?? null : oidcFromEnv(publicUrl);
  const oidc = oidcConfig ? new OidcClient(oidcConfig) : null;
  const clientDir = path.join(import.meta.dirname, "..", "client");
  // Host names this server answers to. Still in front of login: a page on another
  // site must not be able to point its own domain at this machine.
  const allowedHosts = new Set(
    ["localhost", "127.0.0.1", "[::1]", new URL(publicUrl).hostname, ...(process.env.ALLOWED_HOSTS ?? "").split(",")]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );

  const directory = new Directory(dataDir, !!oidc);
  await directory.init();
  const store = new Store(dataDir, publicUrl);
  await store.init();
  const convert = createConverter();
  const boardUrl = (projectId: string, id: string) =>
    `${publicUrl}/b/${encodeURIComponent(projectId)}/${id.split("/").map(encodeURIComponent).join("/")}`;
  const subs = new Set<Sub>();
  const failures = new Map<string, { n: number; at: number }>();

  const tell = (projectId: string, accountIds: string[]) => {
    if (accountIds.length) store.announce({ type: "access", projectId, accountIds });
  };

  const endSub = (sub: Sub, data?: unknown) => {
    if (sub.closed) return;
    sub.closed = true;
    try {
      if (data) sub.send(data);
      sub.close();
    } catch {
      // the socket is already gone
    }
    subs.delete(sub);
  };

  const pingPublic = (token: string) => {
    const live = directory.publicBoard(token);
    for (const sub of subs) {
      if (sub.kind !== "public" || sub.token !== token || sub.closed) continue;
      if (!live) endSub(sub, { type: "revoked" });
      else sub.send({ type: "board", projectId: live.projectId, id: live.boardId, etag: "", by: "move" });
    }
  };

  const fanout = (event: StoreEvent) => {
    for (const sub of subs) {
      if (sub.closed) continue;
      try {
        if (sub.kind === "account") {
          if (!directory.canSeeEvent(sub.accountId, event)) continue;
          sub.send(event.type === "access" ? { type: "access", projectId: event.projectId } : event);
          continue;
        }
        const live = directory.publicBoard(sub.token);
        if (!live) {
          endSub(sub, { type: "revoked" });
          continue;
        }
        if (event.type === "board" && event.projectId === live.projectId && event.id === live.boardId) sub.send(event);
        else if (event.type === "deleted" && event.projectId === live.projectId && covers(event.kind, event.id, live.boardId)) {
          endSub(sub, { type: "revoked" });
        }
      } catch {
        endSub(sub);
      }
    }
  };
  store.events.on("event", fanout);

  const moveEntry = (projectId: string, kind: Kind, from: string, to: string, toProject: string) =>
    relocate(store, directory, projectId, kind, from, to, toProject, pingPublic);

  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const host = (req.hostname ?? "").toLowerCase();
    if (allowedHosts.has("*") || allowedHosts.has(host)) return next();
    res.status(403).type("text").send(`Host "${host}" is not allowed. Set PUBLIC_URL or ALLOWED_HOSTS (see docs/self-hosting.md).\n`);
  });
  app.use(compression({ filter: (req, res) => !req.path.endsWith("/events") && compression.filter(req, res) }));

  const route = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
  const clientId = (req: Request) => String(req.get("x-client-id") ?? "unknown").slice(0, 64);
  const accountOf = (res: Response) => res.locals.account as Account;
  const kindOf = (value: unknown): Kind => {
    if (value !== "board" && value !== "folder") throw new HttpError(400, 'kind must be "board" or "folder"');
    return value;
  };
  const subjectKind = (value: unknown): SubjectKind => {
    if (value !== "account" && value !== "group") throw new HttpError(400, 'kind must be "account" or "group"');
    return value;
  };
  const one = (value: unknown) => (Array.isArray(value) ? value[0] : value);

  const tooMany = (ip: string) => {
    const slot = failures.get(ip);
    return !!slot && Date.now() - slot.at < FAILURE_WINDOW_MS && slot.n >= FAILURE_LIMIT;
  };
  const noteFailure = (ip: string) => {
    const now = Date.now();
    const slot = failures.get(ip);
    if (!slot || now - slot.at > FAILURE_WINDOW_MS) failures.set(ip, { n: 1, at: now });
    else slot.n += 1;
  };

  const secureCookie = publicUrl.startsWith("https://");
  const cookieFlags = `HttpOnly; SameSite=Lax; Path=/${secureCookie ? "; Secure" : ""}`;
  const setSession = (res: Response, secret: string) => {
    res.append("Set-Cookie", `${COOKIE}=${encodeURIComponent(secret)}; ${cookieFlags}; Max-Age=${COOKIE_MAX_AGE}`);
  };
  const clearSession = (res: Response) => {
    res.append("Set-Cookie", `${COOKIE}=; ${cookieFlags}; Max-Age=0`);
  };
  const setOidcCookie = (res: Response, value: string) => {
    res.append("Set-Cookie", `${OIDC_COOKIE}=${encodeURIComponent(value)}; ${cookieFlags}; Max-Age=${OIDC_COOKIE_MAX_AGE}`);
  };
  const clearOidcCookie = (res: Response) => {
    res.append("Set-Cookie", `${OIDC_COOKIE}=; ${cookieFlags}; Max-Age=0`);
  };

  // A missing project and a project you cannot see are the same answer, so a guess does not confirm it exists.
  const assertStructure = (accountId: string, projectId: string) => {
    if (!directory.hasProject(projectId)) throw new HttpError(404, "no such project");
    const role = directory.projectRole(accountId, projectId);
    if (role === "owner" || role === "editor") return;
    if (role === "viewer" || directory.boardGrantIds(accountId, projectId).length) {
      throw new HttpError(403, "only a project editor can change the boards list");
    }
    throw new HttpError(404, "no such project");
  };
  const assertOwner = (accountId: string, projectId: string) => {
    if (!directory.hasProject(projectId)) throw new HttpError(404, "no such project");
    const role = directory.projectRole(accountId, projectId);
    if (role === "owner") return;
    if (role || directory.boardGrantIds(accountId, projectId).length) throw new HttpError(403, "only the project owner can do that");
    throw new HttpError(404, "no such project");
  };
  const viewRole = (accountId: string, projectId: string, boardId: string) => {
    if (!directory.boardRole(accountId, projectId, boardId)) throw new HttpError(404, `no board "${boardId}"`);
    return directory.boardRole(accountId, projectId, boardId)!;
  };

  const forest = async (accountId: string) => {
    const projects = [];
    for (const project of directory.visibleProjects(accountId)) {
      const full = await store.tree(project.id);
      if (project.role) {
        projects.push({
          id: project.id,
          name: project.name,
          role: project.role,
          folders: full.folders,
          boards: full.boards.map((b) => ({ ...b, role: directory.boardRole(accountId, project.id, b.id) })),
        });
      } else {
        const allowed = new Set(directory.boardGrantIds(accountId, project.id));
        const boards = full.boards
          .filter((b) => allowed.has(b.id))
          .map((b) => ({ ...b, role: directory.boardRole(accountId, project.id, b.id) }));
        const folders = [...new Set(boards.flatMap((b) => ancestorFolders(b.id)))];
        projects.push({ id: project.id, name: project.name, role: "board" as const, folders, boards });
      }
    }
    return { projects };
  };

  const openStream = (req: Request, res: Response, init: Pick<Sub, "kind" | "accountId" | "token">) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const sub: Sub = {
      ...init,
      closed: false,
      send: (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      },
      close: () => res.end(),
    };
    subs.add(sub);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      clearInterval(ping);
      sub.closed = true;
      subs.delete(sub);
    });
  };

  const api = express.Router();
  api.use(express.json({ limit: "64mb" }));
  api.use((req, res, next) => {
    if (
      req.path === "/setup" ||
      req.path === "/login" ||
      req.path === "/signup" ||
      req.path === "/oidc/start" ||
      req.path === "/oidc/callback" ||
      req.path.startsWith("/public/")
    ) {
      return next();
    }
    const account = directory.accountForSession(readCookie(req, COOKIE) ?? "");
    if (!account) {
      res.status(401).json({ error: "sign in", needsOwner: directory.needsOwner(), oidc: directory.usesOidc() });
      return;
    }
    res.locals.account = account;
    next();
  });

  api.get("/setup", (_req, res) => res.json({ needsOwner: directory.needsOwner(), oidc: directory.usesOidc() }));

  api.post(
    "/signup",
    route(async (req, res) => {
      if (oidc) throw new HttpError(404, "no such API");
      const { account, secret, projectId } = await directory.signup(req.body?.email, req.body?.password);
      await store.ensure(projectId);
      if ((await store.tree(projectId)).boards.length === 0) await store.create(projectId, "Untitled", "signup");
      setSession(res, secret);
      res.status(201).json(account);
    }),
  );

  api.post(
    "/login",
    route(async (req, res) => {
      if (oidc) throw new HttpError(404, "no such API");
      const ip = req.ip ?? "";
      if (tooMany(ip)) throw new HttpError(429, "too many sign-in attempts, try again later");
      try {
        const { account, secret } = await directory.login(req.body?.email, req.body?.password);
        setSession(res, secret);
        res.json(account);
      } catch (err) {
        if (err instanceof HttpError && err.status === 401) noteFailure(ip);
        throw err;
      }
    }),
  );

  api.get(
    "/oidc/start",
    route(async (req, res) => {
      if (!oidc) throw new HttpError(404, "no such API");
      const started = await oidc.start(req.query.rd);
      setOidcCookie(res, JSON.stringify({ state: started.state, nonce: started.nonce, verifier: started.verifier, returnTo: started.returnTo }));
      res.redirect(started.url);
    }),
  );

  api.get(
    "/oidc/callback",
    route(async (req, res) => {
      if (!oidc) throw new HttpError(404, "no such API");
      const raw = readCookie(req, OIDC_COOKIE);
      clearOidcCookie(res);
      let pending: { state: string; nonce: string; verifier: string; returnTo: string } | null = null;
      try {
        pending = raw ? (JSON.parse(raw) as { state: string; nonce: string; verifier: string; returnTo: string }) : null;
      } catch {
        pending = null;
      }
      if (!pending?.state || !pending.nonce || !pending.verifier) throw new HttpError(400, "sign-in expired, try again");
      const identity = await oidc.finish({ code: req.query.code, state: req.query.state }, pending);
      const { secret, projectId, created } = await directory.loginOidc(identity.sub, identity.username);
      if (created && projectId) {
        await store.ensure(projectId);
        if ((await store.tree(projectId)).boards.length === 0) await store.create(projectId, "Untitled", "oidc");
      }
      setSession(res, secret);
      res.redirect(safeReturnTo(pending.returnTo));
    }),
  );

  api.post(
    "/logout",
    route(async (req, res) => {
      const secret = readCookie(req, COOKIE);
      if (secret) await directory.logout(secret);
      clearSession(res);
      res.status(204).end();
    }),
  );

  api.get("/me", (req, res) => {
    const account = accountOf(res);
    res.json({ ...account, legacyProjectId: directory.legacyProjectId(account.id), oidc: directory.usesOidc() });
  });

  api.get("/tree", route(async (_req, res) => res.json(await forest(accountOf(res).id))));

  api.post(
    "/projects",
    route(async (req, res) => {
      const account = accountOf(res);
      const { id } = await directory.createProject(account.id, req.body?.name);
      await store.ensure(id);
      await store.create(id, "Untitled", clientId(req));
      res.status(201).json({ id });
    }),
  );

  api.patch(
    "/projects/:id",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      await directory.renameProject(accountOf(res).id, projectId, req.body?.name);
      store.announce({ type: "tree", projectId });
      res.json({ id: projectId });
    }),
  );

  api.delete(
    "/projects/:id",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const { accountIds, name } = await directory.deleteProject(accountOf(res).id, projectId);
      tell(projectId, accountIds);
      await store.discardProject(projectId, name);
      res.status(204).end();
    }),
  );

  api.get(
    "/projects/:id/access",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const access = directory.listAccess(accountOf(res).id, projectId);
      res.json({
        ...access,
        links: access.links.map((link) => ({ boardId: link.boardId, url: `${publicUrl}/v/${link.token}` })),
      });
    }),
  );

  api.put(
    "/projects/:id/shares",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const subject = shareSubject(req.body);
      const { accountIds } = await directory.setShare(accountOf(res).id, projectId, subject, req.body?.role);
      tell(projectId, accountIds);
      res.status(204).end();
    }),
  );

  api.delete(
    "/projects/:id/shares",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const { accountIds } = await directory.removeShare(
        accountOf(res).id,
        projectId,
        subjectKind(one(req.query.kind)),
        assertUuid(one(req.query.id), "id"),
      );
      tell(projectId, accountIds);
      res.status(204).end();
    }),
  );

  api.put(
    "/projects/:id/board-shares",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const board = cleanId(req.body?.board, "board");
      if (!(await store.exists(projectId, board))) throw new HttpError(404, `no board "${board}"`);
      const { accountIds } = await directory.setBoardShare(accountOf(res).id, projectId, board, shareSubject(req.body), req.body?.role);
      tell(projectId, accountIds);
      res.status(204).end();
    }),
  );

  api.delete(
    "/projects/:id/board-shares",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const board = cleanId(one(req.query.board), "board");
      const { accountIds } = await directory.removeBoardShare(
        accountOf(res).id,
        projectId,
        board,
        subjectKind(one(req.query.kind)),
        assertUuid(one(req.query.id), "id"),
      );
      tell(projectId, accountIds);
      res.status(204).end();
    }),
  );

  api.post(
    "/projects/:id/link",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const board = cleanId(req.body?.board, "board");
      if (!(await store.exists(projectId, board))) throw new HttpError(404, `no board "${board}"`);
      const { token } = await directory.ensureLink(accountOf(res).id, projectId, board);
      res.status(201).json({ url: `${publicUrl}/v/${token}` });
    }),
  );

  api.delete(
    "/projects/:id/link",
    route(async (req, res) => {
      const projectId = assertUuid(req.params.id, "project");
      const board = cleanId(one(req.query.board), "board");
      const { token } = await directory.clearLink(accountOf(res).id, projectId, board);
      if (token) pingPublic(token);
      res.status(204).end();
    }),
  );

  api.get(
    "/board",
    route(async (req, res) => {
      const projectId = assertUuid(one(req.query.project), "project");
      const id = cleanId(one(req.query.id), "board");
      const role = viewRole(accountOf(res).id, projectId, id);
      const { scene, etag } = await store.read(projectId, id);
      res.set("Cache-Control", "no-store").json({ etag, scene, role });
    }),
  );

  api.put(
    "/board",
    route(async (req, res) => {
      const projectId = assertUuid(one(req.query.project), "project");
      const id = cleanId(one(req.query.id), "board");
      const role = viewRole(accountOf(res).id, projectId, id);
      if (role === "viewer") throw new HttpError(403, "you can view this board, not change it");
      const { elements, appState, files } = req.body ?? {};
      if (!isElementList(elements)) throw new HttpError(400, "elements must be a list of Excalidraw elements");
      res.json(await store.save(projectId, id, { elements, appState, files }, clientId(req)));
    }),
  );

  api.post(
    "/boards",
    route(async (req, res) => {
      const projectId = assertUuid(req.body?.project, "project");
      assertStructure(accountOf(res).id, projectId);
      const id = joinId(cleanFolder(req.body?.folder), cleanId(req.body?.name, "name"));
      const { etag } = await store.create(projectId, id, clientId(req));
      res.status(201).json({ id, etag });
    }),
  );

  api.post(
    "/folders",
    route(async (req, res) => {
      const projectId = assertUuid(req.body?.project, "project");
      assertStructure(accountOf(res).id, projectId);
      const id = joinId(cleanFolder(req.body?.folder), cleanId(req.body?.name, "name"));
      await store.createFolder(projectId, id);
      res.status(201).json({ id });
    }),
  );

  api.post(
    "/move",
    route(async (req, res) => {
      const account = accountOf(res);
      const projectId = assertUuid(req.body?.project, "project");
      const toProject = req.body?.toProject == null || req.body.toProject === "" ? projectId : assertUuid(req.body.toProject, "toProject");
      const kind = kindOf(req.body?.kind);
      const from = cleanId(req.body?.from, "from");
      const to = cleanId(req.body?.to, "to");
      if (toProject === projectId) assertStructure(account.id, projectId);
      else {
        assertOwner(account.id, projectId);
        if (kind !== "board") throw new HttpError(400, "only a board can move to another project");
        const dest = directory.projectRole(account.id, toProject);
        if (dest !== "owner" && dest !== "editor") {
          const visible = dest != null || directory.boardGrantIds(account.id, toProject).length > 0;
          if (!visible) throw new HttpError(404, "no such project");
          throw new HttpError(403, "you cannot add boards to that project");
        }
      }
      await moveEntry(projectId, kind, from, to, toProject);
      res.json({ id: to, project: toProject });
    }),
  );

  api.delete(
    "/entry",
    route(async (req, res) => {
      const projectId = assertUuid(one(req.query.project), "project");
      assertStructure(accountOf(res).id, projectId);
      const kind = kindOf(one(req.query.kind));
      const id = cleanId(one(req.query.id), "id");
      await discard(store, directory, projectId, kind, id);
      res.status(204).end();
    }),
  );

  api.get("/groups", (req, res) => res.json({ groups: directory.listGroups(accountOf(res).id) }));

  api.post(
    "/groups",
    route(async (req, res) => {
      const group = await directory.createGroup(accountOf(res).id, req.body?.name);
      res.status(201).json(group);
    }),
  );

  api.post(
    "/groups/:id/members",
    route(async (req, res) => {
      const { accountId, projectIds } = await directory.addMember(accountOf(res).id, assertUuid(req.params.id, "group"), req.body?.email);
      for (const projectId of projectIds) tell(projectId, [accountId]);
      res.status(204).end();
    }),
  );

  api.delete(
    "/groups/:id/members/:accountId",
    route(async (req, res) => {
      const { accountId, projectIds } = await directory.removeMember(
        accountOf(res).id,
        assertUuid(req.params.id, "group"),
        assertUuid(req.params.accountId, "account"),
      );
      for (const projectId of projectIds) tell(projectId, [accountId]);
      res.status(204).end();
    }),
  );

  api.delete(
    "/groups/:id",
    route(async (req, res) => {
      const { accountIds, projectIds } = await directory.deleteGroup(accountOf(res).id, assertUuid(req.params.id, "group"));
      for (const projectId of projectIds) tell(projectId, accountIds);
      res.status(204).end();
    }),
  );

  api.get("/tokens", (req, res) => res.json({ tokens: directory.listTokens(accountOf(res).id) }));

  api.post(
    "/tokens",
    route(async (req, res) => {
      const created = await directory.createToken(accountOf(res).id, req.body?.name);
      res.status(201).json(created);
    }),
  );

  api.delete(
    "/tokens/:id",
    route(async (req, res) => {
      await directory.revokeToken(accountOf(res).id, assertUuid(req.params.id, "token"));
      res.status(204).end();
    }),
  );

  api.get("/library", route(async (_req, res) => res.json({ libraryItems: await store.readLibrary(accountOf(res).id) })));

  api.put(
    "/library",
    route(async (req, res) => {
      const items = req.body?.libraryItems;
      if (!Array.isArray(items)) throw new HttpError(400, "libraryItems must be a list");
      await store.writeLibrary(accountOf(res).id, items);
      res.status(204).end();
    }),
  );

  api.get(
    "/public/:token",
    route(async (req, res) => {
      const live = directory.publicBoard(param(req.params.token));
      if (!live) throw new HttpError(404, "this link is off");
      try {
        const { scene, etag } = await store.read(live.projectId, live.boardId);
        res.set("Cache-Control", "no-store").json({ name: nameOf(live.boardId), etag, scene });
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw new HttpError(404, "this link is off");
        throw err;
      }
    }),
  );

  api.get("/public/:token/events", (req, res) => {
    const token = param(req.params.token);
    if (!directory.publicBoard(token)) {
      res.status(404).json({ error: "this link is off" });
      return;
    }
    openStream(req, res, { kind: "public", accountId: "", token });
  });

  // Live updates for one signed-in account. The fan-out checks the role again for every event.
  api.get("/events", (req, res) => {
    openStream(req, res, { kind: "account", accountId: accountOf(res).id, token: "" });
  });

  api.use((_req, _res, next) => next(new HttpError(404, "no such API")));
  app.use("/api", api);

  app.post(
    "/mcp",
    express.json({ limit: "16mb" }),
    route(async (req, res) => {
      const header = req.get("authorization") ?? "";
      const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
      if (!match) throw new HttpError(401, "MCP needs a bearer token");
      if (directory.isPublicToken(match[1])) throw new HttpError(401, "a public link is not an MCP credential");
      const account = directory.accountForToken(match[1]);
      if (!account) throw new HttpError(401, "bad token");
      const server = createMcpServer(store, directory, account, convert, boardUrl, moveEntry);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    }),
  );
  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  });

  app.get("/healthz", (_req, res) => res.send("ok"));

  if (fs.existsSync(clientDir)) {
    app.use(
      express.static(clientDir, {
        index: false,
        setHeaders: (res, file) => {
          const rel = path.relative(clientDir, file);
          if (rel.startsWith("assets") || rel.startsWith("fonts")) res.set("Cache-Control", "public, max-age=31536000, immutable");
        },
      }),
    );
    app.get(/^\/(?!api\/|mcp$).*/, (_req, res) => {
      res.set("Cache-Control", "no-cache").sendFile(path.join(clientDir, "index.html"));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const status = (err as { status?: number }).status;
    if (status && status < 500) {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: "internal error" });
  });

  return app;
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
}

function param(value: string | string[] | undefined): string {
  const one = Array.isArray(value) ? value[0] : value;
  return one ?? "";
}

function ancestorFolders(id: string): string[] {
  const out: string[] = [];
  let folder = parentOf(id);
  while (folder) {
    out.push(folder);
    folder = parentOf(folder);
  }
  return out;
}

function covers(kind: Kind, id: string, boardId: string) {
  return kind === "board" ? id === boardId : boardId === id || boardId.startsWith(`${id}/`);
}

function shareSubject(body: { kind?: unknown; email?: unknown; groupId?: unknown }): { kind: "account"; email: string } | { kind: "group"; groupId: string } {
  if (body?.kind === "group") return { kind: "group", groupId: assertUuid(body.groupId, "group") };
  if (body?.kind === "account") return { kind: "account", email: String(body.email ?? "") };
  throw new HttpError(400, 'kind must be "account" or "group"');
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === entry) {
  const dataDir = path.resolve(process.env.DATA_DIR ?? "data");
  const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");
  const app = await createApp();
  app.listen(PORT, () => {
    console.log(`excalidraw-boards on :${PORT}, data in ${dataDir}, public URL ${publicUrl}`);
  });
}
