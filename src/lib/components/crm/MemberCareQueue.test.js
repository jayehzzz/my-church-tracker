import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/svelte";
import MemberCareQueue from "./MemberCareQueue.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 10, 12, 0, 0)); // 10 Sep 2026 local noon
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("MemberCareQueue", () => {
  it("filters out completed and cancelled tasks and shows the empty state when none are active", () => {
    const view = render(MemberCareQueue, {
      title: "Pastoral Queue",
      tasks: [
        { _id: "t1", status: "completed", due_date: "2026-09-09", person: { first_name: "Done", last_name: "One" } },
        { _id: "t2", status: "complete", due_date: "2026-09-09", person: { first_name: "Done", last_name: "Two" } },
        { _id: "t3", status: "done", due_date: "2026-09-09", person: { first_name: "Done", last_name: "Three" } },
        { _id: "t4", status: "cancelled", due_date: "2026-09-09", person: { first_name: "Can", last_name: "Four" } },
        { _id: "t5", status: "canceled", due_date: "2026-09-09", person: { first_name: "Can", last_name: "Five" } },
        { _id: "t6", status: "open", completed_at: "2026-09-09T10:00:00Z", person: { first_name: "Comp", last_name: "Six" } },
        { _id: "t7", status: "open", cancelled_at: "2026-09-09T10:00:00Z", person: { first_name: "Canc", last_name: "Seven" } },
      ],
    });

    expect(view.getByText("Pastoral Queue")).toBeInTheDocument();
    expect(view.getByText("0 to check in")).toBeInTheDocument();
    expect(view.getByText("No member-care check-ins are due.")).toBeInTheDocument();
  });

  it("sorts active tasks by due date, formats due badges, priority, reasons, and leader names", () => {
    const tasks = [
      {
        _id: "undated",
        status: "open",
        due_date: null,
        task_type: "unknown_type",
        person: {},
        assigned_leader: null,
      },
      {
        _id: "future",
        status: "open",
        due_date: "2026-09-20",
        task_type: "prayer",
        person: { first_name: "Grace", last_name: "Mensah" },
        assigned_leader: "Pastor Samuel",
      },
      {
        _id: "tomorrow",
        status: "open",
        due_date: "2026-09-11",
        task_type: "visitation",
        person: { first_name: "Daniel", last_name: "Adjei" },
        assigned_leader: { name: "Leader Ruth" },
      },
      {
        _id: "today",
        status: "open",
        due_date: "2026-09-10",
        task_type: "welfare",
        priority: "high",
        person: { first_name: "Nia", last_name: "Boateng" },
        assigned_leader: { first_name: "Kwame", last_name: "Asante" },
      },
      {
        _id: "overdue-one",
        status: "open",
        due_date: "2026-09-09",
        task_type: "absence",
        priority: "urgent",
        person: { first_name: "Esi", last_name: "Osei" },
      },
      {
        _id: "overdue-three",
        status: "open",
        due_date: "2026-09-07T08:30:00",
        reason: "Hospital discharge follow-up",
        person: { first_name: "Kofi", last_name: "Appiah" },
      },
      {
        _id: "invalid-date",
        status: "open",
        due_date: "not-a-date",
        task_type: "member_care",
        person: { first_name: "Ama", last_name: "Tetteh" },
      },
    ];

    const view = render(MemberCareQueue, { tasks });

    expect(view.getByText("7 to check in")).toBeInTheDocument();
    const items = view.getAllByRole("listitem");
    expect(items).toHaveLength(7);

    // Order: overdue-three (7 Sep), overdue-one (9 Sep), today (10 Sep), tomorrow (11 Sep), future (20 Sep), then undated/invalid
    expect(items[0]).toHaveTextContent("Kofi Appiah");
    expect(items[0]).toHaveTextContent("3 days overdue");
    expect(items[0]).toHaveTextContent("Hospital discharge follow-up");

    expect(items[1]).toHaveTextContent("Esi Osei");
    expect(items[1]).toHaveTextContent("1 day overdue");
    expect(items[1]).toHaveTextContent("Priority care");
    expect(items[1]).toHaveTextContent("Unexpected absence");

    expect(items[2]).toHaveTextContent("Nia Boateng");
    expect(items[2]).toHaveTextContent("Check in today");
    expect(items[2]).toHaveTextContent("Priority care");
    expect(items[2]).toHaveTextContent("Welfare check-in");
    expect(items[2]).toHaveTextContent("Assigned to Kwame Asante");

    expect(items[3]).toHaveTextContent("Daniel Adjei");
    expect(items[3]).toHaveTextContent("Check in tomorrow");
    expect(items[3]).toHaveTextContent("Arrange a visit");
    expect(items[3]).toHaveTextContent("Assigned to Leader Ruth");

    expect(items[4]).toHaveTextContent("Grace Mensah");
    expect(items[4]).toHaveTextContent("Check in 20 Sep");
    expect(items[4]).toHaveTextContent("Prayer follow-up");
    expect(items[4]).toHaveTextContent("Assigned to Pastor Samuel");

    expect(items[5]).toHaveTextContent("Unnamed member");
    expect(items[5]).toHaveTextContent("No due date");
    expect(items[5]).toHaveTextContent("Member care check-in");

    expect(items[6]).toHaveTextContent("Ama Tetteh");
    expect(items[6]).toHaveTextContent("No due date");
    expect(items[6]).toHaveTextContent("Pastoral check-in");
  });

  it("sanitizes phone links, hides invalid short numbers, and triggers contact and complete callbacks", async () => {
    const onContact = vi.fn();
    const onComplete = vi.fn();
    const validTask = {
      _id: "valid-phone",
      status: "open",
      due_date: "2026-09-10",
      person: { first_name: "Nia", last_name: "Boateng", phone: " +44 (7700) 900-123 " },
    };
    const invalidPhoneTask = {
      _id: "short-phone",
      status: "open",
      due_date: "2026-09-11",
      person: { first_name: "Short", last_name: "Phone", phone: "12345" },
    };

    const view = render(MemberCareQueue, {
      tasks: [validTask, invalidPhoneTask],
      onContact,
      onComplete,
    });

    const items = view.getAllByRole("listitem");

    const callLink = within(items[0]).getByRole("link", { name: "Call Nia Boateng" });
    expect(callLink).toHaveAttribute("href", "tel:+447700900123");

    const waLink = within(items[0]).getByRole("link", { name: "Message Nia Boateng on WhatsApp" });
    expect(waLink).toHaveAttribute("href", "https://wa.me/447700900123");

    await fireEvent.click(callLink);
    await fireEvent.click(waLink);
    await fireEvent.click(within(items[0]).getByRole("button", { name: "Add note" }));
    expect(onContact).toHaveBeenCalledTimes(3);
    expect(onContact).toHaveBeenCalledWith(validTask);

    await fireEvent.click(within(items[0]).getByRole("button", { name: "Care complete" }));
    expect(onComplete).toHaveBeenCalledWith(validTask);

    // Invalid short phone omits Call and WhatsApp links
    expect(within(items[1]).queryByRole("link", { name: /Call/i })).not.toBeInTheDocument();
    expect(within(items[1]).queryByRole("link", { name: /WhatsApp/i })).not.toBeInTheDocument();
  });
});
