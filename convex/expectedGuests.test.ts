import { convexTest } from "convex-test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import schema from "./schema";
import { api } from "./_generated/api";
import { guestInvitationVersion } from "../src/lib/services/expectedGuestLogic.js";
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stamp = "2026-09-01T09:00:00Z";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-03T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); });
async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const add = (first_name: string, member_status = "guest") => ctx.db.insert("people", { first_name, last_name: "", member_status, created_at: stamp, updated_at: stamp });
    const layla = await add("Layla", "member"), leader = await add("Leader", "leader"), other = await add("Other", "leader"), guest = await add("Nia");
    await ctx.db.patch(guest, { invited_by_id: other, phone: "07123456789" });
    for (const [name, role, person_id, confidential] of [["owner", "owner", leader, true], ["admin", "admin", other, false], ["leader", "leader", leader, false], ["other", "leader", other, false], ["viewer", "viewer", undefined, false]] as const) {
      await ctx.db.insert("crm_users", { external_auth_id: `https://guest.test|${name}`, role, person_id, can_view_confidential: confidential, status: "active", created_at: stamp, updated_at: stamp });
    }
    return { layla, leader, other, guest };
  });
  const as = (name: string) => t.withIdentity({ issuer: "https://guest.test", subject: name, tokenIdentifier: `https://guest.test|${name}` });
  const owner = as("owner");
  const create = (patch: any = {}) => owner.mutation(api.expectedGuests.create, { serviceDate: "2026-10-04", nameUnknown: true, inviterId: ids.layla, leaderId: ids.leader, state: "coming", reportSource: "inviter_report", ...patch });
  const update = (row: any, patch: any = {}) => owner.mutation(api.expectedGuests.update, { invitationId: row._id, expectedVersion: guestInvitationVersion(row), serviceDate: row.service_date, nameUnknown: row.name_unknown, firstName: row.first_name, lastName: row.last_name, phone: row.phone, email: row.email, inviterId: row.inviter_id, leaderId: row.responsible_leader_id, state: row.state, reportSource: row.report_source, note: row.note, changeReason: "Fixture correction", ...patch });
  const dashboard = (serviceDate = "2026-10-04") => owner.query(api.crm.getDashboard, { serviceDate });
  return { t, ids, as, owner, create, update, dashboard };
}

