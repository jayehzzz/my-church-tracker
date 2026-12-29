import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import TeamOverview from "./TeamOverview.svelte";

const NOW = new Date("2026-09-15T12:00:00Z").getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("TeamOverview", () => {
  it("renders empty state when no leader stats are provided", () => {
    const view = render(TeamOverview, { stats: [] });
    expect(view.getByRole("status")).toHaveTextContent("No leader activity to show.");
  });

  it("renders leader cards, coverage progress, activity timestamps, initials, and View work actions", async () => {
    const onViewLeader = vi.fn();
    const stats = [
      {
        leader_id: "ldr-1",
        leader_name: "Samuel Owusu",
        open_tasks: 5,
        overdue_tasks: 2,
        assigned_contacts: 12,
        fresh_assigned: 4,
        fresh_contacted: 3,
        confirmed_non_members: 6,
        confirmed_outreach_contacts: 4,
        confirmed_returning_guests: 2,
        last_activity: new Date(NOW - 30 * 1000).toISOString(), // Active just now
      },
      {
        _id: "ldr-2",
        name: "Ruth",
        open_tasks: 1,
        overdue_tasks: 0,
        assigned_contacts: 4,
        fresh_assigned: 0,
        fresh_contacted: 0,
        confirmed_guests: 2,
        last_activity: new Date(NOW - 15 * 60 * 1000).toISOString(), // 15m ago
      },
      {
        leader: { _id: "ldr-3", first_name: "Grace", last_name: "Mensah" },
        confirmed_this_sunday: 1,
        last_activity: new Date(NOW - 3 * 60 * 60 * 1000).toISOString(), // 3h ago
      },
      {
        leader: { id: "ldr-4", name: "Daniel Adjei" },
        last_activity: new Date(NOW - 26 * 60 * 60 * 1000).toISOString(), // yesterday
      },
      {
        leader_id: "ldr-5",
        leader_name: "Esi Osei",
        last_activity: new Date(NOW - 4 * 24 * 60 * 60 * 1000).toISOString(), // 4d ago
      },
      {
        leader_id: "ldr-6",
        leader_name: "Kofi Appiah",
        last_activity: "2026-08-20T10:00:00Z", // Last active 20 Aug
      },
      {
        // Unnamed leader with no ID and invalid activity date
        last_activity: "invalid-date",
      },
    ];

    const view = render(TeamOverview, { stats, onViewLeader });
    const cards = view.getAllByRole("listitem");
    expect(cards).toHaveLength(7);

    // Card 0: overdue badge, coverage 75%, breakdown text, Active just now
    expect(cards[0]).toHaveTextContent("Samuel Owusu");
    expect(cards[0]).toHaveTextContent("2 overdue");
    expect(cards[0]).toHaveTextContent("Active just now");
    expect(cards[0]).toHaveTextContent("4 outreach · 2 non-members");
    expect(cards[0]).toHaveTextContent("3 of 4");
    expect(within(cards[0]).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "75");

    await fireEvent.click(within(cards[0]).getByRole("button", { name: "View work" }));
    expect(onViewLeader).toHaveBeenCalledWith("ldr-1");

    // Card 1: single-word name initials, On track, 100% coverage when fresh_assigned=0, 15m ago
    expect(cards[1]).toHaveTextContent("RU");
    expect(cards[1]).toHaveTextContent("On track");
    expect(cards[1]).toHaveTextContent("Active 15m ago");
    expect(within(cards[1]).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");

    // Remaining relative timestamps
    expect(cards[2]).toHaveTextContent("Grace Mensah");
    expect(cards[2]).toHaveTextContent("Active 3h ago");
    expect(cards[3]).toHaveTextContent("Active yesterday");
    expect(cards[4]).toHaveTextContent("Active 4d ago");
    expect(cards[5]).toHaveTextContent("Last active 20 Aug");

    // Card 6: fallback name, No activity recorded, View work button disabled
    expect(cards[6]).toHaveTextContent("Unnamed leader");
    expect(cards[6]).toHaveTextContent("No activity recorded");
    expect(within(cards[6]).getByRole("button", { name: "View work" })).toBeDisabled();
  });
});
