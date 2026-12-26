import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { writable } from "svelte/store";
import { getFunctionName } from "convex/server";
import { session } from "$lib/auth/session.js";

const client = vi.hoisted(() => ({ query: vi.fn(), mutation: vi.fn() }));
const reads = vi.hoisted(() => ({ meetings: vi.fn(), people: vi.fn() }));
vi.mock("$app/navigation", () => ({ goto: vi.fn(), replaceState: vi.fn(), beforeNavigate: vi.fn(), afterNavigate: vi.fn() }));
vi.mock("$lib/components/layout/DashboardLayout.svelte", async () => ({ default: (await import("../pipeline/TestLayout.svelte")).default }));
vi.mock("$lib/auth/session.js", () => ({ session: writable(null) }));
vi.mock("$lib/convex.js", () => ({ isDemoMode: () => false, getConvexHttpClient: () => client }));
vi.mock("$lib/services/meetingsService.js", () => ({ getAll: reads.meetings }));
vi.mock("$lib/services/peopleService.js", () => ({ getAll: reads.people }));

beforeEach(() => {
  client.query.mockResolvedValue([]);
  client.mutation.mockResolvedValue({ created: 0 });
  reads.meetings.mockResolvedValue({ data: [] });
  reads.people.mockResolvedValue({ data: [] });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const add = "Add missing default programmes";
async function openSetup(role) {
  session.set({ status: role === "demo" ? "demo" : "authenticated", user: { role } });
  const { default: Page } = await import("./+page.svelte");
  const view = render(Page);
  await fireEvent.click(view.getByRole("button", { name: "Meeting setup" }));
  await view.findByText("Meeting programmes");
  return view;
}

it("reads each list once even on an empty site and runs setup only on request", async () => {
  const view = await openSetup("owner");
  expect(client.mutation.mock.calls.length).toBe(0);
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(getFunctionName(client.query.mock.calls[0][0])).toBe("meetingPrograms:getAll");
  expect(reads.meetings).toHaveBeenCalledTimes(1);
  expect(reads.people).toHaveBeenCalledTimes(1);
  const pending = Promise.withResolvers();
  client.mutation.mockReturnValueOnce(pending.promise);
  const button = view.getByRole("button", { name: add });
  await fireEvent.click(button);
  expect(button).toBeDisabled();
  await fireEvent.click(button);
  pending.resolve({ created: 0 });
  await view.findByText(/No default programmes were missing/);
  expect(client.mutation).toHaveBeenCalledTimes(1);
  expect(getFunctionName(client.mutation.mock.calls[0][0])).toBe("meetingPrograms:ensureDefaults");
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(reads.meetings).toHaveBeenCalledTimes(1);
});

it("lets an admin retry and shows the new programme after creation", async () => {
  const view = await openSetup("admin");
  client.mutation.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ created: 1 });
  await fireEvent.click(view.getByRole("button", { name: add }));
  await view.findByText(/Could not add default programmes/);
  expect(client.query).toHaveBeenCalledTimes(1);
  client.query.mockResolvedValueOnce([{ _id: "p1", name: "Eastside", active: true, meeting_type: "bacenta" }]);
  await fireEvent.click(view.getByRole("button", { name: add }));
  await waitFor(() => expect(view.getByText("Eastside")).toBeInTheDocument());
  expect(client.query).toHaveBeenCalledTimes(2);
  expect(client.mutation).toHaveBeenCalledTimes(2);
});

it.each(["leader", "demo"])("does not offer default setup to %s users", async role => {
  const view = await openSetup(role);
  expect(view.queryByRole("button", { name: add })).toBeNull();
  expect(client.mutation.mock.calls.length).toBe(0);
});
