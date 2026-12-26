import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import schema from "./schema";
import { api } from "./_generated/api";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const now = "2026-09-24T10:00:00.000Z";

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const person = (first_name: string, status = "guest") => ctx.db.insert("people", { first_name, last_name: "Test", member_status: status, created_at: now, updated_at: now });
    const owner = await person("Owner", "leader");
    const leaderA = await person("Leader A", "leader");
    const leaderB = await person("Leader B", "leader");
    const regular = await person("Regular");
    const outsider = await person("Outsider");
    for (const [name, role, personId] of [["owner", "owner", owner], ["admin", "admin", outsider], ["a", "leader", leaderA], ["b", "leader", leaderB]] as const) {
      await ctx.db.insert("crm_users", { external_auth_id: `https://identity.example/|${name}`, role, person_id: personId, can_view_confidential: role === "owner", status: "active", created_at: now, updated_at: now });
    }
    const program = (code: string) => ctx.db.insert("meeting_programs", { code, name: code, meeting_type: "bacenta", category: "bacenta", default_format: "in_person", active: true, created_at: now, updated_at: now });
    const a = await program("Eastside");
    const b = await program("Westside");
    await ctx.db.insert("meeting_program_leaders", { program_id: a, person_id: leaderA, is_primary: true, created_at: now });
    await ctx.db.insert("meeting_program_leaders", { program_id: b, person_id: leaderB, is_primary: true, created_at: now });
    await ctx.db.insert("meeting_program_members", { program_id: a, person_id: regular, status: "active", joined_at: now });
    return { a, b, owner, leaderA, leaderB, regular, outsider };
  });
  const as = (name: string) => t.withIdentity({ issuer: "https://identity.example/", subject: name, tokenIdentifier: `https://identity.example/|${name}` });
  return { t, ids, as };
}

