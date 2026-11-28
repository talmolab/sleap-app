/**
 * SLEAP Share host configuration and URL / shortcode parsing.
 */

export const DEFAULT_SLEAP_SHARE_URL = "https://slp.sh";
const BASE_URL_STORAGE_KEY = "sleap-share:base-url";
const SHORTCODE_RE = /^[a-zA-Z0-9]{6}$/;

const TRUSTED_SHARE_DATA_TO_APP: Readonly<Record<string, string>> = {
  "data.slp.sh": "slp.sh",
  "staging-data.slp.sh": "staging.slp.sh",
};

const TRUSTED_SHARE_APP_TO_DATA: Readonly<Record<string, string>> = {
  "slp.sh": "data.slp.sh",
  "staging.slp.sh": "staging-data.slp.sh",
};

const TRUSTED_SHARE_HOSTS = new Set<string>([
  "slp.sh",
  "data.slp.sh",
  "staging.slp.sh",
  "staging-data.slp.sh",
]);

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

/** Validate a SLEAP Share base URL override (https anywhere, or http on loopback). */
export function sanitizeShareBaseUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) return null;
    if (u.protocol === "https:") return u.origin;
    if (u.protocol === "http:" && isLoopbackHost(u.hostname)) return u.origin;
    return null;
  } catch {
    return null;
  }
}

/** Resolve the active SLEAP Share base URL (storage override -> VITE env -> slp.sh). */
export function getSleapShareBaseUrl(): string {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = sanitizeShareBaseUrl(localStorage.getItem(BASE_URL_STORAGE_KEY));
      if (stored) return stored;
    }
  } catch {
    /* ignore storage errors */
  }
  const envUrl = sanitizeShareBaseUrl(
    (import.meta as { env?: Record<string, string | undefined> }).env
      ?.VITE_SLEAP_SHARE_URL
  );
  return envUrl ?? DEFAULT_SLEAP_SHARE_URL;
}

