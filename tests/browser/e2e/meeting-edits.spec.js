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

test("moving a completed meeting preserves its dated roster and excuses", async ({ page }) => {
  const fixtureId = "programme-switch-" + Date.now();
  async function request(kind, name, args) {
    const response = await page.request.post("/__task04", { data: { fixtureId, kind, name, args } });
    const result = await response.json();
    expect(result.error).toBeFalsy();
    return result.data;
  }
  const { ids } = await request("state");
  const programme = (name, person) => request("mutation", "meetingPrograms:create", {
    name, code: name.toLowerCase(), category: "bacenta", meeting_type: "bacenta",
    default_format: "in_person", member_ids: [person],
  });
  const east = await programme("Eastside", ids.person);
  const west = await programme("Westside", ids.leader);
  const meeting = await request("mutation", "meetings:record", {
    meeting_date: "2026-08-05", meeting_type: "bacenta", program_id: east._id,
    markComplete: true, attendanceData: [{ person_id: ids.person, status: "excused" }],
  });

  await page.goto("/tests/browser/task04/?fixture=" + fixtureId);
  await page.getByRole("button", { name: "Edit saved meeting" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Meeting details/ }).click();
  await dialog.getByText("Eastside", { exact: true }).click();
  await dialog.getByText("Westside", { exact: true }).click();
  await dialog.getByRole("button", { name: /2. Attendance/ }).click();
  await expect(dialog.getByRole("button", { name: "Excused ✓" })).toBeVisible();
  await dialog.getByRole("button", { name: "Save attendance" }).click();
  await expect(dialog).toBeHidden();
  const saved = await request("query", "meetings:getForEdit", { id: meeting._id });
  expect(saved.meeting.program_id).toBe(west._id);
  expect(saved.expectedIds).toEqual([ids.person]);
  expect(saved.attendanceData).toEqual([expect.objectContaining({ person_id: ids.person, status: "excused" })]);
});
