import { Excalidraw, MainMenu, Sidebar, WelcomeScreen, useHandleLibrary } from "@excalidraw/excalidraw";
import type { LibraryPersistenceAdapter } from "@excalidraw/excalidraw/data/library";
import type { AppState, ExcalidrawImperativeAPI, LibraryItems, UIOptions } from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, CLIENT_ID, type Forest, type Kind, type Me, type ServerEvent, api, boardPath, isUuid, joinId, nameOf, parentOf } from "./api";
import { AuthScreen } from "./auth";
import { type BoardActions, type BoardLoc, BoardsPanel } from "./BoardsPanel";
import { type Page, Dialogs } from "./dialogs";
import { BoardsIcon } from "./icons";
import { PublicBoard } from "./PublicBoard";
import { BoardSession, SIDEBAR_PX, type SaveStatus } from "./session";
import { freeName } from "./tree";

const SIDEBAR = "boards";
const NARROW = 900; // below this the sidebar cannot dock, and covers the canvas
// The theme is a prop (so a new board starts in it, with no light flash); toggleTheme
// keeps the menu item, which reports the change through onChange.
const UI_OPTIONS: Partial<UIOptions> = { dockedSidebarBreakpoint: NARROW, canvasActions: { toggleTheme: true } };

const STATUS_TEXT: Record<SaveStatus, string> = {
  saved: "Saved",
  unsaved: "Unsaved",
  saving: "Saving…",
  offline: "Offline, retrying",
  gone: "Board moved or deleted",
  error: "Not saved",
};

// Per-device preferences. Boards themselves never touch browser storage.
const prefs = {
  get: (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // private mode: the preference just does not stick
    }
  },
};

// The shape library is this account's. It can be megabytes (icon packs), and every
// board mounts its own editor, so the page loads it once and reuses it. A save
// always re-reads the server first. Cleared on sign-out so the next account
// does not see it.
let libraryCache: Promise<LibraryItems> | null = null;
const clearLibraryCache = () => {
  libraryCache = null;
};
const fetchLibrary = () =>
  (libraryCache = api.library().then(
    (r) => r.libraryItems as LibraryItems,
    (err) => {
      libraryCache = null;
      throw err;
    },
  ));
const libraryAdapter: LibraryPersistenceAdapter = {
  load: async ({ source }) => ({ libraryItems: await (source === "save" || !libraryCache ? fetchLibrary() : libraryCache) }),
  save: async ({ libraryItems }) => {
    await api.saveLibrary(libraryItems);
    libraryCache = Promise.resolve(libraryItems);
  },
};

const isNarrow = () => window.innerWidth < NARROW;
const LEAVE_MS = 140; // matches .is-leaving in app.css
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const projectKey = (id: string) => `p:${id}`;
const folderKey = (projectId: string, folder: string) => `f:${projectId}:${folder}`;

function publicToken(): string | null {
  const match = location.pathname.match(/^\/v\/([^/]+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** The board in the URL. A pre-account bookmark `/b/Work/Architecture` maps onto the migrated project. */
function wantedBoard(legacyProjectId: string | null): BoardLoc | null {
  const match = location.pathname.match(/^\/b\/(.+)$/);
  if (!match) return null;
  let parts: string[];
  try {
    parts = match[1].split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  if (!parts.length) return null;
  if (isUuid(parts[0])) {
    const boardId = parts.slice(1).join("/");
    return boardId ? { projectId: parts[0], boardId } : null;
  }
  if (legacyProjectId) return { projectId: legacyProjectId, boardId: parts.join("/") };
  return null;
}

function expandKeys(projectId: string, boardId: string): string[] {
  const keys = [projectKey(projectId)];
  const parts = boardId.split("/");
  for (let i = 1; i < parts.length; i++) keys.push(folderKey(projectId, parts.slice(0, i).join("/")));
  return keys;
}

function boardAfter(id: string, kind: Kind, from: string, to: string): string | null {
  if (kind === "board") return id === from ? to : null;
  return id.startsWith(from + "/") ? to + id.slice(from.length) : null;
}

function covers(kind: Kind, id: string, boardId: string) {
  return kind === "board" ? id === boardId : boardId === id || boardId.startsWith(id + "/");
}

export function App() {
  const token = publicToken();
  if (token) return <PublicBoard token={token} />;
  return <Workspace />;
}

function Workspace() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    api.me().then(setMe, (err) => {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBootError(err instanceof Error ? err.message : String(err));
        return;
      }
      api.setup().then(
        (setup) => {
          if (setup.oidc) {
            const rd = `${location.pathname}${location.search}`;
            location.assign(`/api/oidc/start?rd=${encodeURIComponent(rd)}`);
            return;
          }
          setMe(null);
        },
        (setupErr) => setBootError(setupErr instanceof Error ? setupErr.message : String(setupErr)),
      );
    });
  }, []);

  if (bootError) return <div className="boot">{bootError}</div>;
  if (me === undefined) return <div className="boot">Loading…</div>;
  if (!me) return <AuthScreen onSignedIn={(next) => (clearLibraryCache(), setMe(next))} />;
  return <WorkspaceApp me={me} onLogout={() => setMe(null)} />;
}

