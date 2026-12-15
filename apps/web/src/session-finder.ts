import type { Tray } from "./tray";

interface Match {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly open: () => void;
}

export function sessionFinder(button: HTMLButtonElement, tray: Tray, live: () => Match[]) {
  const panel = document.createElement("div");
  panel.className = "session-finder";
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "Title, folder, host or model";
  input.setAttribute("aria-label", "Find a session");
  input.autocomplete = "off";
  input.spellcheck = false;
  const list = document.createElement("div");
  list.className = "finder-results";
  panel.append(input, list);
  const keys = new WeakMap<HTMLButtonElement, string>();

  function refresh() {
    if (tray.id !== "find") return;
    const focused = document.activeElement;
    const restore = focused instanceof HTMLButtonElement ? keys.get(focused) : undefined;
    const terms = input.value.toLowerCase().split(/\s+/);
    const matches = live().filter(row => {
      const search = [row.title, row.detail].join(" ").toLowerCase();
      return terms.every(term => search.includes(term));
    });
    let selected: HTMLButtonElement | undefined;
    const items = matches.map(row => {
      const item = document.createElement("button");
      item.type = "button";
      keys.set(item, row.key);
      if (restore === row.key) selected = item;
      item.textContent = row.title;
      const detail = document.createElement("small");
      detail.textContent = row.detail;
      item.append(detail);
      item.onclick = () => {
        if (tray.id !== "find" || !item.isConnected) return;
        tray.close(true);
        row.open();
      };
      return item;
    });
    list.replaceChildren(...items);
    if (items.length === 0) list.textContent = "No matching live sessions";
    if (restore !== undefined) (selected ?? input).focus({ preventScroll: true });
    tray.refresh();
  }

  input.oninput = refresh;
  panel.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      list.querySelector("button")?.click();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [input, ...list.querySelectorAll("button")];
    const current = items.findIndex(node => node === document.activeElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    items[(current + delta + items.length) % items.length]?.focus();
  };
  function open() {
    if (tray.id !== undefined || !button.isConnected || button.hidden) return;
    tray.open({ id: "find", title: "View a live session", tone: "neutral", body: panel,
      onShow: () => { refresh(); input.focus(); },
    }, { onClose: () => { input.value = ""; list.replaceChildren(); } });
  }
  button.onclick = open;
  document.addEventListener("keydown", event => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing ||
        event.key.toLowerCase() !== "k" || event.defaultPrevented || tray.id !== undefined ||
        !button.isConnected || button.hidden) return;
    event.preventDefault();
    open();
  });
  return refresh;
}
