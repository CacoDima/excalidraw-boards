// Move and delete touch both the files and the grants that point at them.
// The file move happens first. Grants are retargeted after it succeeds, and any
// public link that followed the board is told to reload once the new path exists.
import type { Directory } from "./directory.ts";
import type { Kind, Store } from "./store.ts";

export async function relocate(
  store: Store,
  directory: Directory,
  projectId: string,
  kind: Kind,
  from: string,
  to: string,
  toProject: string,
  ping: (token: string) => void,
) {
  await store.move(projectId, kind, from, to, toProject);
  const tokens = await directory.retarget(projectId, kind, from, toProject, to);
  for (const token of tokens) ping(token);
}

export async function discard(store: Store, directory: Directory, projectId: string, kind: Kind, id: string) {
  await store.remove(projectId, kind, id);
  await directory.forget(projectId, kind, id);
}
