import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AccessDenied,
  EmptyState,
  FailedState,
  LoadingSkeleton,
  NoMatchingRows,
  SaveStatus,
  ViewOnlyBadge,
} from "./states";

const noop = () => undefined;

describe("interface states", () => {
  it("renders a labeled loading skeleton shaped like a table or a chart", () => {
    const table = renderToStaticMarkup(<LoadingSkeleton shape="table" />);
    expect(table).toContain('role="status"');
    expect(table).toContain("Loading");
    expect(table).toContain("skeleton-table");
    expect(renderToStaticMarkup(<LoadingSkeleton shape="chart" />)).toContain("skeleton-chart");
  });

  it("renders an empty state with its next action", () => {
    const html = renderToStaticMarkup(
      <EmptyState title="No charts yet" action={<button type="button">Create chart</button>}>
        Create a chart to get started.
      </EmptyState>,
    );
    expect(html).toContain("<h2");
    expect(html).toContain("No charts yet");
    expect(html).toContain("Create chart");
  });

  it("offers Clear filters when no rows match", () => {
    const html = renderToStaticMarkup(<NoMatchingRows onClearFilters={noop} />);
    expect(html).toContain("No matching rows");
    expect(html).toContain("Clear filters");
  });

  it.each([
    ["saving", "Saving…"],
    ["saved", "Saved"],
    ["reconnecting", "Reconnecting…"],
  ] as const)("shows the %s status as text with an icon", (state, text) => {
    const html = renderToStaticMarkup(<SaveStatus state={state} />);
    expect(html).toContain(text);
    expect(html).toContain("<svg");
    expect(html).toContain(`status-${state}`);
  });

  it("shows a failure as an alert with Retry only when a retry exists", () => {
    const withRetry = renderToStaticMarkup(
      <FailedState title="Couldn’t save" onRetry={noop}>
        Your change is kept here.
      </FailedState>,
    );
    expect(withRetry).toContain('role="alert"');
    expect(withRetry).toContain("Retry");
    const withoutRetry = renderToStaticMarkup(
      <FailedState title="Couldn’t save">Your change is kept here.</FailedState>,
    );
    expect(withoutRetry).not.toContain("Retry");
  });

  it("labels the view-only state", () => {
    expect(renderToStaticMarkup(<ViewOnlyBadge />)).toContain("View only");
  });

  it("explains access denied and shows the available routes", () => {
    const html = renderToStaticMarkup(
      <AccessDenied actions={<a href="/signin">Switch account</a>} />,
    );
    expect(html).toContain("This chart isn’t available");
    expect(html).toContain("Switch account");
  });
});
