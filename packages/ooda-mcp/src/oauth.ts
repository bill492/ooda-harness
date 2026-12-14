import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isRecord } from "@unblocklabs/ooda-sdk";

const DEFAULT_REDIRECT_URL = "http://127.0.0.1:18900/oauth/mcp/callback";

export interface McpOAuthConfig {
  tokenFile: string;
  importOpenClawSqlite?: string;
  storeKey?: string;
  redirectUrl?: string;
  clientName: string;
  scope?: string;
}

interface StoredOAuthState {
  discoveryState?: OAuthDiscoveryState;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  /** Epoch ms, from `tokens.expires_in` when the tokens were saved. */
  tokenExpiresAt?: number;
  updatedAt?: number;
}

type InvalidationScope = "all" | "client" | "tokens" | "verifier" | "discovery";
const INVALIDATED: Record<InvalidationScope, ReadonlyArray<keyof StoredOAuthState>> = {
  all: ["discoveryState", "clientInformation", "tokens", "tokenExpiresAt", "codeVerifier"],
  client: ["clientInformation"],
  tokens: ["tokens", "tokenExpiresAt"],
  verifier: ["codeVerifier"],
  discovery: ["discoveryState"],
};

/** Interactive authorization is needed; the daemon never waits for it. */
export class McpOAuthRequiredError extends Error {
  override name = "McpOAuthRequiredError";
  readonly namespace: string;
  constructor(namespace: string) {
    super(`MCP server ${namespace} needs OAuth authorization (open pendingAuthorizationUrl from mcp.oauth.status, then call mcp.oauth.complete)`);
    this.namespace = namespace;
  }
}

const expandHome = (path: string) => path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
const normalizeUrl = (url: string) => url.replace(/\/+$/, "");

function optionalString(raw: Record<string, unknown>, field: keyof McpOAuthConfig): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) throw new Error(`MCP oauth.${field} must be a non-empty string`);
  return value;
}

/** `auth: "oauth"` or an `oauth` object enables OAuth; undefined when neither is set. */
export function parseOAuthConfig(server: Record<string, unknown>, namespace: string, stateDir: string | undefined): McpOAuthConfig | undefined {
  const { auth, oauth } = server;
  if (auth !== undefined && auth !== "oauth") throw new Error(`MCP auth must be "oauth"`);
  if (oauth !== undefined && !isRecord(oauth)) throw new Error("MCP oauth must be an object");
  if (auth === undefined && oauth === undefined) return undefined;
  const raw = oauth ?? {};
  const tokenFile = optionalString(raw, "tokenFile");
  if (!tokenFile && !stateDir) throw new Error("MCP oauth.tokenFile is required when the host has no stateDir");
  const sqlite = optionalString(raw, "importOpenClawSqlite");
  const storeKey = optionalString(raw, "storeKey");
  const redirectUrl = optionalString(raw, "redirectUrl");
  const scope = optionalString(raw, "scope");
  const safeName = namespace.replace(/[^A-Za-z0-9_-]/g, "_");
  const hash = createHash("sha256").update(namespace).digest("hex").slice(0, 12);
  return {
    tokenFile: tokenFile ? expandHome(tokenFile) : join(stateDir!, "mcp-oauth", `${safeName}-${hash}.json`),
    ...(sqlite && { importOpenClawSqlite: expandHome(sqlite) }),
    ...(storeKey && { storeKey }),
    ...(redirectUrl && { redirectUrl }),
    clientName: optionalString(raw, "clientName") ?? "OODA MCP",
    ...(scope && { scope }),
  };
}

function readStore(file: string): StoredOAuthState {
  let parsed: unknown;
  // Never surface the parser's message: it can quote file content.
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`MCP OAuth token file ${file} is not readable JSON`); }
  if (!isRecord(parsed) || parsed.format_version !== 1) throw new Error(`MCP OAuth token file ${file} has an unsupported format`);
  const { format_version: _, ...state } = parsed;
  return state as StoredOAuthState;
}

/** Atomic replace: a 0600 temp file renamed over the target, inside a 0700 directory when we create it. */
function writeStore(file: string, state: StoredOAuthState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ format_version: 1, ...state }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Read-only lookup in OpenClaw's `mcp_oauth_stores`: explicit store key, else namespace-keyed stores
 * (`<namespace>-<16hex>` preferring matching resource URL, else unambiguous legacy row), else a unique
 * matching resource URL when no namespace-keyed store exists. An unreadable database is a warning, never a connect failure.
 */
