import { describe, it, expect } from "../bun-test";
import {
  readOpenParam,
  readOpenRequest,
  stripOpenParamsFromUrl,
  parseSleapDeepLink,
  basenameFromUrl,
  isBlockedPrivateOrLocalHost,
  isSafeRemoteUrl,
  requiresRemoteUrlConfirmation,
  confirmExternalRemoteUrl,
} from "@/lib/urlOpen";

describe("readOpenParam", () => {
  it("returns the decoded http(s) URL from ?open=", () => {
    const dl = "https://share.sleap.ai/d/abc/set.pkg.slp";
    expect(readOpenParam(`?open=${encodeURIComponent(dl)}`)).toBe(dl);
  });

  it("preserves a token query-suffix through the single encode/decode round-trip", () => {
    const dl = "https://share.sleap.ai/d/abc/set.pkg.slp?token=xyz123&exp=999";
    expect(readOpenParam(`?open=${encodeURIComponent(dl)}`)).toBe(dl);
  });

  it("coexists with other params", () => {
    const dl = "https://share.sleap.ai/set.slp";
    expect(readOpenParam(`?v=0&open=${encodeURIComponent(dl)}&f=3`)).toBe(dl);
  });

  it("rejects non-http(s) schemes", () => {
    expect(readOpenParam(`?open=${encodeURIComponent("file:///etc/passwd")}`)).toBeNull();
    expect(readOpenParam(`?open=${encodeURIComponent("gs://bucket/set.slp")}`)).toBeNull();
    expect(readOpenParam(`?open=${encodeURIComponent("s3://bucket/set.slp")}`)).toBeNull();
  });

  it("returns null for junk / relative / missing / empty", () => {
    expect(readOpenParam(`?open=not-a-url`)).toBeNull();
    expect(readOpenParam(`?open=/local/path.slp`)).toBeNull();
    expect(readOpenParam(`?open=`)).toBeNull();
    expect(readOpenParam(`?v=0&f=3`)).toBeNull();
    expect(readOpenParam(``)).toBeNull();
  });
});

describe("basenameFromUrl", () => {
  it("takes the last path segment, query stripped, decoded", () => {
    expect(basenameFromUrl("https://share.sleap.ai/d/abc/my%20set.pkg.slp?token=x"))
      .toBe("my set.pkg.slp");
  });
  it("falls back to hostname when there is no path segment", () => {
    expect(basenameFromUrl("https://share.sleap.ai/?token=x")).toBe("share.sleap.ai");
  });
  it("falls back to the raw string when not a URL", () => {
    expect(basenameFromUrl("garbage")).toBe("garbage");
  });
});

describe("readOpenRequest & stripOpenParamsFromUrl", () => {
  it("parses ?open=, ?name=, and #v=&f=&ticket= from search + hash", () => {
    const dl = "https://slp.sh/abc123/labels.slp";
    const req = readOpenRequest(
      `?open=${encodeURIComponent(dl)}&name=${encodeURIComponent("Mouse Trial 1")}`,
      "#v=2&f=145&ticket=ds_tkt_secret999"
    );
    expect(req).toEqual({
      url: dl,
      name: "Mouse Trial 1",
      ticket: "ds_tkt_secret999",
      videoIdx: 2,
      frameIdx: 145,
    });
  });

  it("ignores negative or non-integer v/f values", () => {
    const req = readOpenRequest(
      `?open=${encodeURIComponent("https://slp.sh/abc123/labels.slp")}`,
      "#v=-1&f=3.5"
    );
    expect(req).toEqual({ url: "https://slp.sh/abc123/labels.slp" });
  });

  it("strips ?open=, ?name=, ?ticket=, and #ticket= while keeping path and #v=&f=", () => {
    const stripped = stripOpenParamsFromUrl(
      "https://app.sleap.ai/latest/?open=https%3A%2F%2Fslp.sh%2Fabc123%2Flabels.slp&name=Demo&foo=bar#v=1&f=42&ticket=ds_tkt_abc"
    );
    expect(stripped).toBe("https://app.sleap.ai/latest/?foo=bar#v=1&f=42");
  });

  it("clears hash completely when #ticket= was the only fragment param", () => {
    const stripped = stripOpenParamsFromUrl(
      "https://app.sleap.ai/latest/?open=https%3A%2F%2Fslp.sh%2Fabc123%2Flabels.slp#ticket=ds_tkt_only"
    );
    expect(stripped).toBe("https://app.sleap.ai/latest/");
  });
});

