/** Build-time constant injected by Vite `define` (see vite.config.ts). */
declare const __APP_VERSION__: string;
/**
 * Short pairing codes' service: the build's `SLEAP_CODES_URL` (a URL, or "" /
 * "off" for none), or `null` when unset (= https://codes.sleap.ai). Vite
 * `define`; see vite.config.ts and src/lib/protocolV1/shortCode.ts.
 */
declare const __SLEAP_CODES_URL__: string | null;