describe("programme leadership and weekly attendance", () => {
  it("only adds missing defaults for administrators and keeps archived templates", async () => {
    const { t, as } = await fixture();
    await expect(as("a").mutation(api.meetingPrograms.ensureDefaults, {})).rejects.toThrow(/FORBIDDEN/);
    const { created } = await as("owner").mutation(api.meetingPrograms.ensureDefaults, {});
    expect(created).toBeGreaterThan(0);
    const programs = () => t.run(ctx => ctx.db.query("meeting_programs").collect());
    const bacenta = (await programs()).find(program => program.code === "bacenta-main")!;
    await t.run(ctx => ctx.db.patch(bacenta._id, { active: false, name: "Retired" }));
    const before = await programs();
    expect(await as("owner").mutation(api.meetingPrograms.ensureDefaults, {})).toEqual({ created: 0 });
    expect(await programs()).toEqual(before);
  });

  it("scopes leaders to their own bacenta and preserves the dated regular list", async () => {
    const { t, ids, as } = await fixture();
    expect((await as("a").query(api.meetingPrograms.getAll, {})).map(program => program._id)).toEqual([ids.a]);
    expect((await as("a").query(api.people.getAll, {})).map(person => person._id)).toEqual(expect.arrayContaining([ids.regular, ids.leaderA]));
    expect((await as("a").query(api.people.getAll, {})).map(person => person._id)).not.toContain(ids.outsider);
    await expect(as("a").mutation(api.meetingPrograms.syncPeople, { programId: ids.b, leaderIds: [ids.leaderA], memberIds: [] })).rejects.toThrow();
    await expect(as("a").mutation(api.meetingPrograms.syncPeople, { programId: ids.a, leaderIds: [ids.leaderA, ids.leaderB], memberIds: [ids.regular] })).rejects.toThrow();
    const guest = await as("a").mutation(api.meetingPrograms.addGuest, { programId: ids.a, firstName: "New", lastName: "Guest", phone: "07123456789" });
    expect(guest?.member_status).toBe("guest");
    await expect(as("a").mutation(api.meetingPrograms.addGuest, { programId: ids.a, firstName: "New", lastName: "Guest", phone: "07123456789" })).rejects.toThrow(/matching person/i);
    await expect(as("b").mutation(api.meetingPrograms.addGuest, { programId: ids.a, firstName: "Hidden", lastName: "Guest" })).rejects.toThrow();
    await as("a").mutation(api.meetingPrograms.update, { id: ids.a, name: "Eastside Bacenta", description: "Wednesday gathering" });
    expect((await as("a").query(api.meetingPrograms.getAll, {}))[0].description).toBe("Wednesday gathering");
    await expect(as("a").mutation(api.meetingPrograms.update, { id: ids.a, active: false })).rejects.toThrow();

    const meeting = await as("a").mutation(api.meetings.record, {
      program_id: ids.a, meeting_type: "bacenta", meeting_date: "2026-09-24", attendanceData: [], markComplete: true, unnamed_guests_count: 0,
    });
    expect(meeting?.status).toBe("completed");
    const [absence] = await as("a").query(api.meetings.getAttendees, { meetingId: meeting!._id });
    expect(absence).toMatchObject({ person_id: ids.regular, status: "absent", expected_regular: true });
    const followUps = await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a });
    expect(followUps.rows).toHaveLength(1);
    const reason = { meetingId: meeting!._id, personId: ids.regular, absenceReason: "On holiday" };
    await expect(as("a").mutation(api.meetingFollowUps.setAbsenceReason, reason)).rejects.toThrow(/FORBIDDEN/);
    await as("owner").mutation(api.meetingFollowUps.setAbsenceReason, reason);
    expect((await as("owner").query(api.meetingFollowUps.getForProgram, { programId: ids.a })).rows[0].absence_reason).toBe("On holiday");
    expect(JSON.stringify(await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a }))).not.toContain("On holiday");
    const task = await as("a").mutation(api.meetingFollowUps.createTask, { meetingId: meeting!._id, personId: ids.regular, assignedLeaderId: ids.leaderA, dueDate: "2026-09-26" });
    expect(task?.meeting_id).toBe(meeting!._id);
    expect((await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a })).openTasks).toHaveLength(1);
    await as("owner").mutation(api.meetingPrograms.syncPeople, { programId: ids.b, leaderIds: [ids.leaderB], memberIds: [ids.regular] });
    const sameDayMeeting = await as("b").mutation(api.meetings.record, { program_id: ids.b, meeting_type: "bacenta", meeting_date: "2026-09-24", attendanceData: [], markComplete: true });
    const otherTask = await as("b").mutation(api.meetingFollowUps.createTask, { meetingId: sameDayMeeting!._id, personId: ids.regular, assignedLeaderId: ids.leaderB, dueDate: "2026-09-27" });
    expect(otherTask?.meeting_id).not.toBe(task?.meeting_id);
    expect((await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a })).tasks.map(item => item._id)).toEqual([task!._id]);
    const edit = await as("a").query(api.meetings.getForEdit, { id: meeting!._id });
    await as("a").mutation(api.meetings.record, { id: meeting!._id, expectedRegisterVersion: edit.version, program_id: ids.a, meeting_type: "bacenta", meeting_date: "2026-09-24", attendanceData: [{ person_id: ids.regular, status: "present" }], markComplete: true });
    const [corrected] = await as("a").query(api.meetings.getAttendees, { meetingId: meeting!._id });
    expect(corrected).toMatchObject({ status: "present", expected_regular: true });
    expect((await t.run(ctx => ctx.db.get(corrected._id)))?.absence_reason).toBeUndefined();
    expect((await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a })).tasks.map(item => item._id)).toEqual([task!._id]);
    await expect(as("b").query(api.meetingFollowUps.getForProgram, { programId: ids.a })).rejects.toThrow();
    await expect(as("b").mutation(api.meetingFollowUps.createTask, { meetingId: meeting!._id, personId: ids.regular, assignedLeaderId: ids.leaderB, dueDate: "2026-09-26" })).rejects.toThrow();
    await expect(as("a").mutation(api.meetings.record, { program_id: ids.b, meeting_type: "bacenta", meeting_date: "2026-09-24", attendanceData: [], markComplete: true })).rejects.toThrow();
    expect((await t.run(ctx => ctx.db.query("meeting_attendance").collect())).filter(row => row.meeting_id === meeting!._id)).toHaveLength(1);
    await as("owner").mutation(api.meetingPrograms.syncPeople, { programId: ids.a, leaderIds: [ids.leaderA], memberIds: [] });
    expect(await as("a").query(api.people.getById, { id: ids.regular })).toBeNull();
    const revoked = await as("a").query(api.meetingFollowUps.getForProgram, { programId: ids.a });
    expect(revoked.rows).toHaveLength(0);
    expect(revoked.tasks).toHaveLength(0);
    await expect(as("a").query(api.meetings.getForEdit, { id: meeting!._id })).rejects.toThrow(/full register/);
    await expect(as("a").mutation(api.meetings.record, { id: meeting!._id, expectedRegisterVersion: edit.version, program_id: ids.a, meeting_type: "bacenta", meeting_date: "2026-09-24", attendanceData: [], markComplete: true })).rejects.toThrow(/full register/);
    expect((await as("owner").query(api.meetings.getForEdit, { id: meeting!._id })).attendanceData).toMatchObject([{ person_id: ids.regular, status: "present" }]);
  });
});

