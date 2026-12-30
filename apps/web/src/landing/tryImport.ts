import type { Dataset } from "./dataset";
import { bindPlot, find } from "./plot";

/** Between one row's take-off and the next, and the time each is on its way. */
const FLIGHT = { gap: 110, ms: 560 };

/** First chapter: the visitor drops the file on the chart, then changes its numbers. */
export function startImport(section: HTMLElement, data: Dataset): void {
  const plot = bindPlot(section);
  const target = find(section, ".try-window");
  const file = find(section, ".try-file");
  const hint = find(section, ".try-hint");
  const importButton = find<HTMLButtonElement>(section, ".try-import");
  const again = find<HTMLButtonElement>(section, ".try-again");
  const cells = [...section.querySelectorAll<HTMLElement>(".landing-table td")];
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");

  function setState(state: "waiting" | "flying" | "done"): void {
    section.dataset.state = state;
    again.hidden = state !== "done";
    hint.textContent =
      state === "done"
        ? "Now change a number in the file and watch its bar."
        : "Drag the file onto the chart, or press Import.";
  }

  function editable(): void {
    for (const [index, cell] of cells.entries()) {
      const input = document.createElement("input");
      input.type = "number";
      input.min = "0";
      input.max = "200";
      input.inputMode = "numeric";
      input.value = cell.textContent;
      input.setAttribute("aria-label", `${data.rows()[index]?.month ?? ""} visits`);
      input.addEventListener("input", () => {
        if (input.value !== "") data.set(index, input.valueAsNumber, "you");
      });
      // What was typed may have been empty or out of range.
      input.addEventListener("change", () => {
        input.value = String(data.rows()[index]?.visits ?? "");
      });
      input.addEventListener("blur", () => {
        input.value = String(data.rows()[index]?.visits ?? "");
      });
      cell.replaceChildren(input);
    }
  }

  /** A row's number on its way from the file to its bar. */
  async function fly(index: number): Promise<void> {
    const from = cells[index]?.getBoundingClientRect();
    const to = plot.columns[index]?.getBoundingClientRect();
    if (from === undefined || to === undefined) return;
    const chip = document.createElement("div");
    chip.className = "try-chip";
    chip.textContent = cells[index]?.textContent ?? "";
    chip.setAttribute("aria-hidden", "true");
    chip.style.left = `${from.right - 56 + window.scrollX}px`;
    chip.style.top = `${from.top + window.scrollY}px`;
    document.body.append(chip);
    const x = to.left + to.width / 2 - (from.right - 28);
    const y = to.bottom - 40 - from.top;
    try {
      await chip.animate(
        [
          { transform: "none" },
          { transform: `translate(${x / 2}px, ${Math.min(y, 0) / 2 - 90}px) rotate(-8deg)` },
          { transform: `translate(${x}px, ${y}px)` },
        ],
        { duration: FLIGHT.ms, delay: index * FLIGHT.gap, easing: "ease-in", fill: "both" },
      ).finished;
    } finally {
      chip.remove();
    }
  }

  async function importFile(): Promise<void> {
    if (section.dataset.state !== "waiting") return;
    // The button is about to go.
    if (document.activeElement === importButton) target.focus({ preventScroll: true });
    if (!reduced.matches) {
      setState("flying");
      await Promise.all(
        plot.columns.map(async (column, index) => {
          await fly(index);
          column.dataset.landed = "";
        }),
      );
    }
    setState("done");
    editable();
  }

  importButton.addEventListener("click", () => void importFile());
  again.addEventListener("click", () => {
    data.reset();
    for (const column of plot.columns) delete column.dataset.landed;
    for (const [index, cell] of cells.entries()) {
      cell.textContent = String(data.rows()[index]?.visits ?? "");
    }
    setState("waiting");
    importButton.focus({ preventScroll: true });
  });

  let start: { x: number; y: number } | null = null;
  const over = (event: PointerEvent) => {
    const { left, right, top, bottom } = target.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    return x > left && x < right && y > top && y < bottom;
  };
  file.addEventListener("pointerdown", (event) => {
    if (section.dataset.state !== "waiting" || event.button !== 0) return;
    start = { x: event.clientX, y: event.clientY };
    file.setPointerCapture(event.pointerId);
    section.dataset.dragging = "";
  });
  file.addEventListener("pointermove", (event) => {
    if (start === null) return;
    file.style.transform = `translate(${event.clientX - start.x}px, ${event.clientY - start.y}px) rotate(-3deg)`;
    target.toggleAttribute("data-over", over(event));
  });
  const release = (event: PointerEvent) => {
    if (start === null) return;
    start = null;
    file.style.transform = "";
    delete section.dataset.dragging;
    target.removeAttribute("data-over");
    if (event.type === "pointerup" && over(event)) void importFile();
  };
  file.addEventListener("pointerup", release);
  file.addEventListener("pointercancel", release);

  data.onChange(({ index, by, ...row }) => {
    plot.show(index, row, by);
    const input = cells[index]?.querySelector("input");
    if (input && input !== document.activeElement) input.value = String(row.visits);
  });
  setState("waiting");
}
