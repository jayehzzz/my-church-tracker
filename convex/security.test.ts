import { convexTest } from "convex-test";
import { describe, expect, it, afterEach, vi } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const domainModules = import.meta.glob(["./*.ts", "!./*.test.ts", "!./schema.ts", "!./auth.config.ts"]);
const now = "2026-09-05T09:00:00.000Z";

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const person = (first_name: string, member_status = "guest") => ctx.db.insert("people", {
      first_name, last_name: "Fixture", member_status, notes: "Confidential pastoral note", created_at: now, updated_at: now,
    });
    const ownerPerson = await person("Owner", "leader");
    const leaderPerson = await person("Leader", "leader");
    const otherLeader = await person("Other leader", "leader");
    const assigned = await person("Assigned");
    const outside = await person("Outside");
    const users: Record<string, any> = {};
    for (const [name, role, personId, confidential] of [
      ["owner", "owner", ownerPerson, true], ["admin", "admin", ownerPerson, false],
      ["leader", "leader", leaderPerson, false], ["pastoral", "leader", leaderPerson, true],
      ["viewer", "viewer", undefined, false],
    ] as const) {
      users[name] = await ctx.db.insert("crm_users", {
        external_auth_id: `https://identity.example/|${name}`, role, person_id: personId,
        can_view_confidential: confidential, status: "active", created_at: now, updated_at: now,
      });
    }
    const assignment = await ctx.db.insert("follow_up_assignments", { person_id: assigned, assigned_leader_id: leaderPerson,
      status: "active", assigned_at: now, created_at: now, updated_at: now });
    const task = await ctx.db.insert("follow_up_tasks", { person_id: assigned, assigned_leader_id: leaderPerson,
      due_date: "2026-09-06", status: "open", task_type: "follow_up", priority: "normal", notes: "Private task note", created_at: now, updated_at: now });
    const outsideTask = await ctx.db.insert("follow_up_tasks", { person_id: outside, assigned_leader_id: otherLeader,
      due_date: "2026-09-06", status: "open", task_type: "follow_up", priority: "normal", created_at: now, updated_at: now });
    const visit = await ctx.db.insert("visitations", { person_id: assigned, visited_by_id: leaderPerson,
      visit_date: "2026-09-05", outcome: "concerns_shared", follow_up_required: false, notes: "Private care note", created_at: now });
    return { ownerPerson, leaderPerson, otherLeader, assigned, outside, users, assignment, task, outsideTask, visit };
  });
  const as = (name: string) => t.withIdentity({ issuer: "https://identity.example/", subject: name, tokenIdentifier: `https://identity.example/|${name}` });
  return { t, ids, as };
}

afterEach(() => vi.unstubAllEnvs());