it('archives and restores a template without deleting its meetings or roster', async () => {
  const { t, ids, as } = await fixture();
  const meetingId = await t.run(ctx => ctx.db.insert('meetings', { program_id: ids.a, meeting_type: 'bacenta', meeting_date: '2026-10-07', status: 'completed', attendance_count: 0, created_at: now, updated_at: now }));
  await as('owner').mutation(api.meetingPrograms.archive, { id: ids.a });
  expect((await as('owner').query(api.meetingPrograms.getAll, {})).map(program => program._id)).not.toContain(ids.a);
  expect((await as('owner').query(api.meetingPrograms.getAll, { includeArchived: true })).find(program => program._id === ids.a)?.member_ids).toContain(ids.regular);
  expect(await t.run(ctx => ctx.db.get(meetingId))).not.toBeNull();
  await as('owner').mutation(api.meetingPrograms.update, { id: ids.a, active: true });
  expect((await as('owner').query(api.meetingPrograms.getAll, {})).map(program => program._id)).toContain(ids.a);
  await expect(as('a').mutation(api.meetingPrograms.archive, { id: ids.a })).rejects.toThrow();
});

it('lets a Bacenta leader add a newcomer without a surname and keeps the profile available for follow-up', async () => {
  const { t, ids, as } = await fixture();
  const guest = await as('a').mutation(api.meetingPrograms.addGuest, { programId: ids.a, firstName: 'Ama' });
  expect(guest).toMatchObject({ first_name: 'Ama', last_name: '', surname_status: 'missing', member_status: 'guest' });
  expect((await as('a').query(api.people.getAll, {})).map(person => person._id)).toContain(guest!._id);
  expect((await t.run(ctx => ctx.db.query('follow_up_assignments').collect())).find(row => row.person_id === guest!._id)?.assigned_leader_id).toBe(ids.leaderA);
});

it("keeps a leader's own profile read-only even when listed on the roster", async () => {
  const { t, ids, as } = await fixture();
  await as("a").mutation(api.meetingPrograms.syncPeople, { programId: ids.a, leaderIds: [ids.leaderA], memberIds: [ids.leaderA, ids.regular] });
  await expect(as("a").mutation(api.people.update, { id: ids.leaderA, first_name: "Changed" })).rejects.toThrow(/FORBIDDEN/);
  expect((await t.run(ctx => ctx.db.get(ids.leaderA)))?.first_name).toBe("Leader A");
  await as("a").mutation(api.people.update, { id: ids.regular, first_name: "Updated" });
  const recorded = await as("a").mutation(api.meetings.record, {
    program_id: ids.a, meeting_type: "bacenta", meeting_date: "2026-09-24", markComplete: true,
    attendanceData: [{ person_id: ids.leaderA, status: "present" }],
  });
  expect(recorded?.attendee_ids).toContain(ids.leaderA);
  await expect(as("a").mutation(api.evangelism.update, { id: ids.leaderA, first_name: "Changed" })).rejects.toThrow(/FORBIDDEN/);
});

