import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { filterStore } from "$lib/stores/filterStore";
import PeriodSelect from "./PeriodSelect.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0)); // 15 Sep 2026
  filterStore.reset();
});

afterEach(() => {
  cleanup();
  filterStore.reset();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("PeriodSelect", () => {
  it("opens dropdown, selects quick presets and specific month on Common tab, and closes on selection", async () => {
    const view = render(PeriodSelect);
    const trigger = view.getByRole("button", { expanded: false });

    await fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    await fireEvent.click(view.getByRole("button", { name: /Last Month/i }));
    expect(get(filterStore).type).toBe("lastMonth");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: /This Quarter/i }));
    expect(get(filterStore).type).toBe("thisQuarter");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: /This Year/i }));
    expect(get(filterStore).type).toBe("thisYear");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: /This Month/i }));
    expect(get(filterStore).type).toBe("thisMonth");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: "Mar" }));
    expect(get(filterStore)).toMatchObject({ type: "specificMonth", year: 2026, month: 2 });
  });

  it("switches to History & More tab to select archived year, fiscal quarter, and extended history ranges", async () => {
    const view = render(PeriodSelect);
    const trigger = view.getByRole("button", { expanded: false });

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: "History & More" }));

    // Select a specific archived year (2025)
    await fireEvent.click(view.getByRole("button", { name: "2025" }));
    expect(get(filterStore)).toMatchObject({ type: "specificYear", year: 2025 });

    // Reopen (retains history tab) and select Q1
    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: /Q1/i }));
    expect(get(filterStore)).toMatchObject({ type: "specificQuarter", year: 2026, quarter: "Q1" });

    // Extended history: Last 3, 6, 12 Months
    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: "Last 3 Months" }));
    expect(get(filterStore).type).toBe("last3Months");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: "Last 6 Months" }));
    expect(get(filterStore).type).toBe("last6Months");

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: "Last 12 Months" }));
    expect(get(filterStore).type).toBe("last12Months");
  });

  it("dispatches onCustomRange and closes dropdown on outside click", async () => {
    const onCustomRange = vi.fn();
    const view = render(PeriodSelect, { onCustomRange });
    const trigger = view.getByRole("button", { expanded: false });

    await fireEvent.click(trigger);
    await fireEvent.click(view.getByRole("button", { name: /Custom Date Range/i }));
    expect(onCustomRange).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Reopen and click outside to close
    await fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await fireEvent.click(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
