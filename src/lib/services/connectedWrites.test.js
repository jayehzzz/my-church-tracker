import { afterEach, describe, expect, it, vi } from "vitest";
import { getConvexHttpClient, isDemoMode } from "$lib/convex.js";
import { record } from "./servicesService.js";
import { mergeReviewed } from "./peopleService.js";
import { create, update, remove } from "./visitationsService.js";

vi.mock("$lib/convex.js", () => ({
  getConvexClient: vi.fn(),
  getConvexHttpClient: vi.fn(),
  isDemoMode: vi.fn(),
  unavailableError: () => new Error("Backend unavailable"),
}));

const valid = "synthetic-person-12345";
const mutation = vi.fn();
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe.each([
  ["record attendance", id => record({ id, attendanceData: [] })],
  ["create a visit", id => create({ person_id: id, visited_by_id: valid })],
  ["edit a visit", id => update(id, { notes: "Revised" })],
  ["remove a visit", id => remove(id)],
])("%s", (_, write) => {
  it("stops before contacting the backend in demo mode", async () => {
    isDemoMode.mockReturnValue(true);
    getConvexHttpClient.mockReturnValue({ mutation });
    expect((await write(valid)).error.message).toMatch(/read-only/);
    expect(getConvexHttpClient).not.toHaveBeenCalled();
  });

  it("reports an unavailable client without substituting a demo write", async () => {
    getConvexHttpClient.mockReturnValue(null);
    expect((await write(valid)).error.message).toBe("Backend unavailable");
    expect(mutation).not.toHaveBeenCalled();
  });

  it("rejects a mock identifier even with a configured client", async () => {
    getConvexHttpClient.mockReturnValue({ mutation });
    expect((await write("mock-not-a-real-id")).error.message).toBe("Backend unavailable");
    expect(mutation).not.toHaveBeenCalled();
  });

  it("submits one valid request and releases its timer after success", async () => {
    vi.useFakeTimers();
    getConvexHttpClient.mockReturnValue({ mutation });
    mutation.mockResolvedValue({ _id: valid });
    expect((await write(valid)).error).toBeNull();
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("submits the linked record counts shown in the merge preview", async () => {
  getConvexHttpClient.mockReturnValue({ mutation });
  mutation.mockResolvedValue({ archived: true });
  const relationshipCounts = { attendance: 1, guestInvitations: 0 };
  const result = await mergeReviewed({
    source: { id: "duplicate" }, target: { id: valid },
    sourceUpdatedAt: "2026-09-01", targetUpdatedAt: "2026-09-02", relationshipCounts,
  });
  expect(result.error).toBeNull();
  expect(mutation).toHaveBeenCalledWith(expect.anything(), {
    sourceId: "duplicate", targetId: valid, sourceUpdatedAt: "2026-09-01", targetUpdatedAt: "2026-09-02",
    expectedRelationshipCounts: relationshipCounts,
  });
});

it("keeps the visit timeout distinguishable from other errors and leaves the late write alone", async () => {
  vi.useFakeTimers();
  getConvexHttpClient.mockReturnValue({ mutation });
  const delayed = Promise.withResolvers();
  mutation.mockReturnValue(delayed.promise);
  const request = create({ person_id: valid, request_id: "one-visit" });
  await vi.advanceTimersByTimeAsync(4999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await request).error.name).toBe("TimeoutError");
  delayed.resolve({ _id: valid });
  await delayed.promise;
  expect(mutation).toHaveBeenCalledTimes(1);
});

it("leaves a rejected request's error intact and releases the timer", async () => {
  vi.useFakeTimers();
  getConvexHttpClient.mockReturnValue({ mutation });
  const failure = new Error("Rejected by the server");
  mutation.mockRejectedValue(failure);
  expect((await update(valid, { notes: "" })).error).toBe(failure);
  expect(mutation).toHaveBeenCalledWith(expect.anything(), { id: valid, notes: "" });
  expect(vi.getTimerCount()).toBe(0);
});
