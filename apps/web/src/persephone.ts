const rows = ".working-row-frame, .queue-row, .held-row, .queue-hero";

function identity(row: HTMLElement | null): string | undefined {
  return row ? JSON.stringify([row.dataset.sourceKey, row.dataset.instanceId]) : undefined;
}

const pose = (x: number, y: number, scale: number) => `translate(${x}px, ${y}px) scale(${scale})`;

/** Keep the indicator out of the diffed list and the embedded client. */
export function mountPersephone(list: HTMLElement, reducedMotion: MediaQueryList) {
  const orb = document.querySelector<SVGSVGElement>(".wisp");
  const mark = document.querySelector("#gateway-mark");
  if (!orb?.parentElement || !mark || typeof ResizeObserver === "undefined") return;
  const directory = orb.parentElement;
  let current: HTMLElement | null = null;
  let lastRequest: string | undefined;
  let flight: Animation | undefined;
  const trail: HTMLElement[] = [];
  let destination = "";

  const position = () => orb.getBoundingClientRect();
  const stop = () => {
    flight?.cancel();
    flight = undefined;
    for (const spark of trail.splice(0)) spark.remove();
    orb.removeAttribute("data-flying");
  };

  const place = (from?: DOMRect) => {
    const parent = orb.parentElement;
    if (!parent?.isConnected || !parent.clientWidth) return;
    const inList = parent === directory;
    const tile = inList ? current?.querySelector(".session-tile") : parent;
    const anchor = (tile ?? mark).getBoundingClientRect();
    const area = parent.getBoundingClientRect();
    const x = anchor.right - area.left - (tile ? 3 : 4);
    const y = anchor.top - area.top + (tile ? 2 : 12);
    const scale = tile ? (inList ? 0.63 : 0.51) : 0.78;
    const end = pose(x, y, scale);
    if (end === destination) return;
    stop();
    destination = end;
    orb.style.transform = end;
    if (!from?.width || reducedMotion.matches || document.hidden || !orb.animate) return;

    const to = position();
    if (!to.width || to.bottom < 0 || to.top > innerHeight) return;
    const dx = from.left + from.width / 2 - to.left - to.width / 2;
    const dy = from.top + from.height / 2 - to.top - to.height / 2;
    const distance = Math.hypot(dx, dy);
    if (distance < 2) return;
    orb.setAttribute("data-flying", "");
    const duration = Math.min(920, 490 + distance * 0.85);
    const lift = Math.min(48, distance / 3, (from.top + to.top) / 2);
    // Each ember follows the same arc a little later and drifts upward as it cools.
    const arc = (lag: number) => Array.from({ length: 17 }, (_, index) => {
      const t = index / 16;
      const bend = Math.sin(Math.PI * t);
      const side = Math.sin(2 * Math.PI * t + lag) * lag;
      const zoom = from.width / 44 * (1 - t) + scale * t + bend * 0.45;
      return {
        transform: pose(x + dx * (1 - t) + bend * (34 + side),
          y + dy * (1 - t) - bend * (lift + lag), zoom),
        opacity: lag ? bend * (1 - lag / 13) : 1,
      };
    });
    const easing = "cubic-bezier(.38, 0, .22, 1)";
    for (let i = 1; i <= 10; i++) {
      const spark = document.createElement("span");
      spark.className = "ember-trail";
      spark.setAttribute("aria-hidden", "true");
      orb.before(spark);
      trail.push(spark);
      spark.animate(arc(i), { duration, easing, delay: i * 17 });
    }
    const path = orb.animate(arc(0), { duration, easing });
    flight = path;
    path.onfinish = () => {
      if (flight === path) stop();
    };
  };

  const attach = (target: Element | null | undefined, from?: DOMRect) => {
    if (!target || target === orb.parentElement) return;
    target.append(orb);
    destination = "";
    place(from);
  };

  let frame: number | undefined;
  function schedule() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      place(destination ? position() : undefined);
    });
  }

  function visit(event: Event) {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>(rows);
    if (row === current || (!row && event.currentTarget === list)) return;
    current = row;
    schedule();
  }

  for (const event of ["focusin", "click"]) {
    list.addEventListener(event, visit, true);
    mark.closest(".masthead")?.addEventListener(event, visit, true);
  }
  reducedMotion.addEventListener("change", stop);
  const observer = new ResizeObserver(() => place());
  observer.observe(directory);
  observer.observe(list);
  // Fleet status and alerts can shift a row without changing the page height.
  for (const sibling of directory.children) {
    if (sibling === list) break;
    observer.observe(sibling);
  }
  schedule();

  return {
    position,
    enter(header: Element | null | undefined, from?: DOMRect) {
      attach(header?.querySelector(".session-tile"), from);
    },
    leave(from?: DOMRect) {
      attach(directory, from);
    },
    update(allClear: boolean) {
      const next = list.querySelector<HTMLElement>(".queue-hero");
      const key = identity(current);
      if (allClear || (next && identity(next) !== lastRequest)) current = next;
      else if (key && !list.contains(current)) {
        current = [...list.querySelectorAll<HTMLElement>(rows)].find(row => identity(row) === key) ?? null;
      }
      lastRequest = identity(next);
      schedule();
    },
  };
}
