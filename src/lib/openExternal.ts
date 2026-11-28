import { isTauri } from "@/platform/index";

/**
 * Validate that a URL is safe to hand to the OS shell opener or `window.open`:
 * requires `https:` or `http:` and rejects embedded credentials and non-web
 * schemes (`file:`, `javascript:`, `ssh:`, `smb:`, etc.).
 */
export function isSafeExternalUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/** Open a validated http(s) URL in the system browser (desktop) or a new tab (web). */
export async function openExternal(url: string) {
  if (!isSafeExternalUrl(url)) {
    throw new Error("Refused to open unsafe external URL.");
  }
  if (isTauri) {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
