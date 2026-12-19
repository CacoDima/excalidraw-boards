// The board API (server/index.ts), as typed fetch calls.
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData } from "@excalidraw/excalidraw/types";

export type Kind = "board" | "folder";
export type Role = "owner" | "editor" | "viewer";
export type ProjectRole = Role | "board";

export type ProjectTree = {
  id: string;
  name: string;
  role: ProjectRole;
  folders: string[];
  boards: { id: string; updated: number; size: number; role: Role }[];
};

export type Forest = { projects: ProjectTree[] };

export type Me = { id: string; email: string; serverOwner: boolean; legacyProjectId: string | null; oidc?: boolean };

export type ShareRole = "editor" | "viewer";
export type Share = { kind: "account" | "group"; id: string; label: string; role: ShareRole };
export type BoardShare = Share & { boardId: string };
export type AccessList = { shares: Share[]; boardShares: BoardShare[]; links: { boardId: string; url: string }[] };
export type GroupInfo = {
  id: string;
  name: string;
  ownerId: string;
  ownerEmail: string;
  mine: boolean;
  members: { id: string; email: string }[];
};
export type TokenInfo = { id: string; name: string; prefix: string; createdAt: number };

export type StoredScene = {
  type: "excalidraw";
  elements: ExcalidrawElement[];
  appState: Partial<AppState>;
  files: Record<string, BinaryFileData>;
};

export type ServerEvent =
  | { type: "board"; projectId: string; id: string; etag: string; by: string; focus?: string[] }
  | { type: "tree"; projectId: string }
  | { type: "moved"; projectId: string; toProject?: string; kind: Kind; from: string; to: string }
  | { type: "deleted"; projectId: string; kind: Kind; id: string }
  | { type: "access"; projectId: string }
  | { type: "revoked" };

/** Identifies this tab, so it can ignore the change events its own saves cause. */
export const CLIENT_ID = Math.random().toString(36).slice(2, 12);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: { "X-Client-Id": CLIENT_ID, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

const q = (id: string) => encodeURIComponent(id);

type SceneBody = { elements: readonly ExcalidrawElement[]; appState: Partial<AppState>; files: Record<string, BinaryFileData> };

export const api = {
  setup: () => call<{ needsOwner: boolean; oidc: boolean }>("GET", "/api/setup"),
  me: () => call<Me>("GET", "/api/me"),
  signup: (email: string, password: string) => call<{ id: string; email: string; serverOwner: boolean }>("POST", "/api/signup", { email, password }),
  login: (email: string, password: string) => call<{ id: string; email: string; serverOwner: boolean }>("POST", "/api/login", { email, password }),
  logout: () => call<void>("POST", "/api/logout"),

  tree: () => call<Forest>("GET", "/api/tree"),
  createProject: (name: string) => call<{ id: string }>("POST", "/api/projects", { name }),
  renameProject: (projectId: string, name: string) => call<{ id: string }>("PATCH", `/api/projects/${q(projectId)}`, { name }),
  deleteProject: (projectId: string) => call<void>("DELETE", `/api/projects/${q(projectId)}`),

  board: (projectId: string, id: string) => call<{ etag: string; scene: StoredScene; role: Role }>("GET", `/api/board?project=${q(projectId)}&id=${q(id)}`),
  save: (projectId: string, id: string, body: SceneBody) =>
    call<{ etag: string; merged: StoredScene | null }>("PUT", `/api/board?project=${q(projectId)}&id=${q(id)}`, body),
  createBoard: (projectId: string, folder: string, name: string) => call<{ id: string; etag: string }>("POST", "/api/boards", { project: projectId, folder, name }),
  createFolder: (projectId: string, folder: string, name: string) => call<{ id: string }>("POST", "/api/folders", { project: projectId, folder, name }),
  move: (projectId: string, kind: Kind, from: string, to: string, toProject?: string) =>
    call<{ id: string; project: string }>("POST", "/api/move", { project: projectId, kind, from, to, toProject }),
  remove: (projectId: string, kind: Kind, id: string) => call<void>("DELETE", `/api/entry?project=${q(projectId)}&kind=${kind}&id=${q(id)}`),

  access: (projectId: string) => call<AccessList>("GET", `/api/projects/${q(projectId)}/access`),
  setShare: (projectId: string, body: { kind: "account"; email: string; role: ShareRole } | { kind: "group"; groupId: string; role: ShareRole }) =>
    call<void>("PUT", `/api/projects/${q(projectId)}/shares`, body),
  removeShare: (projectId: string, kind: "account" | "group", id: string) =>
    call<void>("DELETE", `/api/projects/${q(projectId)}/shares?kind=${kind}&id=${q(id)}`),
  setBoardShare: (projectId: string, body: { board: string; role: ShareRole } & ({ kind: "account"; email: string } | { kind: "group"; groupId: string })) =>
    call<void>("PUT", `/api/projects/${q(projectId)}/board-shares`, body),
  removeBoardShare: (projectId: string, board: string, kind: "account" | "group", id: string) =>
    call<void>("DELETE", `/api/projects/${q(projectId)}/board-shares?board=${q(board)}&kind=${kind}&id=${q(id)}`),
  createLink: (projectId: string, board: string) => call<{ url: string }>("POST", `/api/projects/${q(projectId)}/link`, { board }),
  clearLink: (projectId: string, board: string) => call<void>("DELETE", `/api/projects/${q(projectId)}/link?board=${q(board)}`),

  groups: () => call<{ groups: GroupInfo[] }>("GET", "/api/groups"),
  createGroup: (name: string) => call<{ id: string; name: string }>("POST", "/api/groups", { name }),
  addMember: (groupId: string, email: string) => call<void>("POST", `/api/groups/${q(groupId)}/members`, { email }),
  removeMember: (groupId: string, accountId: string) => call<void>("DELETE", `/api/groups/${q(groupId)}/members/${q(accountId)}`),
  deleteGroup: (groupId: string) => call<void>("DELETE", `/api/groups/${q(groupId)}`),

  tokens: () => call<{ tokens: TokenInfo[] }>("GET", "/api/tokens"),
  createToken: (name: string) => call<{ id: string; token: string; prefix: string }>("POST", "/api/tokens", { name }),
  revokeToken: (id: string) => call<void>("DELETE", `/api/tokens/${q(id)}`),

  library: () => call<{ libraryItems: unknown[] }>("GET", "/api/library"),
  saveLibrary: (libraryItems: unknown) => call<void>("PUT", "/api/library", { libraryItems }),

  publicBoard: (token: string) => call<{ name: string; etag: string; scene: StoredScene }>("GET", `/api/public/${q(token)}`),
};

export const parentOf = (id: string) => (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "");
export const nameOf = (id: string) => id.slice(id.lastIndexOf("/") + 1);
export const joinId = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);
export const boardPath = (projectId: string, id: string) =>
  `/b/${encodeURIComponent(projectId)}/${id.split("/").map(encodeURIComponent).join("/")}`;
