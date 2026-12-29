import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import DateRangePicker from "./DateRangePicker.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0)); // 15 Sep 2026
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("DateRangePicker", () => {
  it("renders nothing when closed and defaults calendars cleanly when opened empty", () => {
    const closed = render(DateRangePicker, { isOpen: false });
    expect(closed.queryByRole("dialog")).not.toBeInTheDocument();

    cleanup();
    const open = render(DateRangePicker, { isOpen: true });
    expect(open.getByRole("dialog")).toBeInTheDocument();
    expect(open.getByText("Select a date range")).toBeInTheDocument();
    expect(open.getByText("September 2026")).toBeInTheDocument();
    expect(open.getByText("October 2026")).toBeInTheDocument();
    expect(open.getByRole("button", { name: "Apply Range" })).toBeDisabled();
  });

  it("initializes from initialRange and re-initializes after closing and reopening", async () => {
    const view = render(DateRangePicker, {
      isOpen: true,
      initialRange: { start: new Date(2026, 7, 1), end: new Date(2026, 7, 14) },
    });

    expect(view.getByText("Aug 1, 2026 - Aug 14, 2026")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Apply Range" })).toBeEnabled();

    await view.rerender({
      isOpen: false,
      initialRange: { start: new Date(2026, 8, 2), end: new Date(2026, 8, 12) },
    });
    expect(view.queryByRole("dialog")).not.toBeInTheDocument();

    await view.rerender({
      isOpen: true,
      initialRange: { start: new Date(2026, 8, 2), end: new Date(2026, 8, 12) },
    });
    expect(view.getByText("Sep 2, 2026 - Sep 12, 2026")).toBeInTheDocument();
  });

  it("disables future dates, clears end when start moves past it, swaps when end precedes start, and applies range", async () => {
    const onapply = vi.fn();
    const view = render(DateRangePicker, { isOpen: true, onapply });

    const calendars = view.container.querySelectorAll(".calendar-container");
    const startCal = calendars[0];
    const endCal = calendars[1];

    // Future date Sep 16 is disabled on start calendar
    expect(within(startCal).getByRole("button", { name: "September 16, 2026" })).toBeDisabled();

    // Move end calendar back one month from Oct 2026 to Sep 2026
    await fireEvent.click(within(endCal).getByRole("button", { name: "Previous month" }));
    expect(within(endCal).getByText("September 2026")).toBeInTheDocument();

    // Pick Sep 10 as start and Sep 14 as end
    await fireEvent.click(within(startCal).getByRole("button", { name: "September 10, 2026" }));
    await fireEvent.click(within(endCal).getByRole("button", { name: "September 14, 2026" }));
    expect(view.getByText("Sep 10, 2026 - Sep 14, 2026")).toBeInTheDocument();

    // Pick start date Sep 15 (after existing end Sep 14) -> clears end date
    await fireEvent.click(within(startCal).getByRole("button", { name: "September 15, 2026" }));
    expect(view.getByText("Sep 15, 2026 - ...")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Apply Range" })).toBeDisabled();

    // Pick end date Sep 5 (before start Sep 15) -> swaps so start=Sep 5, end=Sep 15
    await fireEvent.click(within(endCal).getByRole("button", { name: "September 5, 2026" }));
    expect(view.getByText("Sep 5, 2026 - Sep 15, 2026")).toBeInTheDocument();

    await fireEvent.click(view.getByRole("button", { name: "Apply Range" }));
    expect(onapply).toHaveBeenCalledTimes(1);
    const { start, end } = onapply.mock.calls[0][0];
    expect(start.toDateString()).toBe(new Date(2026, 8, 5).toDateString());
    expect(end.toDateString()).toBe(new Date(2026, 8, 15).toDateString());
  });

  it("navigates start and end calendars across year boundaries", async () => {
    const view = render(DateRangePicker, {
      isOpen: true,
      initialRange: { start: new Date(2026, 0, 5), end: new Date(2025, 11, 20) },
    });

    const [startCal, endCal] = view.container.querySelectorAll(".calendar-container");
    expect(within(startCal).getByText("January 2026")).toBeInTheDocument();
    expect(within(endCal).getByText("December 2025")).toBeInTheDocument();

    // Start: Jan 2026 -> Dec 2025 -> Jan 2026
    await fireEvent.click(within(startCal).getByRole("button", { name: "Previous month" }));
    expect(within(startCal).getByText("December 2025")).toBeInTheDocument();
    await fireEvent.click(within(startCal).getByRole("button", { name: "Next month" }));
    expect(within(startCal).getByText("January 2026")).toBeInTheDocument();

    // End: Dec 2025 -> Jan 2026 -> Dec 2025
    await fireEvent.click(within(endCal).getByRole("button", { name: "Next month" }));
    expect(within(endCal).getByText("January 2026")).toBeInTheDocument();
    await fireEvent.click(within(endCal).getByRole("button", { name: "Previous month" }));
    expect(within(endCal).getByText("December 2025")).toBeInTheDocument();
  });

  it("applies all four preset ranges deterministically", async () => {
    const view = render(DateRangePicker, { isOpen: true });

    await fireEvent.click(view.getByRole("button", { name: "Last 7 days" }));
    expect(view.getByText("Sep 8, 2026 - Sep 15, 2026")).toBeInTheDocument();

    await fireEvent.click(view.getByRole("button", { name: "Last 30 days" }));
    expect(view.getByText("Aug 16, 2026 - Sep 15, 2026")).toBeInTheDocument();

    await fireEvent.click(view.getByRole("button", { name: "Last 90 days" }));
    expect(view.getByText("Jun 17, 2026 - Sep 15, 2026")).toBeInTheDocument();

    await fireEvent.click(view.getByRole("button", { name: "This Year" }));
    expect(view.getByText("Jan 1, 2026 - Dec 31, 2026")).toBeInTheDocument();
  });

  it("handles keyboard shortcuts (Escape, Enter, Tab focus trap) and backdrop/button close", async () => {
    const onclose = vi.fn();
    const onapply = vi.fn();
    const view = render(DateRangePicker, {
      isOpen: true,
      initialRange: { start: new Date(2026, 8, 1), end: new Date(2026, 8, 10) },
      onclose,
      onapply,
    });

    // Enter applies when range is complete
    await fireEvent.keyDown(window, { key: "Enter" });
    expect(onapply).toHaveBeenCalledTimes(1);

    // Escape closes
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    // Tab and Shift+Tab wrap focus within modal
    const modalContent = view.getByRole("dialog").firstElementChild;
    const focusable = modalContent.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    first.focus();
    await fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    last.focus();
    await fireEvent.keyDown(window, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(first);

    // Backdrop click (directly on dialog overlay) closes; clicking inner content does not
    await fireEvent.click(modalContent);
    expect(onclose).toHaveBeenCalledTimes(1);
    await fireEvent.click(view.getByRole("dialog"));
    expect(onclose).toHaveBeenCalledTimes(2);

    // Close icon and Cancel button
    await fireEvent.click(view.getByRole("button", { name: "Close date picker" }));
    await fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    expect(onclose).toHaveBeenCalledTimes(4);
  });
});
