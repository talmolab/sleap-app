/**
 * Browser & Desktop "Open in SLEAP" deep-link parsing (issue #217).
 *
 * Supported entry points:
 *  - Browser URL:
 *      `…/?open=<encodeURIComponent(slpUrl)>[&name=<displayName>][#v=0&f=42&ticket=<oneTimeTicket>]`
 *  - Desktop custom URI scheme:
 *      `sleap://open?url=<encodeURIComponent(slpUrl)>[&name=<displayName>][&v=0&f=42][&ticket=<oneTimeTicket>]`
 *      `sleap://open?share=<shortcode>[&v=0&f=42][&ticket=<oneTimeTicket>]`
 *
 * `URLSearchParams.get` percent-decodes once, so `encodeURIComponent`
 * round-trips cleanly. Pure + browser-free so every branch is unit-testable.
 */

import {
  getSleapShareBaseUrl,
  isRecognizedShareOrigin,
} from "./sleapShare/config";
import type { ConfirmRequest } from "@/stores/confirmStore";

export interface OpenUrlRequest {
  /** Validated http(s) URL to the `.slp` file. */
  url: string;
  /** Optional friendly dataset display name (overrides URL basename). */
  name?: string;
  /** Optional one-time private handoff ticket (redeemed once for a `slp_ds_*` bearer). */
  ticket?: string;
  /** Optional initial video index to seek to after load. */
  videoIdx?: number;
  /** Optional initial frame index to seek to after load. */
  frameIdx?: number;
}

export interface RemoteUrlCheckOptions {
  /**
   * Permit loopback (`localhost`, `127.0.0.0/8`, `::1`) targets — intended ONLY
   * for local dev builds / tests. Defaults to Vite dev mode (`import.meta.env.DEV`).
   */
  allowLocalhost?: boolean;
  /** Override configured SLEAP Share base URL (for trust/confirmation checks). */
  configuredBaseUrl?: string;
}

const CLOUD_METADATA_HOSTS = new Set<string>([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

function isDevLocalhostMode(): boolean {
  try {
    return (
      (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true
    );
  } catch {
    return false;
  }
}

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isBlockedIpv4(
  octets: [number, number, number, number],
  allowLocalhost: boolean
): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network", routes to loopback on Unix)
  if (a === 127) return !allowLocalhost; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  return false;
}

function parseIpv6Groups(rawHost: string): number[] | null {
  let addr = rawHost;
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr.includes(":")) return null;

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseHalf = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const t of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
      out.push(parseInt(t, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseHalf(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(groups: number[], allowLocalhost: boolean): boolean {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // :: unspecified

  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isLoopback) return !allowLocalhost; // ::1

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isV4Mapped) {
    const octets: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    return isBlockedIpv4(octets, allowLocalhost);
  }

  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (private)
  return false;
}

/**
 * Return `true` when `hostname` resolves syntactically to a blocked SSRF target:
 * loopback (`127.0.0.0/8`, `::1`, `localhost`, `*.localhost`), link-local /
 * cloud metadata (`169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`),
 * or RFC1918 / ULA private LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
 * `fc00::/7`, `0.0.0.0/8`, `::`).
 */
export function isBlockedPrivateOrLocalHost(
  hostname: string,
  allowLocalhost = false
): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return true;

  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return !allowLocalhost;
  }
  if (CLOUD_METADATA_HOSTS.has(normalized)) {
    return true;
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    return isBlockedIpv4(ipv4, allowLocalhost);
  }

  if (normalized.includes(":") || normalized.startsWith("[")) {
    const ipv6 = parseIpv6Groups(normalized);
    // Reject malformed bracketed/colon hostnames defensively
    if (!ipv6) return true;
    return isBlockedIpv6(ipv6, allowLocalhost);
  }

  return false;
}

/**
 * Validate a remote project URL: must be `http:` or `https:`, have no embedded
 * credentials, and must NOT point to loopback, link-local/cloud metadata, or
 * RFC1918/ULA private LAN addresses (unless `allowLocalhost` is enabled in dev).
 */
export function isSafeRemoteUrl(
  raw: string | null | undefined,
  opts?: RemoteUrlCheckOptions
): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const allowLocalhost = opts?.allowLocalhost ?? isDevLocalhostMode();
    if (isBlockedPrivateOrLocalHost(parsed.hostname, allowLocalhost)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Return `true` when an externally-triggered remote URL open (`sleap://open` or
 * web `?open=`) targets an origin outside the trusted SLEAP Share origins
 * (`https://slp.sh`, `https://data.slp.sh`, `https://staging.slp.sh`,
 * `https://staging-data.slp.sh`, or the configured base URL) and therefore
 * requires an explicit user confirmation prompt before fetching.
 */
export function requiresRemoteUrlConfirmation(
  url: string,
  opts?: RemoteUrlCheckOptions
): boolean {
  try {
    const parsed = new URL(url);
    const configured = opts?.configuredBaseUrl ?? getSleapShareBaseUrl();
    return !isRecognizedShareOrigin(parsed.origin, configured);
  } catch {
    return true;
  }
}

/**
 * Gate externally-triggered remote URL opens (`sleap://open` / `?open=`):
 *  - Rejects SSRF / private / loopback URLs unconditionally (unless dev localhost).
 *  - Allows trusted SLEAP Share origins (`slp.sh`, `data.slp.sh`, `staging.slp.sh`,
 *    `staging-data.slp.sh`, or configured dev base URL) without prompting.
 *  - Requires explicit user confirmation via the styled app ConfirmDialog before
 *    fetching any arbitrary non-`slp.sh` remote URL.
 */
export async function confirmExternalRemoteUrl(
  url: string,
  confirmFn?: (req: ConfirmRequest) => Promise<boolean>,
  opts?: RemoteUrlCheckOptions
): Promise<boolean> {
  if (!isSafeRemoteUrl(url, opts)) return false;
  if (!requiresRemoteUrlConfirmation(url, opts)) return true;

  const parsed = new URL(url);
  const displayTarget = `${parsed.origin}${parsed.pathname}`;
  const ask =
    confirmFn ?? (await import("@/stores/confirmStore")).confirmDialog;

  return ask({
    title: "Open external remote URL?",
    message:
      `An external link requested that SLEAP download and open a project from an unrecognized host:\n\n` +
      `${displayTarget}\n\n` +
      `Only continue if you trust ${parsed.origin}.`,
    confirmLabel: "Open URL",
    cancelLabel: "Cancel",
  });
}

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Extract and validate the `?open=<url>` param from a `location.search` string.
 * Returns the decoded **http(s)** URL, or `null` when the param is absent,
 * malformed, relative, a non-http(s) scheme (`file:`, `gs:`, `s3:`, …), or a
 * blocked loopback/link-local/private-LAN SSRF target. Pure + browser-free.
 */
export function readOpenParam(
  search: string,
  opts?: RemoteUrlCheckOptions
): string | null {
  let value: string | null;
  try {
    value = new URLSearchParams(search).get("open");
  } catch {
    return null;
  }
  return isSafeRemoteUrl(value, opts) ? value : null;
}

/**
 * Parse a full browser open request from `location.search` and `location.hash`.
 * Reads `?open=`, optional `?name=`, and `#ticket=` / `#v=` / `#f=` (with
 * fallback to `?ticket=` if a caller passed it in the query string).
 */
export function readOpenRequest(
  search: string,
  hash = "",
  opts?: RemoteUrlCheckOptions
): OpenUrlRequest | null {
  const url = readOpenParam(search, opts);
  if (!url) return null;

  const query = new URLSearchParams(search);
  const hashParams = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);

  const rawName = query.get("name")?.trim();
  const rawTicket = (hashParams.get("ticket") ?? query.get("ticket"))?.trim();
  const videoIdx = parseNonNegativeInt(hashParams.get("v") ?? query.get("v"));
  const frameIdx = parseNonNegativeInt(hashParams.get("f") ?? query.get("f"));

  return {
    url,
    ...(rawName ? { name: rawName } : {}),
    ...(rawTicket ? { ticket: rawTicket } : {}),
    ...(videoIdx !== undefined ? { videoIdx } : {}),
    ...(frameIdx !== undefined ? { frameIdx } : {}),
  };
}

/**
 * Strip `?open=`, `?name=`, `?ticket=`, and `#ticket=` from a browser URL
 * string, preserving the path (incl. `/latest/` or `/dev/`) and any `#v=&f=`
 * view-state fragment so the credential/open param isn't copied or re-triggered
 * on reload.
 */
export function stripOpenParamsFromUrl(href: string): string {
  const parsed = new URL(href);
  parsed.searchParams.delete("open");
  parsed.searchParams.delete("name");
  parsed.searchParams.delete("ticket");
  if (parsed.hash) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    if (hashParams.has("ticket")) {
      hashParams.delete("ticket");
      const nextHash = hashParams.toString();
      parsed.hash = nextHash ? `#${nextHash}` : "";
    }
  }
  return parsed.toString();
}

