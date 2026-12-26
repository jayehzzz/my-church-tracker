import { expect, test } from "@playwright/test";

test("a second meeting editor keeps their draft and cannot undo a check-in", async ({ page, context }) => {
  const url = "/tests/browser/task04/?fixture=meeting-edits-" + Date.now();
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  await page.goto(url);
  await button(page, "Record meeting").click();
  const create = page.getByRole("dialog", { name: "Record meeting attendance" });
  await create.getByLabel(/Event name/).fill("Training");
  await create.getByLabel(/Meeting date/).fill("2026-08-05");
  await button(create, "Save attendance").click();
  await expect(page.getByText("Meeting 2026-08-05: total 0, unnamed 0")).toBeVisible();

  const second = await context.newPage();
  await second.setViewportSize({ width: 390, height: 844 });
  await second.goto(url);
  async function edit(tab) {
    await button(tab, "Edit saved meeting").click();
    const dialog = tab.getByRole("dialog", { name: "Edit meeting attendance" });
    await expect(dialog.getByLabel("Unnamed non-members")).toBeVisible();
    return dialog;
  }
  const first = await edit(page);
  const stale = await edit(second);
  await stale.getByLabel("Unnamed non-members").fill("3");
  const guest = dialog => dialog.getByRole("checkbox", { name: /Browser Guest/ });
  await guest(first).check();
  await button(first, "Save attendance").click();
  await expect(page.getByText("Meeting 2026-08-05: total 1, unnamed 0")).toBeVisible();
  await button(stale, "Save attendance").click();
  await expect(stale.getByRole("alert")).toContainText(/meeting changed.*reopen/i);
  await expect(stale.getByLabel("Unnamed non-members")).toHaveValue("3");
  await expect(guest(stale)).not.toBeChecked();

  second.once("dialog", dialog => dialog.accept());
  await button(stale, "Cancel").click();
  // Reopen from the stale list without refreshing it.
  const fresh = await edit(second);
  await expect(guest(fresh)).toBeChecked();
  await expect(fresh.getByLabel("Unnamed non-members")).toHaveValue("0");
  await fresh.getByLabel("Unnamed non-members").fill("3");
  await button(fresh, "Save attendance").click();
  await expect(second.getByText("Meeting 2026-08-05: total 4, unnamed 3")).toBeVisible();
  await second.close();
});