export function setSleapShareBaseUrlOverride(url: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = sanitizeShareBaseUrl(url);
    if (clean && clean !== DEFAULT_SLEAP_SHARE_URL) {
      localStorage.setItem(BASE_URL_STORAGE_KEY, clean);
    } else {
      localStorage.removeItem(BASE_URL_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

export interface DetectedShareDataset {
  /** Canonical SLEAP Share API/app origin (e.g. `https://slp.sh`). */
  origin: string;
  /** Data subdomain origin when the URL points to a paired `data.<host>` origin. */
  dataOrigin?: string;
  shortcode: string;
  member: string;
}

/**
 * Return the paired HTTPS data origin for a trusted SLEAP Share app origin
 * (`https://slp.sh` -> `https://data.slp.sh`, `https://staging.slp.sh` -> `https://staging-data.slp.sh`).
 */
export function getPairedShareDataOrigin(appOrigin: string): string | null {
  try {
    const u = new URL(appOrigin);
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    const dataHost = TRUSTED_SHARE_APP_TO_DATA[u.hostname.toLowerCase()];
    return dataHost ? `https://${dataHost}` : null;
  } catch {
    return null;
  }
}

/**
 * Map a trusted `data.<host>` origin back to its paired canonical API/app origin
 * (`https://data.slp.sh` -> `https://slp.sh`, `https://staging-data.slp.sh` -> `https://staging.slp.sh`).
 * Enforces HTTPS for all non-loopback hosts.
 */
export function getCanonicalShareOrigin(originOrUrl: string): string | null {
  try {
    const u = new URL(originOrUrl);
    if (u.username || u.password) return null;
    if (u.protocol === "https:") {
      if (!u.port) {
        const appHost = TRUSTED_SHARE_DATA_TO_APP[u.hostname.toLowerCase()];
        if (appHost) return `https://${appHost}`;
      }
      return u.origin;
    }
    if (u.protocol === "http:" && isLoopbackHost(u.hostname)) {
      return u.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Check whether `origin` is a recognized SLEAP Share origin:
 *  - `https://slp.sh`, `https://data.slp.sh`, `https://staging.slp.sh`, `https://staging-data.slp.sh`
 *    (strictly HTTPS; `http://slp.sh` and unrecognized subdomains are rejected)
 *  - The sanitized `configuredBaseUrl` (or its paired `data.<host>` origin), allowing `http:`
 *    ONLY for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function isRecognizedShareOrigin(
  origin: string,
  configuredBaseUrl = getSleapShareBaseUrl()
): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const isHttps = u.protocol === "https:";
  const isHttpLoopback = u.protocol === "http:" && isLoopbackHost(u.hostname);
  if (!isHttps && !isHttpLoopback) return false;

  if (isHttps && !u.port && TRUSTED_SHARE_HOSTS.has(u.hostname.toLowerCase())) {
    return true;
  }

  const cleanConfigured = sanitizeShareBaseUrl(configuredBaseUrl);
  if (!cleanConfigured) return false;
  if (u.origin === cleanConfigured) return true;
  const pairedData = getPairedShareDataOrigin(cleanConfigured);
  return pairedData !== null && u.origin === pairedData;
}

/**
 * Strict same-origin check between a SLEAP Share base URL and a target URL/origin.
 * Enforces HTTPS everywhere except loopback (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
 */
export function isSameShareOrigin(baseUrl: string, targetUrlOrOrigin: string): boolean {
  const cleanBase = sanitizeShareBaseUrl(baseUrl);
  if (!cleanBase) return false;
  try {
    const target = new URL(targetUrlOrOrigin);
    if (target.username || target.password) return false;
    const isSafeProto =
      target.protocol === "https:" ||
      (target.protocol === "http:" && isLoopbackHost(target.hostname));
    return isSafeProto && target.origin === cleanBase;
  } catch {
    return false;
  }
}

/**
 * Determine whether stored SLEAP Share credentials for `credentialBaseUrl` may be
 * sent to `targetUrlOrOrigin` (exact origin match OR its paired HTTPS `data.<host>`
 * subdomain; never cross-environment and never downgraded to plaintext `http://`).
 */
export function isCredentialOriginAllowedForTarget(
  credentialBaseUrl: string,
  targetUrlOrOrigin: string
): boolean {
  const credOrigin = sanitizeShareBaseUrl(credentialBaseUrl);
  if (!credOrigin) return false;
  let target: URL;
  try {
    target = new URL(targetUrlOrOrigin);
  } catch {
    return false;
  }
  if (target.username || target.password) return false;
  const isSafeProto =
    target.protocol === "https:" ||
    (target.protocol === "http:" && isLoopbackHost(target.hostname));
  if (!isSafeProto) return false;
  if (target.origin === credOrigin) return true;
  const pairedData = getPairedShareDataOrigin(credOrigin);
  return pairedData !== null && target.origin === pairedData;
}

/**
 * Determine whether an `Authorization` header used to fetch `sourceUrl` may be
 * forwarded to a resolved member `targetUrl` (same origin, or paired HTTPS
 * `slp.sh <-> data.slp.sh` / `staging.slp.sh <-> staging-data.slp.sh`; never
 * cross-origin, never cross-environment, and never downgraded to plaintext `http://`).
 */
export function isAuthForwardingAllowed(sourceUrl: string, targetUrl: string): boolean {
  let src: URL;
  let dst: URL;
  try {
    src = new URL(sourceUrl);
    dst = new URL(targetUrl);
  } catch {
    return false;
  }
  if (dst.username || dst.password) return false;
  if (src.protocol !== "https:" && src.protocol !== "http:") return false;
  if (dst.protocol !== "https:" && dst.protocol !== "http:") return false;
  if (src.protocol === "https:" && dst.protocol !== "https:") return false;
  if (dst.protocol === "http:" && !isLoopbackHost(dst.hostname)) return false;

  if (dst.origin === src.origin) return true;

  if (src.protocol === "https:" && dst.protocol === "https:" && !src.port && !dst.port) {
    const srcHost = src.hostname.toLowerCase();
    const dstHost = dst.hostname.toLowerCase();
    if (TRUSTED_SHARE_HOSTS.has(srcHost) && TRUSTED_SHARE_HOSTS.has(dstHost)) {
      const srcCanonical = getCanonicalShareOrigin(src.origin);
      const dstCanonical = getCanonicalShareOrigin(dst.origin);
      return srcCanonical !== null && srcCanonical === dstCanonical;
    }
  }
  return false;
}

/**
 * Validate a server-returned URL (e.g. device-auth `verificationUrlWithCode` or
 * upload `shareUrl`) before handing it to `openExternal`: requires `https://`
 * (or `http://` on loopback in dev), no embedded credentials, and exact origin
 * match with `baseUrl`.
 */
export function validateShareOriginUrl(rawUrl: string, baseUrl: string): string | null {
  if (!isSameShareOrigin(baseUrl, rawUrl)) return null;
  try {
    return new URL(rawUrl).href;
  } catch {
    return null;
  }
}

/**
 * Detect whether a URL points to a SLEAP Share dataset (landing page or member
 * file) on `slp.sh`, `data.slp.sh`, `staging.slp.sh`, `staging-data.slp.sh`,
 * or the configured share origin. Enforces HTTPS for all non-loopback hosts.
 */
export function detectSleapShareUrl(
  url: string,
  configuredBaseUrl = getSleapShareBaseUrl()
): DetectedShareDataset | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (!isRecognizedShareOrigin(parsed.origin, configuredBaseUrl)) return null;

  const apiOrigin = getCanonicalShareOrigin(parsed.origin) ?? parsed.origin;
  const dataOriginField = parsed.origin !== apiOrigin ? { dataOrigin: parsed.origin } : {};

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 1 && SHORTCODE_RE.test(segments[0])) {
    return {
      origin: apiOrigin,
      ...dataOriginField,
      shortcode: segments[0],
      member: "labels.slp",
    };
  }
  if (segments.length === 2 && SHORTCODE_RE.test(segments[0])) {
    return {
      origin: apiOrigin,
      ...dataOriginField,
      shortcode: segments[0],
      member: decodeURIComponent(segments[1]),
    };
  }
  return null;
}

export type ParsedOpenInput =
  | {
      kind: "share";
      origin: string;
      shortcode: string;
      member: string;
      slpUrl: string;
    }
  | {
      kind: "url";
      slpUrl: string;
    };

/**
 * Parse free-form input from the "Open from SLEAP Share / URL" dialog:
 *  - 6-char shortcode (`aBcDeF`)
 *  - `slp.sh/aBcDeF` (with or without `https://`)
 *  - `https://staging.slp.sh/aBcDeF/val.slp`
 *  - Any direct `http(s)://...` `.slp` URL
 */
export function parseShareInput(
  raw: string,
  defaultBaseUrl = getSleapShareBaseUrl()
): ParsedOpenInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (SHORTCODE_RE.test(trimmed)) {
    const origin = defaultBaseUrl.replace(/\/+$/, "");
    return {
      kind: "share",
      origin,
      shortcode: trimmed,
      member: "labels.slp",
      slpUrl: `${origin}/${trimmed}/labels.slp`,
    };
  }

  // Handle schemeless `slp.sh/abc123`, `data.slp.sh/abc123/labels.slp`, `staging.slp.sh/...`
  const withScheme =
    /^(?:(?:data\.)?(?:staging\.)?)slp\.sh\//i.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const detected = detectSleapShareUrl(parsed.toString(), defaultBaseUrl);
  if (detected) {
    const fileOrigin = detected.dataOrigin ?? detected.origin;
    return {
      kind: "share",
      origin: detected.origin,
      shortcode: detected.shortcode,
      member: detected.member,
      slpUrl: `${fileOrigin}/${detected.shortcode}/${encodeURIComponent(detected.member)}`,
    };
  }

  return { kind: "url", slpUrl: parsed.toString() };
}

/** Human-readable binary byte size (e.g. "42.3 MB", "1.4 GB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}
