import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { getConvexHttpClient, isDemoMode } from "$lib/convex.js";
import { mockEvangelismContacts } from "$lib/data/mockData.js";
import * as followUpCrmService from "./followUpCrmService.js";
import * as evangelismService from "./evangelismService.js";

vi.mock("$lib/convex.js", () => ({
  getConvexHttpClient: vi.fn(),
  isDemoMode: vi.fn(() => false),
  unavailableError: () => new Error("Backend unavailable"),
}));

vi.mock("./followUpCrmService.js", () => ({
  captureLocalEvangelismContact: vi.fn(async () => ({ error: null })),
}));

const validId = "synthetic-evg-123456";
const validInviterId = "synthetic-inv-123456";
const client = { query: vi.fn(), mutation: vi.fn() };
let contactsSnapshot;

beforeEach(() => {
  contactsSnapshot = mockEvangelismContacts.map((row) => ({ ...row }));
  isDemoMode.mockReturnValue(false);
  getConvexHttpClient.mockReturnValue(client);
});

afterEach(() => {
  mockEvangelismContacts.splice(0, mockEvangelismContacts.length, ...contactsSnapshot);
  vi.resetAllMocks();
});

describe("evangelismService (live Convex client and status normalization)", () => {
  it("normalizes legacy fields on mapDoc across getAll and getById", async () => {
    client.query.mockResolvedValueOnce([
      { _id: validId, converted: true, conversion_date: "2026-08-01", salvation_decision: true, contact_date: "2026-07-20" },
      { _id: `${validId}2`, attended_church: true },
      { _id: `${validId}3` },
      { _id: `${validId}4`, status: "leader", membership_date: "2025-01-01" },
    ]);

    const res = await evangelismService.getAll();
    expect(res.error).toBeNull();
    expect(getFunctionName(client.query.mock.calls[0][0])).toBe("evangelism:getAll");
    expect(res.data[0]).toMatchObject({
      id: validId,
      member_status: "member",
      membership_date: "2026-08-01",
      outreach_salvation_decision: true,
      outreach_salvation_date: "2026-07-20",
    });
    expect(res.data[1].member_status).toBe("guest");
    expect(res.data[2].member_status).toBe("contact");
    expect(res.data[3]).toMatchObject({ member_status: "leader", membership_date: "2025-01-01" });

    client.query.mockResolvedValueOnce(null);
    expect(await evangelismService.getById(validId)).toEqual({ data: null, error: null });
  });

  it("forwards live queries, mutations, and deprecated aliases and propagates errors", async () => {
    client.mutation
      .mockResolvedValueOnce({ _id: validId, first_name: "Nia" })
      .mockResolvedValueOnce({ _id: validId, response: "interested" })
      .mockResolvedValueOnce({ _id: validId, member_status: "member" })
      .mockResolvedValueOnce({ _id: validId, member_status: "member" });

    expect((await evangelismService.create({ first_name: "Nia" })).data.id).toBe(validId);
    expect((await evangelismService.update(validId, { response: "interested" })).data.response).toBe("interested");
    expect((await evangelismService.markAsJoinedChurch(validId)).data.member_status).toBe("member");
    expect((await evangelismService.markAsConverted(validId)).data.member_status).toBe("member");

    client.query
      .mockResolvedValueOnce([{ _id: validId, response: "interested" }])
      .mockResolvedValueOnce([{ _id: validId }])
      .mockResolvedValueOnce([{ _id: validId, member_status: "member" }])
      .mockResolvedValueOnce([{ _id: validId, member_status: "member" }])
      .mockResolvedValueOnce([{ _id: validId, contact_date: "2026-09-05" }])
      .mockResolvedValueOnce([{ _id: validId, invited_by_id: validInviterId }]);

    expect((await evangelismService.getByResponse("interested")).data).toHaveLength(1);
    expect((await evangelismService.getRequiringFollowUp()).data).toHaveLength(1);
    expect((await evangelismService.getJoinedChurch()).data).toHaveLength(1);
    expect((await evangelismService.getConverted()).data).toHaveLength(1);
    expect((await evangelismService.getByDateRange("2026-09-01", "2026-09-30")).data).toHaveLength(1);
    expect((await evangelismService.getByInviter(validInviterId)).data).toHaveLength(1);

    const err = new Error("Forbidden");
    client.query.mockRejectedValue(err);
    client.mutation.mockRejectedValue(err);

    expect(await evangelismService.getAll()).toEqual({ data: null, error: err });
    expect(await evangelismService.getById(validId)).toEqual({ data: null, error: err });
    expect(await evangelismService.create({})).toEqual({ data: null, error: err });
    expect(await evangelismService.update(validId, {})).toEqual({ data: null, error: err });
    expect(await evangelismService.getByResponse("interested")).toEqual({ data: null, error: err });
    expect(await evangelismService.getRequiringFollowUp()).toEqual({ data: null, error: err });
    expect(await evangelismService.getJoinedChurch()).toEqual({ data: null, error: err });
    expect(await evangelismService.getByDateRange("2026-09-01", "2026-09-30")).toEqual({ data: null, error: err });
    expect(await evangelismService.markAsJoinedChurch(validId)).toEqual({ data: null, error: err });
    expect(await evangelismService.getByInviter(validInviterId)).toEqual({ data: null, error: err });
  });

  it("fails closed when disconnected or given non-Convex IDs outside demo mode", async () => {
    expect((await evangelismService.getById("mock-1")).error.message).toBe("Backend unavailable");
    expect((await evangelismService.getByInviter("short")).error.message).toBe("Backend unavailable");
    expect(client.query).not.toHaveBeenCalled();

    getConvexHttpClient.mockReturnValue(null);
    expect((await evangelismService.getAll()).error.message).toBe("Backend unavailable");
    expect((await evangelismService.create({})).error.message).toBe("Backend unavailable");
    expect((await evangelismService.update(validId, {})).error.message).toBe("Backend unavailable");
    expect((await evangelismService.getByResponse("interested")).error.message).toBe("Backend unavailable");
    expect((await evangelismService.getRequiringFollowUp()).error.message).toBe("Backend unavailable");
    expect((await evangelismService.getJoinedChurch()).error.message).toBe("Backend unavailable");
    expect((await evangelismService.getByDateRange("2026-09-01", "2026-09-30")).error.message).toBe("Backend unavailable");
    expect((await evangelismService.markAsJoinedChurch(validId)).error.message).toBe("Backend unavailable");
  });
});

