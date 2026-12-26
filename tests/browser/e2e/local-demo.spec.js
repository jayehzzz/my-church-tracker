import { test, expect } from "@playwright/test";

test("the one-command demo uses sample people despite conflicting connection settings", async ({ page }) => {
  const origin = "http://127.0.0.1:5195";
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
  expect(external).toEqual([]);
});
