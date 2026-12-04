import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TOKEN_FILE = "~/.config/gh-auth-tokens/copilot.token";
export const DEFAULT_AUTH_JSON_FILE = "~/.pi/agent/auth.json";
export const DEFAULT_AUTH_JSON_KEY = "github-copilot";
export const DEFAULT_API_BASE = "https://api.githubcopilot.com/v1";

function expandHome(inputPath) {
  if (!inputPath.startsWith("~/")) return inputPath;
  return path.join(os.homedir(), inputPath.slice(2));
}

export function responsesApiBase(value) {
  const base = String(value || "").replace(/\/$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

/**
 * The Copilot API a login's bearer belongs to, as Pi itself resolves it; undefined when the login
 * does not say (the default base is used then).
 *
 * A bearer is good only at its own deployment's API: one of a GitHub Enterprise Cloud login with
 * data residency (`enterpriseUrl: "microsoft.ghe.com"`) is refused by api.githubcopilot.com with
 * `400 … invalid token: unknown stamp "prod-cus-01"`, and accepted at
 * https://copilot-api.microsoft.ghe.com.
 *
 * - The token's own `proxy-ep` (proxy.business.githubcopilot.com → https://api.business.githubcopilot.com).
 * - Else the login's enterprise domain (microsoft.ghe.com → https://copilot-api.microsoft.ghe.com).
 */
export function copilotApiBaseFor(token, enterpriseUrl) {
  const proxyHost = /(?:^|;)proxy-ep=([^;]+)/.exec(String(token || ""))?.[1]?.trim();
  if (proxyHost && /^[a-z0-9.-]+$/i.test(proxyHost)) return `https://${proxyHost.replace(/^proxy\./, "api.")}`;
  const domain = hostnameOf(enterpriseUrl);
  return domain && domain !== "github.com" ? `https://copilot-api.${domain}` : undefined;
}

function hostnameOf(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

export function resolveWebSearchAuthConfig(env = process.env) {
  const explicitApiBase = Boolean(env.WEB_SEARCH_COPILOT_API_BASE);
  const proxyBase = env.WEB_SEARCH_LITELLM_BASE_URL || env.LITELLM_BASE_URL || env.LITELLM_PROXY_URL;
  const proxyKey = env.WEB_SEARCH_LITELLM_API_KEY || env.LITELLM_MASTER_KEY;
  const useProxy = !explicitApiBase && Boolean(proxyBase && proxyKey);
  const explicitTokenFile = Boolean(env.WEB_SEARCH_COPILOT_TOKEN_FILE);
  return {
    explicitApiBase,
    explicitTokenFile,
    tokenFile: expandHome(env.WEB_SEARCH_COPILOT_TOKEN_FILE || DEFAULT_TOKEN_FILE),
    authJsonFile: expandHome(env.WEB_SEARCH_COPILOT_AUTH_JSON || DEFAULT_AUTH_JSON_FILE),
    authJsonKey: env.WEB_SEARCH_COPILOT_AUTH_JSON_KEY || DEFAULT_AUTH_JSON_KEY,
    apiBase: useProxy ? responsesApiBase(proxyBase) : (env.WEB_SEARCH_COPILOT_API_BASE || DEFAULT_API_BASE).replace(/\/$/, ""),
    authMode: useProxy ? "litellm" : "copilot",
    proxyKey: useProxy ? proxyKey : undefined,
  };
}

async function readTokenFile(tokenFile) {
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (!token) throw new Error(`GitHub Copilot token file is empty: ${tokenFile}`);
  return token;
}

/** Pi's login: its bearer, and the enterprise domain it was made at (if any). */
async function readLoginFromAuthJson(authJsonFile, authJsonKey) {
  try {
    const login = JSON.parse(await readFile(authJsonFile, "utf8"))?.[authJsonKey];
    const access = login?.access;
    if (typeof access !== "string" || !access.trim()) return null;
    return { access: access.trim(), enterpriseUrl: typeof login.enterpriseUrl === "string" ? login.enterpriseUrl : undefined };
  } catch {
    return null;
  }
}

/**
 * The bearer to send and the API to send it to. In direct mode the API is the one the bearer
 * belongs to (see copilotApiBaseFor), unless WEB_SEARCH_COPILOT_API_BASE names one.
 */
export async function resolveWebSearchAuth(config) {
  if (config.authMode === "litellm") return { token: config.proxyKey, apiBase: config.apiBase };
  const login = config.explicitTokenFile ? null : await readLoginFromAuthJson(config.authJsonFile, config.authJsonKey);
  const token = login?.access ?? (await readTokenFile(config.tokenFile));
  const apiBase = config.explicitApiBase ? config.apiBase : (copilotApiBaseFor(token, login?.enterpriseUrl) ?? config.apiBase);
  return { token, apiBase };
}
