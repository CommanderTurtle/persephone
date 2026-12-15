import { renderMermaidSVG } from "beautiful-mermaid";

// ELK selects its synchronous adapter when document is defined. Its Bun
// wrapper also restores self by assignment; workers expose a getter only.
Object.defineProperties(globalThis, {
  document: { value: null },
  self: { value: self, writable: true },
});

globalThis.onmessage = ({ data }: MessageEvent<{ source: string }>) => {
  let result: string | null = null;
  try {
    const svg = renderMermaidSVG(data.source, {
      bg: "#101013", fg: "#ededef", accent: "#ff6479", line: "#b5a4ab",
      surface: "#211d22", border: "#89646c", font: "monospace", padding: 24,
    }).replace(/@import\s+url\([^)]+\);/gi, "");
    if (svg.length <= 2_000_000) result = svg;
  } catch { /* Unsupported or incomplete diagram: keep the fence. */ }
  globalThis.postMessage(result);
};
