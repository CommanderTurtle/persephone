import { control, showDiagram } from "./diagram";
import { renderQueue } from "./render-queue";
import { mountTurns, preserveTail } from "./turns";

declare const __HIGHLIGHT_WORKER__: string;
declare const __DIAGRAM_WORKER__: string;

function paintTokens(code: HTMLElement, html: string) {
  const tokens = document.createElement("template");
  tokens.innerHTML = html;
  if (tokens.content.textContent !== code.textContent) return;
  for (const tag of tokens.content.querySelectorAll("*")) {
    if (tag.tagName !== "SPAN" || tag.attributes.length !== 1 || !tag.hasAttribute("class")) return;
  }
  code.replaceChildren(tokens.content);
}

function copyButton(read: () => string) {
  const copy = control("Copy", async () => {
    try {
      await navigator.clipboard.writeText(read());
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Copy failed";
    }
    window.setTimeout(() => { copy.textContent = "Copy"; }, 1600);
  });
  return copy;
}

export function enhanceTranscript(container: HTMLElement, signal: AbortSignal) {
  const highlight = renderQueue(__HIGHLIGHT_WORKER__, signal);
  const diagram = renderQueue(__DIAGRAM_WORKER__, signal);
  const visible = new IntersectionObserver(entries => {
    const restore = new Map<Element, () => void>();
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !(target instanceof HTMLElement)) continue;
      visible.unobserve(target);
      const pre = target.parentElement;
      if (!pre || !container.contains(pre) || pre.parentElement?.classList.contains("tr-fence")) continue;
      const language = /^language-([\w.+#-]{1,64})$/i.exec(target.className)?.[1]?.toLowerCase() || "text";
      const frame = document.createElement("div");
      frame.className = "tr-fence";
      const bar = document.createElement("div");
      bar.className = "fence-bar";
      const label = document.createElement("span");
      label.textContent = language;
      bar.append(label, copyButton(() => target.textContent || ""));
      // Replace one child with one child. OMP tracks the number of top-level
      // frozen nodes to know where to replace the unfinished streaming tail.
      const root = pre.closest(".tr-root");
      if (root && !restore.has(root)) restore.set(root, preserveTail(root));
      pre.replaceWith(frame);
      frame.append(bar, pre);
      const size = target.textContent?.length ?? 0;
      if (language === "mermaid") {
        if (size <= 32000) diagram({ code: target, language, apply: svg => showDiagram(svg, pre, bar, signal) });
      } else if (!["text", "plaintext", "txt"].includes(language) && size <= 128000) {
        highlight({ code: target, language, apply: html => paintTokens(target, html) });
      }
    }
    for (const follow of restore.values()) follow();
  }, { rootMargin: "160px" });

  const selector = "pre > code";
  let turns: AbortController | undefined;
  let main: HTMLElement | undefined;
  function visit(node: Node, added: boolean) {
    if (!(node instanceof Element)) return;
    if (!added && main && node.contains(main)) {
      turns?.abort();
      main = undefined;
    }
    if (added && !main) {
      const root = container.querySelector<HTMLElement>(".sh-transcript .tr-root:not(.tr-root--compact)");
      if (root) {
        main = root;
        turns = new AbortController();
        mountTurns(root, turns.signal);
      }
    }
    for (const code of node.querySelectorAll(selector)) {
      if (!added) visible.unobserve(code);
      else if (code.closest(".tr-md") && !code.closest(".tr-fence")) visible.observe(code);
    }
  }
  const updates = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) visit(node, false);
      for (const node of record.addedNodes) visit(node, true);
    }
  });
  updates.observe(container, { subtree: true, childList: true });
  visit(container, true);
  signal.addEventListener("abort", () => {
    turns?.abort();
    updates.disconnect();
    visible.disconnect();
  }, { once: true });
}