describe("parseSleapDeepLink", () => {
  it("parses sleap://open?url=... with name, v, f, and ticket", () => {
    const dl = "https://slp.sh/abc123/val.slp";
    const req = parseSleapDeepLink(
      `sleap://open?url=${encodeURIComponent(dl)}&name=Val+Split&v=0&f=12&ticket=ds_tkt_xyz`
    );
    expect(req).toEqual({
      url: dl,
      name: "Val Split",
      ticket: "ds_tkt_xyz",
      videoIdx: 0,
      frameIdx: 12,
    });
  });

  it("resolves sleap://open?share=<shortcode> against default share host", () => {
    expect(parseSleapDeepLink("sleap://open?share=Ab12Cd")).toEqual({
      url: "https://slp.sh/Ab12Cd/labels.slp",
    });
    expect(
      parseSleapDeepLink("sleap://open?share=Ab12Cd", "https://staging.slp.sh/")
    ).toEqual({
      url: "https://staging.slp.sh/Ab12Cd/labels.slp",
    });
  });

  it("rejects non-sleap schemes, unknown actions, and unsafe target URLs", () => {
    expect(parseSleapDeepLink("https://slp.sh/abc123")).toBeNull();
    expect(parseSleapDeepLink("sleap://delete?url=https://slp.sh/abc123/labels.slp")).toBeNull();
    expect(parseSleapDeepLink("sleap://open?url=file:///etc/passwd")).toBeNull();
    expect(parseSleapDeepLink("sleap://open?share=bad")).toBeNull();
    expect(parseSleapDeepLink("not-a-url")).toBeNull();
  });
});

