// Match the client's 40px tail lock when a deferred enhancement changes row height.
export function preserveTail(node: Element) {
  const root = node.closest<HTMLElement>(".tr-root");
  const follow = root && root.scrollHeight - root.scrollTop - root.clientHeight <= 40;
  return () => { if (root && follow) root.scrollTop = root.scrollHeight; };
}

export function mountTurns(root: HTMLElement, signal: AbortSignal) {
  const panel = root.closest(".sh-transcript");
  if (!panel || root.classList.contains("tr-root--compact")) return;
  const nav = document.createElement("nav");
  nav.className = "turn-navigation";
  nav.setAttribute("aria-label", "Transcript navigation");
  const actions = new Map<HTMLButtonElement, () => void>();
  function button(label: string, name: string) {
    const item = document.createElement("button");
    item.type = "button";
    item.textContent = label;
    item.title = name;
    item.setAttribute("aria-label", name);
    nav.append(item);
    item.onclick = () => actions.get(item)?.();
    return item;
  }
  const previous = button("↑", "Previous prompt");
  const count = document.createElement("span");
  nav.append(count);
  const next = button("↓", "Next prompt");
  const latest = button("Latest", "Jump to latest");
  actions.set(latest, () => { root.scrollTop = root.scrollHeight; });

  let frame = 0;
  function refresh() {
    frame = 0;
    const rows = Array.from(root.querySelectorAll<HTMLElement>(":scope > .tr-row--user"));
    nav.hidden = rows.length === 0 || root.scrollHeight <= root.clientHeight;
    if (nav.hidden) return;
    const top = root.getBoundingClientRect().top;
    const after = rows.findIndex(row => row.getBoundingClientRect().top > top + 2);
    const index = after === -1 ? rows.length : after;
    const active = rows[index - 1];
    const atEnd = root.scrollHeight - root.scrollTop - root.clientHeight <= 2;
    const before = active && active.getBoundingClientRect().top < top - 2 ? active : rows[index - 2];
    const forward = rows[index];
    count.textContent = "Prompt " + index + " / " + rows.length;
    previous.disabled = !before;
    next.disabled = !forward || atEnd;
    latest.disabled = atEnd;
    const jump = (row?: HTMLElement) => {
      if (row && root.contains(row)) root.scrollTop += row.getBoundingClientRect().top - root.getBoundingClientRect().top;
    };
    actions.set(previous, () => jump(before));
    actions.set(next, () => jump(forward));
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(refresh);
  }
  nav.hidden = true;
  panel.prepend(nav);
  const resized = new ResizeObserver(schedule);
  resized.observe(root);
  const contents = new MutationObserver(schedule);
  contents.observe(root, { childList: true, subtree: true });
  root.addEventListener("scroll", schedule, { passive: true, signal });
  signal.addEventListener("abort", () => {
    cancelAnimationFrame(frame);
    resized.disconnect();
    contents.disconnect();
    nav.remove();
  }, { once: true });
  schedule();
}
