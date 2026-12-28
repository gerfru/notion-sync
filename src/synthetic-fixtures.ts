// Synthetic test pages for cases the real Docmost content cannot cover with a
// minimal selection: deep 6-level nesting, bidirectional internal links, and a
// single page bundling tables/code/task-lists/math/HTML/Unicode. Internal
// links use the {{link:<key>}} token the migrator resolves to the target
// document's Outline url.

export interface SyntheticPage {
  key: string
  title: string
  parentKey: string | null
  markdown: string
}

// 6 levels of nesting (depth 0..6, mirroring Docmost's observed max depth).
const chain: SyntheticPage[] = Array.from({ length: 7 }, (_, i) => ({
  key: `chain-${i}`,
  title: `Chain Level ${i}`,
  parentKey: i === 0 ? null : `chain-${i - 1}`,
  markdown: `# Chain Level ${i}\n\nNesting depth ${i}. ${i < 6 ? "Has a child." : "Deepest leaf."}`,
}))

export const SYNTHETIC_PAGES: SyntheticPage[] = [
  ...chain,
  {
    key: "link-a",
    title: "Link Source A",
    parentKey: null,
    markdown: "# Link Source A\n\nThis links to [Target B]({{link:link-b}}) and back-references work too.",
  },
  {
    key: "link-b",
    title: "Link Target B",
    parentKey: null,
    markdown: "# Link Target B\n\nReturn to [Source A]({{link:link-a}}).",
  },
  {
    key: "rich",
    title: "Rich Content – Tübingen 日本語 🧪 <b>&amp;</b>",
    parentKey: null,
    markdown: [
      "# Rich Content",
      "",
      'Unicode: Tübingen, Grüße, 日本語, Ελληνικά, emoji 🧪🍔, special <, >, &, "quotes".',
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | ümlaut |",
      "| 2 | 2€ |",
      "",
      "```ts",
      "const x: number = 1 // code block",
      "console.log('value', x)",
      "```",
      "",
      "- [ ] open task",
      "- [x] done task",
      "",
      "Math: $$E = mc^2$$",
      "",
      "Inline HTML: <sub>sub</sub> and <sup>sup</sup>.",
    ].join("\n"),
  },
]