describe("SSRF protection and external URL confirmation", () => {
  const blockedInProd = [
    // Loopback (IPv4, IPv6, hostname, alternate encodings)
    "http://127.0.0.1:8787/labels.slp",
    "http://127.0.1.1/labels.slp",
    "http://127.255.255.254/labels.slp",
    "http://localhost:8787/labels.slp",
    "http://foo.localhost/labels.slp",
    "http://localhost./labels.slp",
    "http://[::1]:8787/labels.slp",
    "http://[::ffff:127.0.0.1]/labels.slp",
    "http://0.0.0.0:8080/labels.slp",
    "http://0.1.2.3/labels.slp",
    "http://[::]/labels.slp",
    "http://0x7f000001/labels.slp",
    "http://2130706433/labels.slp",
    // Link-local & cloud metadata
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.0.1/labels.slp",
    "http://[fe80::1]/labels.slp",
    "http://[febf::1]/labels.slp",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    // RFC1918 & IPv6 ULA private LAN
    "http://10.0.0.1/labels.slp",
    "http://10.255.255.254/labels.slp",
    "http://172.16.0.1/labels.slp",
    "http://172.31.255.255/labels.slp",
    "http://192.168.0.1/labels.slp",
    "http://192.168.1.42:9631/labels.slp",
    "http://[fc00::1]/labels.slp",
    "http://[fd12:3456:789a::1]/labels.slp",
    "http://[::ffff:10.0.0.1]/labels.slp",
    "http://[::ffff:192.168.1.1]/labels.slp",
    // Embedded credentials
    "https://user:pass@slp.sh/abc123/labels.slp",
  ];

  it("blocks loopback, link-local/metadata, and private LAN URLs in both ?open= and sleap://open", () => {
    for (const bad of blockedInProd) {
      expect(isSafeRemoteUrl(bad, { allowLocalhost: false })).toBe(false);
      expect(readOpenParam(`?open=${encodeURIComponent(bad)}`, { allowLocalhost: false })).toBeNull();
      expect(
        parseSleapDeepLink(`sleap://open?url=${encodeURIComponent(bad)}`, "https://slp.sh", {
          allowLocalhost: false,
        })
      ).toBeNull();
    }
  });

  it("allows public hosts and public IPs adjacent to private ranges", () => {
    for (const ok of [
      "https://slp.sh/abc123/labels.slp",
      "https://data.slp.sh/abc123/labels.slp",
      "https://example.org/datasets/trial.slp",
      "https://172.15.0.1/trial.slp",
      "https://172.32.0.1/trial.slp",
      "https://11.0.0.1/trial.slp",
      "https://192.169.1.1/trial.slp",
    ]) {
      expect(isSafeRemoteUrl(ok, { allowLocalhost: false })).toBe(true);
    }
  });

  it("allows loopback ONLY when allowLocalhost is enabled, while still blocking metadata and LAN IPs", () => {
    expect(isSafeRemoteUrl("http://127.0.0.1:8787/abc123/labels.slp", { allowLocalhost: true })).toBe(true);
    expect(isSafeRemoteUrl("http://localhost:8787/abc123/labels.slp", { allowLocalhost: true })).toBe(true);
    expect(isSafeRemoteUrl("http://[::1]:8787/abc123/labels.slp", { allowLocalhost: true })).toBe(true);

    // Cloud metadata, 0.0.0.0, and RFC1918 remain blocked even in dev mode
    for (const stillBad of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/labels.slp",
      "http://10.0.0.1/labels.slp",
      "http://172.16.0.1/labels.slp",
      "http://192.168.1.1/labels.slp",
      "http://[fc00::1]/labels.slp",
      "http://0.0.0.0/labels.slp",
    ]) {
      expect(isSafeRemoteUrl(stillBad, { allowLocalhost: true })).toBe(false);
    }
    expect(isBlockedPrivateOrLocalHost("metadata.google.internal", true)).toBe(true);
  });

  it("requires explicit user confirmation for non-slp.sh remote URLs and skips it for trusted slp.sh origins", async () => {
    expect(requiresRemoteUrlConfirmation("https://slp.sh/abc123/labels.slp")).toBe(false);
    expect(requiresRemoteUrlConfirmation("https://data.slp.sh/abc123/labels.slp")).toBe(false);
    expect(requiresRemoteUrlConfirmation("https://staging.slp.sh/abc123/labels.slp")).toBe(false);
    expect(requiresRemoteUrlConfirmation("https://staging-data.slp.sh/abc123/labels.slp")).toBe(false);

    // Non-slp.sh or downgraded http://slp.sh requires confirmation
    expect(requiresRemoteUrlConfirmation("https://example.org/labels.slp")).toBe(true);
    expect(requiresRemoteUrlConfirmation("http://slp.sh/abc123/labels.slp")).toBe(true);

    let confirmCalls = 0;
    let nextConfirmResult = false;
    const confirmFn = async () => {
      confirmCalls++;
      return nextConfirmResult;
    };
    // Trusted share origin proceeds without prompting
    expect(
      await confirmExternalRemoteUrl("https://slp.sh/abc123/labels.slp", confirmFn, {
        allowLocalhost: false,
      })
    ).toBe(true);
    expect(confirmCalls).toBe(0);

    // Blocked SSRF target returns false immediately without prompting
    expect(
      await confirmExternalRemoteUrl("http://169.254.169.254/latest/meta-data/", confirmFn, {
        allowLocalhost: false,
      })
    ).toBe(false);
    expect(confirmCalls).toBe(0);

    // Untrusted external URL invokes confirm prompt and respects cancel/approve
    expect(
      await confirmExternalRemoteUrl("https://example.org/dataset/labels.slp", confirmFn, {
        allowLocalhost: false,
      })
    ).toBe(false);
    expect(confirmCalls).toBe(1);

    nextConfirmResult = true;
    expect(
      await confirmExternalRemoteUrl("https://example.org/dataset/labels.slp", confirmFn, {
        allowLocalhost: false,
      })
    ).toBe(true);
    expect(confirmCalls).toBe(2);
  });
});
