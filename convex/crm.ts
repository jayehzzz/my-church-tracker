import { isCompletedService } from "../src/lib/utils/reportingMetrics.js";
import { sundayConfirmationRows, latestSundayCommitments, sundayResponseVersion } from "../src/lib/services/sundayConfirmationLogic.js";
import { candidates, selectGathering, setActualAttendance, reconcilePerson, present } from "./lib/attendanceWorkflow";
import { canDiscoverOutreach, cancelPendingOutreach, requireFollowUpAllowed, isDelegatedFollowUpTask } from "./lib/contactPolicy";
import { authenticatedUser, managesAttendance, isAdmin, forbidden } from "./lib/security";
import { expectedGuestsForSunday } from "./lib/guestInvitations";
import { extendGuestForecast } from "../src/lib/services/expectedGuestLogic.js";
import { queryFor, mutationFor } from "./lib/security";
import { internalMutation, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { v } from "convex/values";

const gatheringType = v.union(
    v.literal("sunday_service"),
    v.literal("bacenta"),
    v.literal("special_event"),
);

const attendanceResponse = v.union(
    v.literal("yes"),
    v.literal("maybe"),
    v.literal("no"),
);

const taskType = v.union(
    v.literal("first_contact"),
    v.literal("follow_up"),
    v.literal("sunday_confirmation"),
    v.literal("member_care"),
    v.literal("visitation"),
    v.literal("reengagement"),
    v.literal("other"),
);

const taskPriority = v.union(
    v.literal("urgent"),
    v.literal("high"),
    v.literal("normal"),
    v.literal("low"),
);

type GatheringType = "sunday_service" | "bacenta" | "special_event";
type AttendanceResponse = "yes" | "maybe" | "no";
type TaskType = "first_contact" | "follow_up" | "sunday_confirmation" | "member_care" | "visitation" | "reengagement" | "other";
type TaskPriority = "urgent" | "high" | "normal" | "low";
const QUARTERLY_ACTIVE_LIMIT_PER_LEADER = 10;

const isoNow = () => new Date().toISOString();
const today = () => isoNow().slice(0, 10);

function addUtcDays(date: string, days: number) {
    const value = new Date(`${date}T00:00:00.000Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
}

function automaticNextTaskForOutcome(outcome: string, fromDate = today()) {
    const plans: Record<string, { days: number; taskType: TaskType; reason: string }> = {
        positive_conversation: { days: 2, taskType: "follow_up", reason: "Continue the positive conversation" },
        no_response: { days: 7, taskType: "follow_up", reason: "No response — try once more after a short pause" },
        care_check_in: { days: 7, taskType: "member_care", reason: "Continue the care check-in" },
        rescheduled: { days: 30, taskType: "reengagement", reason: "They asked to speak later — reconnect after a month" },
        not_serious_now: { days: 30, taskType: "reengagement", reason: "Not serious right now — gently reconnect after a month" },
        on_holiday: { days: 30, taskType: "reengagement", reason: "Reconnect after their time away" },
        asked_to_pause: { days: 30, taskType: "reengagement", reason: "Reconnect after the requested pause" },
        busy_period: { days: 30, taskType: "reengagement", reason: "Reconnect after their busy period" },
    };
    const plan = plans[outcome];
    return plan ? { ...plan, dueDate: addUtcDays(fromDate, plan.days) } : null;
}

function nextSunday(fromDate = today()) {
    const value = new Date(`${fromDate}T00:00:00.000Z`);
    const daysUntilSunday = (7 - value.getUTCDay()) % 7;
    value.setUTCDate(value.getUTCDate() + daysUntilSunday);
    return value.toISOString().slice(0, 10);
}

function personName(person: Doc<"people"> | null | undefined) {
    if (!person) return "Unknown";
    return `${person.preferred_name || person.first_name} ${person.last_name}`.trim();
}

function isEvangelismContact(person: Doc<"people">) {
    return ["contact", "guest", "visitor", "new_believer"].includes(person.member_status)
        || (
            !["member", "leader", "archived"].includes(person.member_status)
            && (person.entry_point === "evangelism" || Boolean(person.contact_date))
        );
}

function sundayReliability(commitments: Doc<"gathering_commitments">[]) {
    const byDate = new Map<string, Doc<"gathering_commitments">>();
    const resolutionRank: Record<string, number> = { pending: 0, cancelled: 1, no_show: 2, attended: 3 };
    for (const commitment of commitments) {
        if (commitment.entered_in_error || commitment.gathering_type !== "sunday_service" || commitment.response !== "yes") continue;
        const current = byDate.get(commitment.gathering_date);
        if (!current || (resolutionRank[commitment.resolution] ?? 0) > (resolutionRank[current.resolution] ?? 0)) {
            byDate.set(commitment.gathering_date, commitment);
        }
    }
    const rows = [...byDate.values()];
    const attended = rows.filter((commitment) => commitment.resolution === "attended").length;
    const missed = rows.filter((commitment) => commitment.resolution === "no_show").length;
    const cancelled = rows.filter((commitment) => commitment.resolution === "cancelled").length;
    const pending = rows.filter((commitment) => commitment.resolution === "pending").length;
    const decided = attended + missed;
    return {
        expected: rows.length,
        attended,
        missed,
        cancelled,
        pending,
        decided,
        follow_through_rate: decided ? Math.round((attended / decided) * 100) : null,
        repeated_misses: missed >= 2,
    };
}

async function requirePerson(ctx: MutationCtx, personId: Id<"people">, label = "Person") {
    const person = await ctx.db.get(personId);
    if (!person) throw new Error(`${label} not found`);
    return person;
}

async function requireLeader(ctx: MutationCtx, leaderId: Id<"people">) {
    const leader = await requirePerson(ctx, leaderId, "Leader");
    if (leader.member_status !== "leader") {
        throw new Error("The assignee must be a person with leader status");
    }
    return leader;
}

async function getActiveAssignments(ctx: MutationCtx, personId: Id<"people">) {
    return await ctx.db
        .query("follow_up_assignments")
        .withIndex("by_person_status", (q) => q.eq("person_id", personId).eq("status", "active"))
        .collect();
}

async function replaceAssignment(
    ctx: MutationCtx,
    personId: Id<"people">,
    leaderId: Id<"people">,
    assignedById?: Id<"people">,
) {
    const now = isoNow();
    const active = await getActiveAssignments(ctx, personId);
    const current = active
        .filter((assignment) => assignment.assigned_leader_id === leaderId)
        .sort((a, b) => b.assigned_at.localeCompare(a.assigned_at))[0];

    for (const assignment of active) {
        if (current && assignment._id === current._id) continue;
        await ctx.db.patch(assignment._id, {
            status: "ended",
            ended_at: now,
            updated_at: now,
        });
    }

    const assignmentId = current?._id ?? await ctx.db.insert("follow_up_assignments", {
        person_id: personId,
        assigned_leader_id: leaderId,
        assigned_by_id: assignedById,
        status: "active",
        assigned_at: now,
        created_at: now,
        updated_at: now,
    });
    // Only delegated follow-up work moves. Programme and care responsibilities
    // are independent; completed/cancelled tasks and recorded Sunday actors stay.
    const tasks = await ctx.db.query("follow_up_tasks")
        .withIndex("by_person_status", q => q.eq("person_id", personId).eq("status", "open")).collect();
    for (const task of tasks) {
        if (task.assigned_leader_id === leaderId || !isDelegatedFollowUpTask(task)) continue;
        await ctx.db.patch(task._id, {
            assigned_leader_id: leaderId,
            ownership_history: [...(task.ownership_history ?? []), {
                from_leader_id: task.assigned_leader_id, to_leader_id: leaderId,
                assignment_id: assignmentId, at: now,
            }],
            updated_at: now,
        });
    }
    return assignmentId;
}

async function insertTask(
    ctx: MutationCtx,
    args: {
        personId: Id<"people">;
        assignedLeaderId: Id<"people">;
        createdById?: Id<"people">;
        dueDate: string;
        taskType: TaskType;
        priority: TaskPriority;
        reason?: string;
        automationKey?: string;
        gatheringType?: GatheringType;
        gatheringDate?: string;
    },
) {
    const person = await requirePerson(ctx, args.personId);
    if (person.contact_category === "do_not_contact" || isEvangelismContact(person)) requireFollowUpAllowed(person);
    const now = isoNow();
    return await ctx.db.insert("follow_up_tasks", {
        person_id: args.personId,
        assigned_leader_id: args.assignedLeaderId,
        created_by_id: args.createdById,
        due_date: args.dueDate,
        status: "open",
        task_type: args.taskType,
        priority: args.priority,
        reason: args.reason,
        automation_key: args.automationKey,
        gathering_type: args.gatheringType,
        gathering_date: args.gatheringDate,
        created_at: now,
        updated_at: now,
    });
}

async function upsertCommitment(
    ctx: MutationCtx,
    args: {
        personId: Id<"people">;
        leaderId: Id<"people">;
        gatheringType: GatheringType;
        gatheringDate: string;
        response: AttendanceResponse;
        note?: string;
    },
) {
    requireFollowUpAllowed(await requirePerson(ctx, args.personId));
    const now = isoNow();
    const note = args.note?.trim() || undefined;
    const matching = await ctx.db
        .query("gathering_commitments")
        .withIndex("by_person_date", (q) =>
            q.eq("person_id", args.personId).eq("gathering_date", args.gatheringDate),
        )
        .collect();
    const existing = matching
        .filter((commitment) => commitment.gathering_type === args.gatheringType)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b._creationTime - a._creationTime)[0];

    if (existing) {
        const history = [...(existing.history ?? [])];
        if (existing.entered_in_error) {
            history.push({ at: now, leader_id: args.leaderId, action: "recorded_again", ...(note ? { note } : {}) });
            await ctx.db.patch(existing._id, {
                leader_id: args.leaderId, response: args.response, resolution: "pending",
                entered_in_error: false, confirmation_note: note,
                resolution_note: undefined, resolved_at: undefined, history, updated_at: now,
            });
            return { id: existing._id, becameYes: args.response === "yes" };
        }
        if (existing.resolution === "cancelled" && args.response === "yes") {
            history.push({ at: now, leader_id: args.leaderId, action: "reconfirmed", ...(note ? { note } : {}) });
            await ctx.db.patch(existing._id, {
                leader_id: args.leaderId,
                response: "yes",
                resolution: "pending",
                confirmation_note: note ?? existing.confirmation_note,
                resolution_note: undefined,
                resolved_at: undefined,
                history,
                updated_at: now,
            });
            return { id: existing._id, becameYes: true };
        }
        if (existing.resolution === "cancelled" && args.response !== "yes") {
            history.push({ at: now, leader_id: args.leaderId, action: `response_${args.response}`, ...(note ? { note } : {}) });
            await ctx.db.patch(existing._id, { leader_id: args.leaderId, response: args.response, confirmation_note: note, history, updated_at: now });
            return { id: existing._id, becameYes: false };
        }
        if (existing.resolution !== "pending") {
            throw new Error("A resolved gathering commitment cannot be changed");
        }
        if (existing.response === "yes" && args.response !== "yes") {
            history.push({ at: now, leader_id: args.leaderId, action: "cancelled", ...(note ? { note } : {}) });
            await ctx.db.patch(existing._id, {
                leader_id: args.leaderId,
                response: args.response,
                resolution: "cancelled",
                resolution_note: note,
                confirmation_note: note,
                resolved_at: now,
                history,
                updated_at: now,
            });
            return { id: existing._id, becameYes: false };
        }
        const becameYes = existing.response !== "yes" && args.response === "yes";
        history.push({
            at: now,
            leader_id: args.leaderId,
            action: args.response === "yes" ? (becameYes ? "confirmed" : "confirmation_updated") : `response_${args.response}`,
            ...(note ? { note } : {}),
        });
        await ctx.db.patch(existing._id, {
            leader_id: args.leaderId,
            response: args.response,
            confirmation_note: note,
            history,
            updated_at: now,
        });
        return { id: existing._id, becameYes };
    }

    const action = args.response === "yes" ? "confirmed" : `response_${args.response}`;
    const id = await ctx.db.insert("gathering_commitments", {
        person_id: args.personId,
        leader_id: args.leaderId,
        gathering_type: args.gatheringType,
        gathering_date: args.gatheringDate,
        response: args.response,
        resolution: "pending",
        confirmation_note: note,
        history: [{ at: now, leader_id: args.leaderId, action, ...(note ? { note } : {}) }],
        created_at: now,
        updated_at: now,
    });
    return { id, becameYes: args.response === "yes" };
}

async function resolvePendingSundayCommitment(
    ctx: MutationCtx,
    personId: Id<"people">,
    gatheringDate: string,
    resolution: "no_show" | "cancelled",
    leaderId: Id<"people">,
    note?: string,
) {
    const matching = await ctx.db
        .query("gathering_commitments")
        .withIndex("by_person_date", q => q.eq("person_id", personId).eq("gathering_date", gatheringDate))
        .collect();
    const commitment = matching
        .filter(item => !item.entered_in_error && item.gathering_type === "sunday_service" && item.response === "yes" && item.resolution === "pending")
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    if (!commitment) return null;
    const now = isoNow();
    const cleanNote = note?.trim() || undefined;
    await ctx.db.patch(commitment._id, {
        resolution,
        resolution_note: cleanNote,
        resolved_at: now,
        history: [
            ...(commitment.history ?? []),
            { at: now, leader_id: leaderId, action: resolution, ...(cleanNote ? { note: cleanNote } : {}) },
        ],
        updated_at: now,
    });
    return commitment._id;
}

async function putContactOnLaterList(
    ctx: MutationCtx,
    person: Doc<"people">,
    reason: string,
    resumeDate?: string,
    preserveAlternativeGatheringTasks = false,
) {
    const now = isoNow();
    const openTasks = await ctx.db
        .query("follow_up_tasks")
        .withIndex("by_person_status", (q) => q.eq("person_id", person._id).eq("status", "open"))
        .collect();

    for (const task of openTasks) {
        const alternativeGathering = task.gathering_type === "bacenta"
            || task.gathering_type === "special_event";
        if (preserveAlternativeGatheringTasks && alternativeGathering) continue;
        await ctx.db.patch(task._id, {
            status: "cancelled",
            outcome: "moved_to_later",
            completed_at: now,
            updated_at: now,
        });
    }

    await ctx.db.patch(person._id, {
        is_paused: true,
        pause_reason: reason,
        resume_date: resumeDate,
        pipeline_stage: "paused",
        updated_at: now,
    });
}

export const getLeaders = queryFor("crm:getLeaders")({
    args: {},
    handler: async (ctx) => {
        const [leaders, users] = await Promise.all([
            ctx.db
                .query("people")
                .withIndex("by_member_status", (q) => q.eq("member_status", "leader"))
                .collect(),
            ctx.db.query("crm_users").collect(),
        ]);
        const userByPerson = new Map(
            users.filter((user) => user.person_id).map((user) => [user.person_id!, user]),
        );
        return leaders
            .map((leader) => ({
                ...leader,
                name: personName(leader),
                crm_user: userByPerson.get(leader._id) ?? null,
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    },
});

// This is deliberately shared by the administrator-only backfill endpoint and
// the scheduled job below.  A dashboard query must never be responsible for
// creating work merely because somebody opened it.
async function synchronizeQuarterlyReengagement(ctx: MutationCtx, asOfDate = today()) {
        const thresholdDate = addUtcDays(asOfDate, -90);
        // The scheduler works only over contact statuses and open CRM work.
        // `last_follow_up_date` is maintained atomically by the write paths, so
        // the job does not need to scan every historical interaction.
        const [contacts, guests, newBelievers, legacyVisitors, activeAssignments, openTasks] = await Promise.all([
            ctx.db.query("people").withIndex("by_member_status", (q) => q.eq("member_status", "contact")).collect(),
            ctx.db.query("people").withIndex("by_member_status", (q) => q.eq("member_status", "guest")).collect(),
            ctx.db.query("people").withIndex("by_member_status", (q) => q.eq("member_status", "new_believer")).collect(),
            ctx.db.query("people").withIndex("by_member_status", (q) => q.eq("member_status", "visitor")).collect(),
            ctx.db.query("follow_up_assignments").withIndex("by_status", (q) => q.eq("status", "active")).collect(),
            ctx.db.query("follow_up_tasks").withIndex("by_status_due_date", (q) => q.eq("status", "open")).collect(),
        ]);
        const allPeople = [...contacts, ...guests, ...newBelievers, ...legacyVisitors];
        const ownerByPerson = new Map<Id<"people">, Id<"people">>();
        activeAssignments
            .sort((a, b) => a.assigned_at.localeCompare(b.assigned_at))
            .forEach((assignment) => ownerByPerson.set(assignment.person_id, assignment.assigned_leader_id));
        const peopleWithOpenTasks = new Set(
            openTasks.map((task) => task.person_id),
        );

        const createdTaskIds: Array<Id<"follow_up_tasks">> = [];
        const activeQuarterlyByLeader = new Map<Id<"people">, number>();
        openTasks
            .filter((task) => task.automation_key === "quarterly_reengagement")
            .forEach((task) => {
                activeQuarterlyByLeader.set(
                    task.assigned_leader_id,
                    (activeQuarterlyByLeader.get(task.assigned_leader_id) ?? 0) + 1,
                );
            });
        let waiting = 0;
        for (const person of allPeople) {
            if (person.contact_category === "do_not_contact" || person.member_status === "archived") continue;
            const ownerId = ownerByPerson.get(person._id);
            if (person.is_paused === true) {
                if (
                    person.resume_date
                    && person.resume_date <= asOfDate
                    && ownerId
                    && !peopleWithOpenTasks.has(person._id)
                ) {
                    await ctx.db.patch(person._id, {
                        is_paused: false,
                        pause_reason: undefined,
                        resume_date: undefined,
                        pipeline_stage: "review",
                        updated_at: isoNow(),
                    });
                    const taskId = await insertTask(ctx, {
                        personId: person._id,
                        assignedLeaderId: ownerId,
                        dueDate: asOfDate,
                        taskType: "reengagement",
                        priority: "normal",
                        reason: "90-day review — decide whether to restart follow-up",
                        automationKey: "later_review",
                    });
                    createdTaskIds.push(taskId);
                    peopleWithOpenTasks.add(person._id);
                }
                continue;
            }
            const lastContactDate = person.last_follow_up_date
                ?? person.contact_date
                ?? person.created_at.slice(0, 10);
            if (
                !isEvangelismContact(person)
                || !ownerId
                || peopleWithOpenTasks.has(person._id)
                || ["do_not_contact", "wrong_number", "has_church"].includes(person.contact_category ?? "")
                || lastContactDate > thresholdDate
            ) {
                continue;
            }
            const activeQuarterly = activeQuarterlyByLeader.get(ownerId) ?? 0;
            if (activeQuarterly >= QUARTERLY_ACTIVE_LIMIT_PER_LEADER) {
                waiting += 1;
                continue;
            }
            const taskId = await insertTask(ctx, {
                personId: person._id,
                assignedLeaderId: ownerId,
                dueDate: asOfDate,
                taskType: "reengagement",
                priority: "normal",
                reason: "90-day check-in — see if they may be interested now",
                automationKey: "quarterly_reengagement",
            });
            createdTaskIds.push(taskId);
            peopleWithOpenTasks.add(person._id);
            activeQuarterlyByLeader.set(ownerId, activeQuarterly + 1);
        }
        return {
            created: createdTaskIds.length,
            waiting,
            active_limit: QUARTERLY_ACTIVE_LIMIT_PER_LEADER,
            task_ids: createdTaskIds,
        };
}

// This remains an administrator-only operational backfill. It is not called
// from any page read; scheduled work uses the internal entry point below.
export const syncQuarterlyReengagement = mutationFor("crm:syncQuarterlyReengagement")({
    args: { asOfDate: v.optional(v.string()) },
    handler: async (ctx, args) => synchronizeQuarterlyReengagement(ctx as MutationCtx, args.asOfDate),
});

export const runQuarterlyReengagement = internalMutation({
    args: { asOfDate: v.optional(v.string()) },
    handler: async (ctx, args) => synchronizeQuarterlyReengagement(ctx, args.asOfDate),
});

export const getDashboard = queryFor("crm:getDashboard")({
    args: {
        leaderId: v.optional(v.id("people")),
        serviceDate: v.optional(v.string()),
        periodStart: v.optional(v.string()),
        periodEnd: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const user = authenticatedUser(ctx);
        if (!isAdmin(user)) {
            if (!user.person_id) forbidden();
            if (args.leaderId && args.leaderId !== user.person_id) forbidden();
            args = { ...args, leaderId: user.person_id };
        }
        const serviceDate = args.serviceDate ?? nextSunday();
        const todayDate = today();
        const todayValue = new Date(`${todayDate}T00:00:00.000Z`);
        const mondayOffset = todayValue.getUTCDay() === 0 ? -6 : 1 - todayValue.getUTCDay();
        const periodStart = args.periodStart ?? addUtcDays(todayDate, mondayOffset);
        const periodEnd = args.periodEnd ?? todayDate;
        const freshSince = addUtcDays(todayDate, -14);
        // The CRM only needs members, leaders and contact statuses. Keep the
        // dashboard on indexed slices rather than reading unrelated archived
        // or historical records on every subscription update.
        const peopleByStatus = await Promise.all(
            ["leader", "member", "contact", "guest", "new_believer", "visitor"].map((status) =>
                ctx.db.query("people").withIndex("by_member_status", (q) => q.eq("member_status", status)).collect(),
            ),
        );
        const allPeople = peopleByStatus.flat();
        const contactPeople = allPeople.filter(isEvangelismContact);
        const completedSince = `${freshSince}T00:00:00.000Z`;
        const [allAssignments, openTasks, completedTasks, upcomingCommitmentRows, attendancePlans, allVisitations, allSundayCommitments] = await Promise.all([
            ctx.db.query("follow_up_assignments").withIndex("by_status", (q) => q.eq("status", "active")).collect(),
            ctx.db.query("follow_up_tasks").withIndex("by_status_due_date", (q) => q.eq("status", "open")).collect(),
            ctx.db.query("follow_up_tasks").withIndex("by_status_completed_at", (q) => q.eq("status", "completed").gte("completed_at", completedSince)).collect(),
            ctx.db.query("gathering_commitments").withIndex("by_date", (q) => q.gte("gathering_date", todayDate).lte("gathering_date", addUtcDays(todayDate, 7))).collect(),
            ctx.db.query("attendance_plans").withIndex("by_service_date", (q) => q.eq("service_date", serviceDate)).collect(),
            ctx.db.query("visitations").withIndex("by_follow_up", (q) => q.eq("follow_up_required", true)).collect(),
            ctx.db.query("gathering_commitments").withIndex("by_gathering", (q) => q.eq("gathering_type", "sunday_service")).collect(),
        ]);
        const sundayCommitmentRows = allSundayCommitments.filter(row => row.gathering_date === serviceDate);
        const sundayCommitments = latestSundayCommitments(sundayCommitmentRows);
        const allTasks = [...openTasks, ...completedTasks];
        const [followUpGroups, commitmentGroups] = await Promise.all([
            Promise.all(contactPeople.map((person) => ctx.db.query("follow_ups").withIndex("by_contact", (q) => q.eq("contact_id", person._id)).collect())),
            Promise.all(contactPeople.map((person) => ctx.db.query("gathering_commitments").withIndex("by_person", (q) => q.eq("person_id", person._id)).collect())),
        ]);
        const allFollowUps = followUpGroups.flat().filter(row => !row.entered_in_error);
        const allCommitments = [...new Map(
            [...commitmentGroups.flat(), ...sundayCommitments, ...upcomingCommitmentRows, ...allSundayCommitments]
                .map((commitment) => [commitment._id, commitment]),
        ).values()].filter(row => !row.entered_in_error);
        const followUpsByContact = new Map<Id<"people">, typeof allFollowUps>();
        for (const followUp of allFollowUps) {
            const values = followUpsByContact.get(followUp.contact_id) ?? [];
            values.push(followUp);
            followUpsByContact.set(followUp.contact_id, values);
        }
        const commitmentsByPerson = new Map<Id<"people">, typeof allCommitments>();
        for (const commitment of allCommitments) {
            const values = commitmentsByPerson.get(commitment.person_id) ?? [];
            values.push(commitment);
            commitmentsByPerson.set(commitment.person_id, values);
        }

        const peopleById = new Map(allPeople.map((person) => [person._id, person]));
        const leaders = allPeople.filter((person) => person.member_status === "leader");
        const activeAssignments = allAssignments.filter((assignment) => assignment.status === "active");
        const ownerByPerson = new Map(
            activeAssignments
                .sort((a, b) => a.assigned_at.localeCompare(b.assigned_at))
                .map((assignment) => [assignment.person_id, assignment.assigned_leader_id]),
        );
        const enrichedAssignments = activeAssignments
            .filter((assignment) => !args.leaderId || assignment.assigned_leader_id === args.leaderId)
            .map((assignment) => ({
                ...assignment,
                person: peopleById.get(assignment.person_id) ?? null,
                assigned_leader: peopleById.get(assignment.assigned_leader_id) ?? null,
                assigned_leader_name: personName(peopleById.get(assignment.assigned_leader_id)),
            }));

        const scopedTasks = allTasks.filter((task) =>
            task.status === "open"
            && (!args.leaderId || task.assigned_leader_id === args.leaderId),
        );
        const priorityRank: Record<TaskPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
        const enrichedTasks = scopedTasks
            .map((task) => ({
                ...task,
                person: peopleById.get(task.person_id) ?? null,
                person_name: personName(peopleById.get(task.person_id)),
                assigned_leader: peopleById.get(task.assigned_leader_id) ?? null,
                assigned_leader_name: personName(peopleById.get(task.assigned_leader_id)),
                is_overdue: task.due_date < todayDate,
                is_due: task.due_date <= todayDate,
            }))
            .sort((a, b) =>
                a.due_date.localeCompare(b.due_date)
                || priorityRank[a.priority] - priorityRank[b.priority],
            );
        const openTaskByPerson = new Map(
            enrichedTasks
                .slice()
                .sort((a, b) => b.due_date.localeCompare(a.due_date))
                .map((task) => [task.person_id, task]),
        );
        const sundayCommitmentsByPerson = new Map<Id<"people">, typeof allSundayCommitments>();
        for (const commitment of allSundayCommitments) {
            if (commitment.entered_in_error || commitment.response !== "yes") continue;
            const rows = sundayCommitmentsByPerson.get(commitment.person_id) ?? [];
            rows.push(commitment);
            sundayCommitmentsByPerson.set(commitment.person_id, rows);
        }
        const sundayMissedHistory = [...sundayCommitmentsByPerson.entries()]
            .flatMap(([personId, rows]) => {
                const person = peopleById.get(personId);
                if (!person || person.member_status === "archived") return [];
                const byDate = new Map<string, (typeof rows)[number]>();
                const resolutionRank: Record<string, number> = { pending: 0, cancelled: 1, no_show: 2, attended: 3 };
                for (const row of rows) {
                    const previous = byDate.get(row.gathering_date);
                    if (!previous || resolutionRank[row.resolution] > resolutionRank[previous.resolution]) {
                        byDate.set(row.gathering_date, row);
                    }
                }
                const decided = [...byDate.values()].filter(row => ["attended", "no_show"].includes(row.resolution));
                const missed = [...byDate.values()].filter(row => row.resolution === "no_show");
                if (!missed.length) return [];
                const latestMissed = missed.slice().sort((a, b) => b.gathering_date.localeCompare(a.gathering_date))[0];
                const workerId = ownerByPerson.get(personId) ?? latestMissed.leader_id;
                if (args.leaderId && workerId !== args.leaderId) return [];
                return [{
                    person_id: personId,
                    person: { ...person, name: personName(person) },
                    assigned_leader_id: workerId,
                    assigned_leader: peopleById.get(workerId) ?? null,
                    missed_count: missed.length,
                    decided_count: decided.length,
                    missed_sundays: missed
                        .sort((a, b) => b.gathering_date.localeCompare(a.gathering_date))
                        .map(commitment => ({ ...commitment, person: { ...person, name: personName(person) } })),
                    next_task: openTaskByPerson.get(personId) ?? null,
                }];
            })
            .sort((a, b) => b.missed_sundays[0].gathering_date.localeCompare(a.missed_sundays[0].gathering_date));
        const crmContacts = allPeople
            .filter(isEvangelismContact)
            .map((person) => {
                const personFollowUps = (followUpsByContact.get(person._id) ?? [])
                    .slice()
                    .sort((a, b) => b.follow_up_date.localeCompare(a.follow_up_date));
                let unansweredAttempts = 0;
                for (const followUp of personFollowUps) {
                    if (followUp.outcome !== "no_response") break;
                    unansweredAttempts += 1;
                }
                const personCommitments = commitmentsByPerson.get(person._id) ?? [];
                const confirmedNoShows = new Set(
                    personCommitments
                        .filter((commitment) => commitment.gathering_type === "sunday_service"
                            && commitment.response === "yes"
                            && commitment.resolution === "no_show")
                        .map((commitment) => commitment.gathering_date),
                ).size;
                const positiveSignal = person.contact_category === "responsive"
                    || ["responding", "invited", "promised", "showed_up"].includes(person.pipeline_stage ?? "")
                    || personFollowUps.some((followUp) =>
                        ["positive_conversation", "rescheduled", "came_to_church", "showed_up", "attended"].includes(followUp.outcome))
                    || personCommitments.some((commitment) => commitment.response === "yes" || commitment.resolution === "attended");
                return {
                    ...person,
                    assigned_leader_id: ownerByPerson.get(person._id) ?? null,
                    assigned_leader: peopleById.get(ownerByPerson.get(person._id)!) ?? null,
                    sunday_reliability: sundayReliability(personCommitments),
                    next_task: openTaskByPerson.get(person._id) ?? null,
                    is_fresh: Boolean(
                        person.contact_date
                        && person.contact_date >= freshSince
                        && person.contact_date <= todayDate,
                    ),
                    unanswered_attempts: unansweredAttempts,
                    confirmed_no_shows: confirmedNoShows,
                    should_move_to_later: person.is_paused !== true
                        && (unansweredAttempts >= 3 || confirmedNoShows >= 2),
                    recommendation_reason: unansweredAttempts >= 3
                        ? `${unansweredAttempts} unanswered attempts`
                        : confirmedNoShows >= 2
                            ? `${confirmedNoShows} Sunday promises missed`
                            : null,
                    is_serious: person.is_paused !== true
                        && positiveSignal
                        && unansweredAttempts < 3
                        && confirmedNoShows < 2,
                };
            })
            .sort((a, b) =>
                Number(b.is_fresh) - Number(a.is_fresh)
                || (b.contact_date || b.created_at).localeCompare(a.contact_date || a.created_at),
            );

        // "Coming this Sunday" is intentionally strict: only an explicit yes
        // that has not yet been reconciled is considered confirmed.
        const confirmedCommitments = sundayCommitments
            .filter((commitment) =>
                commitment.response === "yes"
                && commitment.resolution === "pending"
                && (!args.leaderId || (ownerByPerson.get(commitment.person_id) ?? commitment.leader_id) === args.leaderId),
            )
            .map((commitment) => ({
                ...commitment,
                confirmed: true,
                person: peopleById.get(commitment.person_id) ?? null,
                person_name: personName(peopleById.get(commitment.person_id)),
                leader: peopleById.get(commitment.leader_id) ?? null,
                leader_name: personName(peopleById.get(commitment.leader_id)),
            }))
            .sort((a, b) => a.person_name.localeCompare(b.person_name));
        const sundayExpectedCommitments = sundayCommitments
            .filter((commitment) =>
                !commitment.entered_in_error
                &&
                commitment.response === "yes"
                && (!args.leaderId || (ownerByPerson.get(commitment.person_id) ?? commitment.leader_id) === args.leaderId),
            )
            .map((commitment) => ({
                ...commitment,
                confirmed: commitment.resolution === "pending",
                person: peopleById.get(commitment.person_id) ?? null,
                person_name: personName(peopleById.get(commitment.person_id)),
                leader: peopleById.get(commitment.leader_id) ?? null,
                leader_name: personName(peopleById.get(commitment.leader_id)),
            }))
            .sort((a, b) => a.person_name.localeCompare(b.person_name));
        const weekEnd = addUtcDays(todayDate, 7);
        const upcomingCommitments = allCommitments
            .filter((commitment) =>
                commitment.gathering_date >= todayDate
                && commitment.gathering_date <= weekEnd
                && commitment.response === "yes"
                && commitment.resolution === "pending"
                && (!args.leaderId || (ownerByPerson.get(commitment.person_id) ?? commitment.leader_id) === args.leaderId),
            )
            .map((commitment) => ({
                ...commitment,
                confirmed: true,
                person: peopleById.get(commitment.person_id) ?? null,
                person_name: personName(peopleById.get(commitment.person_id)),
                leader: peopleById.get(commitment.leader_id) ?? null,
                leader_name: personName(peopleById.get(commitment.leader_id)),
            }))
            .sort((a, b) =>
                a.gathering_date.localeCompare(b.gathering_date)
                || a.person_name.localeCompare(b.person_name),
            );
        const visitationFollowUps = allVisitations
            .filter((visitation) =>
                visitation.follow_up_required
                && (!visitation.follow_up_date || visitation.follow_up_date <= weekEnd)
                && (!args.leaderId || visitation.visited_by_id === args.leaderId),
            )
            .map((visitation) => ({
                ...visitation,
                person: visitation.person_id ? peopleById.get(visitation.person_id) ?? null : null,
            }))
            .sort((a, b) => (a.follow_up_date || "9999-12-31").localeCompare(b.follow_up_date || "9999-12-31"));

        const laterContacts = allPeople
            .filter((person) =>
                isEvangelismContact(person)
                && person.is_paused === true
                && (!args.leaderId || ownerByPerson.get(person._id) === args.leaderId),
            )
            .map((person) => ({
                ...person,
                assigned_leader_id: ownerByPerson.get(person._id) ?? null,
                assigned_leader: peopleById.get(ownerByPerson.get(person._id)!) ?? null,
                is_fresh: Boolean(
                    person.contact_date
                    && person.contact_date >= freshSince
                    && person.contact_date <= todayDate,
                ),
            }))
            .sort((a, b) => (a.resume_date || "9999-12-31").localeCompare(b.resume_date || "9999-12-31"));

        const unassignedContacts = allPeople
            .filter((person) =>
                isEvangelismContact(person)
                && canDiscoverOutreach(person)
                && !ownerByPerson.has(person._id),
            )
            .map((person) => ({
                ...person,
                is_fresh: Boolean(
                    person.contact_date
                    && person.contact_date >= freshSince
                    && person.contact_date <= todayDate,
                ),
            }))
            .sort((a, b) =>
                Number(b.is_fresh) - Number(a.is_fresh)
                || (b.contact_date || b.created_at).localeCompare(a.contact_date || a.created_at),
            );

        const memberCareTasks = enrichedTasks.filter((task) => task.task_type === "member_care");
        const visitationTasks = enrichedTasks.filter((task) => task.task_type === "visitation");
        // Team oversight remains church-wide even when leaderId scopes the
        // operational lists to one leader's work queue.
        const teamStats = leaders.map((leader) => {
            const assignments = activeAssignments.filter(
                (assignment) => assignment.assigned_leader_id === leader._id,
            );
            const assignedIds = new Set(assignments.map((assignment) => assignment.person_id));
            const freshAssignedIds = new Set(
                allPeople
                    .filter((person) =>
                        assignedIds.has(person._id)
                        && person.contact_date !== undefined
                        && person.contact_date >= freshSince
                        && person.contact_date <= todayDate,
                    )
                    .map((person) => person._id),
            );
            const freshContactedIds = new Set(
                allFollowUps
                    .filter((followUp) =>
                        followUp.leader_id === leader._id
                        && freshAssignedIds.has(followUp.contact_id),
                    )
                    .map((followUp) => followUp.contact_id),
            );
            const leaderTasks = allTasks.filter((task) => task.assigned_leader_id === leader._id);
            const assignedPeople = crmContacts.filter((person) => assignedIds.has(person._id));
            const periodFollowUps = allFollowUps.filter((followUp) =>
                followUp.leader_id === leader._id
                && followUp.follow_up_date >= periodStart
                && followUp.follow_up_date <= periodEnd,
            );
            const periodCommitments = allCommitments.filter((commitment) => {
                const recordedDate = commitment.created_at.slice(0, 10);
                return commitment.leader_id === leader._id
                    && recordedDate >= periodStart
                    && recordedDate <= periodEnd;
            });
            const sundayPromises = periodCommitments.filter((commitment) => {
                const person = peopleById.get(commitment.person_id);
                return commitment.gathering_type === "sunday_service"
                    && commitment.response === "yes"
                    && person !== undefined
                    && isEvangelismContact(person);
            });
            const meaningfulFollowUps = periodFollowUps.filter((followUp) =>
                !["no_response", "wrong_number"].includes(followUp.outcome));
            const uniquePeriodPeople = [...new Set(periodFollowUps.map((followUp) => followUp.contact_id))];
            const attendedPromises = sundayPromises.filter((commitment) => commitment.resolution === "attended");
            const missedPromises = sundayPromises.filter((commitment) => commitment.resolution === "no_show");
            const overdueTasks = leaderTasks.filter((task) => task.status === "open" && Boolean(task.due_date) && task.due_date < todayDate);
            const seriousPeople = assignedPeople.filter((person) => person.is_serious);
            const withoutNextAction = assignedPeople.filter((person) => !leaderTasks.some((task) => task.status === "open" && task.person_id === person._id));
            const evidencePerson = (id: Id<"people">) => {
                const person = peopleById.get(id);
                return person ? { person_id: id, person_name: personName(person) } : { person_id: id, person_name: "Person unavailable" };
            };
            const followUpEvidence = (followUp: typeof allFollowUps[number]) => ({
                id: followUp._id, ...evidencePerson(followUp.contact_id), date: followUp.follow_up_date, outcome: followUp.outcome,
            });
            const commitmentEvidence = (commitment: typeof allCommitments[number]) => ({
                id: commitment._id, ...evidencePerson(commitment.person_id), date: commitment.gathering_date,
                response: commitment.response, resolution: commitment.resolution,
            });
            const taskEvidence = (task: typeof allTasks[number]) => ({
                id: task._id, ...evidencePerson(task.person_id), date: task.due_date, task_type: task.task_type,
            });
            const completedThisWeek = leaderTasks.filter((task) =>
                task.status === "completed"
                && task.completed_at !== undefined
                && task.completed_at.slice(0, 10) >= freshSince,
            );
            const lastFollowUp = allFollowUps
                .filter((followUp) => followUp.leader_id === leader._id)
                .map((followUp) => followUp.follow_up_date)
                .sort()
                .at(-1) ?? null;
            const lastCompletedTask = leaderTasks
                .filter((task) => task.completed_at)
                .map((task) => task.completed_at!)
                .sort()
                .at(-1) ?? null;

            return {
                leader_id: leader._id,
                leader_name: personName(leader),
                assigned_contacts: assignedIds.size,
                fresh_assigned: freshAssignedIds.size,
                fresh_contacted: freshContactedIds.size,
                fresh_contact_rate: freshAssignedIds.size
                    ? Math.round((freshContactedIds.size / freshAssignedIds.size) * 100)
                    : 100,
                open_tasks: leaderTasks.filter((task) => task.status === "open").length,
                overdue_tasks: overdueTasks.length,
                completed_this_week: completedThisWeek.length,
                period_follow_ups: periodFollowUps.length,
                period_unique_contacts: uniquePeriodPeople.length,
                meaningful_conversations: meaningfulFollowUps.length,
                serious_candidates: seriousPeople.length,
                sunday_promises: sundayPromises.length,
                promises_attended: attendedPromises.length,
                promises_missed: missedPromises.length,
                people_without_next_action: withoutNextAction.length,
                evidence: {
                    period_unique_contacts: uniquePeriodPeople.map(evidencePerson),
                    meaningful_conversations: meaningfulFollowUps.map(followUpEvidence),
                    serious_candidates: seriousPeople.map((person) => evidencePerson(person._id)),
                    sunday_promises: sundayPromises.map(commitmentEvidence),
                    promises_attended: attendedPromises.map(commitmentEvidence),
                    promises_missed: missedPromises.map(commitmentEvidence),
                    overdue_tasks: overdueTasks.map(taskEvidence),
                    people_without_next_action: withoutNextAction.map((person) => evidencePerson(person._id)),
                },
                confirmed_this_sunday: sundayCommitments.filter((commitment) =>
                    commitment.leader_id === leader._id
                    && commitment.response === "yes"
                    && commitment.resolution === "pending",
                ).length,
                confirmed_guests: sundayCommitments.filter((commitment) => {
                    const person = peopleById.get(commitment.person_id);
                    return commitment.leader_id === leader._id
                        && commitment.response === "yes"
                        && commitment.resolution === "pending"
                        && person !== undefined
                        && ["contact", "guest", "visitor", "new_believer"].includes(person.member_status);
                }).length,
                last_activity: [lastFollowUp, lastCompletedTask].filter(Boolean).sort().at(-1) ?? null,
            };
        });

        const attendancePlanByPerson = new Map(
            attendancePlans
                .slice()
                .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
                .map((plan) => [plan.person_id, plan]),
        );
        const currentAttendancePlans = [...attendancePlanByPerson.values()]
            .filter(plan => !args.leaderId || ownerByPerson.get(plan.person_id) === args.leaderId);
        // Sunday expectations come from a dated confirmation, never a profile label.
        const awayIds = new Set(
            currentAttendancePlans
                .filter((plan) => plan.status === "away" && ["member", "leader"].includes(peopleById.get(plan.person_id)?.member_status ?? ""))
                .map((plan) => plan.person_id),
        );
        const confirmationRoster = sundayConfirmationRows({ people: allPeople, assignments: activeAssignments, commitments: sundayCommitmentRows, plans: attendancePlans, serviceDate, leaderId: args.leaderId });
        const confirmedMemberIds = new Set<Id<"people">>(confirmationRoster
            .filter(row => ["member", "leader"].includes(row.member_status) && row.sunday_response === "yes" && !row.actual_result)
            .map(row => row._id));
        const confirmedGuestIds = new Set(
            sundayCommitments
                .filter((commitment) => {
                    const person = peopleById.get(commitment.person_id);
                    return (!args.leaderId || ownerByPerson.get(commitment.person_id) === args.leaderId)
                        && commitment.response === "yes"
                        && commitment.resolution === "pending"
                        && person !== undefined
                        && ["contact", "guest", "visitor", "new_believer"].includes(person.member_status)
                        && !confirmedMemberIds.has(commitment.person_id);
                })
                .map((commitment) => commitment.person_id),
        );
        const allExpectedIds = new Set([
            ...confirmedMemberIds,
            ...confirmedGuestIds,
        ]);
        const attendanceRoster = allPeople
            .filter((person) => ["member", "leader"].includes(person.member_status))
            .filter(person => !args.leaderId || ownerByPerson.get(person._id) === args.leaderId)
            .map((person) => {
                const savedPlan = attendancePlanByPerson.get(person._id) ?? null;
                const confirmation = confirmationRoster.find(row => row._id === person._id);
                const plan = savedPlan?.status === "confirmed" && confirmation?.sunday_response !== "yes"
                    ? { ...savedPlan, status: confirmation?.sunday_response === "no" ? "away" : "expected" }
                    : savedPlan ?? (confirmation?.sunday_response === "yes" && !confirmation.actual_result ? { status: "confirmed", service_date: serviceDate } : null);
                return {
                    ...person,
                    name: personName(person),
                    assigned_leader_id: ownerByPerson.get(person._id) ?? null,
                    attendance_plan: plan,
                    default_expected: false,
                    expected: allExpectedIds.has(person._id),
                    forecast_status: plan?.status
                        ?? "not_expected",
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name));

        const guestInvitations = await expectedGuestsForSunday(ctx, serviceDate, args.leaderId, peopleById);
        return {
            guest_invitations: guestInvitations,
            service_date: serviceDate,
            generated_for_leader_id: args.leaderId ?? null,
            leaders: leaders
                .map((leader) => ({ ...leader, name: personName(leader) }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            active_assignments: enrichedAssignments,
            tasks: enrichedTasks.filter((task) => !["member_care", "visitation"].includes(task.task_type)),
            open_tasks: enrichedTasks,
            confirmed_commitments: confirmedCommitments,
            sunday_commitments: sundayExpectedCommitments,
            upcoming_commitments: upcomingCommitments,
            visitation_follow_ups: visitationFollowUps,
            unassigned_contacts: unassignedContacts,
            later_contacts: laterContacts,
            contacts: crmContacts.filter((person) => !args.leaderId || ownerByPerson.get(person._id) === args.leaderId),
            member_care_tasks: memberCareTasks,
            visitation_tasks: visitationTasks,
            team_stats: teamStats,
            sunday_missed_history: sundayMissedHistory,
            recent_sunday_results: allSundayCommitments
                .filter((commitment) => commitment.resolution !== "pending")
                .filter((commitment) => !args.leaderId || commitment.leader_id === args.leaderId)
                .sort((a, b) => b.gathering_date.localeCompare(a.gathering_date))
                .slice(0, 40)
                .map((commitment) => ({
                    ...commitment,
                    person: peopleById.get(commitment.person_id) ?? null,
                    leader: peopleById.get(commitment.leader_id) ?? null,
                }))
                .sort((a, b) => b.gathering_date.localeCompare(a.gathering_date))
                .slice(0, 40),
            attendance_roster: attendanceRoster,
            sunday_confirmation_roster: confirmationRoster,
            attendance_forecast: extendGuestForecast({
                service_date: serviceDate,
                // Legacy API aliases remain zero so old clients do not infer a profile status.
                regular_baseline: 0,
                regular_away: awayIds.size,
                known_away: awayIds.size,
                regular_expected: 0,
                confirmed_irregular: 0,
                confirmed_guests: confirmedGuestIds.size,
                confirmed_regular: 0,
                confirmed_members: confirmedMemberIds.size,
                confirmed_total: confirmedMemberIds.size + confirmedGuestIds.size,
                total_expected: allExpectedIds.size,
                expected_total: allExpectedIds.size,
                expected_person_ids: [...allExpectedIds],
            }, guestInvitations),
        };
    },
});

// A read-only, row-scoped view of recorded first visits and service decisions.
// Gathering reads are enabled for this exact query so workers can see only
// details joined to attendance rows for people already in their RLS scope.
export const getJourneyOverview = queryFor("crm:getJourneyOverview")({
    args: { leaderId: v.optional(v.id("people")) },
    handler: async (ctx, args) => {
        const user = authenticatedUser(ctx);
        const [people, serviceAttendance, activeAssignments, visitEvidence] = await Promise.all([
            ctx.db.query("people").collect(),
            ctx.db.query("attendance").collect(),
            ctx.db.query("follow_up_assignments").withIndex("by_status", q => q.eq("status", "active")).collect(),
            ctx.db.query("attendance_visit_evidence").collect(),
        ]);
        const peopleById = new Map(people.map(person => [String(person._id), person]));
        const assignmentsByPerson = new Map(activeAssignments.map(row => [String(row.person_id), row]));
        const inSelectedScope = (personId: Id<"people">) => !args.leaderId
            || String(assignmentsByPerson.get(String(personId))?.assigned_leader_id || "") === String(args.leaderId);
        const workerCache = new Map<string, Promise<Doc<"people"> | null>>();
        const workerFor = (personId: Id<"people">) => {
            const assignment = assignmentsByPerson.get(String(personId));
            if (!assignment) return Promise.resolve(null);
            const key = String(assignment.assigned_leader_id);
            if (!workerCache.has(key)) workerCache.set(key, ctx.db.get(assignment.assigned_leader_id));
            return workerCache.get(key)!;
        };
        const firstTimers = new Map<string, { person: Doc<"people">; events: any[]; dateOnly: boolean; assignedWorker: Doc<"people"> | null }>();
        const newConverts = new Map<string, { person: Doc<"people">; events: any[]; assignedWorker: Doc<"people"> | null }>();
        const explicitFirstVisits = visitEvidence.filter(row => row.kind === "explicit_first_visit");
        const serviceIds = [...new Set([
            ...serviceAttendance.map(row => String(row.service_id)),
            ...explicitFirstVisits.map(row => String(row.service_id)),
        ])];
        const serviceDocs = await Promise.all(
            serviceIds.map(id => ctx.db.get(id as Id<"services">)),
        );
        const servicesById = new Map(serviceDocs.filter(Boolean).map(service => [String(service!._id), service!]));

        function addFirstVisit(person: Doc<"people">, service: Doc<"services">, confirmed: boolean) {
            const key = String(person._id);
            const current = firstTimers.get(key) || { person, events: [], dateOnly: false, assignedWorker: null };
            const existing = current.events.find(event => event.id === String(service._id));
            if (existing) existing.confirmed_first_timer ||= confirmed;
            else current.events.push({ id: String(service._id), date: service.service_date,
                label: service.service_type.replaceAll("_", " "), service_type: service.service_type,
                time: service.service_time, location: service.location, confirmed_first_timer: confirmed });
            firstTimers.set(key, current);
        }
        for (const row of serviceAttendance) {
            const person = peopleById.get(String(row.person_id));
            const service = servicesById.get(String(row.service_id));
            if (!person || !service || !isCompletedService(service) || !inSelectedScope(person._id)) continue;
            if (row.first_timer === true) addFirstVisit(person, service, false);
            if (row.made_salvation_decision === true) {
                const key = String(person._id);
                const current = newConverts.get(key) || { person, events: [], assignedWorker: null };
                current.events.push({ id: String(service._id), date: service.service_date,
                    label: service.service_type.replaceAll("_", " "), service_type: service.service_type,
                    time: service.service_time, location: service.location });
                newConverts.set(key, current);
            }
        }
        for (const row of explicitFirstVisits) {
            const person = peopleById.get(String(row.person_id));
            const service = servicesById.get(String(row.service_id));
            if (!person || !service || !isCompletedService(service) || !inSelectedScope(person._id)) continue;
            if (!serviceAttendance.some(attendee => attendee.person_id === person._id && attendee.service_id === service._id)) continue;
            addFirstVisit(person, service, true);
        }
        await Promise.all([
            ...[...firstTimers.values()].map(async row => { row.assignedWorker = await workerFor(row.person._id); }),
            ...[...newConverts.values()].map(async row => { row.assignedWorker = await workerFor(row.person._id); }),
        ]);
        const sortEvents = (a: any, b: any) => a.date.localeCompare(b.date);
        const serialize = (row: any) => ({
            person: {
                id: row.person._id, first_name: row.person.first_name, last_name: row.person.last_name,
                phone: row.person.phone, email: row.person.email, member_status: row.person.member_status,
            },
            events: row.events.sort(sortEvents),
            assigned_worker: row.assignedWorker ? {
                id: row.assignedWorker._id, first_name: row.assignedWorker.first_name, last_name: row.assignedWorker.last_name,
            } : null,
            date_only: row.dateOnly || false,
        });
        const unnamedDecisions = !args.leaderId && (user.role === "owner" || user.role === "admin")
            ? (await ctx.db.query("services").collect())
                .filter(service => (service.unnamed_decisions_count || 0) > 0)
                .map(service => ({ date: service.service_date, label: service.service_type.replaceAll("_", " "), count: service.unnamed_decisions_count || 0 }))
            : [];
        return {
            first_timers: [...firstTimers.values()].map(serialize),
            new_converts: [...newConverts.values()].map(serialize),
            unnamed_decisions: unnamedDecisions,
            unnamed_decisions_available: !args.leaderId && (user.role === "owner" || user.role === "admin"),
        };
    },
});

export const getSundayCommitments = queryFor("crm:getSundayCommitments")({
    args: {},
    handler: async (ctx) => {
        const commitments = await ctx.db
            .query("gathering_commitments")
            .withIndex("by_gathering", (q) => q.eq("gathering_type", "sunday_service"))
            .collect();
        return commitments
            .filter((commitment) => !commitment.entered_in_error && commitment.response === "yes")
            .sort((a, b) => b.gathering_date.localeCompare(a.gathering_date));
    },
});

export const updateMissedSundayReason = mutationFor("crm:updateMissedSundayReason")({
    args: {
        commitmentId: v.id("gathering_commitments"),
        note: v.string(),
    },
    handler: async (ctx, args) => {
        const commitment = await ctx.db.get(args.commitmentId);
        if (!commitment) throw new Error("Sunday commitment not found");
        if (commitment.gathering_type !== "sunday_service" || commitment.response !== "yes" || commitment.resolution !== "no_show") {
            throw new Error("A reason can only be added to a missed Sunday after someone explicitly said yes");
        }
        const note = args.note.trim();
        if (note.length > 500) throw new Error("Keep the reason to 500 characters or fewer");
        const actor = authenticatedUser(ctx);
        const now = isoNow();
        const hadReason = Boolean(commitment.resolution_note?.trim()
            && commitment.resolution_note !== "Not in the recorded Sunday attendance.");
        const action = note ? (hadReason ? "reason_updated" : "reason_added") : "reason_cleared";
        await ctx.db.patch(commitment._id, {
            resolution_note: note || undefined,
            history: [...(commitment.history ?? []), {
                at: now,
                ...(actor.person_id ? { leader_id: actor.person_id } : {}),
                action,
                ...(note ? { note } : {}),
            }],
            updated_at: now,
        });
        return await ctx.db.get(commitment._id);
    },
});

function profileTask(task: Doc<"follow_up_tasks">, canViewCare: boolean, visibleOutcomes: ReadonlyMap<Id<"follow_up_tasks">, string>) {
    if (canViewCare) return task;
    const { _id, person_id, assigned_leader_id, task_type, status, due_date, created_at, completed_at } = task;
    const outcome = visibleOutcomes.get(_id);
    return {
        _id, person_id, assigned_leader_id, task_type, status, due_date, created_at, completed_at,
        ...(outcome !== undefined && outcome === task.outcome ? { outcome } : {}),
    };
}

export const getContactProfile = queryFor("crm:getContactProfile")({
    args: { personId: v.id("people") },
    handler: async (ctx, args) => {
        const person = await ctx.db.get(args.personId);
        if (!person) throw new Error("Contact not found");

        const [assignments, tasks, history, commitments, meetingAttendance, visitations] = await Promise.all([
            ctx.db
                .query("follow_up_assignments")
                .withIndex("by_person", (q) => q.eq("person_id", args.personId))
                .collect(),
            ctx.db
                .query("follow_up_tasks")
                .withIndex("by_person", (q) => q.eq("person_id", args.personId))
                .collect(),
            ctx.db
                .query("follow_ups")
                .withIndex("by_contact", (q) => q.eq("contact_id", args.personId))
                .collect(),
            ctx.db
                .query("gathering_commitments")
                .withIndex("by_person", (q) => q.eq("person_id", args.personId))
                .collect(),
            ctx.db
                .query("meeting_attendance")
                .withIndex("by_person", (q) => q.eq("person_id", args.personId))
                .collect(),
            ctx.db
                .query("visitations")
                .withIndex("by_person", (q) => q.eq("person_id", args.personId))
                .collect(),
        ]);
        const canViewCare = authenticatedUser(ctx).can_view_confidential === true;
        const followUps = canViewCare ? history : history.filter(row => !row.source_visitation_id && !row.care_status);
        // A visit can close an ordinary task without marking the task as care.
        // Only repeat outcomes independently visible in this person's follow-up history.
        const visibleOutcomes = new Map<Id<"follow_up_tasks">, string>();
        if (!canViewCare) {
            for (const row of followUps) {
                if (row.source_task_id && !row.entered_in_error) visibleOutcomes.set(row.source_task_id, row.outcome);
            }
        }

        const leaderIds = new Set<Id<"people">>();
        assignments.forEach((item) => leaderIds.add(item.assigned_leader_id));
        tasks.forEach((item) => leaderIds.add(item.assigned_leader_id));
        followUps.forEach((item) => leaderIds.add(item.leader_id));
        commitments.forEach((item) => leaderIds.add(item.leader_id));
        followUps.forEach(item => item.correction_history?.forEach(change => { if (change.actor_id) leaderIds.add(change.actor_id); }));
        commitments.forEach(item => item.correction_history?.forEach(change => { if (change.actor_id) leaderIds.add(change.actor_id); }));
        const leaders = await Promise.all([...leaderIds].map((id) => ctx.db.get(id)));
        const leaderById = new Map(
            leaders.filter((leader): leader is Doc<"people"> => leader !== null)
                .map((leader) => [leader._id, leader]),
        );
        const activeAssignment = assignments
            .filter((assignment) => assignment.status === "active")
            .sort((a, b) => b.assigned_at.localeCompare(a.assigned_at))[0] ?? null;
        const meetings = await Promise.all(
            [...new Set(meetingAttendance.map((item) => item.meeting_id))]
                .map((id) => ctx.db.get(id)),
        );
        const meetingById = new Map(
            meetings.filter((meeting): meeting is Doc<"meetings"> => meeting !== null)
                .map((meeting) => [meeting._id, meeting]),
        );

        return {
            person,
            guest_invitations: await ctx.db.query("guest_invitations").withIndex("by_person", q => q.eq("person_id", args.personId)).collect(),
            sunday_reliability: sundayReliability(commitments),
            assignment_history: assignments.map(row => ({
                ...row, assigned_leader_name: personName(leaderById.get(row.assigned_leader_id)),
            })).sort((a,b) => b.assigned_at.localeCompare(a.assigned_at)),
            active_assignment: activeAssignment ? {
                ...activeAssignment,
                assigned_leader: leaderById.get(activeAssignment.assigned_leader_id) ?? null,
            } : null,
            tasks: tasks
                .map((task) => ({
                    ...profileTask(task, canViewCare, visibleOutcomes),
                    assigned_leader: leaderById.get(task.assigned_leader_id) ?? null,
                }))
                .sort((a, b) => b.created_at.localeCompare(a.created_at)),
            follow_ups: followUps
                .map((followUp) => ({
                    ...followUp,
                    leader: leaderById.get(followUp.leader_id) ?? null,
                    correction_history: followUp.correction_history?.map(change => ({ ...change, actor_name: personName(change.actor_id ? leaderById.get(change.actor_id) : null) })),
                }))
                .sort((a, b) => b.follow_up_date.localeCompare(a.follow_up_date)),
            commitments: commitments
                .map((commitment) => ({
                    ...commitment,
                    leader: leaderById.get(commitment.leader_id) ?? null,
                    correction_history: commitment.correction_history?.map(change => ({ ...change, actor_name: personName(change.actor_id ? leaderById.get(change.actor_id) : null) })),
                }))
                .sort((a, b) => b.gathering_date.localeCompare(a.gathering_date)),
            meeting_attendance: meetingAttendance
                .map((attendance) => ({
                    ...attendance,
                    meeting: meetingById.get(attendance.meeting_id) ?? null,
                }))
                .sort((a, b) =>
                    (b.meeting?.meeting_date || "").localeCompare(a.meeting?.meeting_date || ""),
                ),
            visitations: visitations.sort((a, b) => b.visit_date.localeCompare(a.visit_date)),
        };
    },
});

// Administrative directory: minimal person fields, independent of date/worker
// filters. Reads never grant a leader churchwide scope.
export const getAssignmentDirectory = queryFor("crm:getAssignmentDirectory")({
    args: {},
    handler: async (ctx) => {
        if (!isAdmin(authenticatedUser(ctx))) forbidden();
        const [people, assignments, tasks] = await Promise.all([
            ctx.db.query("people").collect(),
            ctx.db.query("follow_up_assignments").withIndex("by_status", q => q.eq("status", "active")).collect(),
            ctx.db.query("follow_up_tasks").withIndex("by_status_due_date", q => q.eq("status", "open")).collect(),
        ]);
        const owners = new Map(assignments.sort((a,b) => a.assigned_at.localeCompare(b.assigned_at) || a._creationTime - b._creationTime).map(row => [row.person_id, row]));
        const names = new Map(people.map(row => [row._id, personName(row)]));
        const taskCounts = new Map<Id<"people">, number>();
        for (const task of tasks) {
            if (isDelegatedFollowUpTask(task)) taskCounts.set(task.person_id, (taskCounts.get(task.person_id) ?? 0) + 1);
        }
        return people.filter(row => row.member_status !== "archived").map(row => {
            const owner = owners.get(row._id);
            return {
                _id: row._id, name: personName(row), first_name: row.first_name, last_name: row.last_name, phone: row.phone, email: row.email,
                member_status: row.member_status,
                assignment_id: owner?._id ?? null,
                assigned_leader_id: owner?.assigned_leader_id ?? null,
                assigned_leader_name: owner ? names.get(owner.assigned_leader_id) ?? "Unavailable leader" : null,
                blocked_reason: row.contact_category === "do_not_contact" ? "Asked not to be contacted" : row.is_paused ? "Follow-up paused — reactivate explicitly first" : null,
                open_follow_up_count: taskCounts.get(row._id) ?? 0,
            };
        }).sort((a,b) => a.name.localeCompare(b.name));
    },
});

export const assignContact = mutationFor("crm:assignContact")({
    args: {
        personId: v.id("people"), assignedLeaderId: v.id("people"),
        assignedById: v.optional(v.id("people")),
        expectedAssignmentId: v.optional(v.union(v.id("follow_up_assignments"), v.null())),
        firstContactDueDate: v.optional(v.string()),
        createFirstContactTask: v.optional(v.boolean()), reason: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const person = await requirePerson(ctx, args.personId);
        requireFollowUpAllowed(person);
        await requireLeader(ctx, args.assignedLeaderId);
        const active = (await getActiveAssignments(ctx, args.personId))
            .sort((a,b) => b.assigned_at.localeCompare(a.assigned_at) || b._creationTime - a._creationTime);
        if (args.expectedAssignmentId !== undefined && (active[0]?._id ?? null) !== args.expectedAssignmentId)
            throw new Error("Assignment changed since this list was loaded. Refresh and try again.");
        const history = await ctx.db.query("follow_up_assignments").withIndex("by_person", q => q.eq("person_id", args.personId)).collect();
        const assignmentId = await replaceAssignment(ctx, args.personId, args.assignedLeaderId, args.assignedById);
        let taskId: Id<"follow_up_tasks"> | null = null;
        // A reassignment never restarts first contact or changes a due date.
        if (!history.length && args.createFirstContactTask !== false && isEvangelismContact(person)) {
            const tasks = await ctx.db.query("follow_up_tasks").withIndex("by_person", q => q.eq("person_id", args.personId)).collect();
            if (!tasks.some(task => task.task_type === "first_contact")) taskId = await insertTask(ctx, {
                personId: args.personId, assignedLeaderId: args.assignedLeaderId,
                createdById: args.assignedById, dueDate: args.firstContactDueDate ?? today(),
                taskType: "first_contact", priority: "high", reason: args.reason ?? "Make the first follow-up contact",
            });
        }
        return { assignment: await ctx.db.get(assignmentId), task: taskId ? await ctx.db.get(taskId) : null };
    },
});

export const createTask = mutationFor("crm:createTask")({
    args: {
        personId: v.id("people"),
        assignedLeaderId: v.id("people"),
        createdById: v.optional(v.id("people")),
        dueDate: v.string(),
        taskType,
        priority: v.optional(taskPriority),
        reason: v.optional(v.string()),
        gatheringType: v.optional(gatheringType),
        gatheringDate: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        await requirePerson(ctx, args.personId);
        await requireLeader(ctx, args.assignedLeaderId);
        if (args.createdById) await requirePerson(ctx, args.createdById, "Task creator");
        if (args.gatheringDate && !args.gatheringType) {
            throw new Error("gatheringType is required when gatheringDate is provided");
        }
        const taskId = await insertTask(ctx, {
            personId: args.personId,
            assignedLeaderId: args.assignedLeaderId,
            createdById: args.createdById,
            dueDate: args.dueDate,
            taskType: args.taskType,
            priority: args.priority ?? "normal",
            reason: args.reason,
            gatheringType: args.gatheringType,
            gatheringDate: args.gatheringDate,
        });
        return await ctx.db.get(taskId);
    },
});

export const completeTask = mutationFor("crm:completeTask")({
    args: {
        taskId: v.id("follow_up_tasks"),
        completedById: v.optional(v.id("people")),
        leaderId: v.optional(v.id("people")),
        followUpDate: v.optional(v.string()),
        method: v.optional(v.string()),
        outcome: v.string(),
        notes: v.optional(v.string()),
        nextActionDate: v.optional(v.string()),
        nextTaskType: v.optional(taskType),
        nextPriority: v.optional(taskPriority),
        nextReason: v.optional(v.string()),
        gatheringType: v.optional(gatheringType),
        gatheringDate: v.optional(v.string()),
        attendanceResponse: v.optional(attendanceResponse),
        commitmentNote: v.optional(v.string()),
        moveToLater: v.optional(v.boolean()),
        resumeDate: v.optional(v.string()),
        closeContact: v.optional(v.boolean()),
        closeReason: v.optional(v.string()),
        skipAutomaticNextTask: v.optional(v.boolean()),
        nextTask: v.optional(v.object({
            assignedLeaderId: v.optional(v.id("people")),
            dueDate: v.string(),
            taskType,
            priority: v.optional(taskPriority),
            reason: v.optional(v.string()),
            gatheringType: v.optional(gatheringType),
            gatheringDate: v.optional(v.string()),
        })),
        commitment: v.optional(v.object({
            gatheringType,
            gatheringDate: v.string(),
            response: attendanceResponse,
        })),
    },
    handler: async (ctx, args) => {
        const task = await ctx.db.get(args.taskId);
        if (!task) throw new Error("Task not found");
        if (task.status !== "open") throw new Error("Only an open task can be completed");
        const person = await requirePerson(ctx, task.person_id);
        const beforePersonEffect = {
            pipeline_stage: person.pipeline_stage, is_paused: person.is_paused,
            pause_reason: person.pause_reason, resume_date: person.resume_date,
            contact_category: person.contact_category,
        };
        requireFollowUpAllowed(person);
        const completedById = args.completedById ?? args.leaderId ?? task.assigned_leader_id;
        await requireLeader(ctx, completedById);
        const now = isoNow();
        const followUpDate = args.followUpDate ?? now.slice(0, 10);
        const normalizedCommitment = args.commitment ?? (
            args.attendanceResponse
                ? {
                    gatheringType: args.gatheringType,
                    gatheringDate: args.gatheringDate,
                    response: args.attendanceResponse,
                }
                : undefined
        );
        if (normalizedCommitment
            && (!normalizedCommitment.gatheringType || !normalizedCommitment.gatheringDate)) {
            throw new Error("gatheringType and gatheringDate are required with attendanceResponse");
        }
        const automaticNextTask = !args.skipAutomaticNextTask && !args.nextTask && !args.nextActionDate
            ? automaticNextTaskForOutcome(args.outcome, followUpDate)
            : null;
        const normalizedNextTask = args.nextTask ?? (
            args.nextActionDate
                ? {
                    assignedLeaderId: undefined,
                    dueDate: args.nextActionDate,
                    taskType: args.nextTaskType ?? "follow_up" as const,
                    priority: args.nextPriority,
                    reason: args.nextReason,
                    gatheringType: args.gatheringType,
                    gatheringDate: args.gatheringDate,
                }
                : automaticNextTask
                    ? {
                        assignedLeaderId: undefined,
                        dueDate: automaticNextTask.dueDate,
                        taskType: automaticNextTask.taskType,
                        priority: "normal" as const,
                        reason: automaticNextTask.reason,
                        gatheringType: undefined,
                        gatheringDate: undefined,
                    }
                    : undefined
        );

        let nextTaskId: Id<"follow_up_tasks"> | null = null;
        if (normalizedNextTask && !args.moveToLater && !args.closeContact) {
            const nextLeaderId = normalizedNextTask.assignedLeaderId ?? task.assigned_leader_id;
            await requireLeader(ctx, nextLeaderId);
            nextTaskId = await insertTask(ctx, {
                personId: task.person_id,
                assignedLeaderId: nextLeaderId,
                createdById: completedById,
                dueDate: normalizedNextTask.dueDate,
                taskType: normalizedNextTask.taskType,
                priority: normalizedNextTask.priority ?? "normal",
                reason: normalizedNextTask.reason,
                gatheringType: normalizedNextTask.gatheringType,
                gatheringDate: normalizedNextTask.gatheringDate,
            });
        }

        let commitmentId: Id<"gathering_commitments"> | null = null;
        let becameYes = false;
        if (normalizedCommitment) {
            const result = await upsertCommitment(ctx, {
                personId: task.person_id,
                leaderId: completedById,
                gatheringType: normalizedCommitment.gatheringType!,
                gatheringDate: normalizedCommitment.gatheringDate!,
                response: normalizedCommitment.response,
                note: args.commitmentNote,
            });
            commitmentId = result.id;
            becameYes = result.becameYes;
        }

        const followUpId = await ctx.db.insert("follow_ups", {
            contact_id: task.person_id,
            source_task_id: task._id,
            next_task_id: nextTaskId ?? undefined,
            commitment_id: commitmentId ?? undefined,
            leader_id: completedById,
            follow_up_date: followUpDate,
            method: args.method ?? "other",
            outcome: args.outcome,
            promised_date: normalizedCommitment?.response === "yes"
                ? normalizedCommitment.gatheringDate
                : undefined,
            next_action_date: normalizedNextTask?.dueDate,
            gathering_type: normalizedCommitment?.gatheringType
                ?? args.gatheringType
                ?? task.gathering_type,
            gathering_date: normalizedCommitment?.gatheringDate
                ?? args.gatheringDate
                ?? task.gathering_date,
            attendance_response: normalizedCommitment?.response,
            notes: args.notes,
            created_at: now,
        });

        await ctx.db.patch(args.taskId, {
            status: "completed",
            outcome: args.outcome,
            notes: args.notes,
            completed_at: now,
            completed_by_id: completedById,
            updated_at: now,
        });

        if (args.moveToLater && !args.closeContact) {
            await putContactOnLaterList(
                ctx,
                person,
                args.nextReason ?? args.notes ?? "follow_up_later",
                args.resumeDate ?? addUtcDays(followUpDate, 90),
            );
        }

        const cancelledTaskIds: Id<"follow_up_tasks">[] = [];
        if (args.closeContact && args.closeReason === "do_not_contact") {
            await cancelPendingOutreach(ctx, person._id);
        } else if (args.closeContact) {
            const openTasks = await ctx.db
                .query("follow_up_tasks")
                .withIndex("by_person_status", (q) => q.eq("person_id", person._id).eq("status", "open"))
                .collect();
            for (const openTask of openTasks) {
                if (openTask._id === args.taskId) continue;
                cancelledTaskIds.push(openTask._id);
                await ctx.db.patch(openTask._id, {
                    status: "cancelled",
                    outcome: "contact_closed",
                    completed_at: now,
                    updated_at: now,
                });
            }
        }

        const followUps = await ctx.db
            .query("follow_ups")
            .withIndex("by_contact", (q) => q.eq("contact_id", task.person_id))
            .collect();
        await ctx.db.patch(task.person_id, {
            total_follow_ups: followUps.length,
            last_follow_up_date: followUps.map(f => f.follow_up_date).sort().at(-1),
            promises_made: becameYes ? (person.promises_made ?? 0) + 1 : person.promises_made,
            ...(args.outcome === "wrong_number"
                ? { contact_category: "wrong_number", pipeline_stage: "closed" }
                : args.closeContact
                ? {
                    pipeline_stage: "closed",
                    is_paused: false,
                    pause_reason: args.closeReason ?? args.nextReason ?? args.notes ?? "Follow-up closed",
                    resume_date: undefined,
                }
                : {
                    pipeline_stage: args.moveToLater
                        ? "paused"
                        : normalizedCommitment?.response === "yes"
                        ? "promised"
                        : person.pipeline_stage === "new" || !person.pipeline_stage
                            ? "contacted"
                            : person.pipeline_stage,
                }),
            updated_at: now,
            // Closing for no contact is a durable restriction, including when
            // the person later becomes a member or another outcome was selected.
            ...(args.closeContact && args.closeReason === "do_not_contact"
                ? { contact_category: "do_not_contact", pipeline_stage: "closed" }
                : {}),
        });

        const changedPerson = await ctx.db.get(task.person_id);
        const personEffect = (row: Doc<"people"> | null) => ({
            pipeline_stage: row?.pipeline_stage, is_paused: row?.is_paused,
            pause_reason: row?.pause_reason, resume_date: row?.resume_date,
            contact_category: row?.contact_category,
        });
        await ctx.db.patch(followUpId, {
            completion_effects: {
                before: beforePersonEffect, after: personEffect(changedPerson),
                move_to_later: Boolean(args.moveToLater), close_contact: Boolean(args.closeContact),
                cancelled_task_ids: cancelledTaskIds,
            },
        });

        if (normalizedCommitment && managesAttendance(ctx)) await reconcilePerson(ctx, task.person_id);
        return {
            task: await ctx.db.get(args.taskId),
            follow_up: await ctx.db.get(followUpId),
            next_task: nextTaskId ? await ctx.db.get(nextTaskId) : null,
            commitment: commitmentId ? await ctx.db.get(commitmentId) : null,
        };
    },
});

export const moveToLater = mutationFor("crm:moveToLater")({
    args: {
        personId: v.id("people"),
        movedById: v.optional(v.id("people")),
        reason: v.optional(v.string()),
        resumeDate: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const person = await requirePerson(ctx, args.personId);
        if (args.movedById) await requireLeader(ctx, args.movedById);
        await putContactOnLaterList(
            ctx,
            person,
            args.reason ?? "follow_up_later",
            args.resumeDate,
        );

        return {
            person: await ctx.db.get(args.personId),
            reengagement_task: null,
        };
    },
});

export const reactivateContact = mutationFor("crm:reactivateContact")({
    args: {
        personId: v.id("people"),
        assignedLeaderId: v.optional(v.id("people")),
        leaderId: v.optional(v.id("people")),
        reactivatedById: v.optional(v.id("people")),
        dueDate: v.optional(v.string()),
        reason: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const person = await requirePerson(ctx, args.personId);
        if (person.contact_category === "do_not_contact") throw new Error("This person has requested no contact");
        if (args.reactivatedById) await requireLeader(ctx, args.reactivatedById);
        let leaderId = args.assignedLeaderId ?? args.leaderId;
        if (leaderId) {
            await requireLeader(ctx, leaderId);
            await replaceAssignment(ctx, args.personId, leaderId, args.reactivatedById);
        } else {
            const assignments = await getActiveAssignments(ctx, args.personId);
            leaderId = assignments.sort((a, b) => b.assigned_at.localeCompare(a.assigned_at))[0]
                ?.assigned_leader_id;
        }
        if (!leaderId) throw new Error("Assign a leader before reactivating this contact");

        const now = isoNow();
        await ctx.db.patch(args.personId, {
            is_paused: false,
            pause_reason: undefined,
            resume_date: undefined,
            pipeline_stage: person.total_follow_ups ? "contacted" : "new",
            updated_at: now,
        });
        const taskId = await insertTask(ctx, {
            personId: args.personId,
            assignedLeaderId: leaderId,
            createdById: args.reactivatedById,
            dueDate: args.dueDate ?? today(),
            taskType: "reengagement",
            priority: "high",
            reason: args.reason ?? "Contact reactivated for follow-up",
        });
        return {
            person: await ctx.db.get(args.personId),
            task: await ctx.db.get(taskId),
        };
    },
});

export const recordCommitment = mutationFor("crm:recordCommitment")({
    args: {
        personId: v.id("people"),
        leaderId: v.id("people"),
        gatheringType,
        gatheringDate: v.string(),
        response: attendanceResponse,
        note: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const person = await requirePerson(ctx, args.personId);
        await requireLeader(ctx, args.leaderId);
        const result = await upsertCommitment(ctx, args);
        if (result.becameYes) {
            await ctx.db.patch(args.personId, {
                promises_made: (person.promises_made ?? 0) + 1,
                pipeline_stage: "promised",
                updated_at: isoNow(),
            });
        }
        if (managesAttendance(ctx)) await reconcilePerson(ctx, args.personId);
        return await ctx.db.get(result.id);
    },
});

// A responsibility-list response is a dated intention, never an attendance write.
export const recordSundayResponse = mutationFor("crm:recordSundayResponse")({
    args: {
        personId: v.id("people"), leaderId: v.id("people"), serviceDate: v.string(),
        response: attendanceResponse, note: v.optional(v.string()),
        expectedAssignmentId: v.union(v.id("follow_up_assignments"), v.null()),
        expectedResponseVersion: v.string(),
    },
    handler: async (ctx, args) => {
        const day = new Date(`${args.serviceDate}T00:00:00.000Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(args.serviceDate) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== args.serviceDate || day.getUTCDay() !== 0) throw new Error("Choose a valid Sunday date");
        if ((args.note?.trim().length ?? 0) > 2000) throw new Error("Sunday notes must be 2000 characters or fewer");
        const person = await requirePerson(ctx, args.personId);
        requireFollowUpAllowed(person);
        await requireLeader(ctx, args.leaderId);
        const assignment = (await getActiveAssignments(ctx, args.personId)).sort((a,b) => b.assigned_at.localeCompare(a.assigned_at) || b._creationTime - a._creationTime)[0];
        if ((assignment?._id ?? null) !== args.expectedAssignmentId) throw new Error("Assignment changed. Reload the Sunday list before saving");
        if (!assignment || assignment.assigned_leader_id !== args.leaderId) throw new Error("Use this person's current responsible leader to record their Sunday response");
        const rows = await ctx.db.query("gathering_commitments").withIndex("by_person_date", q => q.eq("person_id", args.personId).eq("gathering_date", args.serviceDate)).collect();
        const current = latestSundayCommitments(rows)[0];
        if (current && ["attended", "no_show"].includes(current.resolution)) throw new Error("Use the correction/history workflow for a Sunday with recorded attendance results");
        const plans = await ctx.db.query("attendance_plans").withIndex("by_person_date", q => q.eq("person_id", args.personId).eq("service_date", args.serviceDate)).collect();
        const latestPlan = plans.slice().sort((a,b) => b.updated_at.localeCompare(a.updated_at) || b._creationTime - a._creationTime)[0];
        if (sundayResponseVersion(current, latestPlan) !== args.expectedResponseVersion) throw new Error("Sunday response changed. Reload the list before saving");
        if (plans.some(plan => ["attended", "absent"].includes(plan.status))) throw new Error("Use the correction/history workflow for a Sunday with recorded attendance results");
        const result = await upsertCommitment(ctx, { personId: args.personId, leaderId: args.leaderId, gatheringType: "sunday_service", gatheringDate: args.serviceDate, response: args.response, note: args.note });
        if (result.becameYes) await ctx.db.patch(person._id, { promises_made: (person.promises_made ?? 0) + 1, updated_at: isoNow() });
        if (["member", "leader"].includes(person.member_status)) {
            const plan = plans.sort((a,b) => b.updated_at.localeCompare(a.updated_at) || b._creationTime - a._creationTime)[0];
            const values = { person_id: person._id, leader_id: args.leaderId, service_date: args.serviceDate, status: args.response === "yes" ? "confirmed" as const : args.response === "no" ? "away" as const : "expected" as const, notes: args.note?.trim() || undefined, updated_at: isoNow() };
            if (plan) await ctx.db.patch(plan._id, values);
            else await ctx.db.insert("attendance_plans", { ...values, created_at: isoNow() });
            for (const duplicate of plans.filter(row => row._id !== plan?._id)) await ctx.db.delete(duplicate._id);
        }
        return await ctx.db.get(result.id);
    },
});

