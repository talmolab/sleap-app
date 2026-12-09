/**
 * Dev-only layout switches for hand-testing prototype options side by side.
 *
 * A switch is read from the URL (`?name=value`) first, then from
 * localStorage (`sleap.dev.<name>`). Unknown values, and every production
 * build, fall back to the default, so a switch never changes what ships.
 * Delete a switch (and its losing options) once the choice is made.
 */

/** The value of dev switch `name`, one of `options` (default: `options[0]`). */
export function devSwitch<T extends string>(
  name: string,
  options: readonly T[],
  fallback: T = options[0],
): T {
  if (import.meta.env?.DEV !== true && import.meta.env?.MODE !== "test") return fallback;
  let raw: string | null = null;
  try {
    raw = new URLSearchParams(globalThis.location?.search ?? "").get(name);
    raw ??= globalThis.localStorage?.getItem(`sleap.dev.${name}`) ?? null;
  } catch {
    raw = null;
  }
  return (options as readonly string[]).includes(raw ?? "") ? (raw as T) : fallback;
}

/** Store a dev switch's value (or clear it with null) for the next read. */
export function setDevSwitch(name: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(`sleap.dev.${name}`);
    else globalThis.localStorage?.setItem(`sleap.dev.${name}`, value);
  } catch {
    // storage unavailable: the switch keeps its default
  }
}
