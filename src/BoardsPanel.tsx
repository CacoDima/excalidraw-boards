// The "Boards" sidebar: projects, then folders and boards. Click to open,
// double-click to rename, drag onto a folder to move. Search covers only
// what this account can open.
import { type DragEvent, type MouseEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type Forest, type Kind, type ProjectRole, nameOf, parentOf } from "./api";
import { BoardIcon, ChevronIcon, FolderIcon, FolderOpenIcon, FolderPlusIcon, MoreIcon, MoveIcon, PencilIcon, PlusIcon, SearchIcon, TrashIcon } from "./icons";
import { type FolderNode, buildTree, freeName } from "./tree";

export type BoardLoc = { projectId: string; boardId: string };

export type BoardActions = {
  open(projectId: string, boardId: string): void;
  createBoard(projectId: string, folder: string, name: string): Promise<void>;
  createFolder(projectId: string, folder: string, name: string): Promise<void>;
  rename(projectId: string, kind: Kind, id: string, name: string): Promise<void>;
  move(projectId: string, kind: Kind, id: string, folder: string): Promise<void>;
  moveToProject(projectId: string, boardId: string, toProject: string): Promise<void>;
  remove(projectId: string, kind: Kind, id: string): Promise<void>;
  renameProject(projectId: string, name: string): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
  shareProject(projectId: string): void;
  shareBoard(projectId: string, boardId: string): void;
  publicLink(projectId: string, boardId: string): void;
  createProject(): void;
};

type Props = {
  forest: Forest;
  current: BoardLoc | null;
  expanded: ReadonlySet<string>;
  onExpand(id: string, open: boolean): void;
  filter: string;
  onFilter(value: string): void;
  scroll: { current: number };
  actions: BoardActions;
};

type Entry = { kind: Kind; id: string };
type DragItem = { projectId: string; kind: Kind; id: string };
type Draft = { projectId: string; kind: Kind; folder: string; initial: string };
type Menu = { projectId: string; entry: Entry | null; x: number; y: number; view: "main" | "move" };

const canStructure = (role: ProjectRole) => role === "owner" || role === "editor";
const projectKey = (id: string) => `p:${id}`;
const folderKey = (projectId: string, folder: string) => `f:${projectId}:${folder}`;

let dragged: DragItem | null = null;

const indent = (depth: number) => 6 + depth * 14;

function canMove(entry: Entry | null, folder: string): entry is Entry {
  if (!entry || parentOf(entry.id) === folder) return false;
  return !(entry.kind === "folder" && (folder + "/").startsWith(entry.id + "/"));
}

function allowDrop(forest: Forest, entry: DragItem | null, projectId: string, folder: string): entry is DragItem {
  if (!entry) return false;
  const src = forest.projects.find((p) => p.id === entry.projectId);
  const dest = forest.projects.find((p) => p.id === projectId);
  if (!src || !dest) return false;
  if (entry.projectId === projectId) return canStructure(src.role) && canMove(entry, folder);
  return entry.kind === "board" && folder === "" && src.role === "owner" && (dest.role === "owner" || dest.role === "editor");
}

function findFolder(root: FolderNode, id: string): FolderNode {
  if (!id) return root;
  for (const f of root.folders) {
    if (f.id === id) return f;
    if (id.startsWith(f.id + "/")) return findFolder(f, id);
  }
  return root;
}

function roleLabel(role: ProjectRole) {
  if (role === "editor") return "editor";
  if (role === "viewer") return "view";
  if (role === "board") return "shared";
  return undefined;
}

function NameInput({ depth, icon, initial, onDone }: { depth: number; icon: ReactNode; initial: string; onDone(name: string): void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string) => {
    if (done.current) return;
    done.current = true;
    onDone(value.trim());
  };
  return (
    <div className="bp-row is-editing" style={{ paddingLeft: indent(depth) }}>
      <span className="bp-chevron" />
      <span className="bp-icon">{icon}</span>
      <input
        ref={ref}
        className="bp-input"
        defaultValue={initial}
        aria-label="Name"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") finish(e.currentTarget.value);
          if (e.key === "Escape") finish("");
        }}
        onBlur={(e) => finish(e.currentTarget.value)}
      />
    </div>
  );
}

