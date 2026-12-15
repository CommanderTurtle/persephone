import hljs from "highlight.js";

self.onmessage = ({ data }: MessageEvent<{ source: string; language: string }>) => {
  let result: string | null = null;
  try {
    const { source, language } = data;
    if (hljs.getLanguage(language)) result = hljs.highlight(source, { language, ignoreIllegals: true }).value;
  } catch { /* Keep the original source visible. */ }
  self.postMessage(result);
};
