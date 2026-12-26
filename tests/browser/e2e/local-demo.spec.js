import { test, expect } from "@playwright/test";

test("existing demo meetings show the saved attendance and details without allowing a save", async ({ page }) => {
  await page.goto("http://127.0.0.1:5196/meetings");
  await page.getByRole("button", { name: /^Attendance(?:\s+\d+)?$/ }).first().click();
  const row = page.locator("article").filter({ has: page.getByRole("button", { name: "Edit attendance" }) }).first();
  const total = await row.locator("p.text-2xl").innerText();
  await row.getByRole("button", { name: "Edit attendance" }).click();
  const form = page.getByRole("dialog", { name: "Edit meeting attendance" });
  await expect(form.getByText(total + " total attendance", { exact: true })).toBeVisible();
  await expect(form.getByRole("button", { name: "Save attendance" })).toBeDisabled();
  await form.getByRole("button", { name: /Meeting details/ }).click();
  await expect(form.getByLabel("Meeting date")).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
});

test("the one-command demo uses sample people despite conflicting connection settings", async ({ page }) => {
  const origin = "http://127.0.0.1:5196";
  const external = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    external.push(url.hostname);
    return route.abort();
  });
  page.on("websocket", socket => {
    if (new URL(socket.url()).host !== new URL(origin).host) external.push("remote socket");
  });
  await page.goto(origin + "/people");
  await expect(page.getByText(/Demo mode: sample people/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "People", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add Person", exact: true }).click();
  await page.getByRole("button", { name: /Add optional profile details/ }).click();
  await expect(page.getByText(/Address search and map checks are off in demo mode/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Search addresses" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Check map location" })).toHaveCount(0);
  await page.getByLabel("House number & street").fill("12 Fictional Fixture Lane");
  const lookups = await page.evaluate(async () => {
    const { geocodeAddress, searchAddressCandidates } = await import("/src/lib/services/geocodingService.js");
    return [await searchAddressCandidates("12 Fictional Fixture Lane"), await geocodeAddress("12 Fictional Fixture Lane")];
  });
  expect(lookups).toEqual([[], null]);
  await page.goto(origin + "/people?view=map");
  await expect(page.getByText("External maps are off in demo mode")).toBeVisible();
  await expect(page.getByRole("link", { name: /Google Maps|Waze/ })).toHaveCount(0);
  expect(external).toEqual([]);
});
