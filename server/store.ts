// Boards are plain .excalidraw files in nested folders, one tree per project.
// Every write goes through one queue, so a browser save, an MCP edit and a move
// can never interleave. Libraries are per account: placing an icon copies it
// onto the board and does not share the library file.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./errors.ts";
import { BOARD_EXT, assertUuid, parentOf } from "./paths.ts";
import { type Element, type Scene, emptyScene, mergeElements, parseScene, prune, serializeScene } from "./scene.ts";

export type Kind = "board" | "folder";

export type StoreEvent =
  | { type: "board"; projectId: string; id: string; etag: string; by: string; focus?: string[] }
  | { type: "tree"; projectId: string }
  | { type: "moved"; projectId: string; toProject?: string; kind: Kind; from: string; to: string }
  | { type: "deleted"; projectId: string; kind: Kind; id: string }
  | { type: "access"; projectId: string; accountIds: string[] };

export type Tree = {
  folders: string[];
  boards: { id: string; updated: number; size: number }[];
};

export type SaveInput = {
  elements: Element[];
  appState?: Record<string, unknown>;
  files?: Scene["files"];
};

// Before a board is overwritten, its previous version is copied to history/<board>/,
// at most once per SNAPSHOT_EVERY_MS, keeping the newest HISTORY_KEEP. A safety net
// for a bad write: restore by copying a snapshot back over the board.
const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;
const HISTORY_KEEP = 50;

const etagOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export class Store {
  readonly events = new EventEmitter();
  readonly source: string;
  private queue: Promise<unknown> = Promise.resolve();
  private lastSnapshot = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    source: string,
  ) {
    this.source = source;
    this.events.setMaxListeners(0);
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
  }

  private root(projectId: string) {
    assertUuid(projectId, "project");
    return path.join(this.dataDir, "projects", projectId);
  }

  private boardsDir(projectId: string) {
    return path.join(this.root(projectId), "boards");
  }

  private file(projectId: string, id: string) {
    return path.join(this.boardsDir(projectId), ...id.split("/")) + BOARD_EXT;
  }

  private dir(projectId: string, id: string) {
    return id ? path.join(this.boardsDir(projectId), ...id.split("/")) : this.boardsDir(projectId);
  }

  private libraryFile(accountId: string) {
    assertUuid(accountId, "account");
    return path.join(this.dataDir, "libraries", `${accountId}.excalidrawlib`);
  }

  announce(event: StoreEvent) {
    this.events.emit("event", event);
  }

  private emit(event: StoreEvent) {
    this.announce(event);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Create the project's board and trash directories. Safe to call more than once. */
  ensure(projectId: string) {
    return this.serial(async () => {
      await fs.mkdir(this.boardsDir(projectId), { recursive: true });
      await fs.mkdir(path.join(this.root(projectId), "trash"), { recursive: true });
    });
  }

  private async snapshot(projectId: string, id: string) {
    const key = `${projectId}/${id}`;
    const now = Date.now();
    if (now - (this.lastSnapshot.get(key) ?? 0) < SNAPSHOT_EVERY_MS) return;
    const dir = path.join(this.root(projectId), "history", ...id.split("/"));
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.copyFile(this.file(projectId, id), path.join(dir, `${new Date(now).toISOString().replace(/[:.]/g, "-")}${BOARD_EXT}`));
      this.lastSnapshot.set(key, now);
      const old = (await fs.readdir(dir)).filter((f) => f.endsWith(BOARD_EXT)).sort();
      for (const f of old.slice(0, -HISTORY_KEEP)) await fs.rm(path.join(dir, f));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`history snapshot of "${id}" failed:`, err);
    }
  }

  async tree(projectId: string): Promise<Tree> {
    const tree: Tree = { folders: [], boards: [] };
    const walk = async (dirId: string) => {
      let entries;
      try {
        entries = await fs.readdir(this.dir(projectId, dirId), { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const id = dirId ? `${dirId}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          tree.folders.push(id);
          await walk(id);
        } else if (entry.isFile() && entry.name.endsWith(BOARD_EXT)) {
          const stat = await fs.stat(path.join(this.dir(projectId, dirId), entry.name));
          tree.boards.push({ id: id.slice(0, -BOARD_EXT.length), updated: stat.mtimeMs, size: stat.size });
        }
      }
    };
    await walk("");
    return tree;
  }

  async exists(projectId: string, id: string): Promise<boolean> {
    return fs.stat(this.file(projectId, id)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  async read(projectId: string, id: string): Promise<{ scene: Scene; etag: string }> {
    let text: string;
    try {
      text = await fs.readFile(this.file(projectId, id), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, `no board "${id}"`);
      throw err;
    }
    return { scene: parseScene(text), etag: etagOf(text) };
  }

  private async write(projectId: string, id: string, scene: Scene): Promise<string> {
    const text = serializeScene(scene);
    const target = this.file(projectId, id);
    await this.snapshot(projectId, id);
    // Write a hidden temp file next to the target, then rename: a reader sees the old file or the new one, never half.
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, target);
    return etagOf(text);
  }

  create(projectId: string, id: string, by: string, scene: Scene = emptyScene(this.source)): Promise<{ etag: string }> {
    return this.serial(async () => {
      if (await this.exists(projectId, id)) throw new HttpError(409, `a board named "${id}" already exists`);
      await fs.mkdir(this.dir(projectId, parentOf(id)), { recursive: true });
      const etag = await this.write(projectId, id, scene);
      this.emit({ type: "tree", projectId });
      this.emit({ type: "board", projectId, id, etag, by });
      return { etag };
    });
  }

  /** A browser save, merged per element. Returns the merged scene when it differs from what the browser sent. */
  save(projectId: string, id: string, input: SaveInput, by: string): Promise<{ etag: string; merged: Scene | null }> {
    return this.serial(async () => {
      const current = await this.read(projectId, id);
      const { elements, tookStored } = mergeElements(current.scene.elements, input.elements);
      const next = prune({
        ...current.scene,
        source: this.source,
        elements,
        appState: input.appState ?? current.scene.appState,
        files: { ...current.scene.files, ...input.files },
      });
      const etag = await this.write(projectId, id, next);
      if (etag !== current.etag) this.emit({ type: "board", projectId, id, etag, by });
      return { etag, merged: tookStored ? next : null };
    });
  }

  /** A read-modify-write of one board (the MCP tools use this). */
  update<T>(
    projectId: string,
    id: string,
    by: string,
    edit: (scene: Scene) => Promise<{ scene: Scene; result: T; focus?: string[] }>,
  ): Promise<{ etag: string; scene: Scene; result: T }> {
    return this.serial(async () => {
      const current = await this.read(projectId, id);
      const { scene, result, focus } = await edit(current.scene);
      const next = prune({ ...scene, source: this.source });
      const etag = await this.write(projectId, id, next);
      if (etag !== current.etag) this.emit({ type: "board", projectId, id, etag, by, focus });
      return { etag, scene: next, result };
    });
  }

  createFolder(projectId: string, id: string): Promise<void> {
    return this.serial(async () => {
      const dir = this.dir(projectId, id);
      const exists = await fs.stat(dir).then(
        () => true,
        () => false,
      );
      if (exists) throw new HttpError(409, `a folder named "${id}" already exists`);
      await fs.mkdir(dir, { recursive: true });
      this.emit({ type: "tree", projectId });
    });
  }

  /**
   * Rename or move inside one project, or move a board into another project
   * (`toProject`). The caller has already checked who is allowed to.
   */
  move(projectId: string, kind: Kind, from: string, to: string, toProject = projectId): Promise<void> {
    return this.serial(async () => {
      if (projectId === toProject && from === to) return;
      if (kind === "folder" && projectId !== toProject) throw new HttpError(400, "only a board can move to another project");
      if (kind === "folder" && (to + "/").startsWith(from + "/")) {
        throw new HttpError(400, "a folder cannot be moved into itself");
      }
      const src = kind === "board" ? this.file(projectId, from) : this.dir(projectId, from);
      const dst = kind === "board" ? this.file(toProject, to) : this.dir(toProject, to);
      await fs.stat(src).catch(() => {
        throw new HttpError(404, `no ${kind} "${from}"`);
      });
      const taken = await fs.stat(dst).then(
        () => true,
        () => false,
      );
      // On a case-insensitive disk (macOS) a rename that only changes case finds itself.
      const samePlace = projectId === toProject && from.toLowerCase() === to.toLowerCase();
      if (taken && !samePlace) throw new HttpError(409, `a ${kind} named "${to}" already exists`);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      const event: StoreEvent = { type: "moved", projectId, kind, from, to };
      if (toProject !== projectId && event.type === "moved") event.toProject = toProject;
      this.emit(event);
      this.emit({ type: "tree", projectId });
      if (toProject !== projectId) this.emit({ type: "tree", projectId: toProject });
    });
  }

  /** Deleting moves the board or folder into the project's trash/, named with the time. */
  remove(projectId: string, kind: Kind, id: string): Promise<void> {
    return this.serial(async () => {
      const src = kind === "board" ? this.file(projectId, id) : this.dir(projectId, id);
      await fs.stat(src).catch(() => {
        throw new HttpError(404, `no ${kind} "${id}"`);
      });
      const trash = path.join(this.root(projectId), "trash");
      await fs.mkdir(trash, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `${stamp} ${id.replaceAll("/", " ∕ ")}${kind === "board" ? BOARD_EXT : ""}`;
      await fs.rename(src, path.join(trash, name));
      this.emit({ type: "deleted", projectId, kind, id });
      this.emit({ type: "tree", projectId });
    });
  }

  /** The owner deleted the project. The files stay under data/trash/projects until someone removes them. */
  discardProject(projectId: string, label: string) {
    return this.serial(async () => {
      const src = this.root(projectId);
      const present = await fs.stat(src).then(
        () => true,
        () => false,
      );
      if (!present) return;
      const trash = path.join(this.dataDir, "trash", "projects");
      await fs.mkdir(trash, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const safe = label.replace(BAD_TRASH, " ").trim().slice(0, 80) || "project";
      await fs.rename(src, path.join(trash, `${stamp} ${safe}`));
    });
  }

  async readLibrary(accountId: string): Promise<unknown[]> {
    try {
      const data = JSON.parse(await fs.readFile(this.libraryFile(accountId), "utf8"));
      return Array.isArray(data.libraryItems) ? data.libraryItems : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  writeLibrary(accountId: string, libraryItems: unknown[]): Promise<void> {
    return this.serial(async () => {
      const target = this.libraryFile(accountId);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const text = JSON.stringify({ type: "excalidrawlib", version: 2, source: this.source, libraryItems }, null, 2);
      const tmp = `${target}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, text);
      await fs.rename(tmp, target);
    });
  }
}

const BAD_TRASH = /[\\/:*?"<>|]/g;
