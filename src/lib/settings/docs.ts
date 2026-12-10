import { getDocsUrl } from "@/lib/docsUrl";

/**
 * The docs URL for a registry `docs` value like `guides/view#color`, on the
 * docs version the app is on (the same rule as Help ▸ Documentation). MkDocs
 * serves each page as a folder, so `guides/view` → `<docs>/guides/view/`.
 */
export function settingDocsUrl(docs: string, base: string = getDocsUrl()): string {
  const [path, anchor] = docs.split("#");
  const root = base.endsWith("/") ? base : `${base}/`;
  return `${root}${path.replace(/^\/+|\/+$/g, "")}/${anchor ? `#${anchor}` : ""}`;
}
