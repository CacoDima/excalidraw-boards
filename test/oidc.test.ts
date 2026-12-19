// OIDC sign-in against a stub issuer: password routes close, the first Kanidm
// user becomes the owner, and sharing uses the short username.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { type AddressInfo } from "node:net";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server/index.ts";

const CLIENT_ID = "caco-excalidraw";
const CLIENT_SECRET = "test-oidc-secret";

type Jar = { cookies: Record<string, string> };

describe("OIDC sign-in", () => {
  let dir: string;
  let base: string;
  let closeApp: () => Promise<void>;
  let issuer: string;
  let closeIssuer: () => Promise<void>;
  let privateKey: KeyObject;
  const codes = new Map<string, { nonce: string; challenge: string; redirect: string; username: string; sub: string }>();

  beforeAll(async () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" });
    const stub = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/openid-configuration") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          }),
        );
        return;
      }
      if (url.pathname === "/jwks") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ keys: [{ ...jwk, kid: "test", alg: "RS256", use: "sig" }] }));
        return;
      }
      if (url.pathname === "/authorize") {
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const nonce = url.searchParams.get("nonce") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        const username = url.searchParams.get("login_hint") || "cacodima";
        const code = `code-${codes.size + 1}`;
        codes.set(code, { nonce, challenge, redirect, username, sub: `sub-${username}` });
        const next = new URL(redirect);
        next.searchParams.set("code", code);
        next.searchParams.set("state", state);
        res.statusCode = 302;
        res.setHeader("location", next.toString());
        res.end();
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", () => {
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const auth = req.headers.authorization ?? "";
          const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
          const pending = codes.get(body.get("code") ?? "");
          const verifier = body.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (auth !== expected || !pending || challenge !== pending.challenge || body.get("redirect_uri") !== pending.redirect) {
            res.statusCode = 400;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          codes.delete(body.get("code") ?? "");
          const now = Math.floor(Date.now() / 1000);
          const idToken = signJwt(privateKey, {
            iss: issuer,
            aud: CLIENT_ID,
            sub: pending.sub,
            preferred_username: pending.username,
            nonce: pending.nonce,
            iat: now,
            exp: now + 300,
          });
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ id_token: idToken, token_type: "Bearer" }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    issuer = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    closeIssuer = () => new Promise((resolve, reject) => stub.close((err) => (err ? reject(err) : resolve())));

    dir = await fs.mkdtemp(path.join(os.tmpdir(), "oidc-"));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const app = await createApp({
      dataDir: dir,
      publicUrl: base,
      oidc: { issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: `${base}/api/oidc/callback` },
    });
    const server = app.listen(port, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    closeApp = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }, 30_000);

  afterAll(async () => {
    await closeApp?.();
    await closeIssuer?.();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it("closes password signup and login, then signs in through the stub issuer", async () => {
    expect(await fetch(base + "/api/setup").then((r) => r.json())).toMatchObject({ oidc: true, needsOwner: true });
    expect(
      (
        await fetch(base + "/api/signup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "a@b.c", password: "password1" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(base + "/api/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "a@b.c", password: "password1" }),
        })
      ).status,
    ).toBe(404);
    expect((await fetch(base + "/healthz")).status).toBe(200);
    expect((await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);

    const owner: Jar = { cookies: {} };
    await signIn(owner, "cacodima");
    const me = await call(owner, "GET", "/api/me");
    expect(me.status).toBe(200);
    expect(me.data.email).toBe("cacodima");
    expect(me.data.serverOwner).toBe(true);
    expect(me.data.oidc).toBe(true);

    const guest: Jar = { cookies: {} };
    await signIn(guest, "nastya");
    expect((await call(guest, "GET", "/api/me")).data.serverOwner).toBe(false);

    const tree = await call(owner, "GET", "/api/tree");
    const projectId = tree.data.projects[0].id as string;
    expect((await call(owner, "PUT", `/api/projects/${projectId}/shares`, { kind: "account", email: "nastya", role: "editor" })).status).toBe(204);
    expect((await call(guest, "GET", `/api/board?project=${projectId}&id=Untitled`)).status).toBe(200);

    const token = (await call(owner, "POST", "/api/tokens", { name: "agent" })).data.token as string;
    expect(token.startsWith("eb_")).toBe(true);
  });

  async function signIn(jar: Jar, username: string) {
    const start = await fetch(`${base}/api/oidc/start?rd=${encodeURIComponent("/b/demo")}`, { redirect: "manual" });
    expect(start.status).toBe(302);
    remember(jar, start);
    const authorize = new URL(start.headers.get("location") ?? "");
    authorize.searchParams.set("login_hint", username);
    const back = await fetch(authorize, { redirect: "manual" });
    expect(back.status).toBe(302);
    const callback = await fetch(back.headers.get("location") ?? "", {
      redirect: "manual",
      headers: cookieHeader(jar) ? { cookie: cookieHeader(jar) } : {},
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/b/demo");
    remember(jar, callback);
    expect(jar.cookies.session).toBeTruthy();
  }

  async function call(jar: Jar, method: string, url: string, body?: unknown) {
    const res = await fetch(base + url, {
      method,
      headers: {
        "x-client-id": "test",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(cookieHeader(jar) ? { cookie: cookieHeader(jar) } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    remember(jar, res);
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }
});

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function remember(jar: Jar, res: Response) {
  const lines = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  for (const line of lines) {
    const match = /^([^=]+)=([^;]*)/.exec(line);
    if (!match) continue;
    if (match[2]) jar.cookies[match[1]] = match[2];
    else delete jar.cookies[match[1]];
  }
}

function cookieHeader(jar: Jar) {
  return Object.entries(jar.cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function signJwt(privateKey: KeyObject, claims: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}
