import { expect, test } from "@playwright/test";

const DEMO_ORIGIN = "http://127.0.0.1:5196";

test.describe("Visitation & Pastoral Care workflows", () => {
  test("schedules a visit, enforces read-only demo care writes, and inspects Care history with outcome filter", async ({ page }) => {
    await page.goto(`${DEMO_ORIGIN}/visitation`);

    await expect(page.getByRole("heading", { name: "Pastoral Care", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /^Care now/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Visits/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Care history/ })).toBeVisible();

    // Schedule a physical visit from the header action
    await page.getByRole("button", { name: "Schedule visit", exact: true }).click();
    const scheduleDialog = page.getByRole("dialog");
    await expect(scheduleDialog).toBeVisible();

    // Pick first available member and first available care leader
    await scheduleDialog.getByRole("button", { name: /Person needing care/i }).click();
    const memberChoice = scheduleDialog.locator('[role="listbox"] button, .max-h-60 button').first();
    await memberChoice.click();

    await scheduleDialog.getByRole("button", { name: /Assigned care leader/i }).click();
    const leaderChoice = scheduleDialog.locator('[role="listbox"] button, .max-h-60 button').first();
    await leaderChoice.click();

    const reasonText = "E2E home welfare visit after missed Sunday";
    await scheduleDialog.getByLabel(/Reason|Visit note|What is needed/i).fill(reasonText);
    await scheduleDialog.getByRole("button", { name: "Schedule visit", exact: true }).click();

    // Saving switches to the Visits tab and displays the scheduled visit
    await expect(scheduleDialog).toBeHidden();
    await expect(page.getByRole("heading", { name: "Visits needed now", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Upcoming visits", exact: true })).toBeVisible();
    await expect(page.getByText(reasonText)).toBeVisible();

    // Opening Log outcome on a scheduled visit enforces the read-only demo backend guard
    const visitCard = page.getByRole("listitem").filter({ hasText: reasonText }).first();
    await visitCard.getByRole("button", { name: "Log outcome", exact: true }).click();

    const careDialog = page.getByRole("dialog", { name: "Complete Care Task" });
    await expect(careDialog.getByRole("heading", { name: "Complete Care Task" })).toBeVisible();
    await careDialog.getByLabel("Care notes").fill("E2E warm home visit and prayer together.");
    await careDialog.getByRole("button", { name: "Complete care task", exact: true }).click();
    await expect(careDialog.getByRole("alert")).toContainText("Demo records are read-only.");
    await careDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(careDialog).toBeHidden();

    // Switch to Care history, verify Completed care table, filter by Outcome, search, and open CareDrilldown
    await page.getByRole("button", { name: /^Care history/ }).click();
    await expect(page.getByRole("heading", { name: "Completed care", exact: true })).toBeVisible();

    const firstRow = page.locator("tbody tr").first();
    await expect(firstRow).toBeVisible();
    const rowPerson = (await firstRow.locator("td").nth(1).innerText()).trim();
    expect(rowPerson.length).toBeGreaterThan(0);

    await page.getByLabel("Outcome", { exact: true }).selectOption("welcomed_encouraged");
    await page.getByLabel("Outcome", { exact: true }).selectOption("all");

    const searchBox = page.getByLabel("Search table");
    await searchBox.fill(rowPerson.split(" ")[0]);
    const matchingRow = page.locator("tbody tr").filter({ hasText: rowPerson.split(" ")[0] }).first();
    await expect(matchingRow).toBeVisible();

    // Open row drilldown and verify details dialog renders
    await matchingRow.click();
    const drilldown = page.getByRole("dialog");
    await expect(drilldown).toBeVisible();
    await expect(drilldown).toContainText(rowPerson.split(" ")[0]);
  });

  test("corrects a saved pastoral care visit in-place without duplicating care records or tasks", async ({ page }) => {
    await page.goto("/tests/browser/task04/?fixture=visitation-edit");
    await expect(page.getByRole("heading", { name: "Task 04 isolated workflow checks" })).toBeVisible();

    // Log an initial pastoral care visit with a linked follow-up task
    await page.getByRole("button", { name: "Log care", exact: true }).click();
    const careDialog = page.getByRole("dialog", { name: "Log Pastoral Care" });
    await careDialog.getByRole("button", { name: /Care leader/ }).click();
    await careDialog.getByPlaceholder("Search leaders…").fill("Browser Leader");
    await careDialog.getByRole("button", { name: "Browser Leader", exact: true }).click();
    await careDialog.getByLabel("Interaction date").fill("2026-08-03");
    await careDialog.getByRole("checkbox", { name: /Create a next action/ }).check();
    await careDialog.getByLabel("Next action due").fill("2026-08-05");
    await careDialog.getByLabel("Care notes").fill("Initial pastoral visit summary.");
    await careDialog.getByRole("button", { name: "Log care", exact: true }).click();
    await expect(careDialog).toBeHidden();

    const results = page.getByLabel("Saved results");
    await expect(results).toContainText("Care interactions: 1 · History entries: 1 · Open care tasks: 1");
    await expect(results).toContainText("History 2026-08-03: Initial pastoral visit summary.");

    // Edit/correct the saved visit and verify it updates the existing visit & history in place
    await page.getByRole("button", { name: "Correct care", exact: true }).click();
    const editDialog = page.getByRole("dialog");
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByLabel("Care notes")).toHaveValue("Initial pastoral visit summary.");
    await editDialog.getByLabel("Care notes").fill("Updated pastoral visit summary after review.");
    await editDialog.getByRole("button", { name: /Save|Update/i }).click();
    await expect(editDialog).toBeHidden();

    await expect(results).toContainText("Care interactions: 1 · History entries: 1 · Open care tasks: 1");
    await expect(results).toContainText("History 2026-08-03: Updated pastoral visit summary after review.");
  });
});
