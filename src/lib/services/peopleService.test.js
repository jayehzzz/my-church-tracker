import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { getConvexHttpClient, isDemoMode } from "$lib/convex.js";
import { mockEvangelismContacts, mockPeople } from "$lib/data/mockData.js";
import * as peopleService from "./peopleService.js";
import {
  formatJourneyStatus,
  formatLeadershipRole,
  normalizeJourneyStatus,
  preparePersonPayload,
} from "./peopleService.js";

vi.mock("$lib/convex.js", () => ({
  getConvexHttpClient: vi.fn(),
  isDemoMode: vi.fn(() => false),
  unavailableError: () => new Error("Backend unavailable"),
}));

const validId = "synthetic-person-123456";
const client = { query: vi.fn(), mutation: vi.fn() };
let peopleSnapshot;
let contactsSnapshot;

beforeEach(() => {
  peopleSnapshot = mockPeople.map((p) => ({
    ...p,
    discipleship_reviews: p.discipleship_reviews ? p.discipleship_reviews.map((r) => ({ ...r })) : undefined,
    growth_agreements: p.growth_agreements ? p.growth_agreements.map((a) => ({ ...a })) : undefined,
    growth_agreement_reviews: p.growth_agreement_reviews ? p.growth_agreement_reviews.map((r) => ({ ...r })) : undefined,
  }));
  contactsSnapshot = mockEvangelismContacts.map((c) => ({ ...c }));
  isDemoMode.mockReturnValue(false);
  getConvexHttpClient.mockReturnValue(client);
});

afterEach(() => {
  mockPeople.splice(0, mockPeople.length, ...peopleSnapshot);
  mockEvangelismContacts.splice(0, mockEvangelismContacts.length, ...contactsSnapshot);
  vi.resetAllMocks();
});

describe("person payloads", () => {
  it("keeps a complete address when creating a person", () => {
    expect(preparePersonPayload({
      first_name: " Ada ", last_name: " Lovelace ", address: " 12 St James's Square ",
      city: " London ", state: " Greater London ", zip_code: " SW1Y 4LB ",
    })).toMatchObject({
      first_name: "Ada", last_name: "Lovelace", address: "12 St James's Square",
      city: "London", state: "Greater London", zip_code: "SW1Y 4LB",
    });
  });

  it("sends explicit clearing instructions without clearing omitted fields", () => {
    expect(preparePersonPayload({ email: "", city: null, first_name: "Ada" }, { forUpdate: true }))
      .toEqual({ first_name: "Ada", clear_fields: ["email", "city"] });
    expect(preparePersonPayload({ first_name: "Ada" }, { forUpdate: true }))
      .toEqual({ first_name: "Ada" });
  });
});

describe("people journey labels", () => {
  it("keeps outreach contacts distinct from guests and canonicalizes legacy visitors", () => {
    expect(normalizeJourneyStatus("visitor")).toBe("guest");
    expect(normalizeJourneyStatus("contact")).toBe("contact");
    expect(formatJourneyStatus("contact")).toBe("Outreach Contact");
    expect(formatJourneyStatus("guest")).toBe("Non-member");
    expect(formatJourneyStatus()).toBe("Not recorded");
  });

  it("formats leadership roles separately from journey status", () => {
    expect(formatLeadershipRole("bacenta_leader")).toBe("Bacenta Leader");
    expect(formatLeadershipRole("basonta_leader")).toBe("Basonta Leader");
    expect(formatLeadershipRole("no_role")).toBe("No leadership role");
  });
});

