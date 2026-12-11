/**
 * A Testing Library text matcher for text that spans several elements.
 *
 * Status-bar items wrap their values in their own spans for colour, so a
 * phrase like "Labeled: 2" is split across elements and plain `getByText`
 * (which only reads an element's own text nodes) misses it. This matches the
 * innermost element whose full `textContent` matches: a string must match
 * exactly, a RegExp anywhere.
 */
export function fullText(expected: string | RegExp) {
  const test = (text: string) =>
    typeof expected === "string" ? text === expected : expected.test(text);
  return (_content: string, el: Element | null) =>
    !!el &&
    test(el.textContent ?? "") &&
    Array.from(el.children).every((c) => !test(c.textContent ?? ""));
}
