import { preserveTail } from "./turns";

export function control(label: string, action: () => void, title = label): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", action);
  return button;
}

function download(image: HTMLImageElement, button: HTMLButtonElement) {
  const canvas = document.createElement("canvas");
  const ratio = Math.min(2, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  const context = canvas.getContext("2d");
  const failed = () => { button.textContent = "Retry PNG"; };
  if (!context) return failed();
  try {
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => {
      if (!blob || !button.isConnected) return failed();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "diagram.png";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }, "image/png");
  } catch {
    failed();
  }
}

function saveButton(image: HTMLImageElement) {
  const save = control("PNG", () => download(image, save), "Save diagram as PNG");
  return save;
}

function expand(image: HTMLImageElement, signal: AbortSignal) {
  const dialog = document.createElement("dialog");
  dialog.className = "diagram-viewer";
  dialog.setAttribute("aria-label", "Mermaid diagram");
  const bar = document.createElement("div");
  bar.className = "fence-bar";
  const viewport = document.createElement("div");
  viewport.className = "diagram-viewport";
  const picture = image.cloneNode() as HTMLImageElement;
  viewport.append(picture);
  dialog.append(bar, viewport);
  let scale = 1, x = 0, y = 0;

  function paint() {
    picture.style.transform = "translate(" + x + "px," + y + "px) scale(" + scale + ")";
    reset.textContent = Math.round(scale * 100) + "%";
  }
  function zoom(ratio: number, dx = 0, dy = 0) {
    const next = Math.max(0.25, Math.min(16, scale * ratio));
    x = dx + (x - dx) * next / scale;
    y = dy + (y - dy) * next / scale;
    scale = next;
    paint();
  }
  const reset = control("100%", () => { scale = 1; x = y = 0; paint(); }, "Fit diagram");
  const close = () => dialog.close();
  bar.append(control("−", () => zoom(0.8), "Zoom out"), reset, control("+", () => zoom(1.25), "Zoom in"),
    saveButton(image), control("Close", close));
  viewport.addEventListener("wheel", event => {
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    zoom(Math.exp(-Math.sign(event.deltaY) * 0.18), event.clientX - rect.left - rect.width / 2,
      event.clientY - rect.top - rect.height / 2);
  }, { passive: false });

  const pointers = new Map<number, PointerEvent>();
  viewport.onpointerdown = event => {
    if (event.button !== 0 || pointers.size >= 2) return;
    viewport.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, event);
  };
  viewport.onlostpointercapture = event => { pointers.delete(event.pointerId); };
  viewport.onpointermove = event => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const other = [...pointers.values()].find(p => p !== last);
    pointers.set(event.pointerId, event);
    if (!other) {
      x += event.clientX - last.clientX;
      y += event.clientY - last.clientY;
      paint();
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const distance = (p: PointerEvent) => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
    zoom(distance(event) / Math.max(1, distance(last)),
      other.clientX - rect.left - rect.width / 2, other.clientY - rect.top - rect.height / 2);
  };
  dialog.onkeydown = event => {
    switch (event.key) {
      case "+": case "=": zoom(1.25); break;
      case "-": zoom(0.8); break;
      case "0": reset.click(); break;
      case "ArrowUp": y += 40; break;
      case "ArrowDown": y -= 40; break;
      case "ArrowLeft": x += 40; break;
      case "ArrowRight": x -= 40; break;
      default: return;
    }
    event.preventDefault();
    paint();
  };
  signal.addEventListener("abort", close, { once: true });
  dialog.onclose = () => {
    signal.removeEventListener("abort", close);
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
}

export function showDiagram(svg: string, pre: HTMLElement, bar: HTMLElement, signal: AbortSignal) {
  // SVG is only ever an image, never inserted into the live document as markup.
  const image = new Image();
  image.draggable = false;
  image.alt = "Mermaid diagram";
  image.onload = () => {
    if (signal.aborted || !pre.isConnected || !image.naturalWidth || !image.naturalHeight) return;
    const preview = control("", () => expand(image, signal), "Expand diagram");
    preview.className = "diagram-thumbnail";
    preview.append(image);
    const toggle = control("Source", () => {
      preview.hidden = !preview.hidden;
      pre.hidden = !preview.hidden;
      toggle.textContent = toggle.ariaLabel = toggle.title = pre.hidden ? "Source" : "Diagram";
    });
    const follow = preserveTail(pre);
    pre.hidden = true;
    pre.before(preview);
    bar.append(toggle, control("Expand", () => expand(image, signal)), saveButton(image));
    follow();
  };
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
