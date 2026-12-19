# Boards

A board is one Excalidraw drawing. Boards live in folders, and both are plain
files and directories on the server.

![The Boards sidebar in dark mode](images/boards-dark.png)

## The Boards sidebar

Open it with **Boards** in the top right, or from the main menu. On a wide screen
it can stay docked (the pin icon).

| To | Do |
|---|---|
| Create a board or folder | `+` (board) or the folder icon at the top; inside a folder, its `⋯` menu |
| Open a board | Click it. Its URL is `/b/<project id>/<folder>/<board>`, so you can bookmark it |
| Rename | Double-click, or `⋯` → Rename |
| Move | Drag onto a folder (or onto empty space for the top level), or `⋯` → Move to… |
| Delete | `⋯` → Move to trash |
| Find | Type in the search box; Enter opens the first match |

When the app starts it opens the board in the URL, else the board changed most
recently, else it makes an "Untitled" one.

## Where boards are stored

Everything is under the data directory (`./data` with Docker Compose, `/data` in
the container):

```
data/
├── directory.json                accounts, sessions, groups, project access
├── projects/<id>/
│   ├── boards/                   one .excalidraw file per board
│   │   ├── Scratch.excalidraw
│   │   └── Work/
│   │       └── Architecture.excalidraw
│   ├── trash/                    deleted boards and folders, named by when
│   └── history/                  earlier versions of each board
└── libraries/<account>.excalidrawlib
```

A board file is the same JSON as Excalidraw's own "Save to disk", so it opens on
excalidraw.com or anywhere else that reads `.excalidraw`. Copying a file into a
project's `boards/` directory by hand shows it in the sidebar after a reload.

The first time someone creates an account, an existing `data/boards` tree and
`data/library.excalidrawlib` move into a project named Boards owned by that
account. Old `/b/Work/Architecture` bookmarks for that project still open.

## Saving

There is no save button. A board saves about half a second after you stop
drawing (at most three seconds during continuous drawing), and again when you
switch boards or hide the tab. The badge in the top right shows the board name
and **Saved**, **Saving…**, or a problem (offline, retrying).

### Several tabs, and agents

Every Excalidraw element carries a version number. When a save arrives, the
server merges it element by element with what it has: for each element the newer
version wins. A tab that has a board open receives the result live. So you can
keep the same board open in two tabs, or edit while an agent draws, and nobody's
changes are lost.

A save never removes an element just because it is missing. Elements are removed
only by Excalidraw's own deletion (a "tombstone"), so a broken or out-of-date
client cannot wipe a board.

### History

Before a board is overwritten, the previous version is copied to
`data/projects/<project>/history/<board>/<time>.excalidraw`, at most once every
10 minutes, keeping the newest 50 per board. To go back, copy one of them over
the board file.

### Trash

Deleting a board or folder moves it to that project's `trash/`, prefixed with
the time it was deleted. To restore it, move it back into the project's
`boards/`. Nothing empties the trash for you. Deleting a project moves its
whole directory to `data/trash/projects/`.

## The library

Excalidraw's shape library (the **Library** button) is kept on the server for
your account, so it is the same in every browser you sign in to. It is not
shared with other accounts. Add items by selecting shapes and choosing **Add to
library**, or install packs from
[libraries.excalidraw.com](https://libraries.excalidraw.com) with **Browse
libraries**. Popular ones for diagrams: *AWS Architecture Icons*, *System Design
Components*, *Software Architecture*, *Network topology icons*. Placing an icon
copies it onto the board.

Agents can place library items by name too; see [MCP](mcp.md#library-icons).

## Accounts, projects and sharing

A project belongs to one account and holds the folders and boards. The sidebar,
search, trash and history show only projects and boards you can open.

The project owner can add an account (by email, or by username when OpenID
Connect is on) or a group as an **editor** or a
**viewer**. Viewers can open every board and cannot change them. Editors can
draw, create, rename, move and delete boards inside the project. They cannot
change who has access. Moving a board into a different project, and the view
link, stay with the owner.

A group has one owner, who counts as a member. Membership alone opens nothing.
When the group is added to a project, every member gets that role. Removing a
member drops the access that came only from the group, including in an open tab,
on the next request.

The owner can also grant a single board to an account or a group, as a viewer or
an editor, without opening the rest of the project.

**Account → Agent token** creates the bearer token an MCP client sends. It can
do whatever you can do.

## A public view link

On a board, the owner can create a view link. Anyone with it opens that board
with no account. The link is view only: no editing, no other boards, no sidebar,
no trash, no history and no library. Live updates for that board still arrive.
Turning the link off makes the old URL stop working. A new link is a new URL.

## What is not here

- **Live cursors** of other people, as on excalidraw.com. Changes still sync
  between people who can edit the board.
- **Editing from a public link.** A view link never becomes a login.
- **"Open" from the main menu.** It would mix the file into the current board, so
  it is removed; copy the file into the project's `boards/` directory instead.
