import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stamp = "2026-09-05T10:00:00.000Z";

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("people", { first_name: "Owner", last_name: "Fixture", member_status: "leader", created_at: stamp, updated_at: stamp });
    const contact = await ctx.db.insert("people", {
      first_name: "Stale", last_name: "Guest", member_status: "guest", contact_date: "2026-01-01",
      last_follow_up_date: "2026-01-01", created_at: stamp, updated_at: stamp,
    });
    await ctx.db.insert("crm_users", { external_auth_id: "https://fixture.example|owner", person_id: owner, role: "owner", status: "active", can_view_confidential: true, created_at: stamp, updated_at: stamp });
    await ctx.db.insert("follow_up_assignments", { person_id: contact, assigned_leader_id: owner, status: "active", assigned_at: stamp, created_at: stamp, updated_at: stamp });
    return { owner, contact };
  });
  const owner = t.withIdentity({ tokenIdentifier: "https://fixture.example|owner", issuer: "https://fixture.example", subject: "owner" });
  return { t, ids, owner };
}

describe("operational CRM behaviour", () => {
  it("attributes period evidence to the recording worker while enforcing the current reader scope", async () => {
    const { t, ids, owner } = await fixture();
    const workers = await t.run(async (ctx) => {
      const oldWorker = await ctx.db.insert("people", { first_name: "Old", last_name: "Worker", member_status: "leader", created_at: stamp, updated_at: stamp });
      const newWorker = await ctx.db.insert("people", { first_name: "New", last_name: "Worker", member_status: "leader", created_at: stamp, updated_at: stamp });
      await ctx.db.insert("crm_users", { external_auth_id: "https://fixture.example|old", person_id: oldWorker, role: "leader", status: "active", can_view_confidential: false, created_at: stamp, updated_at: stamp });
      await ctx.db.insert("crm_users", { external_auth_id: "https://fixture.example|new", person_id: newWorker, role: "leader", status: "active", can_view_confidential: false, created_at: stamp, updated_at: stamp });
      const former = await ctx.db.query("follow_up_assignments").withIndex("by_person", q => q.eq("person_id", ids.contact)).unique();
      await ctx.db.patch(former!._id, { status: "ended" });
      await ctx.db.insert("follow_up_assignments", { person_id: ids.contact, assigned_leader_id: newWorker, status: "active", assigned_at: "2026-09-06T00:00:00.000Z", created_at: stamp, updated_at: stamp });
      await ctx.db.insert("follow_ups", { contact_id: ids.contact, leader_id: oldWorker, follow_up_date: "2026-09-03", method: "call", outcome: "positive_conversation", notes: "private note", created_at: stamp });
      await ctx.db.insert("gathering_commitments", { person_id: ids.contact, leader_id: oldWorker, gathering_type: "sunday_service", gathering_date: "2026-09-06", response: "yes", resolution: "attended", confirmation_note: "private note", created_at: "2026-09-03T10:00:00.000Z", updated_at: stamp });
      return { oldWorker, newWorker };
    });
    const args = { periodStart: "2026-09-01", periodEnd: "2026-09-05", serviceDate: "2026-09-06" };
    const dashboard = await owner.query(api.crm.getDashboard, args);
    const old = dashboard.team_stats.find((row) => row.leader_id === workers.oldWorker)!;
    const newer = dashboard.team_stats.find((row) => row.leader_id === workers.newWorker)!;
    expect(old.period_unique_contacts).toBe(1);
    expect(old.evidence.period_unique_contacts.map((row) => row.person_id)).toEqual([ids.contact]);
    expect(old.evidence.meaningful_conversations).toEqual([expect.objectContaining({ person_id: ids.contact, outcome: "positive_conversation" })]);
    expect(old.evidence.sunday_promises).toHaveLength(1);
    expect(old.evidence.promises_attended).toHaveLength(1);
    expect(newer.period_unique_contacts).toBe(0);
    expect(JSON.stringify(old.evidence)).not.toContain("private note");
    const formerSession = t.withIdentity({ tokenIdentifier: "https://fixture.example|old", issuer: "https://fixture.example", subject: "old" });
    const formerView = await formerSession.query(api.crm.getDashboard, args);
    expect(formerView.team_stats.flatMap((row) => row.evidence.period_unique_contacts)).toEqual([]);
  });
  it("keeps dashboard reads side-effect free and makes the daily reconciliation idempotent", async () => {
    const { t, owner } = await fixture();
    await owner.query(api.crm.getDashboard, { serviceDate: "2026-09-06" });
    expect(await t.run((ctx) => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);

    const first = await t.mutation((internal as any).crm.runQuarterlyReengagement, { asOfDate: "2026-09-05" });
    const second = await t.mutation((internal as any).crm.runQuarterlyReengagement, { asOfDate: "2026-09-05" });
    expect(first.created).toBe(1);
    expect(second.created).toBe(0);
    expect(await t.run((ctx) => ctx.db.query("follow_up_tasks").collect())).toHaveLength(1);
  });

  it("keeps closed outreach out of the 90-day queue while scheduling an eligible guest once", async () => {
    const { t, ids, owner } = await fixture();
    const closedId = await t.run((ctx) => ctx.db.insert("people", {
      first_name: "Closed", last_name: "Guest", member_status: "guest",
      contact_date: "2026-09-05", created_at: stamp, updated_at: stamp,
    }));
    const { task } = await owner.mutation(api.crm.assignContact, {
      personId: closedId, assignedLeaderId: ids.owner, firstContactDueDate: "2026-09-05",
    });
    await owner.mutation(api.crm.completeTask, {
      taskId: task!._id, followUpDate: "2026-09-05", outcome: "positive_conversation",
      closeContact: true, closeReason: "moved_away", skipAutomaticNextTask: true,
    });
    expect(await t.run((ctx) => ctx.db.get(closedId))).toMatchObject({
      pipeline_stage: "closed", is_paused: false,
    });
    await t.run((ctx) => ctx.db.patch(ids.contact, { last_follow_up_date: "2026-09-05" }));

    const run = () => t.mutation(internal.crm.runQuarterlyReengagement, { asOfDate: "2026-12-04" });
    const first = await run();
    const retry = await run();
    const tasks = await t.run((ctx) => ctx.db.query("follow_up_tasks").collect());
    expect(tasks.filter((task) => task.status === "open")).toEqual([
      expect.objectContaining({
        person_id: ids.contact, assigned_leader_id: ids.owner,
        automation_key: "quarterly_reengagement", due_date: "2026-12-04",
      }),
    ]);
    expect([first.created, retry.created]).toEqual([1, 0]);
  });

  it("hides stale quarterly work from leaders and frees capacity without deleting any tasks", async () => {
    const { t, ids, owner } = await fixture();
    await t.run(async ctx => {
      await ctx.db.insert("crm_users", {
        external_auth_id: "https://fixture.example|leader", person_id: ids.owner, role: "leader",
        status: "active", can_view_confidential: false, created_at: stamp, updated_at: stamp,
      });
      for (let i = 0; i < 11; i++) {
        const person_id = await ctx.db.insert("people", {
          first_name: "Former", last_name: String(i), member_status: "guest", contact_date: "2025-01-01",
          created_at: stamp, updated_at: stamp,
        });
        await ctx.db.insert("follow_up_assignments", {
          person_id, assigned_leader_id: ids.owner, status: "active", assigned_at: stamp, created_at: stamp, updated_at: stamp,
        });
      }
    });
    const leader = t.withIdentity({ tokenIdentifier: "https://fixture.example|leader", issuer: "https://fixture.example", subject: "leader" });
    const run = () => t.mutation(internal.crm.runQuarterlyReengagement, { asOfDate: "2026-09-05" });
    expect(await run()).toMatchObject({ created: 10, waiting: 2 });
    expect((await leader.query(api.crm.getDashboard, { serviceDate: "2026-09-06" })).tasks).toHaveLength(10);
    expect(await run()).toMatchObject({ created: 0, waiting: 2 });
    const original = await t.run(ctx => ctx.db.query("follow_up_tasks").collect());
    await t.run(async ctx => {
      for (const task of original) await ctx.db.patch(task.person_id, { pipeline_stage: "closed" });
    });
    const stale = original[0];
    const dashboard = await leader.query(api.crm.getDashboard, { serviceDate: "2026-09-06" });
    expect(dashboard.open_tasks).toEqual([]);
    expect(dashboard.team_stats[0]).toMatchObject({ open_tasks: 0, overdue_tasks: 0 });
    expect(dashboard.contacts.find(p => p._id === stale.person_id)?.next_task).toBeNull();
    expect((await leader.query(api.crm.getContactProfile, { personId: stale.person_id })).tasks).toEqual([]);
    expect((await leader.query(api.meetingPrograms.getLeaderWorkspace, {})).tasks).toEqual([]);
    expect(await leader.query(api.notifications.getFeed, {})).toEqual([]);
    expect((await owner.query(api.crm.getAssignmentDirectory, {})).find(p => p._id === stale.person_id)?.open_follow_up_count).toBe(0);
    await expect(leader.mutation(api.crm.completeTask, { taskId: stale._id, outcome: "no_response" })).rejects.toThrow(/closed/i);
    expect(await run()).toMatchObject({ created: 2, waiting: 0 });
    expect((await run()).created).toBe(0);
    expect((await leader.query(api.crm.getDashboard, { serviceDate: "2026-09-06" })).tasks).toHaveLength(2);
    expect(await t.run(ctx => Promise.all(original.map(task => ctx.db.get(task._id))))).toEqual(original);
  });

  it("keeps unrelated care and independent work when closing outreach", async () => {
    const { t, ids, owner } = await fixture();
    const create = (taskType: "follow_up" | "member_care" | "visitation" | "other") => owner.mutation(api.crm.createTask, {
      personId: ids.contact, assignedLeaderId: ids.owner, dueDate: "2026-09-05", taskType,
    });
    const source = await create("follow_up");
    const others = [await create("member_care"), await create("visitation"), await create("other")];
    await owner.mutation(api.crm.completeTask, {
      taskId: source!._id, outcome: "not_interested", closeContact: true, closeReason: "moved_away",
    });
    const dashboard = await owner.query(api.crm.getDashboard, { serviceDate: "2026-09-06" });
    expect(dashboard.open_tasks.map(task => task._id).sort()).toEqual(others.map(task => task!._id).sort());
    expect(await t.run(ctx => Promise.all(others.map(task => ctx.db.get(task!._id))))).toEqual(others);
  });

  it.each([{ pipeline_stage: "closed" }, { contact_category: "do_not_contact" }])(
    "does not let a leftover resume date override %o", async restriction => {
      const { t, ids, owner } = await fixture();
      await owner.mutation(api.crm.moveToLater, { personId: ids.contact, resumeDate: "2026-09-06" });
      await t.run(ctx => ctx.db.patch(ids.contact, restriction));
      expect((await t.mutation(internal.crm.runQuarterlyReengagement, { asOfDate: "2026-09-06" })).created).toBe(0);
      expect(await t.run(ctx => ctx.db.get(ids.contact))).toMatchObject({ ...restriction, is_paused: true });
    },
  );

  it("still creates one Later review on the chosen resume date", async () => {
    const { t, ids, owner } = await fixture();
    await owner.mutation(api.crm.moveToLater, { personId: ids.contact, resumeDate: "2026-09-06" });
    const run = (asOfDate: string) => t.mutation(internal.crm.runQuarterlyReengagement, { asOfDate });
    expect((await run("2026-09-05")).created).toBe(0);
    expect((await run("2026-09-06")).created).toBe(1);
    expect((await run("2026-09-06")).created).toBe(0);
    expect(await t.run((ctx) => ctx.db.query("follow_up_tasks").unique())).toMatchObject({
      person_id: ids.contact, automation_key: "later_review", due_date: "2026-09-06",
    });
    expect((await owner.query(api.crm.getDashboard, { serviceDate: "2026-09-06" })).tasks)
      .toMatchObject([{ automation_key: "later_review" }]);
  });

  it("builds live alerts from saved work rather than sample notifications", async () => {
    const { t, ids, owner } = await fixture();
    await t.run((ctx) => ctx.db.insert("follow_up_tasks", {
      person_id: ids.contact, assigned_leader_id: ids.owner, due_date: "2026-09-01", status: "open",
      task_type: "follow_up", priority: "high", created_at: stamp, updated_at: stamp,
    }));
    const alerts = await owner.query((api as any).notifications.getFeed, {});
    expect(alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "crm-overdue-work", href: "/pipeline" }),
    ]));
  });

  it("uses the live name search indexes and the caller's normal access scope", async () => {
    const { owner } = await fixture();
    const results = await owner.query((api as any).search.people, { query: "stal" });
    expect(results).toEqual([expect.objectContaining({ title: "Stale Guest", href: expect.stringMatching(/^\/people\//) })]);
  });

  it("loads a 100-contact indexed dashboard fixture without a maintenance write", async () => {
    const { t, owner, ids } = await fixture();
    await t.run(async (ctx) => {
      for (let index = 0; index < 99; index += 1) {
        const person = await ctx.db.insert("people", {
          first_name: `Guest${index}`, last_name: "Load", member_status: "guest", contact_date: "2026-09-01",
          created_at: stamp, updated_at: stamp,
        });
        await ctx.db.insert("follow_up_assignments", { person_id: person, assigned_leader_id: ids.owner, status: "active", assigned_at: stamp, created_at: stamp, updated_at: stamp });
      }
    });
    const started = performance.now();
    const dashboard = await owner.query(api.crm.getDashboard, { serviceDate: "2026-09-06" });
    const elapsed = performance.now() - started;
    expect(dashboard.contacts).toHaveLength(100);
    expect(elapsed).toBeLessThan(1_500);
    expect(await t.run((ctx) => ctx.db.query("follow_up_tasks").collect())).toHaveLength(0);
  });
});
