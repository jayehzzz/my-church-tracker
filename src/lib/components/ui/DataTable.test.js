import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import DataTable from "./DataTable.svelte";

const columns = [
  { key: "name", label: "Name", sortable: true, width: "160px" },
  { key: "score", label: "Score", sortable: true },
  { key: "role", label: "Role", render: (value) => (value ? value.toUpperCase() : "NONE") },
];

beforeEach(() => {
  const store = new Map();
  Object.defineProperty(window, "localStorage", {
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DataTable search", () => {
  it("debounces a search without creating a reactive update loop", async () => {
    const { getByLabelText, getByText, queryByText } = render(DataTable, {
      props: {
        columns: [{ key: "name", label: "Name" }],
        data: [
          { id: "one", name: "Alpha Person" },
          { id: "two", name: "Beta Person" },
        ],
        searchable: true,
        searchDebounceMs: 5,
      },
    });

    expect(getByText("Alpha Person")).toBeDefined();
    expect(getByText("Beta Person")).toBeDefined();
    await fireEvent.input(getByLabelText("Search table"), { target: { value: "Alpha" } });

    await waitFor(() => {
      expect(getByText("Alpha Person")).toBeDefined();
      expect(queryByText("Beta Person")).toBeNull();
    });
  });

  it("searches extra searchKeys, clears search, and shows empty and loading states", async () => {
    const view = render(DataTable, {
      props: {
        columns,
        data: [
          { id: "1", name: "Nia", score: 10, role: "leader", city: "Bristol" },
          { id: "2", name: "Kofi", score: 20, role: "member", city: "Leeds" },
        ],
        searchable: true,
        searchKeys: ["city"],
        searchDebounceMs: 5,
        emptyMessage: "Nothing matched",
      },
    });

    const input = view.getByLabelText("Search table");
    await fireEvent.input(input, { target: { value: "Leeds" } });
    await waitFor(() => {
      expect(view.getByText("Kofi")).toBeInTheDocument();
      expect(view.queryByText("Nia")).not.toBeInTheDocument();
    });

    await fireEvent.input(input, { target: { value: "NoMatchAnywhere" } });
    await waitFor(() => {
      expect(view.getByText("Nothing matched")).toBeInTheDocument();
    });

    await fireEvent.click(view.getByRole("button", { name: "Clear search" }));
    await waitFor(() => {
      expect(view.getByText("Nia")).toBeInTheDocument();
      expect(view.getByText("Kofi")).toBeInTheDocument();
    });

    await view.rerender({ columns, data: [], loading: true });
    expect(view.getByRole("grid")).toHaveAttribute("aria-busy", "true");
    expect(view.getByText("Loading...")).toBeInTheDocument();
  });
});

describe("DataTable sorting, pagination, selection, and row interactions", () => {
  it("sorts numeric, string, and nullish values in both directions via click and Enter key", async () => {
    const view = render(DataTable, {
      props: {
        columns,
        data: [
          { id: "1", name: "Charlie", score: null, role: "member" },
          { id: "2", name: "Alice", score: 30, role: "leader" },
          { id: "3", name: "Bob", score: 10, role: "guest" },
          { id: "4", name: "Dora", score: undefined, role: null },
        ],
      },
    });

    const scoreHeader = view.getByText("Score").closest("th");
    await fireEvent.click(scoreHeader);
    expect(scoreHeader).toHaveAttribute("aria-sort", "ascending");
    let rows = view.container.querySelectorAll("tbody tr");
    expect(rows[0]).toHaveTextContent("Bob");
    expect(rows[1]).toHaveTextContent("Alice");

    // Toggle descending via Enter key
    await fireEvent.keyDown(scoreHeader, { key: "Enter" });
    expect(scoreHeader).toHaveAttribute("aria-sort", "descending");
    rows = view.container.querySelectorAll("tbody tr");
    expect(rows[2]).toHaveTextContent("Alice");
    expect(rows[3]).toHaveTextContent("Bob");

    // Sort string column
    const nameHeader = view.getByText("Name").closest("th");
    await fireEvent.click(nameHeader);
    rows = view.container.querySelectorAll("tbody tr");
    expect(rows[0]).toHaveTextContent("Alice");
    expect(rows[3]).toHaveTextContent("Dora");

    // Clicking non-sortable column does not alter sort
    const roleHeader = view.getByText("Role").closest("th");
    await fireEvent.click(roleHeader);
    expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
  });

  it("paginates across >5 pages with ellipsis states and navigation buttons", async () => {
    const manyRows = Array.from({ length: 14 }, (_, i) => ({
      id: `r-${i + 1}`,
      name: `Person ${String(i + 1).padStart(2, "0")}`,
      score: i + 1,
      role: "member",
    }));

    const view = render(DataTable, {
      props: { columns, data: manyRows, pageSize: 2 },
    });

    expect(view.getByText("Showing 1 to 2 of 14 entries")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Previous page" })).toBeDisabled();

    // Jump to middle page (page 4 of 7) to show both leading and trailing ellipses
    await fireEvent.click(view.getByRole("button", { name: "Page 4" }));
    expect(view.getByText("Showing 7 to 8 of 14 entries")).toBeInTheDocument();
    expect(view.getAllByText("...")).toHaveLength(2);

    // Move to last page (page 7)
    await fireEvent.click(view.getByRole("button", { name: "Page 7" }));
    expect(view.getByText("Showing 13 to 14 of 14 entries")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Next page" })).toBeDisabled();

    // Step back with Previous page
    await fireEvent.click(view.getByRole("button", { name: "Previous page" }));
    expect(view.getByText("Showing 11 to 12 of 14 entries")).toBeInTheDocument();
  });

  it("supports row selection, select-all toggling, row click, keyboard activation, and action button", async () => {
    const onselectionchange = vi.fn();
    const onrowclick = vi.fn();
    const view = render(DataTable, {
      props: {
        columns,
        data: [
          { name: "First Row", score: 1, role: "member" },
          { name: "Second Row", score: 2, role: "leader" },
        ],
        selectable: true,
        rowActionLabel: "Inspect",
        onselectionchange,
        onrowclick,
      },
    });

    const rowCheckboxes = view.getAllByLabelText("Select row");
    const selectAll = view.getByLabelText("Select all rows");

    await fireEvent.click(rowCheckboxes[0]);
    expect(onselectionchange).toHaveBeenLastCalledWith(["row-0"]);
    expect(selectAll.indeterminate).toBe(true);

    // Select all visible rows
    await fireEvent.click(selectAll);
    expect(onselectionchange).toHaveBeenLastCalledWith(["row-0", "row-1"]);
    expect(selectAll).toBeChecked();

    // Deselect all visible rows
    await fireEvent.click(selectAll);
    expect(onselectionchange).toHaveBeenLastCalledWith([]);

    // Clicking row, pressing Enter/Space, and clicking row action trigger onrowclick
    const firstRow = view.getByText("First Row").closest("tr");
    await fireEvent.click(firstRow);
    await fireEvent.keyDown(firstRow, { key: "Enter" });
    await fireEvent.keyDown(firstRow, { key: " " });
    await fireEvent.click(view.getAllByRole("button", { name: "Inspect" })[0]);
    expect(onrowclick).toHaveBeenCalledTimes(4);
  });
});

describe("DataTable column visibility, clipboard copy, and resizing", () => {
  it("toggles column visibility, closes menu on outside click, and restores all columns", async () => {
    const view = render(DataTable, {
      props: {
        columns,
        data: [{ id: "1", name: "Nia", score: 42, role: "leader" }],
        storageKey: "dtTestCols",
      },
    });

    const toggleBtn = view.getByRole("button", { name: /Columns/i });
    await fireEvent.click(toggleBtn);
    expect(view.getByRole("menu")).toBeInTheDocument();

    // Hide Score column
    const scoreCheckbox = view.getByRole("menu").querySelectorAll('input[type="checkbox"]')[1];
    await fireEvent.click(scoreCheckbox);
    expect(view.queryByText("42")).not.toBeInTheDocument();
    expect(toggleBtn).toHaveTextContent("1");

    // Click Show All to restore
    await fireEvent.click(view.getByRole("button", { name: "Show All" }));
    expect(view.getByText("42")).toBeInTheDocument();

    // Click outside menu closes it
    await fireEvent.click(document.body);
    expect(view.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("copies column and row values to clipboard, displays toast, and handles clipboard errors", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const view = render(DataTable, {
      props: {
        columns,
        data: [
          { id: "1", name: "Nia", score: 10, role: "leader" },
          { id: "2", name: "Kofi", score: null, role: "member" },
        ],
      },
    });

    await fireEvent.click(view.getByRole("button", { name: "Copy column Role" }));
    expect(writeText).toHaveBeenCalledWith("LEADER\nMEMBER");
    expect(await view.findByText("Copied 2 values")).toBeInTheDocument();

    vi.advanceTimersByTime(2100);
    await waitFor(() => expect(view.queryByText("Copied 2 values")).not.toBeInTheDocument());

    await fireEvent.click(view.getAllByRole("button", { name: "Copy this row" })[0]);
    expect(writeText).toHaveBeenLastCalledWith("Nia\t10\tLEADER");
    expect(await view.findByText("Row copied")).toBeInTheDocument();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    writeText.mockRejectedValueOnce(new Error("Denied"));
    await fireEvent.click(view.getByRole("button", { name: "Copy column Name" }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalled());
  });

  it("resizes columns via drag handle and clamps width to minimum 60px", async () => {
    const view = render(DataTable, {
      props: {
        columns,
        data: [{ id: "1", name: "Nia", score: 10, role: "leader" }],
        storageKey: "dtTestResize",
      },
    });

    const handles = view.getAllByRole("separator");
    await fireEvent.mouseDown(handles[0], { clientX: 200 });
    await fireEvent.mouseMove(document, { clientX: 50 }); // 150 - 150 -> clamped to 60
    await fireEvent.mouseUp(document);

    const nameHeader = view.getByText("Name").closest("th");
    expect(nameHeader.getAttribute("style")).toContain("width: 60px");
  });
});
