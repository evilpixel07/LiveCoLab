import type { CellValue } from "@livecolab/shared";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDownIcon } from "../components/icons";
import { MAX_CHOICES, choiceText, searchChoices } from "./filters";

const ALL_VALUES = "All values";

/**
 * A searchable drop-down for one value of a column, or all of them (`undefined`). It shows at
 * most `MAX_CHOICES` values at once; typing searches every value. The selected value is always
 * the first one listed, and is the field's text while nobody is typing.
 */
export function ValuePicker({
  label,
  values,
  selected,
  onChange,
}: {
  label: string;
  /** Every value that can be chosen, in order; null stands for empty cells. */
  values: readonly CellValue[];
  selected: CellValue | undefined;
  onChange: (value: CellValue | undefined) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  /** What was typed since the list opened; null before that. */
  const [query, setQuery] = useState<string | null>(null);
  // By value, not by position: a live update may move the values while the list is open.
  const [active, setActive] = useState<string | null>(null);

  const search = (text: string) => {
    const { shown, total } = searchChoices(values, text, selected);
    const options: { key: string; value: CellValue | undefined; text: string }[] = shown.map(
      (value) => ({ key: JSON.stringify(value), value, text: choiceText(value) }),
    );
    if (text.trim() === "") options.unshift({ key: "all", value: undefined, text: ALL_VALUES });
    return { options, total };
  };
  const { options, total } = search(open ? (query ?? "") : "");
  const selectedKey = selected === undefined ? "all" : JSON.stringify(selected);
  const activeIndex = options.findIndex(({ key }) => key === active);
  const activeId = open && activeIndex !== -1 ? `${id}-${activeIndex}` : undefined;
  const listed = options.length > 0;

  useEffect(() => {
    if (activeId !== undefined) {
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeId]);

  const show = () => {
    if (open) return;
    setOpen(true);
    setQuery(null);
    setActive(selectedKey);
    input.current?.select();
  };
  const close = () => {
    setOpen(false);
    setQuery(null);
  };
  const choose = (value: CellValue | undefined) => {
    close();
    onChange(value);
  };

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        show();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      const from = activeIndex === -1 && step === -1 ? 0 : activeIndex;
      setActive(options[(from + step + options.length) % options.length]?.key ?? null);
    } else if (event.key === "Enter" && open) {
      event.preventDefault();
      const option = options[activeIndex];
      if (option !== undefined) choose(option.value);
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      close();
    }
  }

  let note = null;
  if (total === 0) note = "No values match.";
  else if (total > MAX_CHOICES) {
    note = `${MAX_CHOICES} of ${total.toLocaleString()} values shown. Type to find any of them.`;
  }
  return (
    <div className="value-picker">
      <input
        ref={input}
        type="text"
        role="combobox"
        className="field-input"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={open && listed}
        aria-controls={open && listed ? `${id}-list` : undefined}
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        value={query ?? (selected === undefined ? ALL_VALUES : choiceText(selected))}
        onClick={show}
        onChange={(event) => {
          const text = event.target.value;
          setOpen(true);
          setQuery(text);
          // The first match, after the selected value that stays on top.
          const found = search(text).options;
          setActive((found.find(({ key }) => key !== selectedKey) ?? found[0])?.key ?? null);
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
      />
      <ChevronDownIcon small />
      {open ? (
        // Pressing inside keeps the focus, and so the list, in place.
        <div className="value-picker-popup" onMouseDown={(event) => event.preventDefault()}>
          {listed ? (
            <ul id={`${id}-list`} role="listbox" aria-label={label}>
              {options.map(({ key, value, text }, index) => (
                <li
                  key={key}
                  id={`${id}-${index}`}
                  role="option"
                  aria-selected={key === selectedKey}
                  className={index === activeIndex ? "value-picker-active" : undefined}
                  onClick={() => choose(value)}
                >
                  {text}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="meta" aria-live="polite">
            {note}
          </p>
        </div>
      ) : null}
    </div>
  );
}
