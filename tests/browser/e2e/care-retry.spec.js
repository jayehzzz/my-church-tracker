import { expect, test } from "@playwright/test";

test("a late care save keeps edited notes on the same visit after reopening", async ({ page }) => {
  await page.goto("/tests/browser/task04/?fixture=care-retry");
  const log = page.getByRole("button", { name: "Log care", exact: true });
  await log.click();
  const dialog = page.getByRole("dialog", { name: "Log Pastoral Care" });
  await dialog.getByRole("button", { name: /Care leader/ }).click();
  await dialog.getByPlaceholder("Search leaders…").fill("Browser Leader");
  await dialog.getByRole("button", { name: "Browser Leader", exact: true }).click();
  await dialog.getByLabel("Interaction date").fill("2026-08-03");
  await dialog.getByRole("checkbox", { name: /Create a next action/ }).check();
  await dialog.getByLabel("Next action due").fill("2026-08-04");
  await dialog.getByLabel("Care notes").fill("Initial note");

  // Commit the first mutation but hold its reply past the real client timeout.
  const requests = [];
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route("**/__task04", async route => {
    const body = route.request().postDataJSON();
    if (body.name !== "visitations:create") return route.continue();
    requests.push(body.args.request_id);
    const response = await route.fetch();
    if (requests.length === 1) await delayed;
    await route.fulfill({ response });
  });
  await dialog.getByRole("button", { name: "Log care", exact: true }).click();
  try {
    await expect(dialog.getByText(/save timed out/i)).toBeVisible({ timeout: 9000 });
  } finally {
    release();
  }
  await dialog.getByLabel("Care notes").fill("Corrected note");
  await dialog.getByRole("button", { name: "Close modal" }).click();
  await expect(dialog).toBeHidden();
  await log.click();
  await expect(dialog.getByLabel("Care notes")).toHaveValue("Corrected note");
  await dialog.getByRole("button", { name: "Retry save" }).click();
  await expect(dialog).toBeHidden();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBeTruthy();
  expect(requests[1]).toBe(requests[0]);
  const results = page.getByLabel("Saved results");
  await expect(results).toContainText("History 2026-08-03: Corrected note");
  await expect(results).toContainText("Care interactions: 1 · History entries: 1 · Open care tasks: 1");
  await page.getByRole("button", { name: "Correct care" }).click();
  await expect(page.getByLabel("Care notes")).toHaveValue("Corrected note");
});
