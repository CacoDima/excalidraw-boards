// Sharing, groups and agent tokens. Rendered into the page, outside the canvas.
import { type FormEvent, useEffect, useState } from "react";
import { type AccessList, type GroupInfo, type Me, type ShareRole, type TokenInfo, api } from "./api";

export type Page =
  | { kind: "account" }
  | { kind: "groups" }
  | { kind: "tokens" }
  | { kind: "share"; projectId: string; projectName: string; boardId?: string; boardName?: string }
  | { kind: "link"; projectId: string; boardId: string; boardName: string };

export function Dialogs({
  page,
  me,
  onClose,
  onLogout,
  onPage,
}: {
  page: Page;
  me: Me;
  onClose(): void;
  onLogout(): void;
  onPage(page: Page): void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-back" onMouseDown={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") onClose();
        }}
      >
        {page.kind === "account" && <AccountPage me={me} onLogout={onLogout} onPage={onPage} />}
        {page.kind === "groups" && <GroupsPage oidc={!!me.oidc} onBack={() => onPage({ kind: "account" })} />}
        {page.kind === "tokens" && <TokensPage onBack={() => onPage({ kind: "account" })} />}
        {page.kind === "share" && <SharePage oidc={!!me.oidc} page={page} onClose={onClose} />}
        {page.kind === "link" && <LinkPage page={page} onClose={onClose} />}
      </div>
    </div>
  );
}

function AccountPage({ me, onLogout, onPage }: { me: Me; onLogout(): void; onPage(page: Page): void }) {
  return (
    <>
      <h2>Account</h2>
      <p className="modal-lead">{me.email}</p>
      {me.serverOwner && <p className="modal-note">Server owner. This does not open anyone else’s projects.</p>}
      <div className="modal-actions">
        <button type="button" onClick={() => onPage({ kind: "groups" })}>Groups</button>
        <button type="button" onClick={() => onPage({ kind: "tokens" })}>Agent token</button>
        <button type="button" className="danger" onClick={onLogout}>Log out</button>
      </div>
    </>
  );
}