export function BoardsPanel({ forest, current, expanded, onExpand, filter, onFilter, scroll, actions }: Props) {
  const roots = useMemo(() => new Map(forest.projects.map((p) => [p.id, buildTree(p)])), [forest]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [renaming, setRenaming] = useState<{ projectId: string; entry: Entry | null } | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = scroll.current;
  }, [scroll]);
  useEffect(() => {
    panel.current?.querySelector(".bp-row.is-active")?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const startCreate = (projectId: string, kind: Kind, folder: string) => {
    setMenu(null);
    onFilter("");
    onExpand(projectKey(projectId), true);
    if (folder) onExpand(folderKey(projectId, folder), true);
    const node = findFolder(roots.get(projectId)!, folder);
    const taken = kind === "board" ? node.boards.map((b) => b.name) : node.folders.map((f) => f.name);
    setDraft({ projectId, kind, folder, initial: freeName(kind === "board" ? "Untitled" : "New folder", taken) });
  };

  const commitDraft = (name: string) => {
    const d = draft;
    setDraft(null);
    if (!d || !name) return;
    void (d.kind === "board" ? actions.createBoard(d.projectId, d.folder, name) : actions.createFolder(d.projectId, d.folder, name));
  };

  const commitRename = (name: string) => {
    const r = renaming;
    setRenaming(null);
    if (!r || !name) return;
    if (!r.entry) {
      if (name !== forest.projects.find((p) => p.id === r.projectId)?.name) void actions.renameProject(r.projectId, name);
      return;
    }
    if (name !== nameOf(r.entry.id)) void actions.rename(r.projectId, r.entry.kind, r.entry.id, name);
  };

  const openMenu = (projectId: string, entry: Entry | null, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ projectId, entry, x: e.clientX, y: e.clientY, view: "main" });
  };

  const needle = filter.trim().toLowerCase();
  const matches = needle
    ? forest.projects.flatMap((p) =>
        p.boards
          .filter((b) => `${p.name} ${b.id}`.toLowerCase().includes(needle))
          .map((b) => ({ ...b, projectId: p.id, projectName: p.name })),
      )
    : [];

  const openProject = forest.projects.find((p) => p.id === current?.projectId);
  const editable = openProject && canStructure(openProject.role) ? openProject : !current ? forest.projects.find((p) => canStructure(p.role)) : undefined;

  return (
    <div className="bp" ref={panel}>
      <div className="bp-toolbar">
        <label className="bp-search">
          {SearchIcon}
          <input
            value={filter}
            placeholder="Search boards"
            aria-label="Search boards"
            onChange={(e) => onFilter(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") onFilter("");
              if (e.key === "Enter" && matches[0]) actions.open(matches[0].projectId, matches[0].id);
            }}
          />
        </label>
        {editable && (
          <button type="button" className="bp-btn" title="New board" aria-label="New board" onClick={() => startCreate(editable.id, "board", "")}>
            {PlusIcon}
          </button>
        )}
        <button type="button" className="bp-btn" title="New project" aria-label="New project" onClick={() => actions.createProject()}>
          {FolderPlusIcon}
        </button>
      </div>
      <div ref={list} className="bp-list" onScroll={(e) => (scroll.current = e.currentTarget.scrollTop)}>
        {needle ? (
          matches.length ? (
            matches.map((b) => (
              <div
                key={`${b.projectId}:${b.id}`}
                className={`bp-row${current?.projectId === b.projectId && current.boardId === b.id ? " is-active" : ""}`}
                onClick={() => actions.open(b.projectId, b.id)}
              >
                <span className="bp-chevron" />
                <span className="bp-icon">{BoardIcon}</span>
                <span className="bp-name">{nameOf(b.id)}</span>
                <span className="bp-meta">{b.projectName}</span>
              </div>
            ))
          ) : (
            <p className="bp-empty">No board matches “{filter.trim()}”.</p>
          )
        ) : (
          forest.projects.map((project) => (
            <ProjectBlock
              key={project.id}
              project={project}
              root={roots.get(project.id)!}
              current={current}
              expanded={expanded}
              draft={draft}
              renaming={renaming}
              menu={menu}
              dropTarget={dropTarget}
              forest={forest}
              onExpand={onExpand}
              onOpenMenu={openMenu}
              onRename={setRenaming}
              onDraftDone={commitDraft}
              onRenameDone={commitRename}
              setDropTarget={setDropTarget}
              actions={actions}
            />
          ))
        )}
        {!needle && forest.projects.length === 0 && <p className="bp-empty">No projects yet.</p>}
      </div>
      {menu && panel.current && (
        <EntryMenu
          menu={menu}
          forest={forest}
          root={roots.get(menu.projectId)!}
          host={panel.current.closest(".excalidraw") ?? document.body}
          close={() => setMenu(null)}
          onView={(view) => setMenu({ ...menu, view })}
          onCreate={(kind, folder) => startCreate(menu.projectId, kind, folder)}
          onRename={() => setRenaming({ projectId: menu.projectId, entry: menu.entry })}
          actions={actions}
        />
      )}
    </div>
  );
}