describe("peopleService live Convex operations and error propagation", () => {
  it("handles live getAll, getById, create, update, remove, findDuplicates, getByStatus, and development endpoints", async () => {
    client.query
      .mockResolvedValueOnce([{ _id: validId, member_status: "visitor" }])
      .mockResolvedValueOnce({ _id: validId, member_status: "member" })
      .mockResolvedValueOnce([{ id: validId }])
      .mockResolvedValueOnce([{ _id: validId, member_status: "leader" }])
      .mockResolvedValueOnce([{ person: { id: validId } }]);

    expect((await peopleService.getAll()).data[0]).toMatchObject({ id: validId, member_status: "guest" });
    expect((await peopleService.getById(validId)).data.id).toBe(validId);
    expect((await peopleService.findDuplicates({ email: "a@b.test" })).data).toEqual([{ id: validId }]);
    expect((await peopleService.getByStatus("leader")).data[0].member_status).toBe("leader");
    expect((await peopleService.getDevelopmentSummary([validId], { from: "2026-01-01", to: "2026-09-30" })).data)
      .toEqual([{ person: { id: validId } }]);

    client.mutation
      .mockResolvedValueOnce({ _id: validId, first_name: "Nia" })
      .mockResolvedValueOnce({ _id: validId, first_name: "Nia Updated" })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ _id: "agr-1", status: "in_progress" })
      .mockResolvedValueOnce({ _id: "rev-1", status: "completed" });

    expect((await peopleService.create({ first_name: " Nia " })).data.id).toBe(validId);
    expect((await peopleService.update(validId, { first_name: "Nia Updated", phone: "" })).data.first_name)
      .toBe("Nia Updated");
    expect(await peopleService.remove(validId)).toEqual({ error: null });

    const createdAgr = await peopleService.createGrowthAgreement(validId, {
      requestId: "req-1",
      action: "  Lead worship  ",
      agreedDate: "2026-09-01",
      notes: "  Encouraged  ",
    });
    expect(createdAgr.data._id).toBe("agr-1");
    expect(getFunctionName(client.mutation.mock.calls[3][0])).toBe("people:createGrowthAgreement");

    const reviewedAgr = await peopleService.reviewGrowthAgreement("agr-1", {
      requestId: "req-2",
      note: "  Completed smoothly  ",
      reviewDate: "2026-09-10",
      status: "completed",
    });
    expect(reviewedAgr.data._id).toBe("rev-1");
    expect(getFunctionName(client.mutation.mock.calls[4][0])).toBe("people:reviewGrowthAgreement");
  });

  it("propagates live backend errors without falling back to demo data outside demo mode", async () => {
    const err = new Error("Forbidden");
    client.query.mockRejectedValue(err);
    client.mutation.mockRejectedValue(err);

    expect(await peopleService.getAll()).toEqual({ data: null, error: err });
    expect(await peopleService.getById(validId)).toEqual({ data: null, error: err });
    expect(await peopleService.create({ first_name: "Nia" })).toEqual({ data: null, error: err });
    expect(await peopleService.update(validId, { first_name: "Nia" })).toEqual({ data: null, error: err });
    expect(await peopleService.remove(validId)).toEqual({ error: err });
    expect(await peopleService.archive(validId)).toEqual({ data: null, error: err });
    expect(await peopleService.findDuplicates({ phone: "07700" })).toEqual({ data: null, error: err });
    expect(await peopleService.getMergePreview("a", "b")).toEqual({ data: null, error: err });
    expect(await peopleService.mergeReviewed({ source: { id: "a" }, target: { id: "b" } }))
      .toEqual({ data: null, error: err });
    expect(await peopleService.getByStatus("member")).toEqual({ data: null, error: err });
    expect(await peopleService.search("Nia")).toEqual({ data: null, error: err });
    expect(await peopleService.getCollectors(validId)).toEqual({ data: null, error: err });
    expect(await peopleService.setCollectors(validId, [])).toEqual({ data: null, error: err });
    expect(await peopleService.addDiscipleshipReview(validId, {
      focus: "Prayer", understanding: "Good", next_step: "Next", conversation_date: "2026-09-01",
    })).toEqual({ data: null, error: err });
    expect(await peopleService.getDevelopmentSummary([validId])).toEqual({ data: null, error: err });
    expect(await peopleService.createGrowthAgreement(validId, {
      requestId: "r1", action: "Read", agreedDate: "2026-09-01",
    })).toEqual({ data: null, error: err });
    expect(await peopleService.reviewGrowthAgreement("agr-1", {
      requestId: "r2", note: "Done", reviewDate: "2026-09-02", status: "completed",
    })).toEqual({ data: null, error: err });
  });

  it("falls back to demo people on getAll error when isDemoMode is true and fails closed on disconnected mutations", async () => {
    isDemoMode.mockReturnValue(true);
    client.query.mockRejectedValueOnce(new Error("Offline"));
    const res = await peopleService.getAll();
    expect(res.error).toBeNull();
    expect(res.data.length).toBe(mockPeople.length);

    isDemoMode.mockReturnValue(false);
    getConvexHttpClient.mockReturnValue(null);
    expect((await peopleService.getById(validId)).error.message).toBe("Backend unavailable");
    expect((await peopleService.create({ first_name: "Nia" })).error.message).toBe("Backend unavailable");
    expect((await peopleService.update(validId, { first_name: "Nia" })).error.message).toBe("Backend unavailable");
    expect((await peopleService.remove(validId)).error.message).toBe("Backend unavailable");
    expect((await peopleService.addDiscipleshipReview(validId, {
      focus: "Prayer", understanding: "Good", next_step: "Next", conversation_date: "2026-09-01",
    })).error.message).toBe("Backend unavailable");
    expect((await peopleService.getDevelopmentSummary([validId])).error.message).toBe("Backend unavailable");
    expect((await peopleService.createGrowthAgreement(validId, {
      requestId: "r1", action: "Read", agreedDate: "2026-09-01",
    })).error.message).toBe("Backend unavailable");
    expect((await peopleService.reviewGrowthAgreement("agr-1", {
      requestId: "r2", note: "Done", reviewDate: "2026-09-02", status: "completed",
    })).error.message).toBe("Backend unavailable");
  });
});

