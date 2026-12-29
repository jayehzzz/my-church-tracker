import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { getContactProfile } from "$lib/services/followUpCrmService.js";
import ContactDrawer from "./ContactDrawer.svelte";

vi.mock("$lib/services/followUpCrmService.js", () => ({
  getContactProfile: vi.fn(),
}));

const samplePerson = {
  _id: "person-1",
  preferred_name: "Nia",
  first_name: "Nia-Full",
  last_name: "Mensah",
  phone: "+44 7700 900123",
  email: "nia@example.test",
  city: "Bristol",
  member_status: "guest",
  first_visit_date: "2026-09-06",
  contact_date: "2026-09-01",
  invited_by_name: "Samuel Owusu",
  assigned_leader: { name: "Grace Boateng" },
  attended_meetings: 2,
};

const richProfile = {
  commitments: [
    {
      _id: "com-1",
      gathering_date: "2026-09-13",
      gathering_type: "sunday_service",
      resolution: "attended",
      history: [
        { at: "2026-09-10", action: "confirmed_yes", note: "Will come with sister" },
      ],
      correction_history: [
        {
          actor_name: "Grace Boateng",
          at: "2026-09-11",
          before: { response: "maybe", date: "2026-09-06" },
          after: { response: "yes", date: "2026-09-13" },
          reason: "Moved to next Sunday",
        },
      ],
    },
    {
      _id: "com-2",
      service_date: "2026-09-20",
      gathering_type: "bacenta",
      response: "no",
      resolution_note: "Travelling out of town",
    },
    {
      _id: "com-3",
      service_date: "2026-09-27",
      entered_in_error: true,
    },
  ],
  guest_invitations: [
    {
      _id: "inv-1",
      service_date: "2026-09-06",
      state: "confirmed",
      report_source: "inviter_report",
      inviter_name: "Samuel Owusu",
      history: [{ at: "2026-09-05" }],
    },
  ],
  assignment_history: [
    {
      _id: "asg-1",
      assigned_leader_name: "Grace Boateng",
      status: "active",
      assigned_at: "2026-09-02",
    },
    {
      _id: "asg-2",
      status: "ended",
      assigned_at: "2026-08-20",
      ended_at: "2026-09-02",
    },
  ],
  follow_ups: [
    {
      _id: "fu-1",
      outcome: "positive_conversation",
      completed_at: "2026-09-08",
      notes: "Enjoyed Sunday worship",
      method: "Phone call",
      leader: { name: "Grace Boateng" },
      entered_in_error: true,
      correction_history: [
        {
          actor_name: "Grace Boateng",
          at: "2026-09-09",
          before: { outcome: "no_response", date: "2026-09-07", method: "SMS", notes: "Old" },
          after: { outcome: "positive_conversation", date: "2026-09-08", method: "Phone call", notes: "New" },
          reason: "Logged on wrong date",
        },
      ],
    },
  ],
};

beforeEach(() => {
  getContactProfile.mockResolvedValue({ data: richProfile, error: null });
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  vi.clearAllMocks();
});