function ProjectBlock({
  project,
  root,
  current,
  expanded,
  draft,
  renaming,
  menu,
  dropTarget,
  forest,
  onExpand,
  onOpenMenu,
  onRename,
  onDraftDone,
  onRenameDone,
  setDropTarget,
  actions,
}: {
  project: Forest["projects"][number];
  root: FolderNode;
  current: BoardLoc | null;
  expanded: ReadonlySet<string>;
  draft: Draft | null;
  renaming: { projectId: string; entry: Entry | null } | null;
  menu: Menu | null;
  dropTarget: string | null;
  forest: Forest;
  onExpand(id: string, open: boolean): void;
  onOpenMenu(projectId: string, entry: Entry | null, e: MouseEvent): void;
  onRename(next: { projectId: string; entry: Entry | null }): void;
  onDraftDone(name: string): void;
  onRenameDone(name: string): void;
  setDropTarget(id: string | null): void;
  actions: BoardActions;
}) {
  const open = expanded.has(projectKey(project.id));
  const structure = canStructure(project.role);
  const dropKey = `${project.id}\n`;
  const renamingProject = renaming?.projectId === project.id && renaming.entry === null;

  const drag = (entry: Entry) =>
    structure
      ? {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            dragged = { projectId: project.id, ...entry };
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", entry.id);
          },
          onDragEnd: () => {
            dragged = null;
            setDropTarget(null);
          },
        }
      : {};

  const drop = (folder: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!allowDrop(forest, dragged, project.id, folder)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      setDropTarget(`${project.id}\n${folder}`);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(null);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const entry = dragged;
      dragged = null;
      setDropTarget(null);
      if (!allowDrop(forest, entry, project.id, folder)) return;
      if (entry.projectId === project.id) void actions.move(project.id, entry.kind, entry.id, folder);
      else void actions.moveToProject(entry.projectId, entry.id, project.id);
    },
  });

  const draftRow = (folder: string, depth: number) =>
    draft?.projectId === project.id &&
    draft.folder === folder && (
      <NameInput key="draft" depth={depth} icon={draft.kind === "board" ? BoardIcon : FolderIcon} initial={draft.initial} onDone={onDraftDone} />
    );

  const renderFolder = (node: FolderNode, depth: number): ReactNode[] => [
    draftRow(node.id, depth),
    ...node.folders.flatMap((f) => {
      const folderOpen = expanded.has(folderKey(project.id, f.id));
      const entry: Entry = { kind: "folder", id: f.id };
      return [
        row(entry, depth, folderOpen ? FolderOpenIcon : FolderIcon, f.name, f.id, {
          chevron: true,
          open: folderOpen,
          meta: f.count || undefined,
          onClick: () => onExpand(folderKey(project.id, f.id), !folderOpen),
        }),
        ...(folderOpen ? renderFolder(f, depth + 1) : []),
      ];
    }),
    ...node.boards.map((b) =>
      row({ kind: "board", id: b.id }, depth, BoardIcon, b.name, node.id, {
        title: `Updated ${new Date(b.updated).toLocaleString()}`,
        onClick: () => actions.open(project.id, b.id),
      }),
    ),
  ];

  const row = (
    entry: Entry,
    depth: number,
    icon: ReactNode,
    label: string,
    dropFolder: string,
    opts: { chevron?: boolean; open?: boolean; meta?: ReactNode; title?: string; onClick(): void },
  ) => {
    if (renaming?.projectId === project.id && renaming.entry?.kind === entry.kind && renaming.entry.id === entry.id) {
      return <NameInput key={`${entry.kind}:${entry.id}`} depth={depth} icon={icon} initial={label} onDone={onRenameDone} />;
    }
    const active = entry.kind === "board" && current?.projectId === project.id && current.boardId === entry.id;
    const isMenu = menu?.projectId === project.id && menu.entry?.id === entry.id && menu.entry.kind === entry.kind;
    const classes = ["bp-row", active && "is-active", isMenu && "is-menu", dropTarget === `${project.id}\n${dropFolder}` && entry.kind === "folder" && "is-drop"];
    return (
      <div
        key={`${entry.kind}:${entry.id}`}
        className={classes.filter(Boolean).join(" ")}
        style={{ paddingLeft: indent(depth) }}
        title={opts.title}
        onClick={opts.onClick}
        onDoubleClick={() => structure && onRename({ projectId: project.id, entry })}
        onContextMenu={(e) => (structure || project.role === "owner") && onOpenMenu(project.id, entry, e)}
        {...drag(entry)}
        {...drop(dropFolder)}
      >
        <span className={`bp-chevron${opts.open ? " is-open" : ""}`}>{opts.chevron && ChevronIcon}</span>
        <span className="bp-icon">{icon}</span>
        <span className="bp-name">{label}</span>
        {opts.meta !== undefined && <span className="bp-meta">{opts.meta}</span>}
        {(structure || project.role === "owner") && (
          <button type="button" className="bp-more" aria-label={`More for ${label}`} onClick={(e) => onOpenMenu(project.id, entry, e)}>
            {MoreIcon}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="bp-project">
      {renamingProject ? (
        <NameInput depth={0} icon={FolderIcon} initial={project.name} onDone={onRenameDone} />
      ) : (
        <div
          className={`bp-row bp-project-row${menu?.projectId === project.id && menu.entry === null ? " is-menu" : ""}${dropTarget === dropKey ? " is-drop" : ""}`}
          onClick={() => onExpand(projectKey(project.id), !open)}
          onContextMenu={(e) => (structure || project.role === "owner") && onOpenMenu(project.id, null, e)}
          {...drop("")}
        >
          <span className={`bp-chevron${open ? " is-open" : ""}`}>{ChevronIcon}</span>
          <span className="bp-icon">{open ? FolderOpenIcon : FolderIcon}</span>
          <span className="bp-name">{project.name}</span>
          {roleLabel(project.role) && <span className="bp-meta">{roleLabel(project.role)}</span>}
          {(structure || project.role === "owner") && (
            <button type="button" className="bp-more" aria-label={`More for ${project.name}`} onClick={(e) => onOpenMenu(project.id, null, e)}>
              {MoreIcon}
            </button>
          )}
        </div>
      )}
      {open && renderFolder(root, 1)}
    </div>
  );
}

function EntryMenu({
  menu,
  forest,
  root,
  host,
  close,
  onView,
  onCreate,
  onRename,
  actions,
}: {
  menu: Menu;
  forest: Forest;
  root: FolderNode;
  host: Element;
  close(): void;
  onView(view: Menu["view"]): void;
  onCreate(kind: Kind, folder: string): void;
  onRename(): void;
  actions: BoardActions;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });
  const project = forest.projects.find((p) => p.id === menu.projectId);
  const structure = !!project && canStructure(project.role);
  const owner = project?.role === "owner";

  useLayoutEffect(() => {
    const box = ref.current!.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(menu.x, innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, innerHeight - box.height - 8)) });
  }, [menu.x, menu.y, menu.view]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    addEventListener("pointerdown", onDown, true);
    addEventListener("keydown", onKey, true);
    addEventListener("resize", close);
    return () => {
      removeEventListener("pointerdown", onDown, true);
      removeEventListener("keydown", onKey, true);
      removeEventListener("resize", close);
    };
  }, [close]);

  const item = (icon: ReactNode, label: string, run: () => void, className = "") => (
    <button type="button" className={className} onClick={run}>
      {icon}
      <span>{label}</span>
    </button>
  );

  let body: ReactNode;
  if (menu.view === "move" && menu.entry) {
    const entry = menu.entry;
    const targets: { id: string; depth: number }[] = [{ id: "", depth: 0 }];
    const walk = (node: FolderNode, depth: number) => node.folders.forEach((f) => (targets.push({ id: f.id, depth }), walk(f, depth + 1)));
    walk(root, 1);
    body = (
      <>
        <div className="bp-menu-title">Move “{nameOf(entry.id)}” to</div>
        <div className="bp-menu-scroll">
          {targets.map((t) => (
            <button
              type="button"
              key={t.id || "/"}
              disabled={!canMove(entry, t.id)}
              style={{ paddingLeft: 8 + t.depth * 14 }}
              onClick={() => (close(), void actions.move(menu.projectId, entry.kind, entry.id, t.id))}
            >
              {FolderIcon}
              <span>{t.id ? nameOf(t.id) : "Top level"}</span>
            </button>
          ))}
        </div>
      </>
    );
  } else if (!menu.entry) {
    body = (
      <>
        {structure && item(PlusIcon, "New board", () => onCreate("board", ""))}
        {structure && item(FolderPlusIcon, "New folder", () => onCreate("folder", ""))}
        {owner && item(PencilIcon, "Rename project", () => (close(), onRename()))}
        {owner && item(PencilIcon, "Share", () => (close(), actions.shareProject(menu.projectId)))}
        {owner && <div className="bp-menu-sep" />}
        {owner && item(TrashIcon, "Delete project", () => (close(), void actions.deleteProject(menu.projectId)), "danger")}
      </>
    );
  } else {
    const entry = menu.entry;
    body = (
      <>
        {structure && entry.kind === "folder" && item(PlusIcon, "New board here", () => onCreate("board", entry.id))}
        {structure && entry.kind === "folder" && item(FolderPlusIcon, "New folder here", () => onCreate("folder", entry.id))}
        {structure && item(PencilIcon, "Rename", () => (close(), onRename()))}
        {structure && item(MoveIcon, "Move to…", () => onView("move"))}
        {owner && entry.kind === "board" && item(PencilIcon, "Share this board", () => (close(), actions.shareBoard(menu.projectId, entry.id)))}
        {owner && entry.kind === "board" && item(PencilIcon, "View link", () => (close(), actions.publicLink(menu.projectId, entry.id)))}
        {structure && <div className="bp-menu-sep" />}
        {structure && item(TrashIcon, "Move to trash", () => (close(), void actions.remove(menu.projectId, entry.kind, entry.id)), "danger")}
      </>
    );
  }

  return createPortal(
    <div ref={ref} className="bp-menu" style={pos} role="menu">
      {body}
    </div>,
    host,
  );
}
