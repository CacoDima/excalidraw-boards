// A view link: one board, no account, no sidebar, no library, no other boards.
import { CaptureUpdateAction, Excalidraw, MainMenu, restore } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useRef, useState } from "react";
import { ApiError, type ServerEvent, type StoredScene, api } from "./api";

export function PublicBoard({ token }: { token: string }) {
  const [scene, setScene] = useState<StoredScene | null>(null);
  const [name, setName] = useState("");
  const [gone, setGone] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = localStorage.getItem("theme");
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // ignore
    }
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const sceneRef = useRef<StoredScene | null>(null);

  const show = (next: StoredScene) => {
    sceneRef.current = next;
    const x = apiRef.current;
    if (!x) return;
    const data = restore(next, null, null, { repairBindings: true });
    const files = Object.values(data.files ?? {});
    if (files.length) x.addFiles(files);
    x.updateScene({ elements: data.elements, captureUpdate: CaptureUpdateAction.NEVER });
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    let cancel = false;
    api.publicBoard(token).then(
      (loaded) => {
        if (cancel) return;
        setName(loaded.name);
        setScene(loaded.scene);
        sceneRef.current = loaded.scene;
        document.title = `${loaded.name} · Excalidraw`;
      },
      (err) => {
        if (!cancel && err instanceof ApiError && err.status === 404) setGone(true);
        else if (!cancel) setGone(true);
      },
    );
    return () => {
      cancel = true;
    };
  }, [token]);

  useEffect(() => {
    if (gone) return;
    const events = new EventSource(`/api/public/${encodeURIComponent(token)}/events`);
    events.onmessage = (msg) => {
      const event = JSON.parse(msg.data) as ServerEvent;
      if (event.type === "revoked") {
        setGone(true);
        events.close();
        return;
      }
      if (event.type !== "board") return;
      api.publicBoard(token).then(
        (loaded) => {
          setName(loaded.name);
          setScene(loaded.scene);
          show(loaded.scene);
        },
        (err) => {
          if (err instanceof ApiError && err.status === 404) setGone(true);
        },
      );
    };
    return () => events.close();
  }, [token, gone]);

  if (gone) return <div className="gate"><div className="gate-card"><h1>This link is off</h1><p>The board is no longer shared at this address.</p></div></div>;
  if (!scene) return <div className="boot">Loading…</div>;

  const initial = restore(scene, null, null, { repairBindings: true });
  return (
    <div className="app" data-theme={theme}>
      <Excalidraw
        initialData={{ elements: initial.elements, appState: { ...initial.appState, viewModeEnabled: true }, files: initial.files }}
        viewModeEnabled
        theme={theme}
        name={name}
        excalidrawAPI={(x) => {
          apiRef.current = x;
          if (sceneRef.current && sceneRef.current !== scene) show(sceneRef.current);
        }}
        onChange={(_elements, appState) => {
          if (appState.theme !== theme) {
            setTheme(appState.theme);
            try {
              localStorage.setItem("theme", appState.theme);
            } catch {
              // the theme just does not stick
            }
          }
        }}
        UIOptions={{ canvasActions: { toggleTheme: true, loadScene: false, saveToActiveFile: false } }}
        renderTopRightUI={() => (
          <div className="top-right">
            <div className="save-badge" role="status">
              <span className="board-name">{name}</span>
              <span>View only</span>
            </div>
          </div>
        )}
      >
        <MainMenu>
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.Help />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