describe("evangelismService (demo mode)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T12:00:00Z"));
    getConvexHttpClient.mockReturnValue(null);
    isDemoMode.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates, updates, queries, filters follow-up eligibility, and marks contacts as joined church", async () => {
    const initial = await evangelismService.getAll();
    expect(initial.error).toBeNull();
    expect(initial.data.length).toBeGreaterThan(0);

    const created = await evangelismService.create({
      first_name: "Demo",
      last_name: "Outreach",
      contact_date: "2026-09-10",
      invited_by_id: "inviter-demo-1",
    });
    expect(created.error).toBeNull();
    expect(created.data.response).toBe("not_assessed");
    expect(followUpCrmService.captureLocalEvangelismContact).toHaveBeenCalledTimes(1);

    expect((await evangelismService.getById(created.data.id)).data.first_name).toBe("Demo");
    expect((await evangelismService.getById("missing-id")).data).toBeNull();

    const updated = await evangelismService.update(created.data.id, { response: "interested" });
    expect(updated.data.response).toBe("interested");
    expect(updated.data.contact_category).toBe("interested");
    expect((await evangelismService.update("missing-id", { response: "interested" })).error.message).toMatch(/not found/i);

    const byResp = await evangelismService.getByResponse("interested");
    expect(byResp.data.some((c) => c.id === created.data.id)).toBe(true);

    const byRange = await evangelismService.getByDateRange("2026-09-01", "2026-09-15");
    expect(byRange.data.some((c) => c.id === created.data.id)).toBe(true);

    const byInviter = await evangelismService.getByInviter("inviter-demo-1");
    expect(byInviter.data.some((c) => c.id === created.data.id)).toBe(true);

    // Follow-up list includes active outreach contact, excludes paused/do_not_contact
    const needing = await evangelismService.getRequiringFollowUp();
    expect(needing.data.some((c) => c.id === created.data.id)).toBe(true);

    await evangelismService.update(created.data.id, { response: "do_not_contact" });
    const afterOptOut = await evangelismService.getRequiringFollowUp();
    expect(afterOptOut.data.some((c) => c.id === created.data.id)).toBe(false);

    // Mark as joined church
    const joined = await evangelismService.markAsJoinedChurch(created.data.id);
    expect(joined.data.member_status).toBe("member");
    expect(joined.data.membership_date).toBe("2026-09-15");

    const joinedList = await evangelismService.getJoinedChurch();
    expect(joinedList.data.some((c) => c.id === created.data.id)).toBe(true);

    expect((await evangelismService.markAsJoinedChurch("missing-id")).error.message).toMatch(/not found/i);
  });
});
