import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import * as meetingProgramsService from "$lib/services/meetingProgramsService";
import MeetingProgramForm from "./MeetingProgramForm.svelte";

vi.mock("$lib/services/meetingProgramsService", () => ({
  create: vi.fn(),
  update: vi.fn(),
}));

const samplePeople = [
  { id: "p-leader-1", first_name: "Samuel", last_name: "Owusu", member_status: "leader" },
  { id: "p-leader-2", first_name: "Grace", last_name: "Mensah", member_status: "member", role: "bacenta_leader" },
  { id: "p-member-1", first_name: "Nia", last_name: "Boateng", member_status: "member" },
  { id: "p-guest-1", first_name: "Daniel", last_name: "Adjei", member_status: "guest" },
  { id: "p-archived", first_name: "Archived", last_name: "Member", member_status: "archived" },
];

beforeEach(() => {
  meetingProgramsService.create.mockResolvedValue({ data: { id: "prog-new", name: "Central Bacenta" }, error: null });
  meetingProgramsService.update.mockResolvedValue({ data: { id: "prog-1", name: "Updated Bacenta" }, error: null });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MeetingProgramForm", () => {
  it("validates required programme name before calling create", async () => {
    const view = render(MeetingProgramForm, { isOpen: true, people: samplePeople });

    const form = view.getByRole("button", { name: "Create programme" }).closest("form");
    await fireEvent.submit(form);

    expect(view.getByText("Programme name is required")).toBeInTheDocument();
    expect(meetingProgramsService.create).not.toHaveBeenCalled();
  });

  it("filters archived people, restricts leaders, maps meeting type to category, and creates a programme", async () => {
    const onsave = vi.fn();
    const view = render(MeetingProgramForm, {
      isOpen: true,
      people: samplePeople,
      onsave,
    });

    expect(view.getByText("Add meeting programme")).toBeInTheDocument();
    expect(view.queryByText("Archived Member")).not.toBeInTheDocument();

    // Leaders section lists leader status and leader roles, not regular members
    const leadersHeading = view.getByText("Leaders");
    const leadersSection = leadersHeading.closest("div");
    expect(leadersSection).toHaveTextContent("Samuel Owusu");
    expect(leadersSection).toHaveTextContent("Grace Mensah");
    expect(leadersSection).not.toHaveTextContent("Nia Boateng");

    // Enter programme name
    const nameInput = view.getByLabelText(/Programme name/i);
    await fireEvent.input(nameInput, { target: { value: "  Thursday Workers  " } });

    // Switch meeting type -> workers_meeting (category: workers)
    await fireEvent.click(view.getByRole("button", { name: /Meeting type/i }));
    await fireEvent.click(view.getByRole("button", { name: "Workers Meeting" }));

    // Switch format -> online so Online link input appears and Location placeholder updates
    expect(view.queryByLabelText(/Online link/i)).not.toBeInTheDocument();
    await fireEvent.click(view.getByRole("button", { name: /Format/i }));
    await fireEvent.click(view.getByRole("button", { name: "Online" }));
    expect(view.getByLabelText(/Online link/i)).toBeInTheDocument();
    expect(view.getByPlaceholderText("e.g. YouTube")).toBeInTheDocument();

    await fireEvent.input(view.getByLabelText(/Online link/i), {
      target: { value: "https://example.org/workers" },
    });
    await fireEvent.input(view.getByLabelText(/Description/i), {
      target: { value: "Weekly leaders check-in" },
    });

    // Toggle a leader on then toggle a second leader on and off
    const leaderCheckboxes = leadersSection.querySelectorAll('input[type="checkbox"]');
    await fireEvent.click(leaderCheckboxes[0]);
    await fireEvent.click(leaderCheckboxes[1]);
    await fireEvent.click(leaderCheckboxes[1]);

    // Filter regular expectation list and select a member
    const searchInput = view.getByPlaceholderText("Search people...");
    await fireEvent.input(searchInput, { target: { value: "Nia" } });
    const rosterSection = view.getByText("Regular expectation list").closest(".rounded-xl");
    expect(rosterSection).toHaveTextContent("Nia Boateng");
    expect(rosterSection).not.toHaveTextContent("Daniel Adjei");

    const rosterCheckbox = rosterSection.querySelector('input[type="checkbox"]');
    await fireEvent.click(rosterCheckbox);
    expect(view.getByText("1 people on this programme roster")).toBeInTheDocument();

    await fireEvent.click(view.getByRole("button", { name: "Create programme" }));

    await waitFor(() =>
      expect(meetingProgramsService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Thursday Workers",
          meeting_type: "workers_meeting",
          category: "workers",
          default_format: "online",
          online_url: "https://example.org/workers",
          description: "Weekly leaders check-in",
          leader_ids: ["p-leader-1"],
          member_ids: ["p-member-1"],
        }),
      ),
    );
    expect(onsave).toHaveBeenCalledWith({ id: "prog-new", name: "Central Bacenta" });
  });

  it("maps prayer and other meeting types correctly", async () => {
    const view = render(MeetingProgramForm, { isOpen: true, people: samplePeople });
    await fireEvent.input(view.getByLabelText(/Programme name/i), { target: { value: "Dawn Prayer" } });

    await fireEvent.click(view.getByRole("button", { name: /Meeting type/i }));
    await fireEvent.click(view.getByRole("button", { name: "Acts Prayer" }));
    await fireEvent.click(view.getByRole("button", { name: "Create programme" }));
    await waitFor(() =>
      expect(meetingProgramsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ meeting_type: "acts_prayer", category: "prayer" }),
      ),
    );

    cleanup();
    const viewOther = render(MeetingProgramForm, { isOpen: true, people: samplePeople });
    await fireEvent.input(viewOther.getByLabelText(/Programme name/i), { target: { value: "Special Night" } });
    await fireEvent.click(viewOther.getByRole("button", { name: /Meeting type/i }));
    await fireEvent.click(viewOther.getByRole("button", { name: "Other meeting" }));
    await fireEvent.click(viewOther.getByRole("button", { name: "Create programme" }));
    await waitFor(() =>
      expect(meetingProgramsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ meeting_type: "other", category: "other" }),
      ),
    );
  });

  it("shows empty leaders notice when directory has no leaders and hides leaders section when canManageLeaders is false", async () => {
    const membersOnly = [{ id: "p-1", first_name: "Nia", last_name: "Boateng", member_status: "member" }];
    const view = render(MeetingProgramForm, { isOpen: true, people: membersOnly, canManageLeaders: true });
    expect(view.getByText("No people are currently marked as leaders in the directory.")).toBeInTheDocument();

    cleanup();
    const restricted = render(MeetingProgramForm, {
      isOpen: true,
      people: samplePeople,
      canManageLeaders: false,
    });
    expect(restricted.queryByText("Leaders")).not.toBeInTheDocument();
    const typeSelect = restricted.getByRole("button", { name: /Meeting type/i });
    expect(typeSelect).toHaveClass("cursor-not-allowed");
    await fireEvent.click(typeSelect);
    expect(restricted.queryByRole("button", { name: "Workers Meeting" })).not.toBeInTheDocument();
  });

  it("populates edit mode, updates an existing programme, and surfaces save errors without calling onsave", async () => {
    const existingProgram = {
      id: "prog-1",
      name: "North Bacenta",
      meeting_type: "bacenta",
      category: "bacenta",
      description: "Weekly home group",
      default_day: "wednesday",
      default_start_time: "19:00",
      default_end_time: "20:30",
      default_format: "hybrid",
      default_location: "Community Hall",
      online_url: "https://example.org/north",
      active: true,
      leader_ids: ["p-leader-1"],
      member_ids: ["p-member-1", "p-guest-1"],
    };

    const onsave = vi.fn();
    meetingProgramsService.update.mockResolvedValueOnce({
      data: null,
      error: new Error("Programme name already exists"),
    });

    const view = render(MeetingProgramForm, {
      isOpen: true,
      program: existingProgram,
      people: samplePeople,
      onsave,
    });

    expect(view.getByText("Edit meeting programme")).toBeInTheDocument();
    expect(view.getByLabelText(/Online link/i)).toHaveValue("https://example.org/north");
    expect(view.getByText("2 people on this programme roster")).toBeInTheDocument();

    // Uncheck one existing member
    const rosterSection = view.getByText("Regular expectation list").closest(".rounded-xl");
    const niaCheckbox = rosterSection.querySelectorAll('input[type="checkbox"]')[2];
    await fireEvent.click(niaCheckbox);
    expect(view.getByText("1 people on this programme roster")).toBeInTheDocument();

    // First submit surfaces error
    await fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    expect(await view.findByText("Programme name already exists")).toBeInTheDocument();
    expect(onsave).not.toHaveBeenCalled();

    // Second submit succeeds
    await fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(meetingProgramsService.update).toHaveBeenLastCalledWith(
        "prog-1",
        expect.objectContaining({
          name: "North Bacenta",
          meeting_type: "bacenta",
          default_format: "hybrid",
          leader_ids: ["p-leader-1"],
          member_ids: ["p-guest-1"],
        }),
      ),
    );
    expect(onsave).toHaveBeenCalledWith({ id: "prog-1", name: "Updated Bacenta" });
  });

  it("closes without saving when Cancel is clicked", async () => {
    const view = render(MeetingProgramForm, { isOpen: true, people: samplePeople });
    await fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    expect(meetingProgramsService.create).not.toHaveBeenCalled();
  });
});