export const resolveCommitment = mutationFor("crm:resolveCommitment")({
    args: {
        commitmentId: v.id("gathering_commitments"),
        serviceId: v.optional(v.id("services")),
        meetingId: v.optional(v.id("meetings")),
        leaderId: v.optional(v.id("people")),
        note: v.optional(v.string()),
        resolution: v.union(
            v.literal("attended"),
            v.literal("no_show"),
            v.literal("cancelled"),
        ),
    },
    handler: async (ctx, args) => {
        const commitment = await ctx.db.get(args.commitmentId);
        if (!commitment) throw new Error("Gathering commitment not found");
        if (commitment.entered_in_error) throw new Error("Record a new response before resolving a confirmation entered in error");
        if (args.leaderId) await requireLeader(ctx, args.leaderId);
        if (args.resolution === "no_show" && commitment.response !== "yes") throw new Error("Only an explicit yes can be resolved as a no-show");
        const actorId = args.leaderId ?? commitment.leader_id;
        const note = args.note?.trim() || undefined;
        if (args.resolution === "attended" || commitment.resolution === "attended") {
            if (!managesAttendance(ctx)) throw new Error("An administrator must record or correct actual attendance");
            const gathering = await selectGathering(ctx, commitment.gathering_type, commitment.gathering_date, {
                serviceId: args.serviceId ?? commitment.service_id,
                meetingId: args.meetingId ?? commitment.meeting_id,
            });
            // The explicit link disambiguates reconciliation on a multi-gathering day.
            await ctx.db.patch(commitment._id, { service_id: "serviceId" in gathering ? gathering.serviceId : undefined, meeting_id: "meetingId" in gathering ? gathering.meetingId : undefined });
            await setActualAttendance(ctx, commitment.person_id, gathering, args.resolution === "attended");
            if (args.resolution === "attended") {
                const refreshed = await ctx.db.get(commitment._id);
                if (refreshed) await ctx.db.patch(commitment._id, {
                    resolution_note: note,
                    history: [...(refreshed.history ?? []), { at: isoNow(), leader_id: actorId, action: "attended", ...(note ? { note } : {}) }],
                    updated_at: isoNow(),
                });
            }
        }
        if (args.resolution !== "attended") {
            const now = isoNow();
            await ctx.db.patch(commitment._id, {
                resolution: args.resolution, service_id: undefined, meeting_id: undefined, attendance_previous_status: undefined,
                resolution_note: note,
                history: [...(commitment.history ?? []), { at: now, leader_id: actorId, action: args.resolution, ...(note ? { note } : {}) }],
                resolved_at: now, updated_at: now,
            });
            if (managesAttendance(ctx)) await reconcilePerson(ctx, commitment.person_id);
        }
        const commitments = await ctx.db.query("gathering_commitments").withIndex("by_person", q => q.eq("person_id", commitment.person_id)).collect();
        const confirmedNoShows = new Set(commitments.filter(c => c.gathering_type === "sunday_service" && c.response === "yes" && c.resolution === "no_show").map(c => c.gathering_date)).size;
        return { commitment: await ctx.db.get(commitment._id), confirmed_sunday_no_shows: confirmedNoShows, move_to_later_recommended: confirmedNoShows >= 2 };
    },
});