describe("peopleService demo mode workflows", () => {
  beforeEach(() => {
    getConvexHttpClient.mockReturnValue(null);
    isDemoMode.mockReturnValue(true);
  });

  it("supports demo CRUD, archiving, evangelism-contact updates, status/search queries, reviews, and growth agreements", async () => {
    const all = await peopleService.getAll();
    expect(all.data.length).toBeGreaterThan(0);

    // Create, read, update with clear_fields, and archive
    const created = await peopleService.create({
      first_name: "Demo",
      last_name: "Believer",
      email: "demo@example.test",
      member_status: "visitor",
    });
    expect(created.data.member_status).toBe("guest");
    expect((await peopleService.getById(created.data.id)).data.first_name).toBe("Demo");
    expect((await peopleService.getById("missing-person")).data).toBeNull();

    const updated = await peopleService.update(created.data.id, { email: "", city: "Bristol" });
    expect(updated.data.email).toBeUndefined();
    expect(updated.data.city).toBe("Bristol");

    // Update a mockEvangelismContact-only record through peopleService.update
    const evgOnlyId = "evg-only-synthetic-1";
    mockEvangelismContacts.push({
      id: evgOnlyId,
      first_name: "Outreach",
      last_name: "Contact",
      email: "old@example.test",
      notes: "Original",
      member_status: "contact",
    });
    const updatedContact = await peopleService.update(evgOnlyId, { notes: "Updated via people", email: "" });
    expect(updatedContact.error).toBeNull();
    expect(mockEvangelismContacts.find((c) => c.id === evgOnlyId)).toMatchObject({ notes: "Updated via people" });
    expect(mockEvangelismContacts.find((c) => c.id === evgOnlyId).email).toBeUndefined();
    expect((await peopleService.update("does-not-exist", { city: "Bath" })).error.message).toMatch(/not found/i);

    // Filter by status (canonicalizing visitor -> guest) and search
    const guests = await peopleService.getByStatus("visitor");
    expect(guests.data.some((p) => p.id === created.data.id)).toBe(true);

    const found = await peopleService.search("Believer");
    expect(found.data.some((p) => p.id === created.data.id)).toBe(true);

    // Discipleship review
    const reviewed = await peopleService.addDiscipleshipReview(created.data.id, {
      focus: "Bible reading",
      understanding: "  Steady  ",
      next_step: "  Finish Mark  ",
      conversation_date: "2026-09-01",
    });
    expect(reviewed.data.discipleship_reviews).toHaveLength(1);
    expect((await peopleService.addDiscipleshipReview("missing-id", {
      focus: "Bible", understanding: "ok", next_step: "go", conversation_date: "2026-09-01",
    })).error.message).toMatch(/not found/i);

    // Growth agreement create + idempotency + review + idempotency
    const agr = await peopleService.createGrowthAgreement(created.data.id, {
      requestId: "req-agr-1",
      action: "  Attend midweek prayer  ",
      agreedDate: "2026-09-01",
      nextReviewDate: "2026-09-15",
    });
    expect(agr.data.status).toBe("in_progress");
    const agrDup = await peopleService.createGrowthAgreement(created.data.id, {
      requestId: "req-agr-1",
      action: "Attend midweek prayer",
      agreedDate: "2026-09-01",
    });
    expect(agrDup.data._id).toBe(agr.data._id);
    expect((await peopleService.createGrowthAgreement("missing-id", {
      requestId: "x", action: "a", agreedDate: "2026-09-01",
    })).error.message).toMatch(/not found/i);

    const agrRev = await peopleService.reviewGrowthAgreement(agr.data._id, {
      requestId: "req-rev-1",
      note: "  Attended twice  ",
      reviewDate: "2026-09-15",
      nextReviewDate: "2026-09-29",
      status: "completed",
    });
    expect(agrRev.data.status).toBe("completed");
    const agrRevDup = await peopleService.reviewGrowthAgreement(agr.data._id, {
      requestId: "req-rev-1",
      note: "Attended twice",
      reviewDate: "2026-09-15",
      status: "completed",
    });
    expect(agrRevDup.data._id).toBe(agrRev.data._id);
    expect((await peopleService.reviewGrowthAgreement("missing-agr", {
      requestId: "y", note: "n", reviewDate: "2026-09-15", status: "completed",
    })).error.message).toMatch(/not found/i);

    // Development summary for existing person vs missing person
    const summary = await peopleService.getDevelopmentSummary([mockPeople[0].id]);
    expect(summary.error).toBeNull();
    expect(summary.data).toHaveLength(1);
    expect(summary.data[0].person.id).toBe(mockPeople[0].id);
    expect((await peopleService.getDevelopmentSummary(["missing-id"])).error.message).toMatch(/not found/i);

    // Archive and remove
    const archived = await peopleService.archive(created.data.id);
    expect(archived.data.member_status).toBe("archived");
    expect(await peopleService.remove(created.data.id)).toEqual({ error: null });
    expect(await peopleService.remove(evgOnlyId)).toEqual({ error: null });
  });
});
