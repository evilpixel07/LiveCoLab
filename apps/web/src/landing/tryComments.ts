import { devReply, topComment, topIndex } from "./dataset";
import type { Dataset } from "./dataset";
import { bindPlot, find, placeAt } from "./plot";

const DEV_TYPES = 1300;

interface Comment {
  number: number;
  item: HTMLElement;
  pin: HTMLElement;
}

function element(tag: string, className: string, text = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

/** Third chapter: the visitor picks a bar and comments on it, and Dev answers. */
export function startComments(section: HTMLElement, data: Dataset): void {
  const plot = bindPlot(section);
  const list = find(section, ".try-comments");
  const form = find<HTMLFormElement>(section, ".try-form");
  const label = find(form, "label");
  const input = find<HTMLInputElement>(form, "input");
  const miraTitle = find(list, "h3");
  const miraText = find(list, "p");
  const miraPin = find(plot.layer, ".plot-pin");
  /** The visitor's comments, one for each month at most. */
  const comments = new Map<number, Comment>();
  let picked = 3;
  let count = 1;

  const month = (index: number) => data.rows()[index]?.month ?? "";

  function pick(index: number): void {
    picked = index;
    label.textContent = `Comment on ${month(index)}`;
    for (const [each, column] of plot.columns.entries()) {
      column.setAttribute("aria-pressed", String(each === index));
    }
  }

  function draw(): void {
    const rows = data.rows();
    const top = topIndex(rows);
    miraTitle.textContent = `Mira on ${month(top)}`;
    miraText.textContent = topComment(rows);
    placeAt(miraPin, (top + 0.5) / 4, rows[top]?.visits ?? 0);
    miraPin.toggleAttribute("data-beside", comments.has(top));
    for (const [index, { pin }] of comments) {
      placeAt(pin, (index + 0.5) / 4, rows[index]?.visits ?? 0);
      pin.toggleAttribute("data-beside", index === top);
    }
  }

  function post(index: number, text: string): void {
    const before = comments.get(index);
    before?.item.remove();
    before?.pin.remove();
    const number = (count += 1);
    const item = element("li", "try-comment");
    const body = element("div", "");
    const reply = element("p", "try-reply", "Dev is typing");
    body.append(element("h3", "", `You on ${month(index)}`), element("p", "", text), reply);
    item.append(element("span", "landing-pin landing-pin-you", String(number)), body);
    item.firstElementChild?.setAttribute("aria-hidden", "true");
    list.append(item);
    const pin = element("span", "plot-pin plot-pin-you", String(number));
    plot.layer.append(pin);
    comments.set(index, { number, item, pin });
    draw();
    window.setTimeout(() => {
      reply.replaceChildren(
        element("strong", "landing-dev", "Dev"),
        ` ${devReply(data.rows(), index)}`,
      );
    }, DEV_TYPES);
  }

  for (const [index, column] of plot.columns.entries()) {
    column.tabIndex = 0;
    column.setAttribute("role", "button");
    // Its name is what it shows: "120 visits in Jan".
    find(column, ".plot-month").before(element("span", "visually-hidden", " visits in "));
    const choose = (byPointer: boolean) => {
      pick(index);
      // On a phone this would bring up the keyboard over the chart.
      if (!byPointer || matchMedia("(pointer: fine)").matches) input.focus({ preventScroll: true });
    };
    column.addEventListener("click", () => choose(true));
    column.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      choose(false);
    });
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text === "") {
      input.focus();
      return;
    }
    post(picked, text);
    input.value = "";
  });

  data.onChange(({ index, by, ...row }) => {
    plot.show(index, row, by);
    draw();
  });
  pick(picked);
  draw();
}