describe("public backend boundaries", () => {
  it("keeps a care retry scoped to the original leader with current confidential access", async () => {
    const { t, as, ids } = await fixture();
    const payload = { request_id: "visit-retry", person_id: ids.assigned, visit_date: "2026-09-05",
      outcome: "welcomed_encouraged", follow_up_required: false, notes: "Original" };
    const visit = await as("pastoral").mutation(api.visitations.create, payload);
    const retry = { ...payload, retry: { notes: "Original" }, notes: "New" };
    await expect(as("owner").mutation(api.visitations.create, retry)).rejects.toThrow(/history/i);
    await expect(as("leader").mutation(api.visitations.create, retry)).rejects.toThrow(/FORBIDDEN/);
    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    await expect(as("pastoral").mutation(api.visitations.create, retry)).rejects.toThrow(/FORBIDDEN/);
    expect((await t.run(ctx => ctx.db.get(visit!._id)))?.notes).toBe("Original");
  });

  it("distinguishes same-name sign-ins and marks the current account without exposing identity IDs", async () => {
    const { t, as } = await fixture();
    const identity = { issuer: "https://identity.example/", subject: "auth0|new-password", email: "jayden@example.test", emailVerified: true };
    const password = t.withIdentity(identity);
    await password.mutation(api.access.requestAccess, {});
    const [request] = await as("owner").query(api.access.listAccessRequests, {});
    const accountId = await as("owner").mutation(api.access.approveAccessRequest, {
      requestId: request.id, role: "owner", status: "active", displayName: "Jayden", canViewConfidential: true,
    });
    await t.run(async ctx => {
      await ctx.db.insert("crm_users", { external_auth_id: "https://identity.example/|google-oauth2|old", display_name: "Jayden", role: "owner", status: "active", created_at: now, updated_at: now });
      // Existing approvals may predate email persistence.
      await ctx.db.patch(accountId, { email: undefined });
    });
    const accounts = await password.query(api.access.listManagedAccounts, {});
    expect(accounts.find(a => a.id === accountId)).toMatchObject({ email: identity.email, signInMethod: "Email and password", isCurrentAccount: true });
    expect(accounts.find(a => a.signInMethod === "Google")).toMatchObject({ displayName: "Jayden", isCurrentAccount: false });
    expect(accounts.every(a => !("external_auth_id" in a))).toBe(true);
    expect(accounts.filter(a => a.isCurrentAccount)).toHaveLength(1);
    await expect(as("leader").query(api.access.listManagedAccounts, {})).rejects.toThrow();
  });

  it("requires verified email for password accounts without merging identities by email", async () => {
    const { t, as } = await fixture();
    const identity = { issuer: "https://identity.example/", subject: "auth0|password-user", email: "owner@example.test", emailVerified: false };
    await expect(t.withIdentity(identity).mutation(api.access.requestAccess, {})).rejects.toThrow(/EMAIL_VERIFICATION_REQUIRED/);
    const verified = t.withIdentity({ ...identity, emailVerified: true });
    await expect(verified.query(api.access.me, {})).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    await verified.mutation(api.access.requestAccess, {});
    const requests = await as("owner").query(api.access.listAccessRequests, {});
    await as("owner").mutation(api.access.approveAccessRequest, { requestId: requests[0].id, role: "viewer", status: "active", canViewConfidential: false });
    expect(await verified.query(api.access.me, {})).toHaveProperty("role", "viewer");
    await expect(t.withIdentity(identity).query(api.access.me, {})).rejects.toThrow(/EMAIL_VERIFICATION_REQUIRED/);
  });

  it("returns just the permitted attendance links and flags in newest-first order", async () => {
    const { t, as, ids } = await fixture();
    await t.run(async ctx => {
      const service_id = await ctx.db.insert("services", { service_date: "2026-09-01", service_type: "sunday", created_at: now });
      await ctx.db.insert("attendance", { service_id, person_id: ids.outside, gave_tithe: true, created_at: now });
      await ctx.db.insert("attendance", { service_id, person_id: ids.assigned, first_timer: true, gave_tithe: true, created_at: "2026-09-06T09:00:00Z" });
    });
    const read = (name: string) => as(name).query(api.attendance.getRegisterRows, {});
    const rows = await read("owner");
    expect(rows.map(row => row.person_id)).toEqual([ids.assigned, ids.outside]);
    expect(rows[0]).toMatchObject({ first_timer: true, gave_tithe: true });
    for (const row of rows) {
      expect(row).not.toHaveProperty("people");
      expect(row).not.toHaveProperty("services");
    }
    expect(await read("leader")).toMatchObject([{ person_id: ids.assigned, first_timer: true }]);
    expect(JSON.stringify(await read("pastoral"))).not.toMatch(/gave_tithe|notes/);
    await expect(read("viewer")).rejects.toThrow(/FORBIDDEN/);
    await t.run(ctx => ctx.db.patch(ids.users.leader, { status: "inactive" }));
    await expect(read("leader")).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
  });

  it("hides giving evidence on all assigned-person projections and rejects giving edits", async () => {
    const { t, as, ids } = await fixture();
    await t.run(async ctx => {
      await ctx.db.patch(ids.assigned, { is_tither: true, contact_date: "2026-09-01" });
      const service = await ctx.db.insert("services", { service_date: "2026-09-01", service_type: "sunday", created_at: now, updated_at: now });
      await ctx.db.insert("attendance", { service_id: service, person_id: ids.assigned, gave_tithe: true, created_at: now });
    });
    for (const name of ["leader", "admin"]) {
      expect(JSON.stringify(await as(name).query(api.people.getAll, {}))).not.toContain('is_tither');
      expect(JSON.stringify(await as(name).query(api.evangelism.getAll, {}))).not.toContain('is_tither');
      const attendance = await as(name).query(api.attendance.getAll, {});
      expect(attendance).toHaveLength(1);
      expect(JSON.stringify(attendance)).not.toMatch(/gave_tithe|is_tither/);
      await expect(as(name).mutation(api.people.update, { id: ids.assigned, is_tither: false })).rejects.toThrow(/FORBIDDEN/);
      await expect(as(name).mutation(api.people.update, { id: ids.assigned, clear_fields: ["is_tither"] })).rejects.toThrow(/FORBIDDEN/);
    }
    expect(await as("owner").query(api.people.getById, { id: ids.assigned })).toHaveProperty("is_tither", true);
  });

  it("allows a care-enabled leader to read care while denying giving", async () => {
    const { t, as, ids } = await fixture();
    await t.run(ctx => ctx.db.patch(ids.assigned, { is_tither: true }));
    const person = await as("pastoral").query(api.people.getById, { id: ids.assigned });
    expect(person).toHaveProperty("notes", "Confidential pastoral note");
    expect(person).not.toHaveProperty("is_tither");
    expect(await as("pastoral").query(api.visitations.getById, { id: ids.visit })).toHaveProperty("notes", "Private care note");
    await expect(as("pastoral").mutation(api.people.update, { id: ids.assigned, is_tither: false })).rejects.toThrow(/FORBIDDEN/);
    expect((await as("pastoral").query(api.access.me, {})).canViewGiving).toBe(false);
  });

  it("lets a leader collect a new contact with self-owned follow-up, never claim existing contacts", async () => {
    const { t, as, ids } = await fixture();
    const input = { first_name: "New contact", contact_date: "2026-09-05", response: "not_assessed" };
    const contact = await as("leader").mutation(api.evangelism.create, input);
    expect(contact).toMatchObject({ collected_by_id: ids.leaderPerson, member_status: "contact" });
    expect(await as("leader").query(api.evangelism.getById, { id: contact!._id })).not.toBeNull();
    const tasks = await t.run(ctx => ctx.db.query("follow_up_tasks").withIndex("by_person", q => q.eq("person_id", contact!._id)).collect());
    expect(tasks).toHaveLength(1);
    expect(tasks[0].assigned_leader_id).toBe(ids.leaderPerson);
    await as("leader").mutation(api.crm.completeTask, { taskId: tasks[0]._id, outcome: "no_response", nextActionDate: "2026-09-07", nextTaskType: "follow_up", skipAutomaticNextTask: true });
    await expect(as("leader").mutation(api.evangelism.create, { ...input, assigned_leader_id: ids.otherLeader })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.create, { ...input, collected_by_id: ids.otherLeader })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.create, { ...input, converted: true })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.create, { ...input, first_visit_date: "2026-09-05" })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.create, { ...input, attended_church: true })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.crm.assignContact, { personId: ids.outside, assignedLeaderId: ids.leaderPerson })).rejects.toThrow(/FORBIDDEN/);
    const quiet = await as("leader").mutation(api.evangelism.create, { ...input, response: "do_not_contact" });
    expect(await as("leader").query(api.evangelism.getById, { id: quiet!._id })).not.toBeNull();
    expect(await t.run(ctx => ctx.db.query("follow_up_tasks").withIndex("by_person", q => q.eq("person_id", quiet!._id)).collect())).toHaveLength(0);
  });

  it("every public handler rejects unauthenticated access before reading arguments or data", async () => {
    const t = convexTest(schema, modules);
    let checked = 0;
    for (const load of Object.values(domainModules)) {
      const module = await load() as Record<string, any>;
      for (const fn of Object.values(module)) {
        if (!fn?.isPublic || (!fn.isQuery && !fn.isMutation)) continue;
        await expect(t.run(ctx => fn._handler(ctx, {}))).rejects.toThrow(/UNAUTHENTICATED/);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(90);
  });

  it("requires exact verified issuer/subject and an active approved account", async () => {
    const { as, t, ids } = await fixture();
    await expect(as("unapproved").query(api.people.getAll, {})).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    await expect(t.withIdentity({ issuer: "https://attacker.example/", subject: "owner" }).query(api.people.getAll, {})).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    await t.run(ctx => ctx.db.patch(ids.users.owner, { status: "inactive" }));
    await expect(as("owner").query(api.people.getAll, {})).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
  });

  it("viewers see summary counts and cannot read personal records or write", async () => {
    const { as } = await fixture();
    expect(await as("viewer").query(api.access.summary, {})).toEqual({ members: 0, leaders: 3, guests: 2, contacts: 0 });
    await expect(as("viewer").query(api.people.getAll, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(as("viewer").mutation(api.people.create, { first_name: "No", last_name: "Access", member_status: "guest" })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("viewer").query(api.access.listAccounts, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(as("viewer").query(api.access.authorizeExport, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").query(api.access.authorizeExport, {})).rejects.toThrow(/FORBIDDEN/);
    expect(await as("admin").query(api.access.authorizeExport, {})).toBe(true);
  });

  it("rejects service-photo upload allocation for roles without gathering authority", async () => {
    const { as } = await fixture();
    await expect(as("viewer").mutation(api.servicePhotos.generateUploadUrl, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.servicePhotos.generateUploadUrl, {})).rejects.toThrow(/FORBIDDEN/);
  });

  it("scopes reads and mutations to explicit active assignments, not dropdown roles", async () => {
    const { as, ids, t } = await fixture();
    expect((await as("leader").query(api.people.getAll, {})).map(p => p._id).sort()).toEqual([ids.assigned, ids.leaderPerson].sort());
    expect(await as("leader").query(api.people.getById, { id: ids.outside })).toBeNull();
    await as("leader").mutation(api.people.update, { id: ids.assigned, first_name: "Updated" });
    await expect(as("leader").mutation(api.people.update, { id: ids.outside, first_name: "Forbidden" })).rejects.toThrow();
    await expect(as("leader").mutation(api.crm.completeTask, { taskId: ids.outsideTask, outcome: "no_response" })).rejects.toThrow();
    await expect(as("leader").mutation(api.crm.assignContact, { personId: ids.outside, assignedLeaderId: ids.leaderPerson })).rejects.toThrow(/FORBIDDEN/);
    await t.run(ctx => ctx.db.patch(ids.assignment, { status: "ended" }));
    expect(await as("leader").query(api.people.getById, { id: ids.assigned })).toBeNull();
  });

  it("protects confidential fields and care records even from an admin without a grant", async () => {
    const { as, ids } = await fixture();
    for (const name of ["admin", "leader"]) {
      expect(await as(name).query(api.people.getById, { id: ids.assigned })).not.toHaveProperty("notes");
      await expect(as(name).query(api.visitations.getById, { id: ids.visit })).rejects.toThrow(/FORBIDDEN/);
      await expect(as(name).mutation(api.people.update, { id: ids.assigned, notes: "overwrite" })).rejects.toThrow(/FORBIDDEN/);
      await expect(as(name).mutation(api.people.update, { id: ids.assigned, clear_fields: ["notes"] })).rejects.toThrow(/FORBIDDEN/);
    }
    expect(await as("pastoral").query(api.visitations.getById, { id: ids.visit })).toHaveProperty("notes", "Private care note");
    expect(await as("owner").query(api.people.getById, { id: ids.assigned })).toHaveProperty("notes", "Confidential pastoral note");
  });

  it("keeps profile task history operational without disclosing care outcomes", async () => {
    const { as, ids, t } = await fixture();
    const visit = await as("pastoral").mutation(api.visitations.create, {
      person_id: ids.assigned, source_task_id: ids.task, visit_date: "2026-09-06",
      outcome: "fixture_care_result", follow_up_required: true, follow_up_date: "2026-09-10",
    });
    const call = await t.run(ctx => ctx.db.insert("follow_up_tasks", {
      person_id: ids.assigned, assigned_leader_id: ids.leaderPerson, task_type: "follow_up",
      status: "open", priority: "normal", due_date: "2026-09-07", created_at: now, updated_at: now,
    }));
    await as("leader").mutation(api.crm.completeTask, {
      taskId: call, outcome: "no_response", followUpDate: "2026-09-07", skipAutomaticNextTask: true,
    });

    const profileFor = (name: string) => as(name).query(api.crm.getContactProfile, { personId: ids.assigned });
    const permitted = await profileFor("pastoral");
    expect(permitted.tasks.find(task => task._id === ids.task)).toHaveProperty("outcome", "fixture_care_result");
    expect(permitted.tasks.find(task => task._id === visit!.next_task_id)).toHaveProperty("source_visitation_id", visit!._id);

    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    for (const name of ["leader", "admin", "pastoral"]) {
      const profile = await profileFor(name);
      const completed = profile.tasks.find(task => task._id === ids.task);
      expect(completed).toMatchObject({ status: "completed", assigned_leader_id: ids.leaderPerson, priority: "normal" });
      expect(completed).not.toHaveProperty("outcome");
      const next = profile.tasks.find(task => task._id === visit!.next_task_id);
      expect(next).toMatchObject({ status: "open", task_type: "member_care", due_date: "2026-09-10" });
      expect(next).not.toHaveProperty("source_visitation_id");
      expect(next).not.toHaveProperty("priority");
      expect(JSON.stringify(profile)).not.toContain("fixture_care_result");
      expect(profile.tasks.find(task => task._id === call)).toHaveProperty("outcome", "no_response");
      expect(profile.follow_ups).toContainEqual(expect.objectContaining({ source_task_id: call, outcome: "no_response" }));
    }

    // A care status still identifies older history without a visit link.
    const careRow = permitted.follow_ups.find(row => row.source_task_id === ids.task)!;
    await t.run(ctx => ctx.db.patch(careRow._id, { source_visitation_id: undefined }));
    expect(JSON.stringify(await profileFor("leader"))).not.toContain("fixture_care_result");
  });

  it("protects linked tasks in both correction previews while keeping ordinary call results", async () => {
    const { as, ids, t } = await fixture();
    const call = await as("leader").mutation(api.crm.completeTask, {
      taskId: ids.task, outcome: "no_response", followUpDate: "2026-09-05", nextActionDate: "2026-09-06",
      commitment: { gatheringType: "sunday_service", gatheringDate: "2026-09-13", response: "maybe" },
    });
    expect(call.task?.outcome).toBe("no_response");
    const nextId = call.next_task!._id;
    const visit = await as("pastoral").mutation(api.visitations.create, {
      person_id: ids.assigned, source_task_id: nextId, visit_date: "2026-09-06",
      outcome: "fixture_care_result", follow_up_required: false,
    });
    const preview = (name: string) => as(name).query(api.corrections.previewFollowUp, { followUpId: call.follow_up!._id });
    const linked = (name: string) => as(name).query(api.corrections.previewCommitment, { commitmentId: call.commitment!._id });
    expect((await preview("pastoral")).next_task.outcome).toBe("fixture_care_result");
    expect((await linked("owner")).linked_tasks).toContainEqual(expect.objectContaining({ _id: nextId, outcome: "fixture_care_result" }));

    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    for (const name of ["leader", "admin", "pastoral"]) {
      const result = await preview(name);
      expect(result.source_task).toMatchObject({ outcome: "no_response", priority: "normal" });
      expect(result.next_task).toMatchObject({ _id: nextId, status: "completed", priority: "normal" });
      expect(result.next_task).not.toHaveProperty("outcome");
      expect(result.can_cancel_next_task).toBe(false);
      const commitment = await linked(name);
      expect(commitment.linked_tasks).toContainEqual(expect.objectContaining({ _id: ids.task, outcome: "no_response" }));
      expect(commitment.linked_tasks).toContainEqual(expect.objectContaining({ _id: nextId, status: "completed" }));
      expect(JSON.stringify([result, commitment])).not.toContain("fixture_care_result");
    }

    // Removing a visit leaves the completed task with no supporting history.
    await as("owner").mutation(api.visitations.remove, { id: visit!._id });
    expect((await preview("owner")).next_task.outcome).toBe("fixture_care_result");
    expect((await preview("leader")).next_task).not.toHaveProperty("outcome");
  });

  it("keeps legacy care history out of contact and leader timelines after revocation", async () => {
    const { as, ids, t } = await fixture();
    const legacy = await t.run(async ctx => {
      const row = { contact_id: ids.assigned, leader_id: ids.leaderPerson, follow_up_date: "2026-09-05", method: "call", created_at: now };
      await ctx.db.insert("follow_ups", { ...row, outcome: "no_response" });
      return ctx.db.insert("follow_ups", { ...row, care_status: "completed", outcome: "fixture_care_result" });
    });
    const timelines = (name: string) => Promise.all([
      as(name).query(api.follow_ups.getByContact, { contactId: ids.assigned }),
      as(name).query(api.follow_ups.getByLeader, { leaderId: ids.leaderPerson }),
    ]);
    for (const rows of await timelines("pastoral")) {
      expect(rows).toContainEqual(expect.objectContaining({ _id: legacy, outcome: "fixture_care_result" }));
    }
    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    for (const name of ["leader", "admin", "pastoral"]) {
      for (const rows of await timelines(name)) {
        expect(rows.map(row => row.outcome)).toEqual(["no_response"]);
      }
      await expect(as(name).query(api.corrections.previewFollowUp, { followUpId: legacy })).rejects.toThrow(/unavailable/);
    }
  });

  it("hides visit-derived priority in open queues without reordering or masking ordinary tasks", async () => {
    const { as, ids, t } = await fixture();
    const visit = await as("pastoral").mutation(api.visitations.create, {
      person_id: ids.assigned, visit_date: "2026-09-05", outcome: "concerns_shared",
      follow_up_required: true, follow_up_date: "2026-09-06",
    });
    const queue = (name: string) => as(name).query(api.meetingPrograms.getLeaderWorkspace, {});
    const dashboard = (name: string) => as(name).query(api.crm.getDashboard, { serviceDate: "2026-09-06" });
    const careId = visit!.next_task_id;
    expect((await queue("pastoral")).tasks.find(task => task._id === careId)).toMatchObject({
      source_visitation_id: visit!._id, priority: "high",
    });
    expect((await dashboard("pastoral")).open_tasks[0]._id).toBe(careId);
    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    const data = await dashboard("pastoral");
    expect(data.open_tasks[0]._id).toBe(ids.task);
    for (const tasks of [(await queue("pastoral")).tasks, data.open_tasks, data.member_care_tasks]) {
      const care = tasks.find(task => task._id === careId);
      expect(care).toMatchObject({ task_type: "member_care", status: "open", due_date: "2026-09-06" });
      expect(care).not.toHaveProperty("source_visitation_id");
      expect(care).not.toHaveProperty("priority");
    }
    expect(data.open_tasks.find(task => task._id === ids.task)?.priority).toBe("normal");
  });

  it("keeps programme task scheduling usable when a visit completes a meeting task", async () => {
    const { as, ids, t } = await fixture();
    const program = await as("owner").mutation(api.meetingPrograms.create, {
      code: "test", name: "Test", meeting_type: "bacenta", category: "bacenta", default_format: "in_person",
      leader_ids: [ids.leaderPerson], member_ids: [ids.assigned],
    });
    const programId = program!._id;
    const meeting = await as("leader").mutation(api.meetings.record, {
      program_id: programId, meeting_type: "bacenta", meeting_date: "2026-09-05", attendanceData: [], markComplete: true,
    });
    const task = await as("leader").mutation(api.meetingFollowUps.createTask, {
      meetingId: meeting!._id, personId: ids.assigned, assignedLeaderId: ids.leaderPerson, dueDate: "2026-09-06",
    });
    const visit = await as("pastoral").mutation(api.visitations.create, {
      person_id: ids.assigned, source_task_id: task!._id, visit_date: "2026-09-06",
      outcome: "fixture_care_result", follow_up_required: true, follow_up_date: "2026-09-10",
    });
    await t.run(ctx => ctx.db.patch(ids.task, { priority: "high" }));
    const programme = (name: string) => as(name).query(api.meetingFollowUps.getForProgram, { programId });
    expect((await programme("pastoral")).tasks[0].outcome).toBe("fixture_care_result");
    await t.run(ctx => ctx.db.patch(ids.users.pastoral, { can_view_confidential: false }));
    for (const name of ["leader", "admin", "pastoral"]) {
      const result = await programme(name);
      expect(result.tasks[0]).toMatchObject({ _id: task!._id, status: "completed", meeting_id: meeting!._id, program_id: programId });
      expect(result.tasks[0]).not.toHaveProperty("outcome");
      expect(result.openTasks.find(row => row._id === ids.task)?.priority).toBe("high");
      const next = result.openTasks.find(row => row._id === visit!.next_task_id);
      expect(next).toMatchObject({ status: "open", assigned_leader_id: ids.leaderPerson, due_date: "2026-09-10", task_type: "member_care" });
      expect(next).not.toHaveProperty("source_visitation_id");
      expect(next).not.toHaveProperty("priority");
    }
  });

  it("records the session actor and cannot forge completion/creation attribution", async () => {
    const { as, ids, t } = await fixture();
    await as("pastoral").mutation(api.crm.completeTask, {
      taskId: ids.task, completedById: ids.otherLeader, leaderId: ids.otherLeader,
      outcome: "no_response", skipAutomaticNextTask: true,
    });
    const task = await t.run(ctx => ctx.db.get(ids.task));
    expect(task?.completed_by_id).toBe(ids.leaderPerson);
    const audits = await t.run(ctx => ctx.db.query("security_audit").collect());
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.every(a => a.actor_user_id === ids.users.pastoral)).toBe(true);
    expect(JSON.stringify(audits)).not.toContain("Private");
    const created = await as("pastoral").mutation(api.crm.createTask, { personId: ids.assigned, assignedLeaderId: ids.leaderPerson,
      createdById: ids.otherLeader, dueDate: "2026-09-08", taskType: "follow_up" });
    expect(created?.created_by_id).toBe(ids.leaderPerson);
  });

  it("cannot reparent accessible care rows or delegate tasks outside the assigned scope", async () => {
    const { as, ids, t } = await fixture();
    await expect(as("pastoral").mutation(api.visitations.update, { id: ids.visit, person_id: ids.outside })).rejects.toThrow();
    await expect(as("pastoral").mutation(api.crm.createTask, { personId: ids.assigned, assignedLeaderId: ids.otherLeader,
      dueDate: "2026-09-08", taskType: "follow_up" })).rejects.toThrow();
    expect((await t.run(ctx => ctx.db.get(ids.visit)))?.person_id).toBe(ids.assigned);
  });

  it("only owners approve provider-verified requests and they cannot remove the last active owner", async () => {
    const { as, ids } = await fixture();
    await expect(as("admin").query(api.access.listAccessRequests, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(as("admin").mutation(api.access.setAccount, {
      tokenIdentifier: "https://identity.example/|new", role: "viewer", status: "active", canViewConfidential: false,
    })).rejects.toThrow(/FORBIDDEN/);
    expect(await as("new").mutation(api.access.requestAccess, {})).toEqual({ state: "pending" });
    // Repeated clicks do not create or change a second approval request.
    expect(await as("new").mutation(api.access.requestAccess, {})).toEqual({ state: "pending" });
    const requests = await as("owner").query(api.access.listAccessRequests, {});
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("external_auth_id");
    await expect(as("admin").mutation(api.access.rejectAccessRequest, { requestId: requests[0].id })).rejects.toThrow(/FORBIDDEN/);
    await as("owner").mutation(api.access.rejectAccessRequest, { requestId: requests[0].id });
    expect(await as("owner").query(api.access.listAccessRequests, {})).toHaveLength(0);
    // A declined identity can ask again later; declining never creates app access.
    expect(await as("new").mutation(api.access.requestAccess, {})).toEqual({ state: "pending" });
    const [replacementRequest] = await as("owner").query(api.access.listAccessRequests, {});
    await expect(as("owner").mutation(api.access.approveAccessRequest, {
      requestId: replacementRequest.id, role: "leader", status: "active", canViewConfidential: false,
    })).rejects.toThrow(/LINKED_PERSON_REQUIRED/);
    await as("owner").mutation(api.access.approveAccessRequest, {
      requestId: replacementRequest.id, role: "viewer", status: "active", canViewConfidential: false,
    });
    expect(await as("new").query(api.access.me, {})).toHaveProperty("role", "viewer");
    const managed = await as("owner").query(api.access.listManagedAccounts, {});
    const newAccount = managed.find(account => account.id !== ids.users.viewer && account.role === "viewer");
    expect(newAccount).toBeTruthy();
    expect(newAccount).not.toHaveProperty("external_auth_id");
    await expect(as("owner").mutation(api.access.updateAccount, {
      accountId: newAccount!.id, role: "viewer", status: "active", canViewConfidential: true,
    })).rejects.toThrow(/VIEWER_CANNOT_READ_NOTES/);
    await as("owner").mutation(api.access.updateAccount, {
      accountId: newAccount!.id, role: "viewer", status: "inactive", canViewConfidential: false,
    });
    await expect(as("new").query(api.access.me, {})).rejects.toThrow(/ACCOUNT_NOT_APPROVED/);
    await expect(as("owner").mutation(api.access.updateAccount, {
      accountId: ids.users.owner, role: "owner", status: "inactive", canViewConfidential: true,
    })).rejects.toThrow(/LAST_OWNER_REQUIRED/);
    await expect(as("owner").mutation(api.access.setAccount, {
      tokenIdentifier: "https://identity.example/|not-requested", role: "viewer", status: "active", canViewConfidential: false,
    })).rejects.toThrow(/ACCESS_REQUEST_REQUIRED/);
  });

  it("keeps account links out of ordinary merge/delete operations", async () => {
    const { as, ids } = await fixture();
    await expect(as("owner").mutation(api.people.remove, { id: ids.ownerPerson })).rejects.toThrow(/UNLINK_ACCOUNT/);
    await expect(as("owner").query(api.people.getMergePreview, { sourceId: ids.leaderPerson, targetId: ids.otherLeader })).rejects.toThrow(/UNLINK_ACCOUNT/);
  });
});

describe("maintenance safeguards", () => {
  it("registers seeds, migration and reset functions as internal only", async () => {
    for (const [path, names] of Object.entries({
      "./seed.ts": ["seed"], "./seed_simple.ts": ["seed"],
      "./migrations.ts": ["removeBasontaWorkerRole", "seedEvangelismContacts", "reclassifyOutreachOnlyGuests"],
      "./meetings.ts": ["migrateLegacyMeetings"], "./maintenance.ts": ["resetDisposableData"],
      "./access.ts": ["provisionFirstOwner"],
    })) {
      const mod = await modules[path]() as Record<string, any>;
      for (const name of names) { expect(mod[name].isInternal).toBe(true); expect(mod[name].isPublic).not.toBe(true); }
    }
  });

  it("fails closed without explicit flags and exact deployment confirmation", async () => {
    const { t } = await fixture();
    vi.stubEnv("CHURCH_MAINTENANCE_ENABLED", "false");
    await expect(t.mutation(internal.maintenance.resetDisposableData, { confirmation: "anything" })).rejects.toThrow(/MAINTENANCE_DISABLED/);
    vi.stubEnv("CHURCH_MAINTENANCE_ENABLED", "true");
    vi.stubEnv("CONVEX_CLOUD_URL", "https://innocent-name.convex.cloud");
    vi.stubEnv("CHURCH_DATA_DISPOSABLE", "true");
    vi.stubEnv("CHURCH_ENV", "production");
    await expect(t.mutation(internal.maintenance.resetDisposableData, { confirmation: "DISPOSABLE https://innocent-name.convex.cloud" })).rejects.toThrow(/DISPOSABLE_ENVIRONMENT_REQUIRED/);
    vi.stubEnv("CHURCH_ENV", "test");
    await expect(t.mutation(internal.seed_simple.seed, { confirmation: "wrong" })).rejects.toThrow(/DISPOSABLE_ENVIRONMENT_REQUIRED/);
  });

  it("resets the complete relational schema, including access, recovery and newer tables", async () => {
    const { t, ids } = await fixture();
    await t.run(ctx => ctx.db.insert("security_audit", { actor_user_id: ids.users.owner, operation: "fixture", record_id: ids.assigned, created_at: now }));
    vi.stubEnv("CHURCH_MAINTENANCE_ENABLED", "true");
    vi.stubEnv("CHURCH_DATA_DISPOSABLE", "true");
    vi.stubEnv("CHURCH_ENV", "test");
    vi.stubEnv("CONVEX_CLOUD_URL", "https://disposable.example");
    const result = await t.mutation(internal.maintenance.resetDisposableData, { confirmation: "DISPOSABLE https://disposable.example" });
    expect(result.tables.sort()).toEqual(Object.keys(schema.tables).sort());
    expect(result.deleted).toBeGreaterThan(10);
    await t.run(async ctx => { for (const table of result.tables) expect(await ctx.db.query(table).collect()).toEqual([]); });
  });
});

describe("Church Tracker permission regressions", () => {
  it("only accepts people as leaders and safely reads older meeting links", async () => {
    const { as, t, ids } = await fixture();
    const admin = as("admin");
    const meeting = { meeting_type: "other", meeting_date: "2026-09-05", leader_id: ids.leaderPerson };
    const valid = await admin.mutation(api.meetings.create, meeting);
    expect((await admin.query(api.meetings.getById, { id: valid!._id })).leader._id).toBe(ids.leaderPerson);
    const wrongTable = ids.users.owner;
    await expect(admin.mutation(api.meetings.create, { ...meeting, leader_id: wrongTable })).rejects.toThrow();
    await expect(admin.mutation(api.meetings.update, { id: valid!._id, leader_id: wrongTable })).rejects.toThrow();
    await expect(admin.mutation(api.meetings.record, { ...meeting, leader_id: wrongTable, attendanceData: [], markComplete: false })).rejects.toThrow();
    await expect(admin.mutation(api.people.update, { id: ids.assigned, leader_id: wrongTable })).rejects.toThrow();
    expect(await t.run(ctx => ctx.db.query("meetings").collect())).toHaveLength(1);
    await t.run(ctx => ctx.db.patch(valid!._id, { leader_id: wrongTable }));
    const [legacy] = await admin.query(api.meetings.getAll, {});
    expect(legacy.leader).toBeNull();
    expect(legacy.leaders).toEqual([]);
    expect(JSON.stringify(legacy)).not.toContain("external_auth_id");
  });

  it("has one guarded deletion path for people and outreach contacts", async () => {
    const { t, as, ids } = await fixture();
    expect(await import("./evangelism")).not.toHaveProperty("remove");
    await expect(as("admin").mutation(api.people.remove, { id: ids.outside })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("owner").mutation(api.people.remove, { id: ids.assigned })).rejects.toThrow(/recorded history/);
    await expect(as("owner").mutation(api.people.remove, { id: ids.ownerPerson })).rejects.toThrow(/UNLINK_ACCOUNT/);
    expect(await t.run(ctx => ctx.db.get(ids.assigned))).not.toBeNull();
  });

  it("keeps membership, milestones, attribution and no-contact decisions protected across forms", async () => {
    const { t, as, ids } = await fixture();
    const id = ids.assigned;
    await t.run(ctx => ctx.db.patch(id, { contact_category: "do_not_contact", collected_by_id: ids.otherLeader,
      first_visit_date: "2026-08-01", completed_schools: ["First"] }));
    const before = await t.run(ctx => ctx.db.get(id));
    for (const edit of [
      { member_status: "archived" }, { member_status: "leader" }, { member_status: "member" },
      { contact_category: "responsive" }, { membership_date: "2026-09-01" }, { is_baptised: true },
      { collected_by_id: ids.leaderPerson }, { clear_fields: ["contact_category"] },
      { clear_fields: ["first_visit_date"] }, { clear_fields: ["completed_schools"] },
    ]) await expect(as("leader").mutation(api.people.update, { id, ...edit })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("pastoral").mutation(api.evangelism.update, { id, response: "responsive" })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.update, { id, collected_by_id: null })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.markAsJoinedChurch, { id })).rejects.toThrow(/FORBIDDEN/);
    await expect(as("leader").mutation(api.evangelism.markAsConverted, { id })).rejects.toThrow(/FORBIDDEN/);
    expect(await t.run(ctx => ctx.db.get(id))).toEqual(before);
    await as("admin").mutation(api.people.update, { id, member_status: "member" });
    expect((await t.run(ctx => ctx.db.get(id)))?.member_status).toBe("member");
  });

  it("separates call notes from commitments and redacts legacy copies in every workspace", async () => {
    const { as, ids, t } = await fixture();
    const serviceDate = "2026-09-06";
    const call = { taskId: ids.task, outcome: "positive_conversation", skipAutomaticNextTask: true,
      attendanceResponse: "yes" as const, gatheringDate: serviceDate, gatheringType: "sunday_service" as const };
    await expect(as("leader").mutation(api.crm.completeTask, { ...call, commitmentNote: "Private" })).rejects.toThrow(/FORBIDDEN/);
    const result = await as("pastoral").mutation(api.crm.completeTask, { ...call, notes: "Private call" });
    expect(JSON.stringify(result.commitment)).not.toContain("Private call");
    const id = result.commitment!._id;
    await t.run(ctx => ctx.db.patch(id, { confirmation_note: "Private confirmation", resolution_note: "Private reason",
      history: [{ at: now, action: "confirmed", leader_id: ids.leaderPerson, note: "Private history" }] }));
    for (const name of ["admin", "leader"]) {
      const data = await as(name).query(api.crm.getDashboard, { serviceDate });
      const profile = await as(name).query(api.crm.getContactProfile, { personId: ids.assigned });
      const sunday = await as(name).query(api.crm.getSundayCommitments, {});
      expect(sunday[0]._id).toBe(id);
      expect(JSON.stringify([data, profile, sunday])).not.toContain("Private");
    }
    const workspace = await as("leader").query(api.meetingPrograms.getLeaderWorkspace, {});
    expect(workspace.commitments[0]._id).toBe(id);
    expect(JSON.stringify(workspace)).not.toContain("Private");
    const profile = await as("pastoral").query(api.crm.getContactProfile, { personId: ids.assigned });
    expect(JSON.stringify(profile)).toContain("Private call");
    expect(JSON.stringify(profile)).toContain("Private history");
  });
});