/**
 * Parse a desktop `sleap://` deep-link URL into an {@link OpenUrlRequest}.
 * Accepts:
 *   - `sleap://open?url=https://...`
 *   - `sleap://open?share=<6-char-shortcode>` (resolved against `defaultShareBaseUrl`)
 * Returns `null` for unknown hosts/actions, missing/invalid targets, or
 * non-http(s) URLs.
 */
export function parseSleapDeepLink(
  raw: string,
  defaultShareBaseUrl = "https://slp.sh",
  opts?: RemoteUrlCheckOptions
): OpenUrlRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "sleap:") return null;
  // Support `sleap://open?...` (host="open") and `sleap:///open?...` (pathname="/open").
  const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action !== "open") return null;

  const params = parsed.searchParams;
  const hashParams = new URLSearchParams(parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash);

  let targetUrl: string | null = params.get("url") ?? params.get("open");
  if (!targetUrl) {
    const share = params.get("share")?.trim();
    if (share && /^[a-zA-Z0-9]{6}$/.test(share)) {
      const base = defaultShareBaseUrl.replace(/\/+$/, "");
      targetUrl = `${base}/${share}/labels.slp`;
    }
  }
  if (!isSafeRemoteUrl(targetUrl, opts)) return null;

  const rawName = params.get("name")?.trim();
  const rawTicket = (params.get("ticket") ?? hashParams.get("ticket"))?.trim();
  const videoIdx = parseNonNegativeInt(params.get("v") ?? hashParams.get("v"));
  const frameIdx = parseNonNegativeInt(params.get("f") ?? hashParams.get("f"));

  return {
    url: targetUrl,
    ...(rawName ? { name: rawName } : {}),
    ...(rawTicket ? { ticket: rawTicket } : {}),
    ...(videoIdx !== undefined ? { videoIdx } : {}),
    ...(frameIdx !== undefined ? { frameIdx } : {}),
  };
}

/**
 * Human-friendly filename from a URL for the title/toast: the last non-empty path
 * segment (query stripped, percent-decoded), falling back to the host, then the
 * raw string.
 */
export function basenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    // Decode, then neutralize any decoded path separator (an encoded %2F would
    // otherwise re-introduce a "/" and re-break the streaming filenameHint FS path).
    return seg ? decodeURIComponent(seg).replace(/[/\\]/g, "_") : u.hostname;
  } catch {
    return url;
  }
}