export const setAttendancePlan = mutationFor("crm:setAttendancePlan")({
    args: {
        personId: v.id("people"),
        serviceId: v.optional(v.id("services")),
        serviceDate: v.string(),
        status: v.union(
            v.literal("expected"),
            v.literal("away"),
            v.literal("confirmed"),
            v.literal("attended"),
            v.literal("absent"),
        ),
        leaderId: v.id("people"),
        notes: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const person = await requirePerson(ctx, args.personId);
        await requireLeader(ctx, args.leaderId);
        if (!["member", "leader"].includes(person.member_status)) throw new Error("Attendance plans are for members and leaders");
        const note = args.notes?.trim() || undefined;
        const existing = await ctx.db.query("attendance_plans").withIndex("by_person_date", q => q.eq("person_id", args.personId).eq("service_date", args.serviceDate)).collect();
        let current = existing.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
        if (args.status === "confirmed") {
            const result = await upsertCommitment(ctx, { personId: args.personId, leaderId: args.leaderId, gatheringType: "sunday_service", gatheringDate: args.serviceDate, response: "yes", note });
            if (result.becameYes) await ctx.db.patch(args.personId, { promises_made: (person.promises_made ?? 0) + 1, updated_at: isoNow() });
        } else if (current?.status === "confirmed" && ["expected", "away"].includes(args.status)) {
            await resolvePendingSundayCommitment(ctx, args.personId, args.serviceDate, "cancelled", args.leaderId, note);
        } else if (current?.status === "confirmed" && args.status === "absent") {
            await resolvePendingSundayCommitment(ctx, args.personId, args.serviceDate, "no_show", args.leaderId, note);
        }
        if (args.status === "attended" || current?.status === "attended") {
            if (!managesAttendance(ctx)) throw new Error("An administrator must record or correct actual attendance");
            const gathering = await selectGathering(ctx, "sunday_service", args.serviceDate, { serviceId: args.serviceId ?? current?.service_id });
            await setActualAttendance(ctx, args.personId, gathering, args.status === "attended");
            current = (await ctx.db.query("attendance_plans").withIndex("by_person_date", q => q.eq("person_id", args.personId).eq("service_date", args.serviceDate)).collect()).sort((a,b) => b.updated_at.localeCompare(a.updated_at))[0];
            const values = { person_id: args.personId, leader_id: args.leaderId, generated_from_attendance: false, service_date: args.serviceDate, status: args.status, service_id: args.status === "attended" && "serviceId" in gathering ? gathering.serviceId : undefined, attendance_previous_status: args.status === "attended" ? current?.attendance_previous_status ?? (current?.status === "attended" ? "expected" : current?.status ?? "expected") : undefined, notes: note, updated_at: isoNow() };
            const id = current?._id ?? await ctx.db.insert("attendance_plans", { ...values, created_at: isoNow() });
            if (current) await ctx.db.patch(id, values);
            for (const duplicate of existing.filter(p => p._id !== id)) await ctx.db.delete(duplicate._id);
            await reconcilePerson(ctx, args.personId);
            if (args.status === "attended") {
                const matches = await ctx.db.query("gathering_commitments").withIndex("by_person_date", q => q.eq("person_id", args.personId).eq("gathering_date", args.serviceDate)).collect();
                const commitment = matches.find(item => item.gathering_type === "sunday_service" && item.response === "yes" && item.resolution === "attended");
                if (commitment) await ctx.db.patch(commitment._id, { resolution_note: note, history: [...(commitment.history ?? []), { at: isoNow(), leader_id: args.leaderId, action: "attended", ...(note ? { note } : {}) }], updated_at: isoNow() });
            }
            return await ctx.db.get(id);
        }
        const values = { person_id: args.personId, leader_id: args.leaderId, service_date: args.serviceDate, status: args.status, notes: note, updated_at: isoNow() };
        const id = current?._id ?? await ctx.db.insert("attendance_plans", { ...values, created_at: isoNow() });
        if (current) await ctx.db.patch(id, values);
        for (const duplicate of existing.filter(p => p._id !== id)) await ctx.db.delete(duplicate._id);
        if (managesAttendance(ctx)) await reconcilePerson(ctx, args.personId);
        return await ctx.db.get(id);
    },
});

export const getGatheringChoices = queryFor("crm:getGatheringChoices")({
    args: { gatheringType, gatheringDate: v.string() },
    handler: async (ctx, args) => {
        if (!managesAttendance(ctx)) throw new Error("An administrator must record or correct actual attendance");
        return candidates(ctx, args.gatheringType, args.gatheringDate);
    },
});
