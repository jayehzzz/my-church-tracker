import { beforeEach, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { addAttendee, getForEdit, syncAttendance } from "./meetingsService.js";

const client = vi.hoisted(() => ({ query: vi.fn(), mutation: vi.fn() }));
vi.mock("$lib/convex.js", () => ({
  getConvexHttpClient: () => client,
  isDemoMode: () => false,
  unavailableError: () => new Error("Unavailable"),
}));
const meetingId = "practice-meeting-001";

beforeEach(() => vi.resetAllMocks());

it("passes the original edit version to a full replacement without refreshing it on save", async () => {
  client.query.mockResolvedValue({ version: "opened" });
  const { data } = await getForEdit(meetingId);
  const conflict = new Error("This meeting changed");
  client.mutation.mockRejectedValue(conflict);
  expect(await syncAttendance(meetingId, [], 2, false, data.version)).toEqual({ data: null, error: conflict });
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.mutation).toHaveBeenCalledTimes(1);
  const [operation, args] = client.mutation.mock.calls[0];
  expect(getFunctionName(operation)).toBe("meetings:syncAttendance");
  expect(args).toEqual({ meetingId, attendanceData: [], unnamedGuestsCount: 2, markComplete: false, expectedRegisterVersion: "opened" });
});

it("adds one attendee without replacing other rows or resetting guest totals", async () => {
  client.mutation.mockResolvedValue({ person_id: "person" });
  expect((await addAttendee(meetingId, "person")).error).toBeNull();
  expect(client.query).not.toHaveBeenCalled();
  const [operation, args] = client.mutation.mock.calls[0];
  expect(getFunctionName(operation)).toBe("meetings:addAttendee");
  expect(args).toEqual({ meetingId, personId: "person" });
});
