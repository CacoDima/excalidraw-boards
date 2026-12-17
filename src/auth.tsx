// Sign-in. The first account on a server becomes its owner; later accounts start empty.
import { type FormEvent, useEffect, useState } from "react";
import { type Me, api } from "./api";

export function AuthScreen({ onSignedIn }: { onSignedIn: (me: Me) => void }) {
  const [needsOwner, setNeedsOwner] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let theme = "light";
    try {
      theme = localStorage.getItem("theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    } catch {
      // private mode: follow the browser
    }
    document.documentElement.dataset.theme = theme;
    api.setup().then(
      (s) => {
        setNeedsOwner(s.needsOwner);
        if (s.needsOwner) setMode("signup");
      },
      (err) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const run = mode === "signup" ? api.signup(email, password) : api.login(email, password);
    run
      .then(() => api.me())
      .then(onSignedIn)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  const creating = needsOwner || mode === "signup";
  return (
    <div className="gate">
      <form className="gate-card" onSubmit={submit}>
        <h1>Excalidraw Boards</h1>
        {needsOwner ? (
          <p>Create the server owner account. It signs in here, and it does not see anyone else’s projects.</p>
        ) : (
          <p>{creating ? "Create an account on this server." : "Sign in to your boards."}</p>
        )}
        <label>
          Email
          <input type="email" autoComplete="username" value={email} required onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete={creating ? "new-password" : "current-password"}
            value={password}
            required
            minLength={8}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <p className="gate-error">{error}</p>}
        <button type="submit" disabled={busy || needsOwner === null}>
          {busy ? "Working…" : creating ? (needsOwner ? "Create owner account" : "Create account") : "Sign in"}
        </button>
        {needsOwner === false && (
          <button
            type="button"
            className="gate-switch"
            onClick={() => {
              setMode(creating ? "login" : "signup");
              setError("");
            }}
          >
            {creating ? "Have an account? Sign in" : "New here? Create an account"}
          </button>
        )}
      </form>
    </div>
  );
}