describe("expected guests without outreach", () => {
  it("loads archived guests for owners without revealing their profiles to unassigned leaders", async () => {
    const { t, as, create, ids, owner } = await fixture();
    const invitation = await create({ note: "Private detail" });
    await owner.mutation(api.expectedGuests.link, {
      invitationId: invitation._id, expectedVersion: guestInvitationVersion(invitation),
      personId: ids.guest, changeReason: "Identified guest",
    });
    await t.run(ctx => ctx.db.patch(ids.guest, { member_status: "archived" }));
    const options = { serviceDate: "2026-10-04" };
    const own = await as("leader").query(api.crm.getDashboard, options);
    expect((await owner.query(api.crm.getDashboard, options)).guest_invitations).toMatchObject([{ person_archived: true, leader_name: "Leader" }]);
    expect(own.guest_invitations).toMatchObject([{ person: null, leader_name: "Leader" }]);
    expect(JSON.stringify(own.guest_invitations)).not.toContain("Private detail");
    expect((await as("other").query(api.crm.getDashboard, options)).guest_invitations).toEqual([]);
  });
  it("keeps distinct unknown friends and tentative invitations outside people, confirmations and attendance", async () => {
    const { t, create, dashboard } = await fixture();
    await create({ leaderId: undefined }); await create(); await create({ state: "tentative" });
    const result = await dashboard();
    expect(result.guest_invitations.map(row => row.display_name)).toEqual(["Layla's friend", "Layla's friend 2", "Layla's friend 3"]);
    expect(result.attendance_forecast).toMatchObject({ expected_total: 2, confirmed_total: 0, unnamed_expected_guests: 2, tentative_guest_count: 1 });
    expect((await dashboard("2026-10-11")).guest_invitations).toHaveLength(0);
    const tables = await t.run(async ctx => ({ people: await ctx.db.query("people").collect(), attendance: await ctx.db.query("attendance").collect(), calls: await ctx.db.query("follow_ups").collect(), tasks: await ctx.db.query("follow_up_tasks").collect(), commitments: await ctx.db.query("gathering_commitments").collect() }));
    expect(tables.people).toHaveLength(4); expect(tables.attendance).toHaveLength(0); expect(tables.calls).toHaveLength(0); expect(tables.tasks).toHaveLength(0); expect(tables.commitments).toHaveLength(0);
    expect(tables.people.every(person => !person.first_visit_date && !person.membership_date && !person.contact_date)).toBe(true);
  });
  it("adds known details later and explicitly creates a non-member without inventing outreach or milestones", async () => {
    const { t, owner, create, update, dashboard, ids } = await fixture();
    const unnamed = await create();
    await expect(owner.mutation(api.expectedGuests.link, { invitationId: unnamed!._id, expectedVersion: guestInvitationVersion(unnamed), createPerson: true, changeReason: "Guest arrived" })).rejects.toThrow(/real name/);
    const named = await update(unnamed, { nameUnknown: false, firstName: "Practice Ama", email: "ama@example.test" });
    const linked = await owner.mutation(api.expectedGuests.link, { invitationId: named!._id, expectedVersion: guestInvitationVersion(named), createPerson: true, changeReason: "Real name supplied" });
    const person = await t.run(ctx => ctx.db.get(linked!.person_id!));
    expect(person).toMatchObject({ first_name: "Practice Ama", member_status: "guest", invited_by_id: ids.layla, email: "ama@example.test" });
    for (const field of ["first_visit_date", "contact_date", "entry_point", "membership_date", "outreach_salvation_decision"]) expect((person as any)[field]).toBeUndefined();
    expect(linked!.history).toHaveLength(3); expect(linked!.history[1].before.name_unknown).toBe(true);
    expect((await dashboard()).attendance_forecast.expected_total).toBe(1);
    // Converting a friend never makes a later unnamed friend reuse that label.
    expect((await create())!.friend_number).toBe(2);
  });
  it("links to an already confirmed person once while preserving both inviters and invitation history", async () => {
    const { t, owner, ids, create, update, dashboard } = await fixture();
    await owner.mutation(api.crm.recordCommitment, { personId: ids.guest, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-10-04", response: "yes" });
    const one = await create(), two = await create();
    expect((await dashboard()).attendance_forecast.expected_total).toBe(3);
    const link = (row: any) => owner.mutation(api.expectedGuests.link, { invitationId: row._id, expectedVersion: guestInvitationVersion(row), personId: ids.guest, changeReason: "Owner reviewed existing person" });
    const first = await link(one), second = await link(two);
    expect((await dashboard()).attendance_forecast).toMatchObject({ expected_total: 1, confirmed_total: 1, additional_expected_guests: 0 });
    expect(first!.inviter_id).toBe(ids.layla); expect((await t.run(ctx => ctx.db.get(ids.guest)))!.invited_by_id).toBe(ids.other);
    await update(first, { state: "cancelled" }); await update(second, { enteredInError: true });
    // Independent personal Yes is not silently cancelled with the inviter report.
    expect((await dashboard()).attendance_forecast).toMatchObject({ expected_total: 1, confirmed_total: 1 });
    expect(await owner.query(api.crm.getContactProfile, { personId: ids.guest })).toHaveProperty("guest_invitations");
  });
  it("cancels, corrects and records non-arrival without deleting history or counting tentative misses", async () => {
    const { create, update, dashboard } = await fixture();
    const coming = await create({ serviceDate: "2026-09-27" }), tentative = await create({ serviceDate: "2026-09-27", state: "tentative" });
    await expect(update(tentative, { state: "no_show" })).rejects.toThrow(/tentative/);
    const missed = await update(coming, { state: "no_show" });
    expect((await dashboard("2026-09-27")).attendance_forecast).toMatchObject({ expected_total: 0, tentative_guest_count: 1 });
    expect(missed!.history).toHaveLength(2);
    const cancelled = await update(tentative, { state: "cancelled" });
    const corrected = await update(cancelled, { enteredInError: true });
    expect(corrected!.history).toHaveLength(3);
    const future = await create(); await expect(update(future, { state: "no_show" })).rejects.toThrow(/after the Sunday/);
    await expect(update(cancelled)).rejects.toThrow(/changed/);
  });
  it("enforces owner/admin writes, approved/scoped reads and redacts notes across invitation history", async () => {
    const { as, owner, ids, create, update } = await fixture();
    const own = await create({ note: "Private invitation" }), outside = await create({ leaderId: ids.other });
    expect((await as("leader").query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations.map(row => row._id)).toEqual([own!._id]);
    expect((await as("other").query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations.map(row => row._id)).toEqual([outside!._id]);
    await expect(as("leader").mutation(api.expectedGuests.update, { invitationId: own!._id, expectedVersion: guestInvitationVersion(own), serviceDate: "2026-10-04", nameUnknown: true, inviterId: ids.layla, state: "cancelled", reportSource: "inviter_report", changeReason: "Spoofed owner" })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("viewer").query(api.crm.getDashboard, {})).rejects.toThrow();
    await expect(as("unapproved").mutation(api.expectedGuests.link, { invitationId: own!._id, expectedVersion: guestInvitationVersion(own), personId: ids.guest, changeReason: "Unauthorised" })).rejects.toThrow();
    await update(own, { state: "cancelled", changeReason: "Inviter cancelled transport" });
    const adminRows = (await as("admin").query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations;
    const leaderRows = (await as("leader").query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations;
    for (const rows of [adminRows, leaderRows]) {
      expect(rows.find(row => row._id === own!._id)?.state).toBe("cancelled");
      expect(JSON.stringify(rows)).not.toMatch(/Inviter cancelled transport|Private invitation/);
    }
    const visible = (await owner.query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations;
    expect(visible.find(row => row._id === own!._id)!.history.at(-1)!.change_reason).toBe("Inviter cancelled transport");
    const correction = { invitationId: own!._id, expectedVersion: guestInvitationVersion(adminRows.find(row => row._id === own!._id)),
      serviceDate: "2026-10-04", nameUnknown: true, inviterId: ids.layla, state: "coming" as const,
      reportSource: "inviter_report" as const, changeReason: "Corrected state" };
    await expect(as("admin").mutation(api.expectedGuests.update, { ...correction, note: "overwrite" })).rejects.toThrow(/FORBIDDEN/);
    const corrected = await as("admin").mutation(api.expectedGuests.update, correction);
    expect(JSON.stringify(corrected)).not.toContain("Private invitation");
    expect((await owner.query(api.crm.getDashboard, { serviceDate: "2026-10-04" })).guest_invitations.find(row => row._id === own!._id)?.note).toBe("Private invitation");
    await expect(owner.mutation(api.expectedGuests.create, { serviceDate: "2026-10-04", nameUnknown: true, state: "coming", reportSource: "guest_report" })).rejects.toThrow(/unnamed guest/);
  });
  it("deduplicates actual check-ins, reconciles register corrections and rejects invitation shortcuts", async () => {
    const { t, owner, as, create, ids, update, dashboard } = await fixture();
    const service = await owner.mutation(api.services.record, { service_date: "2026-09-27", service_type: "sunday_service", total_attendance: 0, guests_count: 0, salvation_decisions: 0, tithers_count: 0, attendanceData: [] });
    const unknown = await create({ serviceDate: "2026-09-27" });
    const attendance = (row: any, patch: any = {}) => owner.mutation(api.expectedGuests.attendance, { invitationId: row._id, expectedVersion: guestInvitationVersion(row), serviceId: service!._id, attended: true, ...patch });
    await expect(attendance(unknown)).rejects.toThrow(/real name/);
    let linked = await owner.mutation(api.expectedGuests.link, { invitationId: unknown!._id, expectedVersion: guestInvitationVersion(unknown), personId: ids.guest, changeReason: "Identified at service" });
    await expect(as("leader").mutation(api.expectedGuests.attendance, { invitationId: linked!._id, expectedVersion: guestInvitationVersion(linked), serviceId: service!._id, attended: true })).rejects.toThrow(/FORBIDDEN/);
    linked = await attendance(linked);
    expect((await dashboard("2026-09-27")).attendance_forecast.expected_total).toBe(0);
    const register = await owner.query(api.attendance.getByService, { serviceId: service!._id });
    expect(register).toHaveLength(1); expect(register[0].first_timer).toBe(true); expect(register[0].made_salvation_decision).toBe(false);
    await attendance(linked); expect(await owner.query(api.attendance.getByService, { serviceId: service!._id })).toHaveLength(1);
    const latest = await t.run(ctx => ctx.db.get(linked!._id));
    await expect(update(latest, { serviceDate: "2026-10-04", state: "cancelled" })).rejects.toThrow(/actual attendance separately/);
    const removed = await attendance(latest, { attended: false, changeReason: "Wrong check-in", afterRemoval: "coming" });
    expect(removed!.attendance_service_id).toBeUndefined(); expect(await owner.query(api.attendance.getByService, { serviceId: service!._id })).toHaveLength(0);
    expect((await dashboard("2026-09-27")).attendance_forecast.expected_total).toBe(1);
    expect((await t.run(ctx => ctx.db.get(ids.guest)))!.first_visit_date).toBeUndefined();
  });
  it("tracks external register additions, service-date corrections and removal without inventing an invitation date", async () => {
    const { t, owner, create, ids, dashboard } = await fixture();
    const record = (service_date: string) => owner.mutation(api.services.record, { service_date, service_type: "sunday_service", total_attendance: 0, guests_count: 0, salvation_decisions: 0, tithers_count: 0, attendanceData: [] });
    const service = await record("2026-09-27"), different = await record("2026-09-20"), future = await record("2026-10-04");
    const invitation = await create({ serviceDate: "2026-09-27" });
    let linked = await owner.mutation(api.expectedGuests.link, { invitationId: invitation!._id, expectedVersion: guestInvitationVersion(invitation), personId: ids.guest, changeReason: "Reviewed existing guest" });
    const mark = (row: any, serviceId: any) => owner.mutation(api.expectedGuests.attendance, { invitationId: row._id, expectedVersion: guestInvitationVersion(row), serviceId, attended: true });
    await expect(mark(linked, different!._id)).rejects.toThrow(/does not match/);
    const next = await create();
    const futureLink = await owner.mutation(api.expectedGuests.link, { invitationId: next!._id, expectedVersion: guestInvitationVersion(next), personId: ids.guest, changeReason: "Reviewed next Sunday" });
    await expect(mark(futureLink, future!._id)).rejects.toThrow(/future gathering/);
    await owner.mutation(api.attendance.create, { service_id: service!._id, person_id: ids.guest });
    linked = await t.run(ctx => ctx.db.get(linked!._id));
    expect(linked!.attendance_service_id).toBe(service!._id);
    expect((await dashboard("2026-09-27")).attendance_forecast.expected_total).toBe(0);
    await owner.mutation(api.services.update, { id: service!._id, service_date: "2026-09-20" });
    linked = await t.run(ctx => ctx.db.get(linked!._id));
    expect(linked!.service_date).toBe("2026-09-27"); expect(linked!.attendance_service_id).toBeUndefined();
    expect((await dashboard("2026-09-27")).attendance_forecast.expected_total).toBe(1);
    await owner.mutation(api.services.update, { id: service!._id, service_date: "2026-09-27" });
    expect((await t.run(ctx => ctx.db.get(linked!._id)))!.attendance_service_id).toBe(service!._id);
    await owner.mutation(api.services.remove, { id: service!._id });
    const removed = await t.run(ctx => ctx.db.get(linked!._id));
    expect(removed!.attendance_service_id).toBeUndefined(); expect(removed!.history.at(-1)!.action).toBe("actual_attendance_removed");
    expect((await dashboard("2026-09-27")).attendance_forecast.expected_total).toBe(1);
  });
  it("checks contact duplicates and preserves references during person merge and deletion", async () => {
    const { t, owner, ids, create } = await fixture();
    const known = await create({ nameUnknown: false, firstName: "Nia", phone: "07123456789" });
    await expect(owner.mutation(api.expectedGuests.link, { invitationId: known!._id, expectedVersion: guestInvitationVersion(known), createPerson: true, changeReason: "Add duplicate" })).rejects.toThrow(/matching contact details/);
    const linked = await owner.mutation(api.expectedGuests.link, { invitationId: known!._id, expectedVersion: guestInvitationVersion(known), personId: ids.guest, changeReason: "Link reviewed person" });
    await expect(owner.mutation(api.people.remove, { id: ids.guest })).rejects.toThrow(/recorded history/);
    await expect(owner.mutation(api.people.remove, { id: ids.layla })).rejects.toThrow(/recorded history/);
    const target = await owner.mutation(api.people.create, { first_name: "Retained", member_status: "guest" });
    const source = await t.run(ctx => ctx.db.get(ids.guest));
    await owner.mutation(api.people.mergeReviewed, { sourceId: ids.guest, targetId: target!._id, sourceUpdatedAt: source!.updated_at, targetUpdatedAt: target!.updated_at });
    const moved = await t.run(ctx => ctx.db.get(linked!._id));
    expect(moved!.person_id).toBe(target!._id); expect(moved!.inviter_id).toBe(ids.layla); expect(moved!.history.at(-1)!.action).toBe("person_records_merged");
  });
});

it("creates a first-name-only person and invitation together, and counts only saved attendance", async () => {
  const { t, owner, create, dashboard } = await fixture();
  const row = await create({ serviceDate: '2026-09-27', nameUnknown: false, firstName: 'Ama', createPerson: true });
  expect(row!.person_id).toBeTruthy();
  expect(await t.run(ctx => ctx.db.get(row!.person_id!))).toMatchObject({ first_name: 'Ama', last_name: '', surname_status: 'missing', member_status: 'guest' });
  expect((await dashboard('2026-09-27')).attendance_forecast.expected_person_ids).toContain(row!.person_id);
  expect(await t.run(ctx => ctx.db.query('attendance').collect())).toHaveLength(0);
  const saved = await owner.mutation(api.services.record, { service_date: '2026-09-27', service_type: 'sunday_service', total_attendance: 1, guests_count: 1, salvation_decisions: 0, tithers_count: 0, attendanceData: [{ person_id: row!.person_id!, first_timer: true, gave_tithe: false, made_salvation_decision: false }] });
  expect((await t.run(ctx => ctx.db.get(row!._id)))!.attendance_service_id).toBe(saved!._id);
  expect(await owner.query(api.attendance.getByService, { serviceId: saved!._id })).toHaveLength(1);
});
it("reuses existing profiles and rolls back both records when duplicate contact details are rejected", async () => {
  const { t, create, ids, dashboard } = await fixture();
  await expect(create({ nameUnknown: false, firstName: 'Duplicate', phone: '07123456789', createPerson: true })).rejects.toThrow(/matching contact/);
  expect(await t.run(ctx => ctx.db.query('guest_invitations').collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query('people').collect())).toHaveLength(4);
  const row = await create({ nameUnknown: false, firstName: 'Nia', personId: ids.guest });
  expect(row!.person_id).toBe(ids.guest);
  expect((await dashboard()).attendance_forecast.expected_person_ids).toEqual([ids.guest]);
  expect((await t.run(ctx => ctx.db.get(ids.guest)))!.invited_by_id).toBe(ids.other);
  await expect(create({ createPerson: true })).rejects.toThrow(/real name/);
  await expect(create({ nameUnknown: false, firstName: 'Layla', personId: ids.layla })).rejects.toThrow(/own inviter/);
});

describe("reviewed merges with split visit history", () => {
  async function mergeFixture() {
    const data = await fixture();
    const { owner, ids } = data;
    const duplicate = await owner.mutation(api.people.create, { first_name: "Nia", member_status: "guest" });
    const sourceId = duplicate!._id, targetId = ids.guest;
    const preview = () => owner.query(api.people.getMergePreview, { sourceId, targetId });
    const merge = async (review?: Awaited<ReturnType<typeof preview>>) => {
      const { sourceUpdatedAt, targetUpdatedAt, relationshipCounts } = review ?? await preview();
      return owner.mutation(api.people.mergeReviewed, {
        sourceId, targetId, sourceUpdatedAt, targetUpdatedAt, expectedRelationshipCounts: relationshipCounts,
      });
    };
    const visit = (person_id: typeof targetId, service_date: string, explicit_first_visit = false) =>
      owner.mutation(api.services.record, {
        service_date, service_type: "sunday_service", total_attendance: 3, guests_count: 2,
        salvation_decisions: 0, tithers_count: 0,
        attendanceData: [{ person_id, first_timer: true, explicit_first_visit, gave_tithe: false, made_salvation_decision: false }],
      });
    return { ...data, sourceId, targetId, preview, merge, visit };
  }

  it.each(["source", "target"])("links the invitation when the %s held the check-in", async side => {
    const { t, create, dashboard, sourceId, targetId, merge, visit } = await mergeFixture();
    const day = "2026-09-27";
    const invitation = await create({
      serviceDate: day, nameUnknown: false, firstName: "Nia", personId: side === "source" ? targetId : sourceId,
    });
    const service = await visit(side === "source" ? sourceId : targetId, day);
    expect((await dashboard(day)).attendance_forecast.expected_total).toBe(1);
    await merge();
    const linked = await t.run(ctx => ctx.db.get(invitation!._id));
    expect(linked).toMatchObject({ person_id: targetId, attendance_service_id: service!._id });
    expect(linked!.history.at(-1)!.action).toBe("actual_attendance_linked");
    expect((await dashboard(day)).attendance_forecast.expected_total).toBe(0);
    expect(await t.run(ctx => ctx.db.get(targetId))).toMatchObject({ first_visit_date: day, member_status: "guest" });
    expect(await t.run(ctx => ctx.db.get(sourceId))).toMatchObject({ merged_into_id: targetId, member_status: "archived" });
    expect(await t.run(ctx => ctx.db.query("attendance").collect())).toMatchObject([{ person_id: targetId }]);
  });

  it.each([
    ["attendance", "target"], ["commitment", "target"], ["attendance", "source"],
  ])("requires review when moving %s with a closed %s", async (moving, side) => {
    const { t, owner, ids, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    const attendee = moving === "attendance" ? sourceId : targetId;
    const confirmed = moving === "attendance" ? targetId : sourceId;
    const day = "2026-09-20";
    await visit(attendee, day);
    const commitment = await owner.mutation(api.crm.recordCommitment, {
      personId: confirmed, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: day, response: "yes",
    });
    const closedId = side === "target" ? targetId : sourceId;
    await t.run(ctx => ctx.db.patch(closedId, { pipeline_stage: "closed" }));
    const review = await preview();
    expect(review.canMerge).toBe(false);
    expect(review.conflictReasons.join(" ")).toMatch(/closed/i);
    await expect(merge()).rejects.toThrow(/closed/i);
    expect((await t.run(ctx => ctx.db.get(closedId)))!.pipeline_stage).toBe("closed");
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
    expect(await t.run(ctx => ctx.db.get(commitment!._id))).toMatchObject({ person_id: confirmed, resolution: "pending" });
    expect(await t.run(ctx => ctx.db.query("attendance").unique())).toMatchObject({ person_id: attendee });
  });

  it.each(["closed", "paused"])("protects a %s pipeline on either side without attendance", async stage => {
    for (const side of ["source", "target"]) {
      const { t, sourceId, targetId, preview, merge } = await mergeFixture();
      const restricted = side === "source" ? sourceId : targetId;
      const other = side === "source" ? targetId : sourceId;
      await t.run(async ctx => {
        await ctx.db.patch(restricted, { pipeline_stage: stage });
        await ctx.db.patch(other, { pipeline_stage: "new" });
      });
      const review = await preview();
      expect(review.canMerge).toBe(false);
      expect(review.conflictReasons.join(" ")).toContain(stage);
      await expect(merge(review)).rejects.toThrow(stage);
      expect(await t.run(ctx => ctx.db.get(restricted))).toMatchObject({ pipeline_stage: stage, member_status: "guest" });
      expect(await t.run(ctx => ctx.db.get(other))).toMatchObject({ pipeline_stage: "new", member_status: "guest" });
    }
  });

  it.each(["closed", "paused"])("does not move an open automatic task onto a %s pipeline", async stage => {
    const { t, ids, sourceId, targetId, preview, merge } = await mergeFixture();
    const taskId = await t.run(async ctx => {
      await ctx.db.patch(targetId, { pipeline_stage: stage });
      return ctx.db.insert("follow_up_tasks", {
        person_id: sourceId, assigned_leader_id: ids.leader, automation_key: "attendance_welcome", status: "open",
        task_type: "follow_up", priority: "high", due_date: "2026-09-29", created_at: stamp, updated_at: stamp,
      });
    });
    expect((await preview()).canMerge).toBe(false);
    await expect(merge()).rejects.toThrow(stage);
    expect(await t.run(ctx => ctx.db.get(taskId))).toMatchObject({ person_id: sourceId, status: "open" });
  });

  it.each([
    { side: "source", restriction: { contact_category: "do_not_contact" } },
    { side: "target", restriction: { contact_category: "do_not_contact" } },
    { side: "source", restriction: { is_paused: true } },
    { side: "target", restriction: { is_paused: true, pipeline_stage: "paused" } },
  ])("requires review for $restriction on the $side before combining a visit and a promise", async ({ side, restriction }) => {
    const { t, owner, ids, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    const restricted = side === "source" ? sourceId : targetId;
    const other = side === "source" ? targetId : sourceId;
    await t.run(ctx => ctx.db.patch(restricted, restriction));
    await visit(restricted, "2026-09-20");
    const commitment = await owner.mutation(api.crm.recordCommitment, {
      personId: other, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-09-20", response: "yes",
    });
    const review = await preview();
    expect(review.canMerge).toBe(false);
    expect(review.conflictReasons.join(" ")).toMatch(/contact restriction/i);
    await expect(merge(review)).rejects.toThrow(/contact restriction/i);
    expect(await t.run(ctx => ctx.db.get(restricted))).toMatchObject(restriction);
    expect(await t.run(ctx => ctx.db.get(commitment!._id))).toMatchObject({ person_id: other, resolution: "pending" });
    expect(await t.run(ctx => ctx.db.query("attendance").unique())).toMatchObject({ person_id: restricted });
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
  });

  it("distinguishes a pause from a no-contact request even without attendance", async () => {
    const { t, sourceId, targetId, preview, merge } = await mergeFixture();
    await t.run(async ctx => {
      await ctx.db.patch(sourceId, { contact_category: "do_not_contact" });
      await ctx.db.patch(targetId, { is_paused: true });
    });
    expect((await preview()).canMerge).toBe(false);
    await expect(merge()).rejects.toThrow(/contact restriction/i);
  });

  it("rejects a preview when a new invitation changes only the linked records", async () => {
    const { t, sourceId, targetId, preview, merge, create } = await mergeFixture();
    const before = await preview();
    const invitation = await create({ nameUnknown: false, firstName: "Nia", personId: sourceId });
    const after = await preview();
    expect(after).toMatchObject({
      sourceUpdatedAt: before.sourceUpdatedAt, targetUpdatedAt: before.targetUpdatedAt,
      canMerge: true, relationshipCounts: { guestInvitations: 1 },
    });
    await expect(merge(before)).rejects.toThrow(/refresh the merge preview/i);
    expect((await t.run(ctx => ctx.db.get(invitation!._id)))!.person_id).toBe(sourceId);
    await merge(after);
    expect((await t.run(ctx => ctx.db.get(invitation!._id)))!.person_id).toBe(targetId);
  });

  it.each(["pending", "no_show"])("credits a moved %s confirmation against an existing check-in", async resolution => {
    const { t, owner, ids, sourceId, targetId, merge, visit } = await mergeFixture();
    const day = "2026-09-20";
    const confirm = () => owner.mutation(api.crm.recordCommitment, {
      personId: sourceId, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: day, response: "yes",
    });
    // Recording the register after the confirmation marks the duplicate absent.
    const before = resolution === "no_show" ? await confirm() : null;
    const service = await visit(targetId, day);
    const commitment = before ?? await confirm();
    expect((await t.run(ctx => ctx.db.get(commitment!._id)))!.resolution).toBe(resolution);
    await merge();
    expect(await t.run(ctx => ctx.db.get(commitment!._id))).toMatchObject({
      person_id: targetId, resolution: "attended", service_id: service!._id,
    });
    expect(await t.run(ctx => ctx.db.get(targetId))).toMatchObject({ promises_kept: 1 });
    expect(await t.run(ctx => ctx.db.query("attendance").collect())).toHaveLength(1);
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toMatchObject([
      { person_id: targetId, automation_key: "attendance_welcome", status: "open" },
    ]);
  });

  it("leaves an unrelated confirmation pending without replaying a closed profile", async () => {
    const { t, owner, ids, sourceId, targetId, merge, visit } = await mergeFixture();
    await visit(targetId, "2026-09-20");
    await t.run(ctx => ctx.db.patch(targetId, { pipeline_stage: "closed" }));
    const commitment = await owner.mutation(api.crm.recordCommitment, {
      personId: sourceId, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-09-27", response: "yes",
    });
    await merge();
    expect(await t.run(ctx => ctx.db.get(commitment!._id))).toMatchObject({ person_id: targetId, resolution: "pending" });
    expect((await t.run(ctx => ctx.db.get(targetId)))!.pipeline_stage).toBe("closed");
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
  });

  it.each(["source", "target"])("rejects a confirmed first visit on the %s after the other person's check-in", async side => {
    const { t, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    const earlier = side === "source" ? targetId : sourceId;
    const later = side === "source" ? sourceId : targetId;
    await visit(earlier, "2026-09-20");
    const service = await visit(later, "2026-09-27", true);
    const review = await preview();
    expect(review.canMerge).toBe(false);
    expect(review.conflictReasons.join(" ")).toMatch(/confirmed first visit/i);
    await expect(merge(review)).rejects.toThrow(/confirmed first visit/i);
    expect(await t.run(ctx => ctx.db.query("attendance").collect())).toMatchObject([
      { person_id: earlier, first_timer: true }, { person_id: later, first_timer: true },
    ]);
    expect(await t.run(ctx => ctx.db.query("attendance_visit_evidence").unique())).toMatchObject({
      person_id: later, service_id: service!._id,
    });
  });

  it.each([
    ["completed", "present", false],
    ["completed", "absent", true],
    ["cancelled", "present", true],
  ] as const)("checks earlier meeting history without a profile date (%s, %s)", async (status, attendance, canMerge) => {
    const { t, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    await visit(sourceId, "2026-09-27", true);
    await t.run(async ctx => {
      const meeting_id = await ctx.db.insert("meetings", { meeting_date: "2026-09-20", meeting_type: "other", status, created_at: stamp });
      await ctx.db.insert("meeting_attendance", { meeting_id, person_id: targetId, status: attendance, created_at: stamp });
    });
    expect((await preview()).canMerge).toBe(canMerge);
    if (canMerge) {
      await merge();
      expect((await t.run(ctx => ctx.db.get(targetId)))!.first_visit_date).toBe("2026-09-27");
    } else {
      await expect(merge()).rejects.toThrow(/confirmed first visit/i);
    }
  });

  it("allows an earlier confirmation on the retained person and rebuilds the later derived first", async () => {
    const { t, sourceId, targetId, merge, visit } = await mergeFixture();
    await visit(sourceId, "2026-09-27");
    const earlier = await visit(targetId, "2026-09-20", true);
    await merge();
    const rows = await t.run(ctx => ctx.db.query("attendance").collect());
    expect(rows.filter(row => row.first_timer)).toMatchObject([{ person_id: targetId, service_id: earlier!._id }]);
  });

  it("keeps one first timer, repeat guest totals, unnamed counts and one existing welcome", async () => {
    const { t, owner, ids, sourceId, targetId, merge, visit } = await mergeFixture();
    await owner.mutation(api.crm.recordCommitment, {
      personId: targetId, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-09-27", response: "yes",
    });
    const later = await visit(targetId, "2026-09-27");
    const earlier = await visit(sourceId, "2026-09-20", true);
    const welcome = await t.run(ctx => ctx.db.query("follow_up_tasks").unique());
    expect(welcome?.automation_key).toBe("attendance_welcome");
    await merge();
    expect(await t.run(ctx => ctx.db.get(targetId))).toMatchObject({ first_visit_date: "2026-09-20", promises_kept: 1 });
    const rows = await t.run(ctx => ctx.db.query("attendance").collect());
    expect(rows.filter(row => row.first_timer)).toMatchObject([{ person_id: targetId, service_id: earlier!._id }]);
    expect(await t.run(ctx => ctx.db.query("attendance_visit_evidence").unique())).toMatchObject({
      person_id: targetId, service_id: earlier!._id, kind: "explicit_first_visit",
    });
    expect(await t.run(ctx => ctx.db.get(later!._id))).toMatchObject({
      total_attendance: 3, guests_count: 2, unnamed_attendance_count: 2, unnamed_guests_count: 1,
    });
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toMatchObject([
      { _id: welcome!._id, person_id: targetId, due_date: "2026-09-22", status: "open" },
    ]);
  });

  it("moves completed welcome history without opening a replacement for an attended commitment", async () => {
    const { t, owner, ids, sourceId, targetId, merge, visit } = await mergeFixture();
    await owner.mutation(api.crm.recordCommitment, {
      personId: sourceId, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: "2026-09-20", response: "yes",
    });
    await visit(sourceId, "2026-09-20");
    const welcome = await t.run(ctx => ctx.db.query("follow_up_tasks").unique());
    await t.run(ctx => ctx.db.patch(welcome!._id, { status: "completed", outcome: "welcomed" }));
    await merge();
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toMatchObject([
      { _id: welcome!._id, person_id: targetId, status: "completed", outcome: "welcomed" },
    ]);
    expect(await t.run(ctx => ctx.db.get(targetId))).toMatchObject({ promises_kept: 1 });
  });

  it("recognises a real group visit on a contact without inventing membership", async () => {
    const { t, owner, sourceId, targetId, merge } = await mergeFixture();
    await t.run(ctx => ctx.db.patch(targetId, { member_status: "contact" }));
    await owner.mutation(api.meetings.record, {
      meeting_date: "2026-09-22", meeting_type: "bacenta", markComplete: true, unnamed_guests_count: 0,
      attendanceData: [{ person_id: sourceId, first_timer: true }],
    });
    await merge();
    const person = await t.run(ctx => ctx.db.get(targetId));
    expect(person).toMatchObject({ member_status: "guest", first_visit_date: "2026-09-22" });
    expect(person!.membership_date).toBeUndefined();
    expect(await t.run(ctx => ctx.db.query("meeting_attendance").unique())).toMatchObject({ person_id: targetId, first_timer: true });
  });

  it("keeps membership and an earlier manual visit when a guest's check-in moves", async () => {
    const { t, sourceId, targetId, merge, visit } = await mergeFixture();
    const profile = { member_status: "member", membership_date: "2026-09-01", first_visit_date: "2026-05-10" };
    await t.run(ctx => ctx.db.patch(targetId, profile));
    const service = await visit(sourceId, "2026-09-27");
    await merge();
    expect(await t.run(ctx => ctx.db.get(targetId))).toMatchObject(profile);
    expect(await t.run(ctx => ctx.db.query("attendance").unique())).toMatchObject({ first_timer: false });
    expect(await t.run(ctx => ctx.db.get(service!._id))).toMatchObject({
      total_attendance: 3, guests_count: 1, unnamed_attendance_count: 2, unnamed_guests_count: 1,
    });
  });

  it.each(["confirmed first visits", "open welcomes"])("requires review for conflicting %s", async conflict => {
    const { t, owner, ids, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    const explicit = conflict === "confirmed first visits";
    for (const [personId, day] of [[sourceId, "2026-09-20"], [targetId, "2026-09-27"]] as const) {
      if (!explicit) await owner.mutation(api.crm.recordCommitment, {
        personId, leaderId: ids.leader, gatheringType: "sunday_service", gatheringDate: day, response: "yes",
      });
      await visit(personId, day, explicit);
    }
    const review = await preview();
    expect(review.canMerge).toBe(false);
    expect(review.conflictReasons.join(" ")).toMatch(explicit ? /confirmed first visit/i : /open welcome/i);
    await expect(merge()).rejects.toThrow(/manual reconciliation/);
    expect((await t.run(ctx => ctx.db.get(sourceId)))!.member_status).toBe("guest");
    expect((await t.run(ctx => ctx.db.query("attendance").collect())).map(row => row.person_id)).toEqual([sourceId, targetId]);
  });

  const mixedWelcomes = (["completed", "cancelled"] as const).flatMap(status =>
    ["source", "target"].flatMap(openOn => ["first", "last"].map(openCreated => ({ status, openOn, openCreated }))));
  it.each(mixedWelcomes)("blocks a $status welcome paired with an open one on the $openOn created $openCreated", async ({
    status, openOn, openCreated,
  }) => {
    const { t, ids, sourceId, targetId, preview, merge, visit } = await mergeFixture();
    await visit(sourceId, "2026-09-20");
    const openId = openOn === "source" ? sourceId : targetId;
    const otherId = openOn === "source" ? targetId : sourceId;
    await t.run(async ctx => {
      const order = openCreated === "first" ? [openId, otherId] : [otherId, openId];
      for (const person_id of order) {
        await ctx.db.insert("follow_up_tasks", {
          person_id, assigned_leader_id: ids.leader, automation_key: "attendance_welcome",
          task_type: "follow_up", priority: "high", due_date: "2026-09-29", created_at: stamp, updated_at: stamp,
          ...(person_id === openId ? { status: "open" as const } : { status, outcome: "Reviewed by leader" }),
        });
      }
    });
    const history = () => t.run(async ctx => ({
      tasks: await ctx.db.query("follow_up_tasks").collect(),
      attendance: await ctx.db.query("attendance").collect(),
      people: await ctx.db.query("people").collect(),
    }));
    const before = await history();
    const review = await preview();
    expect(review.canMerge).toBe(false);
    expect(review.conflictReasons.join(" ")).toMatch(/open welcome/i);
    await expect(merge()).rejects.toThrow(/open welcome/i);
    expect(await history()).toEqual(before);
  });

  it("retains completed and cancelled welcomes when neither side has open work", async () => {
    const { t, ids, sourceId, targetId, merge, visit } = await mergeFixture();
    await visit(sourceId, "2026-09-20");
    const before = await t.run(async ctx => {
      for (const [person_id, status] of [[sourceId, "completed"], [targetId, "cancelled"]] as const) {
        await ctx.db.insert("follow_up_tasks", {
          person_id, assigned_leader_id: ids.leader, automation_key: "attendance_welcome", status,
          task_type: "follow_up", priority: "high", due_date: "2026-09-29", created_at: stamp, updated_at: stamp,
          outcome: "Reviewed by leader",
        });
      }
      return ctx.db.query("follow_up_tasks").collect();
    });
    await merge();
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toEqual(
      before.map(task => ({ ...task, person_id: targetId })),
    );
  });

  it("does not replay the attendance workflow for invitations, absences or cancelled meetings", async () => {
    const { t, sourceId, targetId, merge, create } = await mergeFixture();
    const profile = { member_status: "contact", first_visit_date: "2026-06-14", promises_kept: 4, pipeline_stage: "closed" };
    await t.run(async ctx => {
      await ctx.db.patch(targetId, profile);
      for (const status of ["completed", "cancelled"]) {
        const meeting_id = await ctx.db.insert("meetings", { meeting_date: "2026-08-01", meeting_type: "other", status, created_at: stamp });
        await ctx.db.insert("meeting_attendance", { meeting_id, person_id: sourceId, status: status === "cancelled" ? "present" : "absent", created_at: stamp });
      }
    });
    await create({ nameUnknown: false, firstName: "Nia", personId: sourceId });
    await merge();
    const retained = await t.run(ctx => ctx.db.get(targetId));
    expect(retained).toMatchObject(profile);
    expect(retained!.attendance_milestones).toBeUndefined();
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
  });
});
