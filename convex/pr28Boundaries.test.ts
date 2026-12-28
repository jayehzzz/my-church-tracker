import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import schema from "./schema";
import { api } from "./_generated/api";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stamp = "2026-09-20T10:00:00.000Z";

async function boundaryFixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const addPerson = (first_name: string, member_status = "guest") =>
      ctx.db.insert("people", {
        first_name,
        last_name: "Fixture",
        member_status,
        created_at: stamp,
        updated_at: stamp,
      });
    const ownerPerson = await addPerson("Owner", "leader");
    const sourceId = await addPerson("Duplicate", "guest");
    const targetId = await addPerson("Retained", "guest");
    const otherId = await addPerson("Active", "member");
    await ctx.db.insert("crm_users", {
      external_auth_id: "https://boundary.test|owner",
      role: "owner",
      person_id: ownerPerson,
      can_view_confidential: true,
      status: "active",
      created_at: stamp,
      updated_at: stamp,
    });
    return { ownerPerson, sourceId, targetId, otherId };
  });
  const owner = t.withIdentity({
    issuer: "https://boundary.test",
    subject: "owner",
    tokenIdentifier: "https://boundary.test|owner",
  });
  return { t, ids, owner };
}

describe("PR #28 documented boundaries", () => {
  it("rejects mergeReviewed when expectedRelationshipCounts is supplied and a linked visitation is added", async () => {
    const { t, ids, owner } = await boundaryFixture();
    const preview = await owner.query(api.people.getMergePreview, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
    });
    expect(preview.canMerge).toBe(true);

    // Add a linked record without changing source.updated_at or target.updated_at.
    await t.run((ctx) =>
      ctx.db.insert("visitations", {
        person_id: ids.sourceId,
        visited_by_id: ids.ownerPerson,
        visit_date: "2026-09-21",
        outcome: "welcomed_encouraged",
        follow_up_required: false,
        created_at: stamp,
      }),
    );

    await expect(
      owner.mutation(api.people.mergeReviewed, {
        sourceId: ids.sourceId,
        targetId: ids.targetId,
        sourceUpdatedAt: preview.sourceUpdatedAt,
        targetUpdatedAt: preview.targetUpdatedAt,
        expectedRelationshipCounts: preview.relationshipCounts,
      }),
    ).rejects.toThrow(/changed after this review/i);
  });

  it("documents legacy mergeReviewed caller omitting expectedRelationshipCounts: allows non-conflicting addition but still blocks conflicts", async () => {
    const { t, ids, owner } = await boundaryFixture();
    const preview = await owner.query(api.people.getMergePreview, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
    });

    // Non-conflicting visitation added without touching profile updated_at.
    const visitId = await t.run((ctx) =>
      ctx.db.insert("visitations", {
        person_id: ids.sourceId,
        visited_by_id: ids.ownerPerson,
        visit_date: "2026-09-21",
        outcome: "welcomed_encouraged",
        follow_up_required: false,
        created_at: stamp,
      }),
    );

    // Also verify a hard conflict added without bumping updated_at is STILL blocked by mergeSafety.
    const serviceId = await t.run((ctx) =>
      ctx.db.insert("services", {
        service_date: "2026-09-20",
        service_type: "sunday_service",
        total_attendance: 2,
        guests_count: 2,
        created_at: stamp,
      }),
    );
    const conflictA = await t.run((ctx) =>
      ctx.db.insert("attendance", { service_id: serviceId, person_id: ids.sourceId, created_at: stamp }),
    );
    const conflictB = await t.run((ctx) =>
      ctx.db.insert("attendance", { service_id: serviceId, person_id: ids.targetId, created_at: stamp }),
    );

    await expect(
      owner.mutation(api.people.mergeReviewed, {
        sourceId: ids.sourceId,
        targetId: ids.targetId,
        sourceUpdatedAt: preview.sourceUpdatedAt,
        targetUpdatedAt: preview.targetUpdatedAt,
      }),
    ).rejects.toThrow(/same service/i);

    // Remove the hard conflict; legacy caller omitting counts still succeeds for the non-conflicting visitation.
    await t.run(async (ctx) => {
      await ctx.db.delete(conflictA);
      await ctx.db.delete(conflictB);
    });
    await owner.mutation(api.people.mergeReviewed, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
      sourceUpdatedAt: preview.sourceUpdatedAt,
      targetUpdatedAt: preview.targetUpdatedAt,
    });
    expect((await t.run((ctx) => ctx.db.get(visitId)))?.person_id).toBe(ids.targetId);
  });

  it("documents the count-and-timestamp swap boundary in mergeReviewed", async () => {
    const { t, ids, owner } = await boundaryFixture();
    const originalVisit = await t.run((ctx) =>
      ctx.db.insert("visitations", {
        person_id: ids.sourceId,
        visited_by_id: ids.ownerPerson,
        visit_date: "2026-09-18",
        outcome: "welcomed_encouraged",
        follow_up_required: false,
        created_at: stamp,
      }),
    );
    const preview = await owner.query(api.people.getMergePreview, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
    });

    // Swap one visitation for another, leaving both counts and profile updated_at identical.
    const swappedVisit = await t.run(async (ctx) => {
      await ctx.db.delete(originalVisit);
      return ctx.db.insert("visitations", {
        person_id: ids.sourceId,
        visited_by_id: ids.ownerPerson,
        visit_date: "2026-09-22",
        outcome: "prayer_request_received",
        follow_up_required: false,
        created_at: stamp,
      });
    });

    // Current design compares linked counts and timestamps (not linked record IDs/hashes).
    await owner.mutation(api.people.mergeReviewed, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
      sourceUpdatedAt: preview.sourceUpdatedAt,
      targetUpdatedAt: preview.targetUpdatedAt,
      expectedRelationshipCounts: preview.relationshipCounts,
    });
    expect((await t.run((ctx) => ctx.db.get(swappedVisit)))?.person_id).toBe(ids.targetId);
  });

  it("enforces valid attendees for legacy services.record callers omitting expectedRegisterVersion and rejects stale versions", async () => {
    const { t, ids, owner } = await boundaryFixture();
    const created = await owner.mutation(api.services.record, {
      service_date: "2026-09-20",
      service_type: "sunday_service",
      total_attendance: 1,
      guests_count: 0,
      salvation_decisions: 0,
      tithers_count: 0,
      attendanceData: [{ person_id: ids.otherId, first_timer: false, made_salvation_decision: false, gave_tithe: false }],
    });
    const snap = await owner.query(api.services.getForEdit, { id: created!._id });

    // Merge source into target so source becomes archived/merged.
    const preview = await owner.query(api.people.getMergePreview, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
    });
    await owner.mutation(api.people.mergeReviewed, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
      sourceUpdatedAt: preview.sourceUpdatedAt,
      targetUpdatedAt: preview.targetUpdatedAt,
      expectedRelationshipCounts: preview.relationshipCounts,
    });

    // Legacy caller omitting expectedRegisterVersion must still be blocked from adding a merged profile.
    await expect(
      owner.mutation(api.services.record, {
        id: created!._id,
        service_date: "2026-09-20",
        service_type: "sunday_service",
        total_attendance: 2,
        guests_count: 1,
        salvation_decisions: 0,
      tithers_count: 0,
        attendanceData: [
          { person_id: ids.otherId, first_timer: false, made_salvation_decision: false, gave_tithe: false },
          { person_id: ids.sourceId, first_timer: false, made_salvation_decision: false, gave_tithe: false },
        ],
      }),
    ).rejects.toThrow(/merged|archived|unavailable/i);

    // Concurrent update without version succeeds for valid attendees, invalidating snap.version.
    await owner.mutation(api.services.record, {
      id: created!._id,
      service_date: "2026-09-20",
      service_type: "sunday_service",
      total_attendance: 3,
      guests_count: 0,
      salvation_decisions: 0,
      tithers_count: 0,
      attendanceData: [{ person_id: ids.otherId, first_timer: false, made_salvation_decision: false, gave_tithe: false }],
    });

    // Editor supplying stale expectedRegisterVersion is rejected.
    await expect(
      owner.mutation(api.services.record, {
        id: created!._id,
        expectedRegisterVersion: snap.version,
        service_date: "2026-09-20",
        service_type: "sunday_service",
        total_attendance: 1,
        guests_count: 0,
        salvation_decisions: 0,
      tithers_count: 0,
        attendanceData: [{ person_id: ids.otherId, first_timer: false, made_salvation_decision: false, gave_tithe: false }],
      }),
    ).rejects.toThrow(/service changed/i);
  });

  it("rejects legacy meetings.syncAttendance callers omitting expectedRegisterVersion and rejects merged profiles or stale versions", async () => {
    const { ids, owner } = await boundaryFixture();
    const meeting = await owner.mutation(api.meetings.record, {
      meeting_date: "2026-09-20",
      meeting_type: "bacenta",
      markComplete: false,
      unnamed_guests_count: 0,
      attendanceData: [{ person_id: ids.otherId }],
    });
    const snap = await owner.query(api.meetings.getForEdit, { id: meeting!._id });

    // Merge source into target so source is merged away.
    const preview = await owner.query(api.people.getMergePreview, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
    });
    await owner.mutation(api.people.mergeReviewed, {
      sourceId: ids.sourceId,
      targetId: ids.targetId,
      sourceUpdatedAt: preview.sourceUpdatedAt,
      targetUpdatedAt: preview.targetUpdatedAt,
      expectedRelationshipCounts: preview.relationshipCounts,
    });

    // Legacy caller omitting expectedRegisterVersion is rejected up front by checkedRegister.
    await expect(
      owner.mutation(api.meetings.syncAttendance, {
        meetingId: meeting!._id,
        attendanceData: [{ person_id: ids.otherId }],
        unnamedGuestsCount: 0,
        markComplete: true,
      }),
    ).rejects.toThrow(/Reload the page and reopen this meeting/i);

    // Current version still blocks newly selecting a merged profile.
    await expect(
      owner.mutation(api.meetings.syncAttendance, {
        meetingId: meeting!._id,
        expectedRegisterVersion: snap.version,
        attendanceData: [{ person_id: ids.otherId }, { person_id: ids.sourceId }],
        unnamedGuestsCount: 0,
        markComplete: true,
      }),
    ).rejects.toThrow(/merged|archived|unavailable|remove|cannot/i);

    // Valid write with current version succeeds and invalidates snap.version.
    await owner.mutation(api.meetings.syncAttendance, {
      meetingId: meeting!._id,
      expectedRegisterVersion: snap.version,
      attendanceData: [{ person_id: ids.otherId }],
      unnamedGuestsCount: 1,
      markComplete: true,
    });

    // Stale expectedRegisterVersion is rejected.
    await expect(
      owner.mutation(api.meetings.syncAttendance, {
        meetingId: meeting!._id,
        expectedRegisterVersion: snap.version,
        attendanceData: [{ person_id: ids.otherId }],
        unnamedGuestsCount: 0,
        markComplete: true,
      }),
    ).rejects.toThrow(/meeting changed/i);
  });
});