describe("meeting register edits", () => {
  const details = { meeting_date: "2026-09-24", meeting_type: "bacenta", markComplete: true };

  it.each([true, false])("lets admins review missing profiles without silently dropping them (completed %s)", async completed => {
    const { t, as, ids } = await fixture();
    const editor = as(completed ? "admin" : "owner");
    const payload = { ...details, program_id: ids.a, attendanceData: [{ person_id: ids.leaderA }] };
    const { _id: id } = await editor.mutation(api.meetings.record, {
      ...payload, markComplete: completed,
      attendanceData: completed ? [...payload.attendanceData, { person_id: ids.regular }] : payload.attendanceData,
    });
    const read = () => editor.query(api.meetings.getForEdit, { id });
    const old = await read();
    await t.run(ctx => ctx.db.delete(ids.regular));
    await expect(as("a").query(api.meetings.getForEdit, { id })).rejects.toThrow(/administrator/);
    const draft = await read();
    expect(draft.missingProfiles).toEqual({ count: 1, present: completed ? 1 : 0 });
    expect(draft.people.map(p => p.id)).toEqual([ids.leaderA]);
    const save = { ...payload, id, expectedRegisterVersion: draft.version };
    await expect(editor.mutation(api.meetings.record, { ...save, expectedRegisterVersion: old.version })).rejects.toThrow(/changed/);
    await expect(editor.mutation(api.meetings.record, save)).rejects.toThrow(/confirm/i);
    await expect(editor.mutation(api.meetings.syncAttendance, {
      meetingId: id, expectedRegisterVersion: draft.version, attendanceData: [], unnamedGuestsCount: 0, markComplete: true,
    })).rejects.toThrow(/confirm/i);
    await expect(as("a").mutation(api.meetings.record, { ...save, removeMissingProfiles: true })).rejects.toThrow(/administrator/);
    expect(await read()).toEqual(draft);
    await editor.mutation(api.meetings.record, { ...save, removeMissingProfiles: true });
    expect((await read()).attendanceData).toEqual([{ person_id: ids.leaderA, status: "present", first_timer: false }]);
    expect((await read()).missingProfiles).toBeUndefined();
    expect(await t.run(ctx => ctx.db.query("meeting_program_members").collect())).toHaveLength(1);
  });

  it.each([
    { completed: true, formAbsence: false },
    { completed: false, formAbsence: false },
    { completed: false, formAbsence: true },
  ])("keeps confirmed removals across programme changes (completed $completed, form absence $formAbsence)", async ({ completed, formAbsence }) => {
    const { t, as, ids } = await fixture();
    const admin = as("admin");
    await admin.mutation(api.meetingPrograms.syncPeople, {
      programId: ids.b, leaderIds: [ids.leaderB], memberIds: [ids.regular, ids.outsider],
    });
    const { _id: id } = await admin.mutation(api.meetings.record, {
      ...details, program_id: ids.a, markComplete: completed, attendanceData: [{ person_id: ids.leaderA }],
    });
    await t.run(ctx => ctx.db.delete(ids.regular));
    const read = () => admin.query(api.meetings.getForEdit, { id });
    const draft = await read();
    expect(draft.missingProfiles).toEqual({ count: 1, present: 0 });
    const change = {
      ...details, id, program_id: ids.b, expectedRegisterVersion: draft.version,
      attendanceData: formAbsence
        ? [...draft.attendanceData, { person_id: ids.regular, status: "absent" }]
        : draft.attendanceData,
    };
    await expect(admin.mutation(api.meetings.record, change)).rejects.toThrow(/confirm/i);
    await admin.mutation(api.meetings.record, { ...change, removeMissingProfiles: true });
    const saved = await read();
    expect(saved.meeting).toMatchObject({ program_id: ids.b, attendance_count: 1 });
    expect(saved.missingProfiles).toBeUndefined();
    expect(saved.expectedIds).toEqual(completed ? [] : [ids.outsider]);
    expect(saved.attendanceData).toContainEqual({ person_id: ids.leaderA, status: "present", first_timer: false });
    expect(await t.run(ctx => ctx.db.query("meeting_program_members").collect())).toHaveLength(3);
  });

  it("does not extend removal confirmation to a missing person only on the new roster", async () => {
    const { t, as, ids } = await fixture();
    const admin = as("admin");
    await admin.mutation(api.meetingPrograms.syncPeople, {
      programId: ids.b, leaderIds: [ids.leaderB], memberIds: [ids.regular, ids.outsider],
    });
    const { _id: id } = await admin.mutation(api.meetings.record, {
      ...details, program_id: ids.a, markComplete: false, attendanceData: [],
    });
    await t.run(async ctx => {
      await ctx.db.delete(ids.regular);
      await ctx.db.delete(ids.outsider);
    });
    const read = () => admin.query(api.meetings.getForEdit, { id });
    const draft = await read();
    await expect(admin.mutation(api.meetings.record, {
      ...details, id, program_id: ids.b, attendanceData: [],
      expectedRegisterVersion: draft.version, removeMissingProfiles: true,
    })).rejects.toThrow(/person not found/i);
    expect(await read()).toEqual(draft);
  });

  it("prevents an old register from erasing a later check-in or its visit evidence", async () => {
    const { t, as, ids } = await fixture();
    const owner = as("owner");
    const payload = { ...details, program_id: ids.a, attendanceData: [], unnamed_guests_count: 2 };
    const { _id: id } = await owner.mutation(api.meetings.record, payload);
    await owner.mutation(api.meetings.addAttendee, { meetingId: id, personId: ids.regular });
    await expect(owner.mutation(api.meetings.record, { ...payload, id })).rejects.toThrow(/reopen/i);
    await expect(owner.mutation(api.meetings.syncAttendance, {
      meetingId: id, attendanceData: [], unnamedGuestsCount: 0, markComplete: true,
    })).rejects.toThrow(/reopen/i);
    expect((await t.run(ctx => ctx.db.get(ids.regular)))?.first_visit_date).toBe(details.meeting_date);
    expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ attendance_count: 3, unnamed_guests_count: 2 });
  });

  it("rejects stale details and attendance before any edits, then allows a reviewed correction", async () => {
    const { t, as, ids } = await fixture();
    const owner = as("owner");
    const original = { ...details, program_id: ids.a, location: "Hall", unnamed_guests_count: 2, attendanceData: [] };
    const { _id: id } = await owner.mutation(api.meetings.record, original);
    const draft = await owner.query(api.meetings.getForEdit, { id });
    await owner.mutation(api.meetings.addAttendee, { meetingId: id, personId: ids.regular });
    const saved = () => t.run(async ctx => ({
      meeting: await ctx.db.get(id), people: await ctx.db.query("people").collect(),
      rows: await ctx.db.query("meeting_attendance").collect(), audit: await ctx.db.query("security_audit").collect(),
    }));
    const before = await saved();
    const retry = { ...original, id, expectedRegisterVersion: draft.version, location: "Stale" };
    await expect(owner.mutation(api.meetings.record, retry)).rejects.toThrow(/meeting changed/i);
    await expect(owner.mutation(api.meetings.syncAttendance, {
      meetingId: id, expectedRegisterVersion: draft.version, attendanceData: [], unnamedGuestsCount: 0, markComplete: false,
    })).rejects.toThrow(/meeting changed/i);
    expect(await saved()).toEqual(before);
    const fresh = await owner.query(api.meetings.getForEdit, { id });
    expect(fresh.attendanceData).toMatchObject([{ person_id: ids.regular, status: "present" }]);
    const corrected = await owner.mutation(api.meetings.record, {
      ...original, id, expectedRegisterVersion: fresh.version, location: "Chapel",
    });
    expect(corrected).toMatchObject({ location: "Chapel", total_attendance: 2, attendee_ids: [] });
    await expect(owner.mutation(api.meetings.record, retry)).rejects.toThrow(/meeting changed/i);
  });

  it("rejects a newly selected attendee merged away while the meeting draft was open", async () => {
    const { as, ids } = await fixture();
    const owner = as("owner");
    const payload = { ...details, program_id: ids.b, attendanceData: [{ person_id: ids.leaderB }] };
    const { _id: id } = await owner.mutation(api.meetings.record, payload);
    const read = () => owner.query(api.meetings.getForEdit, { id });
    const draft = await read();
    const attendanceData = [...draft.attendanceData, { person_id: ids.regular, status: "present" }];
    const retained = await owner.mutation(api.people.create, { first_name: "Retained", last_name: "Test", member_status: "guest" });
    const merge = { sourceId: ids.regular, targetId: retained!._id };
    const { sourceUpdatedAt, targetUpdatedAt } = await owner.query(api.people.getMergePreview, merge);
    await owner.mutation(api.people.mergeReviewed, { ...merge, sourceUpdatedAt, targetUpdatedAt });

    const save = { ...payload, id, expectedRegisterVersion: draft.version, attendanceData, location: "Chapel" };
    await expect(as("b").mutation(api.meetings.record, save)).rejects.toThrow(/person not found/i);
    await expect(owner.mutation(api.meetings.record, save)).rejects.toThrow(/merged/i);
    await expect(owner.mutation(api.meetings.syncAttendance, {
      meetingId: id, expectedRegisterVersion: draft.version, attendanceData, unnamedGuestsCount: 0, markComplete: true,
    })).rejects.toThrow(/merged/i);
    expect(await read()).toEqual(draft);
  });

  it("keeps an existing historical row for a merged profile when editing meeting details", async () => {
    const { t, as, ids } = await fixture();
    const owner = as("owner");
    const payload = { ...details, program_id: ids.b, attendanceData: [{ person_id: ids.regular }] };
    const { _id: id } = await owner.mutation(api.meetings.record, payload);
    await t.run(ctx => ctx.db.patch(ids.regular, { member_status: "archived", merged_into_id: ids.outsider }));
    const draft = await owner.query(api.meetings.getForEdit, { id });
    const saved = await owner.mutation(api.meetings.record, {
      ...payload, id, expectedRegisterVersion: draft.version, attendanceData: draft.attendanceData, location: "Chapel",
    });
    expect(saved).toMatchObject({ location: "Chapel", attendee_ids: [ids.regular] });
  });

  it("detects equal-count swaps and flag changes without relying on a meeting timestamp", async () => {
    const { t, as, ids } = await fixture();
    const owner = as("owner");
    const payload = { ...details, meeting_type: "training", title: "Training", attendanceData: [{ person_id: ids.regular }] };
    const { _id: id } = await owner.mutation(api.meetings.record, payload);
    const read = () => owner.query(api.meetings.getForEdit, { id });
    const row = await t.run(ctx => ctx.db.query("meeting_attendance").unique());
    const before = await read();
    await t.run(ctx => ctx.db.patch(row!._id, { person_id: ids.outsider }));
    const swapped = await read();
    expect(swapped.meeting).toEqual(before.meeting);
    expect(swapped.version).not.toBe(before.version);
    await expect(owner.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: before.version })).rejects.toThrow(/meeting changed/i);
    await t.run(ctx => ctx.db.patch(row!._id, { arrived_late: true, left_early: true }));
    await expect(owner.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: swapped.version })).rejects.toThrow(/meeting changed/i);
    const fresh = await read();
    await owner.mutation(api.meetings.record, { ...payload, id, attendanceData: fresh.attendanceData, expectedRegisterVersion: fresh.version });
    expect(await t.run(ctx => ctx.db.get(row!._id))).toMatchObject({ person_id: ids.outsider, arrived_late: true, left_early: true });
  });

  it("tracks a pending roster and freezes it on completion", async () => {
    const { as, ids } = await fixture();
    const owner = as("owner");
    const create = { ...details, request_id: "pending", program_id: ids.a, markComplete: false, attendanceData: [] };
    const { _id: id } = await owner.mutation(api.meetings.record, create);
    expect((await owner.mutation(api.meetings.record, create))._id).toBe(id);
    const read = () => owner.query(api.meetings.getForEdit, { id });
    const initial = await read();
    expect(initial.expectedIds).toEqual([ids.regular]);
    const roster = (memberIds: typeof ids.regular[]) => owner.mutation(api.meetingPrograms.syncPeople, {
      programId: ids.a, leaderIds: [ids.leaderA], memberIds,
    });
    await roster([ids.outsider]);
    const complete = { ...details, program_id: ids.a, id, attendanceData: [] };
    await expect(owner.mutation(api.meetings.record, { ...complete, expectedRegisterVersion: initial.version })).rejects.toThrow(/changed/);
    const latest = await read();
    expect(latest.expectedIds).toEqual([ids.outsider]);
    await owner.mutation(api.meetings.record, { ...complete, expectedRegisterVersion: latest.version });
    const completed = await read();
    await roster([ids.regular]);
    expect(await read()).toMatchObject({ version: completed.version, expectedIds: [ids.outsider] });
  });

  it("protects a new absence note from an older leader draft without revealing it", async () => {
    const { as, ids } = await fixture();
    const owner = as("owner"), leader = as("a");
    const payload = { ...details, program_id: ids.a, attendanceData: [{ person_id: ids.regular, status: "excused" }] };
    const { _id: id } = await owner.mutation(api.meetings.record, { ...payload, notes: "Private meeting note" });
    const read = () => leader.query(api.meetings.getForEdit, { id });
    await expect(as("b").query(api.meetings.getForEdit, { id })).rejects.toThrow(/unavailable/i);
    const draft = await read();
    await owner.mutation(api.meetingFollowUps.setAbsenceReason, { meetingId: id, personId: ids.regular, absenceReason: "Private reason" });
    const latest = await read();
    expect(JSON.stringify(latest)).not.toMatch(/Private|absence_reason|gave_tithe|notes/);
    expect(latest.attendanceData).toMatchObject([{ person_id: ids.regular, status: "excused" }]);
    await expect(leader.mutation(api.meetings.record, {
      ...payload, id, expectedRegisterVersion: draft.version, attendanceData: [{ person_id: ids.regular }],
    })).rejects.toThrow(/meeting changed/);
    await leader.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: latest.version });
    expect((await owner.query(api.meetings.getAttendees, { meetingId: id }))[0].absence_reason).toBe("Private reason");
    expect((await owner.query(api.meetings.getForEdit, { id })).meeting.notes).toBe("Private meeting note");
  });

  it("invalidates edits on metadata changes, cancellation and loss of access", async () => {
    const { t, as, ids } = await fixture();
    const owner = as("owner"), leader = as("a");
    const payload = { ...details, program_id: ids.a, markComplete: false, attendanceData: [] };
    const { _id: id } = await owner.mutation(api.meetings.record, payload);
    const read = () => leader.query(api.meetings.getForEdit, { id });
    const first = await read();
    await owner.mutation(api.meetings.update, { id, unnamed_guests_count: 4, location: "Garden" });
    await expect(leader.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: first.version })).rejects.toThrow(/meeting changed/i);
    const second = await read();
    await owner.mutation(api.meetings.update, { id, status: "cancelled" });
    await expect(leader.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: second.version })).rejects.toThrow(/meeting changed/i);
    const account = await t.run(ctx => ctx.db.query("crm_users").withIndex("by_external_auth_id",
      q => q.eq("external_auth_id", "https://identity.example/|a")).unique());
    await t.run(ctx => ctx.db.patch(account!._id, { status: "inactive" }));
    await expect(read()).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    await expect(leader.mutation(api.meetings.record, { ...payload, id, expectedRegisterVersion: second.version })).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "cancelled", location: "Garden", unnamed_guests_count: 4 });
  });
});
