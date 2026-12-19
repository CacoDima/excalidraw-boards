// OpenID Connect authorization-code login with PKCE. Used when OIDC_ISSUER is set.
// The ID token is checked against the issuer JWKS: signature, issuer, audience, nonce.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type JsonWebKey } from "node:crypto";
import fs from "node:fs";
import { HttpError } from "./errors.ts";

export type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type OidcStart = {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
};

type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
};

type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

const DISCOVERY_MS = 5 * 60 * 1000;
const SKEW_SEC = 60;

const b64url = (buf: Buffer) => buf.toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest();

export function oidcFromEnv(publicUrl: string, env: NodeJS.ProcessEnv = process.env): OidcConfig | null {
  const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, "") ?? "";
  if (!issuer) return null;
  const clientId = env.OIDC_CLIENT_ID?.trim() ?? "";
  const clientSecret = readSecret(env);
  if (!clientId || !clientSecret) {
    throw new Error("OIDC_ISSUER is set, but OIDC_CLIENT_ID or the client secret is missing");
  }
  return { issuer, clientId, clientSecret, redirectUri: `${publicUrl.replace(/\/+$/, "")}/api/oidc/callback` };
}

function readSecret(env: NodeJS.ProcessEnv): string {
  const file = env.OIDC_CLIENT_SECRET_FILE?.trim();
  if (file) return fs.readFileSync(file, "utf8").trim();
  return env.OIDC_CLIENT_SECRET?.trim() ?? "";
}

export function safeReturnTo(input: unknown): string {
  if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//") || input.includes("\\")) return "/";
  return input;
}

export class OidcClient {
  private discovery: { at: number; doc: Discovery } | null = null;
  private jwks: { at: number; keys: Jwk[] } | null = null;

  constructor(readonly config: OidcConfig) {}

  async start(returnTo: unknown): Promise<OidcStart> {
    const doc = await this.discover();
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(sha256(verifier));
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", "openid profile");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), state, nonce, verifier, returnTo: safeReturnTo(returnTo) };
  }

  async finish(query: { code?: unknown; state?: unknown }, expected: { state: string; nonce: string; verifier: string }) {
    const code = typeof query.code === "string" ? query.code : "";
    const state = typeof query.state === "string" ? query.state : "";
    if (!code || !state || !same(state, expected.state)) throw new HttpError(400, "sign-in expired, try again");
    const doc = await this.discover();
    const tokens = await this.exchange(doc.token_endpoint, code, expected.verifier);
    const claims = await this.verifyIdToken(tokens.id_token, expected.nonce, doc.issuer);
    const username = typeof claims.preferred_username === "string" ? claims.preferred_username : "";
    const sub = typeof claims.sub === "string" ? claims.sub : "";
    if (!sub || !username) throw new HttpError(401, "the identity provider did not name this account");
    return { sub, username };
  }

  private async discover(): Promise<Discovery> {
    if (this.discovery && Date.now() - this.discovery.at < DISCOVERY_MS) return this.discovery.doc;
    const url = `${this.config.issuer}/.well-known/openid-configuration`;
    const doc = (await getJson(url)) as Discovery;
    if (!doc?.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri || !doc.issuer) {
      throw new HttpError(502, "the identity provider discovery document is incomplete");
    }
    if (doc.issuer.replace(/\/+$/, "") !== this.config.issuer) {
      throw new HttpError(502, "the identity provider issuer does not match OIDC_ISSUER");
    }
    this.discovery = { at: Date.now(), doc };
    return doc;
  }

  private async exchange(tokenEndpoint: string, code: string, verifier: string): Promise<{ id_token: string }> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
      code_verifier: verifier,
    });
    const basic = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64");
    const res = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
    if (!res.ok || typeof data.id_token !== "string") {
      throw new HttpError(401, "the identity provider refused the sign-in");
    }
    return { id_token: data.id_token };
  }

  private async verifyIdToken(token: string, nonce: string, issuer: string) {
    const parts = token.split(".");
    if (parts.length !== 3) throw new HttpError(401, "the identity token is not valid");
    const header = parsePart(parts[0]);
    const claims = parsePart(parts[1]);
    const alg = header.alg;
    if (alg !== "RS256" && alg !== "ES256") throw new HttpError(401, "the identity token is not valid");
    const keys = await this.loadJwks();
    const kid = typeof header.kid === "string" ? header.kid : "";
    const jwk = (kid ? keys.find((k) => k.kid === kid) : undefined) ?? keys.find((k) => !k.use || k.use === "sig") ?? keys[0];
    if (!jwk) throw new HttpError(401, "the identity token is not valid");
    const key = createPublicKey({ key: jwk, format: "jwk" });
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], "base64url");
    const ok =
      alg === "RS256"
        ? verify("RSA-SHA256", signed, key, signature)
        : verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature);
    if (!ok) throw new HttpError(401, "the identity token is not valid");

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp + SKEW_SEC < now) throw new HttpError(401, "the identity token has expired");
    if (typeof claims.iat === "number" && claims.iat - SKEW_SEC > now) throw new HttpError(401, "the identity token is not valid");
    if (String(claims.iss ?? "").replace(/\/+$/, "") !== issuer.replace(/\/+$/, "")) {
      throw new HttpError(401, "the identity token is not valid");
    }
    if (!audienceHas(claims.aud, this.config.clientId)) throw new HttpError(401, "the identity token is not valid");
    if (typeof claims.nonce !== "string" || !same(claims.nonce, nonce)) throw new HttpError(401, "the identity token is not valid");
    return claims;
  }

  private async loadJwks(): Promise<Jwk[]> {
    if (this.jwks && Date.now() - this.jwks.at < DISCOVERY_MS) return this.jwks.keys;
    const doc = await this.discover();
    const body = (await getJson(doc.jwks_uri)) as { keys?: Jwk[] };
    if (!Array.isArray(body.keys) || body.keys.length === 0) throw new HttpError(502, "the identity provider published no signing keys");
    this.jwks = { at: Date.now(), keys: body.keys };
    return body.keys;
  }
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new HttpError(502, "the identity provider is not reachable");
  return res.json();
}

function parsePart(part: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new HttpError(401, "the identity token is not valid");
  }
}

function audienceHas(aud: unknown, clientId: string): boolean {
  if (aud === clientId) return true;
  return Array.isArray(aud) && aud.includes(clientId);
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
