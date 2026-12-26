import { describe, expect, it } from "vitest";
import {
  buildPeopleJourneySummary,
  buildReportSummary,
  completedCareCount,
  isWithinReportingRange,
  meetingAttendance,
  prayerHours,
} from "./reportingMetrics.js";
import { buildMeetingAnalytics } from "./meetingAnalytics.js";
import { dataToCSV, exportColumns } from "./exportUtils.js";

const now = new Date("2026-09-05T12:00:00");

describe("reporting definitions", () => {
  it("counts only completed past meetings as held actual attendance", () => {
    const analytics = buildMeetingAnalytics([
      { id: "held", meeting_date: "2026-09-01", status: "completed", attendance_count: 20 },
      { id: "future", meeting_date: "2026-09-12", status: "scheduled", attendance_count: 99 },
    ], [], now);

    expect(analytics.metrics).toMatchObject({ held: 1, totalAttendance: 20, average: 20 });
  });

  it("uses inclusive calendar-day reporting boundaries", () => {
    const range = { startDate: "2026-09-01", endDate: "2026-09-30" };
    expect(isWithinReportingRange("2026-09-01T23:45:00Z", range)).toBe(true);
    expect(isWithinReportingRange("2026-09-30", range)).toBe(true);
    expect(isWithinReportingRange("2026-10-01", range)).toBe(false);
  });

  it("counts prayer duration and successful care only", () => {
    expect(prayerHours([
      { meeting_date: "2026-09-01", status: "completed", meeting_type: "acts_prayer", duration_minutes: 90 },
      { meeting_date: "2026-09-02", status: "completed", meeting_type: "bacenta", duration_minutes: 120 },
      { meeting_date: "2026-09-10", status: "scheduled", meeting_type: "acts_prayer", duration_minutes: 60 },
    ], now)).toBe(1.5);
    expect(completedCareCount([
      { status: "completed", outcome: "welcomed_encouraged" },
      { status: "unsuccessful", outcome: "not_home" },
      { status: "cancelled", outcome: "welcomed_encouraged" },
    ])).toBe(1);
  });

  it("deduplicates repeat first-timer attendance and protects CSV cells", () => {
    const analytics = buildMeetingAnalytics([
      { meeting_date: "2026-09-01", status: "completed", attendance_records: [{ person_id: "p1", first_timer: true }] },
      { meeting_date: "2026-09-02", status: "completed", attendance_records: [{ person_id: "p1", first_timer: true }] },
    ], [], now);
    expect(analytics.metrics.firstTimers).toBe(1);
    const csv = dataToCSV([{ first_name: "=SUM(A1:A2)", phone: "07123456789" }], exportColumns.people);
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("'07123456789");
  });

  it("keeps journey membership separate from leadership and Basonta roles", () => {
    expect(buildPeopleJourneySummary([
      { id: "contact", member_status: "contact", role: "no_role" },
      { id: "guest", member_status: "guest", role: "no_role" },
      { id: "member", member_status: "member", role: "no_role", church_role: "basonta" },
      { id: "bacenta", member_status: "member", role: "bacenta_leader", church_role: "basonta" },
      { id: "legacy-leader", member_status: "leader", role: "basonta_leader" },
      { id: "archived", member_status: "archived", role: "bacenta_leader", church_role: "basonta" },
    ])).toEqual({
      outreachContacts: 1,
      guests: 1,
      members: 3,
      bacentaLeaders: 1,
      basontaLeaders: 1,
      basontaMembers: 2,
    });
  });

  it("reconciles report overview totals with the detail records", () => {
    const meetings = [
      {
        meeting_date: "2026-09-01",
        status: "completed",
        meeting_type: "acts_prayer",
        duration_minutes: 90,
        attendance_count: 2,
        total_attendance: 5,
      },
    ];
    const summary = buildReportSummary({
      people: [{ id: "p1" }],
      contacts: [
        { member_status: "member", membership_date: "2026-09-03", converted: false, outreach_salvation_decision: true },
        { member_status: "guest", converted: true, salvation_decision: true },
        { conversion_date: "2026-09-04", converted: true, salvation_decision: false },
        { member_status: "guest", outreach_salvation_decision: false, salvation_decision: true },
      ],
      services: [{ total_attendance: 20, salvation_decisions: 2 }],
      meetings,
      visitations: [
        { status: "completed", follow_up_required: true, next_task: { status: "open" } },
        { status: "cancelled", follow_up_required: false },
      ],
    });

    expect(meetingAttendance(meetings[0])).toBe(5);
    expect(summary).toEqual({
      totalPeople: 1,
      newContacts: 4,
      conversions: 2,
      joinedChurch: 2,
      outreachSalvationDecisions: 2,
      totalAttendance: 20,
      salvationDecisions: 2,
      prayerHours: 1.5,
      visitsCompleted: 1,
      followUpsNeeded: 1,
    });
  });
});

it("keeps meeting calendar dates in the CSV even west of UTC", () => {
  const csv = dataToCSV([{ meeting_date: "2026-09-01" }], exportColumns.meetings);
  expect(csv).toContain("09/01/2026");
});
