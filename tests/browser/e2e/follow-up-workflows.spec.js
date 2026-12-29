import { expect, test } from "@playwright/test";

const DEMO_ORIGIN = "http://127.0.0.1:5196";

test.describe("Follow-Up workflows (/pipeline)", () => {
  test("logs a call, moves a contact to Later, finds them in Later, and brings them back to This week", async ({ page }) => {
    await page.goto(`${DEMO_ORIGIN}/pipeline`);

    await expect(page.getByRole("heading", { name: "Follow-Up", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Expected Sunday", exact: true })).toHaveAttribute("aria-current", "page");

    // Switch to This week and toggle between List and Board layouts
    await page.getByRole("button", { name: "This week", exact: true }).click();
    await expect(page.getByRole("heading", { name: "This week", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByRole("button", { name: "List", exact: true }).click();

    // Open the first actionable task's Log call modal and capture the person's name
    const logCallButton = page.getByRole("button", { name: "Log call", exact: true }).first();
    await expect(logCallButton).toBeVisible();
    await logCallButton.click();

    const modal = page.getByRole("dialog");
    await expect(modal).toBeVisible();
    const headingText = await modal.getByRole("heading").first().innerText();
    const personName = headingText.replace(/^Log call —\s*/, "").trim();
    expect(personName.length).toBeGreaterThan(0);

    // Record outcome, method, note, and choose Move to Later (2 Weeks)
    await modal.getByLabel("Outcome").selectOption("positive_conversation");
    await modal.getByLabel("How").selectOption("whatsapp");
    await modal.getByLabel("Notes").fill("E2E check-in: travelling for work, review in two weeks.");
    await modal.getByRole("button", { name: /Move to Later/ }).click();
    await modal.getByRole("button", { name: /2 Weeks/ }).click();
    await modal.getByRole("button", { name: "Save", exact: true }).click();

    await expect(modal).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: /was moved to Later and returns on/ })).toBeVisible();

    // Verify the person appears on the Later tab, can be searched, and brought back to This week
    await page.getByRole("button", { name: "Later", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Later", exact: true })).toBeVisible();
    const laterSearch = page.getByPlaceholder("Search Later");
    await laterSearch.fill(personName);
    const laterRow = page.locator("section").filter({ has: page.getByRole("heading", { name: "Later", exact: true }) });
    await expect(laterRow).toContainText(personName);

    await laterRow.getByRole("button", { name: "Bring back this week", exact: true }).first().click();
    await expect(page.getByRole("status")).toContainText(personName);
  });

  test("filters by worker, opens ContactDrawer to schedule a next call, and navigates Workers and First timers tabs", async ({ page }) => {
    await page.goto(`${DEMO_ORIGIN}/pipeline`);
    await expect(page.getByRole("heading", { name: "Follow-Up", exact: true })).toBeVisible({ timeout: 15_000 });

    // Filter by a specific worker and clear back to Everyone
    const workerSelect = page.getByLabel("Worker");
    const optionCount = await workerSelect.locator("option").count();
    expect(optionCount).toBeGreaterThan(1);
    const secondOptionValue = await workerSelect.locator("option").nth(1).getAttribute("value");
    await workerSelect.selectOption(secondOptionValue);
    await expect(page.getByText(/Showing only .*’s people\./)).toBeVisible();
    await page.getByRole("button", { name: "Show everyone", exact: true }).click();
    await expect(page.getByText(/Showing only .*’s people\./)).toHaveCount(0);

    // Go to This week, open a person's ContactDrawer, then launch Log Call from the drawer
    await page.getByRole("button", { name: "This week", exact: true }).click();
    const firstLogButton = page.getByRole("button", { name: "Log call", exact: true }).first();
    await expect(firstLogButton).toBeVisible();

    // Click the person's name button inside the same row/card to open ContactDrawer
    const personRow = firstLogButton.locator("xpath=ancestor::div[.//button[@type='button']][2]");
    const personNameBtn = personRow.locator("button").first();
    await personNameBtn.click();

    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Sunday Commitments")).toBeVisible();
    await expect(drawer.getByText("Call History & Notes")).toBeVisible();

    // Click Log Call inside the drawer -> opens Log call modal -> schedule +4 Days
    await drawer.getByRole("button", { name: "Log Call", exact: true }).click();
    const callModal = page.getByRole("dialog");
    await expect(callModal.getByRole("heading", { name: /^Log call —/ })).toBeVisible();
    await callModal.getByRole("button", { name: /Plan the next call/ }).click();
    await callModal.getByRole("button", { name: /\+4 Days/ }).click();
    await callModal.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByRole("status").filter({ hasText: /has a call planned for/ })).toBeVisible();

    // Dismiss ContactDrawer if reopened after modal close, then verify Workers and First timers tabs render
    const closeDrawer = page.getByRole("button", { name: "Close drawer" });
    if (await closeDrawer.isVisible()) await closeDrawer.click();

    await page.getByRole("button", { name: "Workers", exact: true }).click();
    await expect(page.getByRole("button", { name: "Workers", exact: true })).toHaveAttribute("aria-current", "page");

    await page.getByRole("button", { name: "First timers", exact: true }).click();
    await expect(page.getByRole("button", { name: "First timers", exact: true })).toHaveAttribute("aria-current", "page");
  });
});