describe("ContactDrawer", () => {
  it("loads profile history, renders details, communication links, commitments, and triggers callbacks", async () => {
    const onLogCall = vi.fn();
    const onEditProfile = vi.fn();
    const onCorrectCommitment = vi.fn();
    const onEditFollowUp = vi.fn();
    const onViewProfile = vi.fn();
    const onClose = vi.fn();

    const view = render(ContactDrawer, {
      isOpen: true,
      person: samplePerson,
      onLogCall,
      onEditProfile,
      onCorrectCommitment,
      onEditFollowUp,
      onViewProfile,
      onClose,
    });

    expect(view.getByRole("dialog")).toBeInTheDocument();
    expect(view.getByText("Nia Mensah")).toBeInTheDocument();
    expect(view.getByText("NM")).toBeInTheDocument();
    expect(view.getByText("Non-member")).toBeInTheDocument();
    expect(view.getByText("Worker: Grace Boateng")).toBeInTheDocument();
    expect(view.getByText("Attended 2 Sundays")).toBeInTheDocument();

    const callLink = view.getByRole("link", { name: /Call/i });
    expect(callLink).toHaveAttribute("href", "tel:+447700900123");
    const waLink = view.getByRole("link", { name: /WhatsApp/i });
    expect(waLink.getAttribute("href")).toMatch(/^https:\/\/wa\.me\/447700900123\?text=/);

    await waitFor(() => expect(getContactProfile).toHaveBeenCalledWith("person-1"));
    expect(await view.findByText("3 logged")).toBeInTheDocument();
    expect(view.getByText("1 touchpoints")).toBeInTheDocument();
    expect(view.getByText("Guest invitation history")).toBeInTheDocument();
    expect(view.getByText("Assignment history")).toBeInTheDocument();
    expect(view.getByText('"Enjoyed Sunday worship"')).toBeInTheDocument();
    expect(view.getByText("This entry was marked as a mistake.")).toBeInTheDocument();

    // Commitment action buttons
    await fireEvent.click(view.getAllByRole("button", { name: "Change response" })[0]);
    expect(onCorrectCommitment).toHaveBeenCalledWith(richProfile.commitments[0], "response");
    await fireEvent.click(view.getAllByRole("button", { name: "Correct a mistake" })[0]);
    expect(onCorrectCommitment).toHaveBeenCalledWith(richProfile.commitments[0], "mistake");

    // Edit follow-up & footer actions
    await fireEvent.click(view.getByRole("button", { name: "Edit follow-up" }));
    expect(onEditFollowUp).toHaveBeenCalledWith(richProfile.follow_ups[0]);

    await fireEvent.click(view.getByRole("link", { name: /View full directory profile/i }));
    expect(onViewProfile).toHaveBeenCalledWith(samplePerson);

    await fireEvent.click(view.getByRole("button", { name: "Edit Profile" }));
    expect(onEditProfile).toHaveBeenCalledTimes(1);

    // Log call closes drawer and calls onLogCall
    await fireEvent.click(view.getByRole("button", { name: "Log Call" }));
    expect(onLogCall).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("handles profile load errors with retry and falls back to completed_tasks and minimal person fields", async () => {
    getContactProfile
      .mockResolvedValueOnce({ data: null, error: new Error("Profile temporarily unavailable") })
      .mockResolvedValueOnce({
        data: {
          commitments: [],
          follow_ups: [],
          completed_tasks: [
            {
              _id: "task-1",
              outcome: "custom_outcome",
              care_status: "cancelled",
              updated_at: "not-a-date",
              assigned_leader: { name: "Leader Ruth" },
            },
          ],
        },
        error: null,
      });

    const minimalPerson = { id: "person-2", member_status: "contact" };
    const view = render(ContactDrawer, {
      isOpen: true,
      person: minimalPerson,
    });

    expect(view.getByText("Unnamed person")).toBeInTheDocument();
    expect(view.getByText("No phone available")).toBeInTheDocument();
    expect(view.getByText("Outreach Contact")).toBeInTheDocument();

    expect(await view.findByRole("alert")).toHaveTextContent("Profile temporarily unavailable");

    await fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(getContactProfile).toHaveBeenCalledTimes(2));
    expect(await view.findByText("custom outcome (cancelled)")).toBeInTheDocument();
    expect(view.getByText("No Sunday attendance commitments recorded yet.")).toBeInTheDocument();
  });

  it("closes on Escape and wraps keyboard focus with Tab and Shift+Tab", async () => {
    const onClose = vi.fn();
    const view = render(ContactDrawer, {
      isOpen: true,
      person: { id: "person-3", first_name: "Leader", member_status: "leader" },
      onClose,
    });

    expect(view.getByText("Leader", { selector: "span" })).toBeInTheDocument();

    const dialog = view.getByRole("dialog");
    const focusable = dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    first.focus();
    await fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    last.focus();
    await fireEvent.keyDown(window, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(first);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