function importOpenClaw(path: string, namespace: string, serverUrl: string, storeKey: string | undefined,
  warn: (message: string) => void): StoredOAuthState | undefined {
  if (!existsSync(path)) return undefined;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_oauth_stores'").get()) return undefined;
    const stores = db.prepare("SELECT store_key, store_json FROM mcp_oauth_stores WHERE format_version = 1 ORDER BY updated_at DESC")
      .all().flatMap(({ store_key, store_json }) => {
        try {
          const store: unknown = JSON.parse(String(store_json));
          return isRecord(store) ? [{ key: String(store_key), store }] : [];
        } catch { return []; }
      });
    const resource = ({ store }: (typeof stores)[number]) => {
      const discovery = store.discoveryState;
      const metadata = isRecord(discovery) ? discovery.resourceMetadata : undefined;
      return isRecord(metadata) && typeof metadata.resource === "string" ? normalizeUrl(metadata.resource) : undefined;
    };
    const escaped = namespace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const namespaceKeyRe = new RegExp(`^${escaped}-[0-9a-f]{16}$`, "i");
    const targetResource = normalizeUrl(serverUrl);
    let match: (typeof stores)[number] | undefined;
    if (storeKey !== undefined) {
      match = stores.find(({ key }) => key === storeKey);
    } else {
      const nsStores = stores.filter(entry => namespaceKeyRe.test(entry.key));
      const nsAndUrl = nsStores.filter(entry => resource(entry) === targetResource);
      const nsLegacy = nsStores.filter(entry => resource(entry) === undefined);
      const urlMatches = stores.filter(entry => resource(entry) === targetResource);
      if (nsAndUrl.length === 1) {
        match = nsAndUrl[0];
      } else if (nsAndUrl.length > 1) {
        warn(`OpenClaw OAuth import skipped: multiple stores match namespace "${namespace}" and resource ${targetResource}; set explicit oauth.storeKey`);
      } else if (nsLegacy.length === 1 && urlMatches.length === 0) {
        match = nsLegacy[0];
      } else if (nsLegacy.length > 0 && urlMatches.length > 0) {
        warn(`OpenClaw OAuth import skipped: namespace "${namespace}" has a legacy store alongside another account's store for ${targetResource}; set explicit oauth.storeKey`);
      } else if (nsLegacy.length > 1) {
        warn(`OpenClaw OAuth import skipped: multiple legacy stores match namespace "${namespace}"; set explicit oauth.storeKey`);
      } else if (nsStores.length === 0 && urlMatches.length === 1) {
        match = urlMatches[0];
      } else if (nsStores.length > 0 && urlMatches.length === 1) {
        warn(`OpenClaw OAuth import skipped: namespace "${namespace}" has stores for other URLs while another key matches ${targetResource}; set explicit oauth.storeKey`);
      } else if (urlMatches.length > 1) {
        warn(`OpenClaw OAuth import skipped: multiple stores match resource ${targetResource}; set explicit oauth.storeKey`);
      }
    }
    if (!match) {
      if (storeKey !== undefined) warn(`OpenClaw OAuth import skipped: storeKey "${storeKey}" was not found in ${path}`);
      return undefined;
    }
    const { discoveryState, clientInformation, tokens, codeVerifier, tokenExpiresAt } = match.store;
    return { discoveryState, clientInformation, tokens, codeVerifier, tokenExpiresAt } as StoredOAuthState;
  } catch (error) {
    warn(`OpenClaw OAuth import skipped: ${path} is not a readable OpenClaw database (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  } finally {
    db?.close();
  }
}

/** The `refresh_token` of an RFC 6749 refresh grant POST (form-urlencoded body), else undefined. */
function refreshTokenOf(init: RequestInit | undefined): string | undefined {
  if (init?.method !== "POST") return undefined;
  const { body } = init;
  const form = body instanceof URLSearchParams ? body : typeof body === "string" ? new URLSearchParams(body) : undefined;
  return form?.get("grant_type") === "refresh_token" ? form.get("refresh_token") ?? undefined : undefined;
}

export interface McpOAuthStatus {
  namespace: string;
  tokenFile: string;
  hasTokens?: boolean;
  hasRefreshToken?: boolean;
  tokenExpiresAt?: number | null;
  pendingAuthorizationUrl?: string | null;
  error?: string;
}

/**
 * File-backed OAuth state for one MCP server. Every update is a synchronous read-modify-write of the token file within
 * one event-loop turn, and the file is re-read whenever it changes on disk, so a tokenFile shared with another
 * process stays in sync. Concurrent refreshes of one refresh token share a single POST (see `fetch`).
 */
export class FileOAuthProvider implements OAuthClientProvider {
  /** In memory only. The first pending URL stays valid until completed: retries must not replace its verifier. */
  pendingAuthorizationUrl?: string;
  readonly namespace: string;
  readonly config: McpOAuthConfig;
  private readonly serverUrl: string;
  private readonly warn: (message: string) => void;
  private stored?: StoredOAuthState;
  /** mtime/size of the token file when `stored` was read or written. */
  private stamp?: string;
  /** The refresh token of the last refresh grant the authorization server rejected. */
  private rejectedRefreshToken?: string;
  /** Refresh token whose most recent refresh attempt failed transiently (5xx, 429, or network). */
  private transientRefreshToken?: string;
  private readonly refreshes = new Map<string, Promise<Response>>();

  constructor(namespace: string, serverUrl: string, config: McpOAuthConfig, warn: (message: string) => void) {
    this.namespace = namespace;
    this.serverUrl = serverUrl;
    this.config = config;
    this.warn = warn;
  }

  /**
   * Transport fetch: concurrent refresh grants for the same refresh token share one POST (each caller gets a clone of
   * the response), so a rotating authorization server never sees a refresh token reused. Everything else passes through.
   */
  readonly fetch = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const refreshToken = refreshTokenOf(init);
    if (refreshToken === undefined) return fetch(url, init);
    // If another request or process already rotated the refresh token on disk, short-circuit instead of re-sending a revoked token.
    const currentTokens = this.load().tokens;
    if (currentTokens?.refresh_token && currentTokens.refresh_token !== refreshToken) {
      return Promise.resolve(new Response(JSON.stringify(currentTokens), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    }
    const key = `${String(url)}\0${refreshToken}`;
    let flight = this.refreshes.get(key);
    if (!flight) {
      this.transientRefreshToken = undefined;
      flight = fetch(url, init).then(response => {
        if (response.ok) {
          this.transientRefreshToken = undefined;
        } else if (response.status >= 500 || response.status === 429) {
          this.transientRefreshToken = refreshToken;
        } else {
          this.transientRefreshToken = undefined;
          this.rejectedRefreshToken = refreshToken;
        }
        return response;
      }, (err) => {
        this.transientRefreshToken = refreshToken;
        throw err;
      }).finally(() => this.refreshes.delete(key));
      this.refreshes.set(key, flight);
    }
    return flight.then(response => response.clone());
  };

  get redirectUrl(): string {
    const info = this.load().clientInformation;
    const registered = info && "redirect_uris" in info ? info.redirect_uris[0] : undefined;
    return this.config.redirectUrl ?? registered ?? DEFAULT_REDIRECT_URL;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.config.clientName,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.config.scope && { scope: this.config.scope }),
    };
  }

  tokens(): OAuthTokens | undefined { return this.load().tokens; }
  clientInformation(): OAuthClientInformationMixed | undefined { return this.load().clientInformation; }
  discoveryState(): OAuthDiscoveryState | undefined { return this.load().discoveryState; }

  codeVerifier(): string {
    const verifier = this.load().codeVerifier;
    if (!verifier) throw new Error(`MCP server ${this.namespace} has no pending OAuth authorization`);
    return verifier;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.transientRefreshToken = undefined;
    const tokenExpiresAt = typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : undefined;
    this.update(state => ({ ...state, tokens, tokenExpiresAt }));
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void { this.update(state => ({ ...state, clientInformation })); }
  saveDiscoveryState(discoveryState: OAuthDiscoveryState): void { this.update(state => ({ ...state, discoveryState })); }

  saveCodeVerifier(codeVerifier: string): void {
    if (!this.pendingAuthorizationUrl) this.update(state => ({ ...state, codeVerifier }));
  }

  invalidateCredentials(scope: InvalidationScope): void {
    // A transient token-endpoint outage (5xx/429/network) or a refresh that lost a race must not delete valid tokens.
    const currentRefresh = this.load().tokens?.refresh_token;
    const isTransient = Boolean(this.transientRefreshToken && currentRefresh === this.transientRefreshToken);
    if (scope === "tokens" && (isTransient || this.hasNewerTokens())) return;
    if (scope === "all" || scope === "verifier") this.pendingAuthorizationUrl = undefined;
    this.update(state => {
      const next = { ...state };
      for (const key of INVALIDATED[scope]) delete next[key];
      return next;
    });
  }

  redirectToAuthorization(authorizationUrl: URL): never {
    // If we only reached authorization fallback because the token endpoint had a transient 5xx/429/network outage,
    // keep tokens intact and do not latch pendingAuthorizationUrl so automatic rediscovery retries and heals.
    // Keep transientRefreshToken set across concurrent callers sharing the same failed refresh until a later refresh
    // succeeds or definitively rejects the grant.
    const currentRefresh = this.load().tokens?.refresh_token;
    if (this.transientRefreshToken && currentRefresh === this.transientRefreshToken) {
      throw new Error(`MCP server ${this.namespace} OAuth token refresh temporarily unavailable`);
    }
    if (!this.pendingAuthorizationUrl) {
      this.pendingAuthorizationUrl = authorizationUrl.href;
      this.warn("OAuth authorization required; see mcp.oauth.status for the authorization URL, then call mcp.oauth.complete");
    }
    throw new McpOAuthRequiredError(this.namespace);
  }

  /** The pending authorization was exchanged for tokens. */
  authorized(): void {
    this.transientRefreshToken = undefined;
    this.pendingAuthorizationUrl = undefined;
    this.invalidateCredentials("verifier");
  }

  /** Safe metadata only: never tokens, client secrets, or the code verifier. */
  status(): McpOAuthStatus {
    const { namespace, config: { tokenFile } } = this;
    try {
      const { tokens, tokenExpiresAt } = this.load(false);
      return { namespace, tokenFile, hasTokens: Boolean(tokens?.access_token), hasRefreshToken: Boolean(tokens?.refresh_token),
        tokenExpiresAt: tokenExpiresAt ?? null, pendingAuthorizationUrl: this.pendingAuthorizationUrl ?? null };
    } catch (error) {
      return { namespace, tokenFile, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private hasNewerTokens(): boolean {
    const { tokenFile } = this.config;
    const onDisk = existsSync(tokenFile) ? readStore(tokenFile).tokens?.refresh_token : undefined;
    return this.rejectedRefreshToken !== undefined && onDisk !== undefined && onDisk !== this.rejectedRefreshToken;
  }

  private fileStamp(): string | undefined {
    const stat = statSync(this.config.tokenFile, { throwIfNoEntry: false });
    return stat && `${stat.mtimeMs}:${stat.size}`;
  }

  /** `allowImport: false` (status) never runs the OpenClaw import nor caches an absent file. */
  private load(allowImport = true): StoredOAuthState {
    const stamp = this.fileStamp();
    if (this.stored && stamp === this.stamp) return this.stored;
    const { tokenFile, importOpenClawSqlite, storeKey } = this.config;
    if (stamp) {
      this.stored = readStore(tokenFile);
      this.stamp = stamp;
      return this.stored;
    }
    if (!allowImport) return {};
    const imported = importOpenClawSqlite ? importOpenClaw(importOpenClawSqlite, this.namespace, this.serverUrl, storeKey, this.warn) : undefined;
    if (!imported) {
      this.stamp = undefined;
      return this.stored = {};
    }
    // One-time import: later runs read only the token file.
    this.write({ ...imported, updatedAt: Date.now() });
    return this.stored!;
  }

  private update(change: (state: StoredOAuthState) => StoredOAuthState): void {
    const { tokenFile } = this.config;
    const current = existsSync(tokenFile) ? readStore(tokenFile) : this.load();
    this.write({ ...change(current), updatedAt: Date.now() });
  }

  private write(state: StoredOAuthState): void {
    writeStore(this.config.tokenFile, this.stored = state);
    this.stamp = this.fileStamp();
  }
}
