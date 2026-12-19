// Accounts, sessions, groups and project access. One JSON file, one write queue.
// A session stores the account id only: every request reads the role again, so
// removing someone from a group ends their access on the next check.
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./errors.ts";
import { isUuid } from "./paths.ts";
import type { Kind, StoreEvent } from "./store.ts";

export type Role = "owner" | "editor" | "viewer";
export type ShareRole = "editor" | "viewer";
export type SubjectKind = "account" | "group";

export type Account = { id: string; email: string; serverOwner: boolean };

export type ShareView = { kind: SubjectKind; id: string; label: string; role: ShareRole };
export type BoardShareView = ShareView & { boardId: string };
export type GroupView = {
  id: string;
  name: string;
  ownerId: string;
  ownerEmail: string;
  mine: boolean;
  members: { id: string; email: string }[];
};
export type TokenView = { id: string; name: string; prefix: string; createdAt: number };
export type VisibleProject = { id: string; name: string; role: Role | null };

type AccountRow = Account & { passwordHash: string; createdAt: number; oidcSub?: string };
type SessionRow = { hash: string; accountId: string; expiresAt: number };
type TokenRow = { id: string; accountId: string; name: string; hash: string; prefix: string; createdAt: number };
type GroupRow = { id: string; name: string; ownerId: string; memberIds: string[]; createdAt: number };
type Share = { kind: SubjectKind; id: string; role: ShareRole };
type BoardShare = Share & { boardId: string };
type Link = { boardId: string; token: string };
type Project = {
  id: string;
  name: string;
  ownerId: string;
  shares: Share[];
  boardShares: BoardShare[];
  links: Link[];
  createdAt: number;
};
type FileData = {
  accounts: AccountRow[];
  sessions: SessionRow[];
  tokens: TokenRow[];
  groups: GroupRow[];
  projects: Project[];
  legacyProjectId?: string;
};

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const BAD_LABEL = /[\\/:*?"<>|\u0000-\u001f\u007f]/;

const scryptKey = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)));
  });