function WorkspaceApp({ me, onLogout }: { me: Me; onLogout(): void }) {
  const [forest, setForest] = useState<Forest | null>(null);
  const [session, setSession] = useState<BoardSession | null>(null);
  const [current, setCurrent] = useState<BoardLoc | null>(null);
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [excalidraw, setExcalidraw] = useState<ExcalidrawImperativeAPI | null>(null);
  const [docked, setDocked] = useState(() => prefs.get("boards.docked") !== "false");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(JSON.parse(prefs.get("boards.expanded") ?? "[]")));
  const [filter, setFilter] = useState("");
  const [fatal, setFatal] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listScroll = useRef(0);
  const sessionRef = useRef<BoardSession | null>(null);
  const excalidrawRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const openSeq = useRef(0);
  const booted = useRef(false);
  const sidebarOpen = useRef(prefs.get("boards.open") !== "false" && !isNarrow());
  const [theme, setTheme] = useState<AppState["theme"]>(
    () => (prefs.get("theme") as AppState["theme"] | null) ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  );

  useHandleLibrary({ excalidrawAPI: excalidraw, adapter: libraryAdapter });

  const toast = useCallback((message: string) => {
    excalidrawRef.current?.setToast({ message, closable: true, duration: 5000 });
  }, []);

  const refreshTree = useCallback(async () => {
    const next = await api.tree();
    setForest(next);
    return next;
  }, []);

  const expand = useCallback((ids: string[], open = true) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (open) next.add(id);
        else next.delete(id);
      }
      prefs.set("boards.expanded", JSON.stringify([...next]));
      return next;
    });
  }, []);

  const show = useCallback(
    (projectId: string, boardId: string, how: "push" | "replace" | "none") => {
      setCurrent({ projectId, boardId });
      document.title = `${nameOf(boardId)} · Excalidraw`;
      const url = boardPath(projectId, boardId);
      if (how === "push") history.pushState(null, "", url);
      if (how === "replace") history.replaceState(null, "", url);
      expand(expandKeys(projectId, boardId));
    },
    [expand],
  );

  const open = useCallback(
    async (projectId: string, boardId: string, how: "push" | "replace" | "none" = "push") => {
      if (sessionRef.current?.projectId === projectId && sessionRef.current.id === boardId) return;
      const seq = ++openSeq.current;
      const turning = sessionRef.current !== null;
      if (turning) setLeaving(true);
      try {
        await sessionRef.current?.flush();
        const [loaded] = await Promise.all([api.board(projectId, boardId), turning ? sleep(LEAVE_MS) : null]);
        if (seq !== openSeq.current) return;
        // The old editor unmounts with the next render; close its session while it can still be read.
        void sessionRef.current?.close();
        const next = new BoardSession(projectId, boardId, loaded, setStatus, loaded.role === "viewer");
        sessionRef.current = next;
        excalidrawRef.current = null;
        setExcalidraw(null);
        setStatus("saved");
        setSession(next);
        show(projectId, boardId, how);
      } finally {
        if (seq === openSeq.current) setLeaving(false);
      }
    },
    [show],
  );

  const openRecent = useCallback(
    async (except?: BoardLoc) => {
      const t = await refreshTree();
      const boards = t.projects.flatMap((p) => p.boards.map((b) => ({ ...b, projectId: p.id })));
      const recent = boards
        .filter((b) => !(except && b.projectId === except.projectId && b.id === except.boardId))
        .sort((a, b) => b.updated - a.updated)[0];
      if (recent) return open(recent.projectId, recent.id, "replace");
      const editable = t.projects.find((p) => p.role === "owner" || p.role === "editor");
      if (editable) {
        const { id } = await api.createBoard(editable.id, "", freeName("Untitled", editable.boards.map((b) => nameOf(b.id))));
        await refreshTree();
        return open(editable.id, id, "replace");
      }
      sessionRef.current = null;
      setSession(null);
      setCurrent(null);
    },
    [open, refreshTree],
  );

  const followMove = useCallback(
    (event: Extract<ServerEvent, { type: "moved" }>) => {
      if (event.kind === "folder" && !event.toProject) {
        const prefix = `f:${event.projectId}:`;
        setExpanded((prev) => {
          const next = new Set(
            [...prev].map((key) => {
              if (!key.startsWith(prefix)) return key;
              const folder = key.slice(prefix.length);
              const moved = folder === event.from ? event.to : folder.startsWith(event.from + "/") ? event.to + folder.slice(event.from.length) : null;
              return moved == null ? key : prefix + moved;
            }),
          );
          prefs.set("boards.expanded", JSON.stringify([...next]));
          return next;
        });
      }
      const s = sessionRef.current;
      if (!s || s.projectId !== event.projectId) return;
      const moved = boardAfter(s.id, event.kind, event.from, event.to);
      if (!moved) return;
      const projectId = event.toProject ?? event.projectId;
      s.rehome(projectId, moved);
      show(projectId, moved, "replace");
    },
    [show],
  );

  // The role is read again. Losing it drops the board; dropping to viewer remounts without saving.
  const reconcileAccess = useCallback(
    async (projectId: string, boardId: string) => {
      const s = sessionRef.current;
      if (!s || s.projectId !== projectId || s.id !== boardId) return;
      try {
        const loaded = await api.board(projectId, boardId);
        if (sessionRef.current !== s) return;
        const nextReadOnly = loaded.role === "viewer";
        if (s.readOnly === nextReadOnly) {
          s.remoteChanged(loaded.etag);
          return;
        }
        s.abandon();
        const next = new BoardSession(projectId, boardId, loaded, setStatus, nextReadOnly);
        sessionRef.current = next;
        excalidrawRef.current = null;
        setExcalidraw(null);
        setStatus("saved");
        setSession(next);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          s.abandon();
          if (sessionRef.current === s) sessionRef.current = null;
          setSession(null);
          toast("You no longer have access to this board");
          openRecent({ projectId, boardId }).catch((e) => toast(e instanceof Error ? e.message : String(e)));
        }
      }
    },
    [openRecent, toast],
  );

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    (async () => {
      const t = await refreshTree();
      const wanted = wantedBoard(me.legacyProjectId);
      const hit = wanted && t.projects.some((p) => p.id === wanted.projectId && p.boards.some((b) => b.id === wanted.boardId));
      if (wanted && hit) await open(wanted.projectId, wanted.boardId, "replace");
      else {
        if (wanted) setNotice("That board is not available.");
        await openRecent();
      }
      setReady(true);
    })().catch((err) => setFatal(err instanceof Error ? err.message : String(err)));
  }, [me.legacyProjectId, refreshTree, open, openRecent]);

  useEffect(() => {
    if (notice && excalidraw) {
      toast(notice);
      setNotice(null);
    }
  }, [notice, excalidraw, toast]);

  useEffect(() => {
    const onPop = () => {
      const id = wantedBoard(me.legacyProjectId);
      if (id) open(id.projectId, id.boardId, "none").catch((err) => toast(err.message));
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [me.legacyProjectId, open, toast]);

  // Live updates: other tabs, agents, and access changes. Events are already filtered to this account.
  useEffect(() => {
    const events = new EventSource("/api/events");
    let connected = false;
    events.onopen = () => {
      if (connected) {
        refreshTree().catch(() => {});
        sessionRef.current?.remoteChanged("");
      }
      connected = true;
    };
    events.onmessage = (msg) => {
      const e = JSON.parse(msg.data) as ServerEvent;
      const s = sessionRef.current;
      if (e.type === "tree") refreshTree().catch(() => {});
      else if (e.type === "access") {
        refreshTree().catch(() => {});
        if (s && e.projectId === s.projectId) void reconcileAccess(s.projectId, s.id);
      } else if (e.type === "board" && s && e.projectId === s.projectId && e.id === s.id && e.by !== CLIENT_ID) s.remoteChanged(e.etag, e.focus);
      else if (e.type === "moved" && s && e.projectId === s.projectId) followMove(e);
      else if (e.type === "deleted" && s && e.projectId === s.projectId && covers(e.kind, e.id, s.id)) {
        toast(`“${nameOf(s.id)}” was moved to the trash`);
        s.abandon();
        openRecent({ projectId: s.projectId, boardId: s.id }).catch((err) => toast(err.message));
      }
    };
    return () => events.close();
  }, [refreshTree, followMove, openRecent, reconcileAccess, toast]);

  useEffect(() => {
    const onHide = () => document.visibilityState === "hidden" && void sessionRef.current?.flush();
    const onUnload = (e: BeforeUnloadEvent) => {
      if (sessionRef.current?.hasPendingChanges()) e.preventDefault();
    };
    document.addEventListener("visibilitychange", onHide);
    addEventListener("beforeunload", onUnload);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      removeEventListener("beforeunload", onUnload);
    };
  }, []);

  const logout = useCallback(async () => {
    await sessionRef.current?.flush();
    void sessionRef.current?.close();
    await api.logout();
    clearLibraryCache();
    onLogout();
  }, [onLogout]);

  const actions = useMemo<BoardActions>(() => {
    const guard =
      <A extends unknown[]>(fn: (...args: A) => Promise<unknown>) =>
      async (...args: A) => {
        try {
          await fn(...args);
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err));
        }
      };
    const moveEntry = async (projectId: string, kind: Kind, from: string, to: string, toProject?: string) => {
      const s = sessionRef.current;
      if (s && s.projectId === projectId && boardAfter(s.id, kind, from, to)) await s.flush();
      await api.move(projectId, kind, from, to, toProject);
      followMove({ type: "moved", projectId, toProject, kind, from, to });
      const dest = toProject ?? projectId;
      expand(kind === "folder" ? [projectKey(dest), folderKey(dest, to)] : expandKeys(dest, to));
      await refreshTree();
    };
    return {
      open: (projectId, boardId) => {
        if (isNarrow()) excalidrawRef.current?.toggleSidebar({ name: SIDEBAR, force: false });
        void guard(open)(projectId, boardId);
      },
      createBoard: guard(async (projectId, folder, name) => {
        const { id } = await api.createBoard(projectId, folder, name);
        await refreshTree();
        await open(projectId, id);
      }),
      createFolder: guard(async (projectId, folder, name) => {
        const { id } = await api.createFolder(projectId, folder, name);
        expand([projectKey(projectId), ...expandKeys(projectId, id), folderKey(projectId, id)]);
        await refreshTree();
      }),
      rename: guard((projectId, kind, id, name) => moveEntry(projectId, kind, id, joinId(parentOf(id), name))),
      move: guard((projectId, kind, id, folder) => moveEntry(projectId, kind, id, joinId(folder, nameOf(id)))),
      moveToProject: guard((projectId, boardId, toProject) => moveEntry(projectId, "board", boardId, boardId, toProject)),
      remove: guard(async (projectId, kind, id) => {
        const what = kind === "board" ? `the board “${nameOf(id)}”` : `the folder “${nameOf(id)}” and everything in it`;
        if (window.confirm(`Move ${what} to the trash?`)) await api.remove(projectId, kind, id);
      }),
      renameProject: guard(async (projectId, name) => {
        await api.renameProject(projectId, name);
        await refreshTree();
      }),
      deleteProject: guard(async (projectId) => {
        const name = forest?.projects.find((p) => p.id === projectId)?.name ?? "this project";
        if (!window.confirm(`Delete “${name}” and every board in it?`)) return;
        const openHere = sessionRef.current?.projectId === projectId;
        if (openHere) sessionRef.current?.abandon();
        await api.deleteProject(projectId);
        if (openHere) {
          sessionRef.current = null;
          setSession(null);
          await openRecent({ projectId, boardId: "" });
        } else await refreshTree();
      }),
      shareProject: (projectId) => {
        const project = forest?.projects.find((p) => p.id === projectId);
        setPage({ kind: "share", projectId, projectName: project?.name ?? "Project" });
      },
      shareBoard: (projectId, boardId) => {
        const project = forest?.projects.find((p) => p.id === projectId);
        setPage({ kind: "share", projectId, projectName: project?.name ?? "Project", boardId, boardName: nameOf(boardId) });
      },
      publicLink: (projectId, boardId) => setPage({ kind: "link", projectId, boardId, boardName: nameOf(boardId) }),
      createProject: guard(async () => {
        const name = window.prompt("Project name");
        if (!name?.trim()) return;
        const { id } = await api.createProject(name.trim());
        await refreshTree();
        await open(id, "Untitled");
      }),
    };
  }, [open, refreshTree, expand, followMove, toast, forest, openRecent]);

  if (fatal) return <div className="boot">{fatal}</div>;
  if (!ready || !forest || !session || !current) {
    return (
      <div className="gate">
        <div className="gate-card">
          <h1>{!ready || !forest ? "Loading…" : "No boards"}</h1>
          {ready && forest && (
            <>
              <p>Create a project to start a board of your own.</p>
              <button type="button" onClick={() => void actions.createProject()}>New project</button>
              <button type="button" className="gate-switch" onClick={() => setPage({ kind: "account" })}>Account</button>
            </>
          )}
        </div>
        {page && <Dialogs page={page} me={me} onClose={() => setPage(null)} onLogout={() => void logout()} onPage={setPage} />}
      </div>
    );
  }

  const project = forest.projects.find((p) => p.id === current.projectId);
  const readOnly = session.readOnly;
  const name = nameOf(current.boardId);
  return (
    <div className={leaving ? "app is-leaving" : "app"} data-theme={theme}>
      <Excalidraw
        key={session.key}
        initialData={session.initialData(
          { openSidebar: sidebarOpen.current ? { name: SIDEBAR } : null },
          sidebarOpen.current && docked && !isNarrow() ? SIDEBAR_PX : 0,
        )}
        viewModeEnabled={readOnly}
        excalidrawAPI={(x) => {
          session.attach(x);
          excalidrawRef.current = x;
          setExcalidraw(x);
        }}
        onChange={(_elements, appState) => {
          session.changed();
          if (appState.theme !== theme) {
            setTheme(appState.theme);
            prefs.set("theme", appState.theme);
            document.documentElement.dataset.theme = appState.theme;
          }
        }}
        name={name}
        theme={theme}
        UIOptions={UI_OPTIONS}
        renderTopRightUI={(isMobile) => (
          <div className="top-right">
            <div className={`save-badge is-${readOnly ? "saved" : status}`} title={`${project?.name ?? ""} / ${current.boardId}`} role="status">
              {!isMobile && <span className="board-name">{name}</span>}
              <span className="dot" />
              {!isMobile && <span>{readOnly ? "View only" : status === "error" && session.error ? `Not saved: ${session.error}` : STATUS_TEXT[status]}</span>}
            </div>
            <button type="button" className="account-btn" onClick={() => setPage({ kind: "account" })}>
              {isMobile ? "Account" : me.email}
            </button>
            <Sidebar.Trigger name={SIDEBAR} icon={BoardsIcon} title="Boards">
              {!isMobile && "Boards"}
            </Sidebar.Trigger>
          </div>
        )}
      >
        <MainMenu>
          <MainMenu.Item icon={BoardsIcon} onSelect={() => excalidrawRef.current?.toggleSidebar({ name: SIDEBAR })}>
            Boards
          </MainMenu.Item>
          <MainMenu.Item onSelect={() => setPage({ kind: "account" })}>Account</MainMenu.Item>
          <MainMenu.Separator />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          {!readOnly && <MainMenu.DefaultItems.ClearCanvas />}
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
          {!readOnly && <MainMenu.DefaultItems.ChangeCanvasBackground />}
        </MainMenu>
        <WelcomeScreen>
          <WelcomeScreen.Hints.MenuHint />
          <WelcomeScreen.Hints.ToolbarHint />
          <WelcomeScreen.Hints.HelpHint />
          <WelcomeScreen.Center>
            <WelcomeScreen.Center.Logo />
            <WelcomeScreen.Center.Heading>
              {readOnly ? `“${name}” is view only.` : `“${name}” is empty. Draw something, or ask your agent to.`}
            </WelcomeScreen.Center.Heading>
          </WelcomeScreen.Center>
        </WelcomeScreen>
        <Sidebar
          name={SIDEBAR}
          docked={docked}
          onDock={(value) => {
            setDocked(value);
            prefs.set("boards.docked", String(value));
          }}
          onStateChange={(state) => {
            sidebarOpen.current = state?.name === SIDEBAR;
            if (!isNarrow()) prefs.set("boards.open", String(sidebarOpen.current));
          }}
        >
          <Sidebar.Header>
            <div className="bp-title">Boards</div>
          </Sidebar.Header>
          <BoardsPanel
            forest={forest}
            current={current}
            expanded={expanded}
            onExpand={(id, isOpen) => expand([id], isOpen)}
            filter={filter}
            scroll={listScroll}
            onFilter={setFilter}
            actions={actions}
          />
        </Sidebar>
      </Excalidraw>
      {page && <Dialogs page={page} me={me} onClose={() => setPage(null)} onLogout={() => void logout()} onPage={setPage} />}
    </div>
  );
}