function GroupsPage({ oidc, onBack }: { oidc: boolean; onBack(): void }) {
  const [groups, setGroups] = useState<GroupInfo[] | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  const reload = () => api.groups().then((r) => setGroups(r.groups)).catch((err) => setError(err.message));
  useEffect(() => {
    let cancel = false;
    api.groups().then((r) => !cancel && setGroups(r.groups)).catch((err) => !cancel && setError(err.message));
    return () => {
      cancel = true;
    };
  }, []);

  const create = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    api.createGroup(name).then(() => {
      setName("");
      return reload();
    }).catch((err) => setError(err.message));
  };

  return (
    <>
      <h2>Groups</h2>
      <p className="modal-note">A group opens nothing until a project owner adds it to a project.</p>
      <form className="modal-row" onSubmit={create}>
        <input value={name} placeholder="New group" aria-label="New group" onChange={(e) => setName(e.target.value)} />
        <button type="submit" disabled={!name.trim()}>Create</button>
      </form>
      {error && <p className="gate-error">{error}</p>}
      <ul className="modal-list">
        {(groups ?? []).map((group) => (
          <li key={group.id}>
            <div className="modal-list-head">
              <strong>{group.name}</strong>
              <span>{group.mine ? "owner" : group.ownerEmail}</span>
            </div>
            {group.mine && (
              <>
                <ul>
                  {group.members.map((member) => (
                    <li key={member.id}>
                      <span>{member.email}</span>
                      <button type="button" onClick={() => api.removeMember(group.id, member.id).then(reload).catch((err) => setError(err.message))}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
                <AddMember oidc={oidc} groupId={group.id} onDone={reload} onError={setError} />
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    if (window.confirm(`Delete the group “${group.name}”? Members lose access that came only from it.`)) {
                      api.deleteGroup(group.id).then(reload).catch((err) => setError(err.message));
                    }
                  }}
                >
                  Delete group
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      {groups?.length === 0 && <p className="modal-note">No groups yet.</p>}
      <button type="button" className="modal-back-btn" onClick={onBack}>Back</button>
    </>
  );
}

function AddMember({ oidc, groupId, onDone, onError }: { oidc: boolean; groupId: string; onDone(): void; onError(message: string): void }) {
  const [email, setEmail] = useState("");
  const label = oidc ? "Member username" : "Member email";
  return (
    <form
      className="modal-row"
      onSubmit={(e) => {
        e.preventDefault();
        api.addMember(groupId, email).then(() => {
          setEmail("");
          onDone();
        }).catch((err) => onError(err.message));
      }}
    >
      <input value={email} type={oidc ? "text" : "email"} placeholder={label} aria-label={label} onChange={(e) => setEmail(e.target.value)} />
      <button type="submit" disabled={!email.trim()}>Add</button>
    </form>
  );
}

function TokensPage({ onBack }: { onBack(): void }) {
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState("");

  const reload = () => api.tokens().then((r) => setTokens(r.tokens)).catch((err) => setError(err.message));
  useEffect(() => {
    let cancel = false;
    api.tokens().then((r) => !cancel && setTokens(r.tokens)).catch((err) => !cancel && setError(err.message));
    return () => {
      cancel = true;
    };
  }, []);

  return (
    <>
      <h2>Agent token</h2>
      <p className="modal-note">Put this in the MCP client as a bearer token. It can do whatever you can do. A public link is not a token.</p>
      <form
        className="modal-row"
        onSubmit={(e) => {
          e.preventDefault();
          setError("");
          api.createToken(name.trim() || "Agent").then((created) => {
            setFresh(created.token);
            setName("");
            return reload();
          }).catch((err) => setError(err.message));
        }}
      >
        <input value={name} placeholder="Name" aria-label="Token name" onChange={(e) => setName(e.target.value)} />
        <button type="submit">Create</button>
      </form>
      {fresh && (
        <label className="modal-secret">
          Copy this token now. It is not shown again.
          <textarea readOnly value={fresh} rows={3} onFocus={(e) => e.currentTarget.select()} />
        </label>
      )}
      {error && <p className="gate-error">{error}</p>}
      <ul className="modal-list">
        {(tokens ?? []).map((token) => (
          <li key={token.id}>
            <span>{token.name} · {token.prefix}…</span>
            <button type="button" onClick={() => api.revokeToken(token.id).then(reload).catch((err) => setError(err.message))}>Revoke</button>
          </li>
        ))}
      </ul>
      <button type="button" className="modal-back-btn" onClick={onBack}>Back</button>
    </>
  );
}

function SharePage({ oidc, page, onClose }: { oidc: boolean; page: Extract<Page, { kind: "share" }>; onClose(): void }) {
  const [access, setAccess] = useState<AccessList | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [who, setWho] = useState("account");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareRole>("viewer");
  const [error, setError] = useState("");

  const reload = () => api.access(page.projectId).then(setAccess).catch((err) => setError(err.message));
  useEffect(() => {
    let cancel = false;
    api.access(page.projectId).then((a) => !cancel && setAccess(a)).catch((err) => !cancel && setError(err.message));
    api.groups().then((g) => !cancel && setGroups(g.groups)).catch(() => {});
    return () => {
      cancel = true;
    };
  }, [page.projectId]);

  const rows = page.boardId ? (access?.boardShares.filter((s) => s.boardId === page.boardId) ?? []) : (access?.shares ?? []);
  const title = page.boardId ? `Share “${page.boardName}”` : `Share “${page.projectName}”`;

  const add = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    const run = page.boardId
      ? who === "account"
        ? api.setBoardShare(page.projectId, { board: page.boardId, kind: "account", email, role })
        : api.setBoardShare(page.projectId, { board: page.boardId, kind: "group", groupId: who, role })
      : who === "account"
        ? api.setShare(page.projectId, { kind: "account", email, role })
        : api.setShare(page.projectId, { kind: "group", groupId: who, role });
    run.then(() => {
      setEmail("");
      return reload();
    }).catch((err) => setError(err.message));
  };

  const remove = (kind: "account" | "group", id: string) => {
    const run = page.boardId
      ? api.removeBoardShare(page.projectId, page.boardId, kind, id)
      : api.removeShare(page.projectId, kind, id);
    run.then(reload).catch((err) => setError(err.message));
  };

  return (
    <>
      <h2>{title}</h2>
      <p className="modal-note">
        {page.boardId
          ? "This grants the one board. The rest of the project stays closed."
          : "Editors can draw, create, rename and delete boards here. Viewers can open them."}
      </p>
      <form className="modal-row" onSubmit={add}>
        <select value={who} aria-label="Who" onChange={(e) => setWho(e.target.value)}>
          <option value="account">Account</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>
        {who === "account" && (
          <input
            type={oidc ? "text" : "email"}
            required
            placeholder={oidc ? "Username" : "Email"}
            aria-label={oidc ? "Username" : "Email"}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        )}
        <select value={role} aria-label="Role" onChange={(e) => setRole(e.target.value as ShareRole)}>
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
        </select>
        <button type="submit">Add</button>
      </form>
      {error && <p className="gate-error">{error}</p>}
      <ul className="modal-list">
        {rows.map((row) => (
          <li key={`${row.kind}:${row.id}`}>
            <span>{row.label} · {row.kind === "group" ? "group" : "account"} · {row.role}</span>
            <button type="button" onClick={() => remove(row.kind, row.id)}>Remove</button>
          </li>
        ))}
      </ul>
      {access && rows.length === 0 && <p className="modal-note">Not shared yet.</p>}
      <button type="button" className="modal-back-btn" onClick={onClose}>Done</button>
    </>
  );
}

function LinkPage({ page, onClose }: { page: Extract<Page, { kind: "link" }>; onClose(): void }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState("");

  const reload = () =>
    api.access(page.projectId).then((access) => {
      setUrl(access.links.find((l) => l.boardId === page.boardId)?.url ?? null);
    }).catch((err) => setError(err.message));

  useEffect(() => {
    let cancel = false;
    api.access(page.projectId).then((access) => {
      if (!cancel) setUrl(access.links.find((l) => l.boardId === page.boardId)?.url ?? null);
    }).catch((err) => !cancel && setError(err.message));
    return () => {
      cancel = true;
    };
  }, [page.projectId, page.boardId]);

  return (
    <>
      <h2>View link for “{page.boardName}”</h2>
      <p className="modal-note">Anyone with the link can open this board, and nothing else. They cannot edit.</p>
      {error && <p className="gate-error">{error}</p>}
      {url === undefined && <p className="modal-note">Loading…</p>}
      {url === null && (
        <button type="button" onClick={() => api.createLink(page.projectId, page.boardId).then((r) => setUrl(r.url)).catch((err) => setError(err.message))}>
          Create view link
        </button>
      )}
      {url && (
        <>
          <textarea readOnly value={url} rows={2} onFocus={(e) => e.currentTarget.select()} />
          <div className="modal-actions">
            <button type="button" onClick={() => navigator.clipboard.writeText(url).catch(() => setError("Could not copy. Select the link instead."))}>Copy</button>
            <button
              type="button"
              className="danger"
              onClick={() => api.clearLink(page.projectId, page.boardId).then(() => setUrl(null)).catch((err) => setError(err.message))}
            >
              Turn off
            </button>
          </div>
        </>
      )}
      <button type="button" className="modal-back-btn" onClick={onClose}>Done</button>
    </>
  );
}