/** `scrypt$<salt>$<hash>`, base64url. scripts/reset-password.mjs writes the same shape. */
async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("base64url");
  const key = await scryptKey(password, salt);
  return `scrypt$${salt}$${key.toString("base64url")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const got = await scryptKey(password, salt);
  const expected = Buffer.from(hash, "base64url");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const secretHash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");

function sameHash(hex: string, digest: Buffer): boolean {
  const other = Buffer.from(hex, "hex");
  return other.length === digest.length && timingSafeEqual(other, digest);
}

export function cleanEmail(input: unknown): string {
  if (typeof input !== "string") throw new HttpError(400, "email must be a string");
  const email = input.trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "enter a valid email");
  return email;
}

/** Kanidm short username, stored in the same field password accounts use for email. */
export function cleanUsername(input: unknown): string {
  if (typeof input !== "string") throw new HttpError(400, "username must be a string");
  const username = input.trim().toLowerCase();
  if (!username || username.length > 200 || /[\s\\/:*?"<>|\u0000-\u001f\u007f]/.test(username)) {
    throw new HttpError(400, "enter a valid username");
  }
  return username;
}

export function cleanPassword(input: unknown): string {
  if (typeof input !== "string" || input.length < 8 || input.length > 200) {
    throw new HttpError(400, "password must be 8 to 200 characters");
  }
  return input;
}

export function cleanLabel(input: unknown, what: string): string {
  if (typeof input !== "string") throw new HttpError(400, `${what} must be a string`);
  const value = input.trim();
  if (!value) throw new HttpError(400, `${what} is empty`);
  if (value.length > 120) throw new HttpError(400, `${what} is too long`);
  if (BAD_LABEL.test(value)) throw new HttpError(400, `${what} contains a character that is not allowed`);
  return value;
}

function shareRole(input: unknown): ShareRole {
  if (input !== "editor" && input !== "viewer") throw new HttpError(400, 'role must be "editor" or "viewer"');
  return input;
}

/** Where a board id goes when `from` moves to `to`. Null when this board is not part of the move. */
function mapBoardId(kind: Kind, from: string, to: string, boardId: string): string | null {
  if (kind === "board") return boardId === from ? to : null;
  if (boardId === from || boardId.startsWith(`${from}/`)) return to + boardId.slice(from.length);
  return null;
}

const publicAccount = (row: AccountRow): Account => ({ id: row.id, email: row.email, serverOwner: row.serverOwner });

const exists = (p: string) =>
  fs.stat(p).then(
    () => true,
    () => false,
  );

export class Directory {
  private data: FileData = { accounts: [], sessions: [], tokens: [], groups: [], projects: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private dummyHash: Promise<string> | null = null;
  private readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly oidc = false,
  ) {
    this.file = path.join(dataDir, "directory.json");
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<FileData>;
      if (!parsed || !Array.isArray(parsed.accounts)) throw new Error("directory.json is not an account file");
      this.data = {
        accounts: parsed.accounts,
        sessions: parsed.sessions ?? [],
        tokens: parsed.tokens ?? [],
        groups: parsed.groups ?? [],
        projects: parsed.projects ?? [],
        legacyProjectId: parsed.legacyProjectId,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }

  needsOwner() {
    if (this.oidc) return !this.data.accounts.some((a) => a.oidcSub);
    return this.data.accounts.length === 0;
  }

  usesOidc() {
    return this.oidc;
  }

  private cleanSubject(input: unknown): string {
    return this.oidc ? cleanUsername(input) : cleanEmail(input);
  }

  /** The project that received pre-account boards, when this account can still see it. */
  legacyProjectId(accountId: string): string | null {
    const id = this.data.legacyProjectId;
    if (!id) return null;
    return this.visibleProjects(accountId).some((p) => p.id === id) ? id : null;
  }

  hasProject(projectId: string) {
    return this.data.projects.some((p) => p.id === projectId);
  }

  projectName(projectId: string) {
    return this.data.projects.find((p) => p.id === projectId)?.name ?? null;
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.catch(() => {});
    return run;
  }

  private async persist() {
    const text = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, this.file);
  }

  private accountRow(id: string) {
    return this.data.accounts.find((a) => a.id === id) ?? null;
  }

  private projectRow(id: string) {
    return this.data.projects.find((p) => p.id === id) ?? null;
  }

  private groupRow(id: string) {
    return this.data.groups.find((g) => g.id === id) ?? null;
  }

  /** The owner counts as a member: sharing the group shares it with them too. */
  private inGroup(accountId: string, group: GroupRow) {
    return group.ownerId === accountId || group.memberIds.includes(accountId);
  }

  private rank(role: Role | null) {
    if (role === "owner") return 3;
    if (role === "editor") return 2;
    if (role === "viewer") return 1;
    return 0;
  }

  private better(a: Role | null, b: Role | null): Role | null {
    return this.rank(a) >= this.rank(b) ? a : b;
  }

  private shareApplies(accountId: string, share: Share) {
    if (share.kind === "account") return share.id === accountId;
    const group = this.groupRow(share.id);
    return !!group && this.inGroup(accountId, group);
  }

  private accountsFor(share: { kind: SubjectKind; id: string }): string[] {
    if (share.kind === "account") return [share.id];
    const group = this.groupRow(share.id);
    return group ? [group.ownerId, ...group.memberIds] : [];
  }

  private projectsUsingGroup(groupId: string) {
    return this.data.projects
      .filter(
        (p) =>
          p.shares.some((s) => s.kind === "group" && s.id === groupId) ||
          p.boardShares.some((s) => s.kind === "group" && s.id === groupId),
      )
      .map((p) => p.id);
  }

  projectRole(accountId: string, projectId: string): Role | null {
    const project = this.projectRow(projectId);
    if (!project) return null;
    if (project.ownerId === accountId) return "owner";
    let role: Role | null = null;
    for (const share of project.shares) {
      if (this.shareApplies(accountId, share)) role = this.better(role, share.role);
    }
    return role;
  }

  boardRole(accountId: string, projectId: string, boardId: string): Role | null {
    const project = this.projectRow(projectId);
    if (!project) return null;
    let role = this.projectRole(accountId, projectId);
    for (const share of project.boardShares) {
      if (share.boardId === boardId && this.shareApplies(accountId, share)) role = this.better(role, share.role);
    }
    return role;
  }

  /** Boards granted directly, ignoring a role that already covers the whole project. */
  boardGrantIds(accountId: string, projectId: string): string[] {
    const project = this.projectRow(projectId);
    if (!project) return [];
    const ids = new Set<string>();
    for (const share of project.boardShares) {
      if (this.shareApplies(accountId, share)) ids.add(share.boardId);
    }
    return [...ids];
  }

  visibleProjects(accountId: string): VisibleProject[] {
    const out: VisibleProject[] = [];
    for (const project of this.data.projects) {
      const role = this.projectRole(accountId, project.id);
      if (role) out.push({ id: project.id, name: project.name, role });
      else if (this.boardGrantIds(accountId, project.id).length) out.push({ id: project.id, name: project.name, role: null });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) || a.id.localeCompare(b.id));
    return out;
  }

  /** An id, or a name when exactly one visible project has it. */
  resolveProject(accountId: string, input: string): string {
    const visible = this.visibleProjects(accountId);
    const text = input.trim();
    if (isUuid(text)) {
      const hit = visible.find((p) => p.id === text);
      if (!hit) throw new HttpError(404, `no project "${text}"`);
      return hit.id;
    }
    const hits = visible.filter((p) => p.name.toLowerCase() === text.toLowerCase());
    if (hits.length === 1) return hits[0].id;
    if (hits.length === 0) throw new HttpError(404, `no project "${text}"`);
    throw new HttpError(400, `more than one project named "${text}"; pass the project id`);
  }

  accountsWithAccess(projectId: string): string[] {
    const project = this.projectRow(projectId);
    if (!project) return [];
    const ids = new Set<string>([project.ownerId]);
    for (const share of [...project.shares, ...project.boardShares]) {
      for (const id of this.accountsFor(share)) ids.add(id);
    }
    return [...ids];
  }

  /** Whether this account may receive the event. Access events carry the account ids they are for. */
  canSeeEvent(accountId: string, event: StoreEvent): boolean {
    if (event.type === "access") return event.accountIds.includes(accountId);
    const wide = this.projectRole(accountId, event.projectId);
    if (event.type === "tree") return wide != null || this.boardGrantIds(accountId, event.projectId).length > 0;
    if (event.type === "board") return this.boardRole(accountId, event.projectId, event.id) != null;
    if (wide) return true;
    const granted = this.boardGrantIds(accountId, event.projectId);
    const paths = event.type === "deleted" ? [event.id] : [event.from];
    if (event.type === "moved" && event.toProject == null) paths.push(event.to);
    return paths.some((p) => granted.some((boardId) => boardId === p || boardId.startsWith(`${p}/`)));
  }

  private requireOwner(accountId: string, projectId: string): Project {
    const project = this.projectRow(projectId);
    if (!project) throw new HttpError(404, "no such project");
    const role = this.projectRole(accountId, projectId);
    if (role === "owner") return project;
    if (role || this.boardGrantIds(accountId, projectId).length) throw new HttpError(403, "only the project owner can do that");
    throw new HttpError(404, "no such project");
  }

  private requireGroupOwner(accountId: string, groupId: string): GroupRow {
    const group = this.groupRow(groupId);
    if (!group) throw new HttpError(404, "no such group");
    if (group.ownerId !== accountId) throw new HttpError(403, "only the group owner can do that");
    return group;
  }

  private resolveSubject(subject: { kind: "account"; email: string } | { kind: "group"; groupId: string }): { kind: SubjectKind; id: string } {
    if (subject.kind === "account") {
      const email = this.cleanSubject(subject.email);
      const account = this.data.accounts.find((a) => a.email === email && (!this.oidc || a.oidcSub));
      if (!account) throw new HttpError(404, `no account ${email}`);
      return { kind: "account", id: account.id };
    }
    if (!this.groupRow(subject.groupId)) throw new HttpError(404, "no such group");
    return { kind: "group", id: subject.groupId };
  }

  private shareView(share: Share): ShareView {
    if (share.kind === "account") {
      return { kind: "account", id: share.id, label: this.accountRow(share.id)?.email ?? share.id, role: share.role };
    }
    return { kind: "group", id: share.id, label: this.groupRow(share.id)?.name ?? "Deleted group", role: share.role };
  }

  listAccess(accountId: string, projectId: string) {
    const project = this.requireOwner(accountId, projectId);
    return {
      shares: project.shares.map((s) => this.shareView(s)),
      boardShares: project.boardShares.map((s) => ({ ...this.shareView(s), boardId: s.boardId })),
      links: project.links.map((l) => ({ boardId: l.boardId, token: l.token })),
    };
  }

  accountForSession(secret: string): Account | null {
    if (!secret) return null;
    const digest = Buffer.from(secretHash(secret), "hex");
    const now = Date.now();
    let row: SessionRow | null = null;
    for (const session of this.data.sessions) {
      if (sameHash(session.hash, digest)) row = session;
    }
    if (!row || row.expiresAt <= now) return null;
    const account = this.accountRow(row.accountId);
    if (!account) return null;
    if (this.oidc && !account.oidcSub) return null;
    return publicAccount(account);
  }

  accountForToken(token: string): Account | null {
    if (!token.startsWith("eb_")) return null;
    const digest = Buffer.from(secretHash(token), "hex");
    let row: TokenRow | null = null;
    for (const item of this.data.tokens) {
      if (sameHash(item.hash, digest)) row = item;
    }
    if (!row) return null;
    const account = this.accountRow(row.accountId);
    if (!account) return null;
    if (this.oidc && !account.oidcSub) return null;
    return publicAccount(account);
  }

  /** True when this bearer is a view link, so MCP can reject it specifically. */
  isPublicToken(token: string) {
    return this.publicBoard(token) != null;
  }

  publicBoard(token: string): { projectId: string; boardId: string } | null {
    for (const project of this.data.projects) {
      const link = project.links.find((l) => l.token === token);
      if (link) return { projectId: project.id, boardId: link.boardId };
    }
    return null;
  }

  async signup(emailRaw: unknown, passwordRaw: unknown) {
    if (this.oidc) throw new HttpError(404, "no such API");
    const email = cleanEmail(emailRaw);
    const passwordHash = await hashPassword(cleanPassword(passwordRaw));
    return this.serial(async () => {
      if (this.data.accounts.some((a) => a.email === email)) throw new HttpError(409, "an account with that email already exists");
      const account: AccountRow = {
        id: randomUUID(),
        email,
        passwordHash,
        serverOwner: this.data.accounts.length === 0,
        createdAt: Date.now(),
      };
      const projectId = randomUUID();
      const migrated = await this.adoptLegacy(account.id, projectId);
      this.data.accounts.push(account);
      this.data.projects.push({
        id: projectId,
        name: migrated ? "Boards" : "Personal",
        ownerId: account.id,
        shares: [],
        boardShares: [],
        links: [],
        createdAt: Date.now(),
      });
      const secret = newSecret();
      this.pruneSessions();
      this.data.sessions.push({ hash: secretHash(secret), accountId: account.id, expiresAt: Date.now() + SESSION_MS });
      if (migrated) this.data.legacyProjectId = projectId;
      await this.persist();
      return { account: publicAccount(account), secret, projectId };
    });
  }

  async login(emailRaw: unknown, passwordRaw: unknown) {
    if (this.oidc) throw new HttpError(404, "no such API");
    const email = cleanEmail(emailRaw);
    const password = cleanPassword(passwordRaw);
    const row = this.data.accounts.find((a) => a.email === email);
    // A missing account still runs scrypt, so the response time does not say which emails exist.
    const ok = await verifyPassword(password, row?.passwordHash ?? (await this.dummy()));
    if (!row || !ok) throw new HttpError(401, "wrong email or password");
    return this.serial(async () => {
      const secret = newSecret();
      this.pruneSessions();
      this.data.sessions.push({ hash: secretHash(secret), accountId: row.id, expiresAt: Date.now() + SESSION_MS });
      await this.persist();
      return { account: publicAccount(row), secret };
    });
  }

  logout(secret: string) {
    const hash = secretHash(secret);
    return this.serial(async () => {
      const next = this.data.sessions.filter((s) => s.hash !== hash);
      if (next.length === this.data.sessions.length) return;
      this.data.sessions = next;
      await this.persist();
    });
  }

  /** First Kanidm login creates the account. Later logins refresh the username. */
  async loginOidc(subRaw: unknown, usernameRaw: unknown) {
    if (!this.oidc) throw new HttpError(404, "no such API");
    if (typeof subRaw !== "string" || !subRaw.trim() || subRaw.length > 200) throw new HttpError(401, "the identity provider did not name this account");
    const sub = subRaw.trim();
    const username = cleanUsername(usernameRaw);
    return this.serial(async () => {
      let row = this.data.accounts.find((a) => a.oidcSub === sub) ?? null;
      if (row) {
        if (row.email !== username) {
          if (this.data.accounts.some((a) => a.email === username && a.id !== row!.id)) {
            throw new HttpError(409, "an account with that username already exists");
          }
          row.email = username;
        }
      } else {
        if (this.data.accounts.some((a) => a.email === username && a.oidcSub)) {
          throw new HttpError(409, "an account with that username already exists");
        }
        const first = !this.data.accounts.some((a) => a.oidcSub);
        if (first) for (const account of this.data.accounts) account.serverOwner = false;
        const account: AccountRow = {
          id: randomUUID(),
          email: username,
          passwordHash: "",
          serverOwner: first,
          createdAt: Date.now(),
          oidcSub: sub,
        };
        const projectId = randomUUID();
        const migrated = first ? await this.adoptLegacy(account.id, projectId) : false;
        this.data.accounts.push(account);
        this.data.projects.push({
          id: projectId,
          name: migrated ? "Boards" : "Personal",
          ownerId: account.id,
          shares: [],
          boardShares: [],
          links: [],
          createdAt: Date.now(),
        });
        if (migrated) this.data.legacyProjectId = projectId;
        row = account;
        const secret = newSecret();
        this.pruneSessions();
        this.data.sessions.push({ hash: secretHash(secret), accountId: account.id, expiresAt: Date.now() + SESSION_MS });
        await this.persist();
        return { account: publicAccount(account), secret, projectId, created: true };
      }
      const secret = newSecret();
      this.pruneSessions();
      this.data.sessions.push({ hash: secretHash(secret), accountId: row.id, expiresAt: Date.now() + SESSION_MS });
      await this.persist();
      return { account: publicAccount(row), secret, projectId: null as string | null, created: false };
    });
  }

  /** Shell recovery. Stop the server first: a running server keeps this file in memory. */
  resetPassword(emailRaw: unknown, passwordRaw: unknown) {
    const email = cleanEmail(emailRaw);
    return hashPassword(cleanPassword(passwordRaw)).then((passwordHash) =>
      this.serial(async () => {
        const account = this.data.accounts.find((a) => a.email === email);
        if (!account) throw new HttpError(404, `no account ${email}`);
        account.passwordHash = passwordHash;
        this.data.sessions = this.data.sessions.filter((s) => s.accountId !== account.id);
        await this.persist();
      }),
    );
  }

  private dummy() {
    this.dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
    return this.dummyHash;
  }

  private pruneSessions() {
    const now = Date.now();
    this.data.sessions = this.data.sessions.filter((s) => s.expiresAt > now);
  }

  /**
   * Move the pre-account data/boards tree into a project. Rolls the renames
   * back if one of them fails, and runs before the account is written down.
   */
  private async adoptLegacy(accountId: string, projectId: string): Promise<boolean> {
    const boards = path.join(this.dataDir, "boards");
    const library = path.join(this.dataDir, "library.excalidrawlib");
    if (!(await exists(boards)) && !(await exists(library))) return false;
    const root = path.join(this.dataDir, "projects", projectId);
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(path.join(this.dataDir, "libraries"), { recursive: true });
    const moved: [string, string][] = [];
    const shift = async (from: string, to: string) => {
      if (!(await exists(from))) return;
      await fs.rename(from, to);
      moved.push([from, to]);
    };
    try {
      await shift(boards, path.join(root, "boards"));
      await shift(path.join(this.dataDir, "trash"), path.join(root, "trash"));
      await shift(path.join(this.dataDir, "history"), path.join(root, "history"));
      await shift(library, path.join(this.dataDir, "libraries", `${accountId}.excalidrawlib`));
    } catch (err) {
      for (const [from, to] of moved.reverse()) await fs.rename(to, from).catch(() => {});
      throw err;
    }
    return true;
  }

  createProject(ownerId: string, nameRaw: unknown) {
    const name = cleanLabel(nameRaw, "project name");
    return this.serial(async () => {
      if (!this.accountRow(ownerId)) throw new HttpError(401, "sign in");
      const project: Project = {
        id: randomUUID(),
        name,
        ownerId,
        shares: [],
        boardShares: [],
        links: [],
        createdAt: Date.now(),
      };
      this.data.projects.push(project);
      await this.persist();
      return { id: project.id, name };
    });
  }

  renameProject(accountId: string, projectId: string, nameRaw: unknown) {
    const name = cleanLabel(nameRaw, "project name");
    return this.serial(async () => {
      this.requireOwner(accountId, projectId).name = name;
      await this.persist();
    });
  }

  deleteProject(accountId: string, projectId: string) {
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const accountIds = this.accountsWithAccess(projectId);
      this.data.projects = this.data.projects.filter((p) => p.id !== project.id);
      if (this.data.legacyProjectId === project.id) delete this.data.legacyProjectId;
      await this.persist();
      return { accountIds, name: project.name };
    });
  }

  setShare(
    accountId: string,
    projectId: string,
    subject: { kind: "account"; email: string } | { kind: "group"; groupId: string },
    roleRaw: unknown,
  ) {
    const role = shareRole(roleRaw);
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const resolved = this.resolveSubject(subject);
      if (resolved.kind === "account" && resolved.id === project.ownerId) throw new HttpError(400, "the owner already has access");
      const existing = project.shares.find((s) => s.kind === resolved.kind && s.id === resolved.id);
      if (existing) existing.role = role;
      else project.shares.push({ ...resolved, role });
      await this.persist();
      return { accountIds: this.accountsFor(resolved) };
    });
  }

  removeShare(accountId: string, projectId: string, kind: SubjectKind, subjectId: string) {
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const existing = project.shares.find((s) => s.kind === kind && s.id === subjectId);
      project.shares = project.shares.filter((s) => !(s.kind === kind && s.id === subjectId));
      await this.persist();
      return { accountIds: existing ? this.accountsFor(existing) : [] };
    });
  }

  setBoardShare(
    accountId: string,
    projectId: string,
    boardId: string,
    subject: { kind: "account"; email: string } | { kind: "group"; groupId: string },
    roleRaw: unknown,
  ) {
    const role = shareRole(roleRaw);
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const resolved = this.resolveSubject(subject);
      if (resolved.kind === "account" && resolved.id === project.ownerId) throw new HttpError(400, "the owner already has access");
      const existing = project.boardShares.find((s) => s.boardId === boardId && s.kind === resolved.kind && s.id === resolved.id);
      if (existing) existing.role = role;
      else project.boardShares.push({ ...resolved, boardId, role });
      await this.persist();
      return { accountIds: this.accountsFor(resolved) };
    });
  }

  removeBoardShare(accountId: string, projectId: string, boardId: string, kind: SubjectKind, subjectId: string) {
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const existing = project.boardShares.find((s) => s.boardId === boardId && s.kind === kind && s.id === subjectId);
      project.boardShares = project.boardShares.filter((s) => !(s.boardId === boardId && s.kind === kind && s.id === subjectId));
      await this.persist();
      return { accountIds: existing ? this.accountsFor(existing) : [] };
    });
  }

  /** One view link per board. Calling again returns the same token until it is cleared. */
  ensureLink(accountId: string, projectId: string, boardId: string) {
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const existing = project.links.find((l) => l.boardId === boardId);
      if (existing) return { token: existing.token, created: false };
      const token = randomBytes(24).toString("base64url");
      project.links.push({ boardId, token });
      await this.persist();
      return { token, created: true };
    });
  }

  clearLink(accountId: string, projectId: string, boardId: string) {
    return this.serial(async () => {
      const project = this.requireOwner(accountId, projectId);
      const existing = project.links.find((l) => l.boardId === boardId);
      project.links = project.links.filter((l) => l.boardId !== boardId);
      if (existing) await this.persist();
      return { token: existing?.token ?? null };
    });
  }

  /** Keep grants and view links pointing at a board after it is renamed or moved. */
  retarget(fromProject: string, kind: Kind, from: string, toProject: string, to: string) {
    return this.serial(async () => {
      const src = this.projectRow(fromProject);
      const dest = toProject === fromProject ? src : this.projectRow(toProject);
      if (!src || !dest) return [];
      const tokens: string[] = [];
      const movedShares: BoardShare[] = [];
      src.boardShares = src.boardShares.filter((share) => {
        const nextId = mapBoardId(kind, from, to, share.boardId);
        if (nextId == null) return true;
        movedShares.push({ ...share, boardId: nextId });
        return false;
      });
      for (const share of movedShares) {
        const clash = dest.boardShares.find((s) => s.boardId === share.boardId && s.kind === share.kind && s.id === share.id);
        if (!clash) dest.boardShares.push(share);
        else {
          const winner = this.better(clash.role, share.role);
          if (winner === "editor" || winner === "viewer") clash.role = winner;
        }
      }
      const movedLinks: Link[] = [];
      src.links = src.links.filter((link) => {
        const nextId = mapBoardId(kind, from, to, link.boardId);
        if (nextId == null) return true;
        movedLinks.push({ boardId: nextId, token: link.token });
        tokens.push(link.token);
        return false;
      });
      for (const link of movedLinks) {
        if (!dest.links.some((l) => l.boardId === link.boardId)) dest.links.push(link);
      }
      if (movedShares.length || movedLinks.length) await this.persist();
      return tokens;
    });
  }

  /** Drop grants and links for a board or folder that was deleted. */
  forget(projectId: string, kind: Kind, id: string) {
    return this.serial(async () => {
      const project = this.projectRow(projectId);
      if (!project) return;
      const hit = (boardId: string) => (kind === "board" ? boardId === id : boardId === id || boardId.startsWith(`${id}/`));
      const before = project.boardShares.length + project.links.length;
      project.boardShares = project.boardShares.filter((s) => !hit(s.boardId));
      project.links = project.links.filter((l) => !hit(l.boardId));
      if (project.boardShares.length + project.links.length !== before) await this.persist();
    });
  }

  listGroups(accountId: string): GroupView[] {
    return this.data.groups
      .filter((g) => this.inGroup(accountId, g))
      .map((g) => ({
        id: g.id,
        name: g.name,
        ownerId: g.ownerId,
        ownerEmail: this.accountRow(g.ownerId)?.email ?? "",
        mine: g.ownerId === accountId,
        members: g.memberIds.map((id) => ({ id, email: this.accountRow(id)?.email ?? "" })).filter((m) => m.email),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  }

  createGroup(accountId: string, nameRaw: unknown) {
    const name = cleanLabel(nameRaw, "group name");
    return this.serial(async () => {
      if (!this.accountRow(accountId)) throw new HttpError(401, "sign in");
      const group: GroupRow = { id: randomUUID(), name, ownerId: accountId, memberIds: [], createdAt: Date.now() };
      this.data.groups.push(group);
      await this.persist();
      return { id: group.id, name };
    });
  }

  addMember(actorId: string, groupId: string, emailRaw: unknown) {
    const email = this.cleanSubject(emailRaw);
    return this.serial(async () => {
      const group = this.requireGroupOwner(actorId, groupId);
      const account = this.data.accounts.find((a) => a.email === email && (!this.oidc || a.oidcSub));
      if (!account) throw new HttpError(404, `no account ${email}`);
      if (account.id === group.ownerId) throw new HttpError(400, "the owner is already in the group");
      if (group.memberIds.includes(account.id)) throw new HttpError(409, "that account is already a member");
      group.memberIds.push(account.id);
      await this.persist();
      return { accountId: account.id, projectIds: this.projectsUsingGroup(group.id) };
    });
  }

  removeMember(actorId: string, groupId: string, memberId: string) {
    return this.serial(async () => {
      const group = this.requireGroupOwner(actorId, groupId);
      if (!group.memberIds.includes(memberId)) throw new HttpError(404, "that account is not a member");
      group.memberIds = group.memberIds.filter((id) => id !== memberId);
      await this.persist();
      return { accountId: memberId, projectIds: this.projectsUsingGroup(group.id) };
    });
  }

  deleteGroup(actorId: string, groupId: string) {
    return this.serial(async () => {
      const group = this.requireGroupOwner(actorId, groupId);
      const accountIds = [group.ownerId, ...group.memberIds];
      const projectIds = this.projectsUsingGroup(group.id);
      for (const project of this.data.projects) {
        project.shares = project.shares.filter((s) => !(s.kind === "group" && s.id === group.id));
        project.boardShares = project.boardShares.filter((s) => !(s.kind === "group" && s.id === group.id));
      }
      this.data.groups = this.data.groups.filter((g) => g.id !== group.id);
      await this.persist();
      return { accountIds, projectIds };
    });
  }

  listTokens(accountId: string): TokenView[] {
    return this.data.tokens
      .filter((t) => t.accountId === accountId)
      .map((t) => ({ id: t.id, name: t.name, prefix: t.prefix, createdAt: t.createdAt }));
  }

  createToken(accountId: string, nameRaw: unknown) {
    const name = cleanLabel(typeof nameRaw === "string" && nameRaw.trim() ? nameRaw : "Agent", "token name");
    const token = `eb_${randomBytes(32).toString("base64url")}`;
    return this.serial(async () => {
      if (!this.accountRow(accountId)) throw new HttpError(401, "sign in");
      const row: TokenRow = {
        id: randomUUID(),
        accountId,
        name,
        hash: secretHash(token),
        prefix: token.slice(0, 7),
        createdAt: Date.now(),
      };
      this.data.tokens.push(row);
      await this.persist();
      return { id: row.id, token, prefix: row.prefix };
    });
  }

  revokeToken(accountId: string, tokenId: string) {
    return this.serial(async () => {
      const existing = this.data.tokens.find((t) => t.id === tokenId && t.accountId === accountId);
      if (!existing) throw new HttpError(404, "no such token");
      this.data.tokens = this.data.tokens.filter((t) => t !== existing);
      await this.persist();
    });
  }
}
