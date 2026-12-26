import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ServiceForm from './ServiceForm.svelte';
import { suggestedSundayDate } from '$lib/utils/serviceRecording.js';
import * as followUpCrm from '$lib/services/followUpCrmService.js';
import * as peopleService from '$lib/services/peopleService';
import * as services from '$lib/services/servicesService';
import * as templates from '$lib/services/serviceTemplatesService.js';

vi.mock('svelte/transition', () => ({ fade: () => ({}), fly: () => ({}), scale: () => ({}) }));
vi.mock('$lib/services/followUpCrmService.js', () => ({ getDashboard: vi.fn(), saveExpectedGuest: vi.fn() }));
vi.mock('$lib/services/servicesService', () => ({ record: vi.fn(), getForEdit: vi.fn() }));
vi.mock('$lib/services/serviceTemplatesService.js', () => ({ get: vi.fn() }));
vi.mock('$lib/services/peopleService', () => ({ create: vi.fn(), findDuplicates: vi.fn(async () => ({ data: [] })), getAll: vi.fn(async () => ({ data: [{ id: 'usual', first_name: 'Usual', last_name: 'Guest', member_status: 'guest' }, { id: 'other', first_name: 'Other', last_name: 'Member', member_status: 'member' }] })) }));
vi.mock('$lib/services/attendanceService', () => ({ getAttendanceHistory: vi.fn(async () => ({ data: {} })) }));
function snapshot(fields = {}, attendanceData = [], version = 'original') {
  return { data: {
    service: { _id: 'existing', service_date: '2026-10-11', service_type: 'sunday_service', ...fields },
    attendanceData, photos: [], version,
  } };
}
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  templates.get.mockResolvedValue({ data: null });
  followUpCrm.getDashboard.mockReset();
  services.getForEdit.mockReset().mockResolvedValue(snapshot());
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: [] } } });
  services.record.mockResolvedValue({ data: { id: 'saved' } });
});

it('opens a new Sunday service form without entering a reactive update loop', async () => {
  const { getByLabelText, getByRole, queryByText } = render(ServiceForm, { isOpen: true });
  expect(getByRole('heading', { name: 'Set up the service' })).toBeInTheDocument();
  expect(getByLabelText(/Service Date/)).toHaveValue(suggestedSundayDate());
  expect(getByLabelText('Service Type')).toHaveValue('sunday_service');
  await waitFor(() => expect(queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
});

it('loads Sunday setup and keeps the usual list available without checking it in automatically', async () => {
  templates.get.mockResolvedValue({ data: { service_time: '10:30', location: 'Usual hall', expected_person_ids: ['usual'] } });
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.getByLabelText('Location')).toHaveValue('Usual hall'));
  expect(view.getByLabelText('Start Time')).toHaveValue('10:30');
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  await waitFor(() => expect(view.getByRole('button', { name: 'Review service', exact: true })).toBeEnabled());
  await fireEvent.click(view.getByRole('button', { name: 'Usual people' }));
  const guest = await view.findByRole('button', { name: 'Usual Guest Non-member profile' });
  expect(guest).toHaveAttribute('aria-pressed', 'false');
  expect(view.queryByRole('button', { name: /Other Member Member/ })).not.toBeInTheDocument();
  await fireEvent.click(guest);
  expect(guest).toHaveAttribute('aria-pressed', 'true');
  await fireEvent.click(view.getByRole('button', { name: 'Everyone', exact: true }));
  expect(view.getByRole('button', { name: 'Other Member Member' })).toBeInTheDocument();
});

it('keeps an existing service setup when Sunday defaults are changed', async () => {
  services.getForEdit.mockResolvedValue(snapshot({ service_time: '08:00', location: 'Original venue' }));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing', service_date: '2026-10-04', service_time: '08:00', location: 'Original venue' } });
  expect(await view.findByLabelText('Location')).toHaveValue('Original venue');
  expect(view.getByLabelText('Start Time')).toHaveValue('08:00');
  expect(templates.get).not.toHaveBeenCalled();
});

it('suggests the next Sunday when the most recent Sunday is already recorded', async () => {
  const sunday = suggestedSundayDate();
  const view = render(ServiceForm, { isOpen: true, serviceRecords: [{ service_type: 'sunday_service', service_date: sunday }] });
  expect(view.getByLabelText(/Service Date/)).toHaveValue(suggestedSundayDate([{ service_type: 'sunday_service', service_date: sunday }]));
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
});

it('keeps an accidental weekday record editable and asks for a Sunday', async () => {
  services.getForEdit.mockResolvedValue(snapshot({ service_date: '2026-10-12' }));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing', service_date: '2026-10-12' } });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(view.getByText('Choose a Sunday for a Sunday service')).toBeInTheDocument();
  await fireEvent.input(view.getByLabelText(/Service Date/), { target: { value: '2026-10-11' } });
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByRole('heading', { name: 'Record named attendance' })).toBeInTheDocument();
});

it('preselects the confirmed checklist, allows unticking, and saves only the final actual attendees', async () => {
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: ['usual', 'other', 'usual', 'unavailable'] } } });
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
  const day = view.getByLabelText(/Service Date/).value;
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  const guest = await view.findByRole('button', { name: 'Usual Guest Non-member profile' });
  expect(followUpCrm.getDashboard).toHaveBeenCalledWith({ serviceDate: day });
  expect(guest).toHaveAttribute('aria-pressed', 'true');
  expect(view.getByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
  expect(view.getByRole('button', { name: 'Confirmed (2)' })).toBeInTheDocument();
  expect(services.record).not.toHaveBeenCalled();
  await fireEvent.click(guest);
  await fireEvent.click(view.getByRole('button', { name: 'Review service', exact: true }));
  await fireEvent.click(view.getByRole('button', { name: 'Record service', exact: true }));
  await waitFor(() => expect(services.record).toHaveBeenCalledWith(expect.objectContaining({ service_date: day, total_attendance: 1, guests_count: 0, attendanceData: [{ person_id: 'other', gave_tithe: false, made_salvation_decision: false, first_timer: false, explicit_first_visit: false }] })));
});

it('preserves saved actual check-ins when editing instead of applying Sunday confirmations', async () => {
  services.getForEdit.mockResolvedValue(snapshot({ total_attendance: 8, guests_count: 2, tithers_count: 1, salvation_decisions: 0 },
    [{ person_id: 'other', gave_tithe: true }]));
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: ['usual'] } } });
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing', service_date: '2026-10-04', total_attendance: 1, guests_count: 0, tithers_count: 0 } });
  expect(await view.findByLabelText(/Service Date/)).toHaveValue('2026-10-11');
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
  expect(followUpCrm.getDashboard).toHaveBeenCalledWith({ serviceDate: '2026-10-11' });
  expect(view.queryByRole('button', { name: 'Confirmed (0)' })).not.toBeInTheDocument();
  await fireEvent.click(view.getByRole('button', { name: 'Review service', exact: true }));
  await fireEvent.click(view.getByRole('button', { name: 'Save service record', exact: true }));
  await waitFor(() => expect(services.record).toHaveBeenCalledWith(expect.objectContaining({
    id: 'existing', expectedRegisterVersion: 'original', total_attendance: 8, guests_count: 2, tithers_count: 1,
    salvation_decisions: 0, attendanceData: [expect.objectContaining({ person_id: 'other', gave_tithe: true })],
  })));
});

it('keeps a conflicting draft visible and reloads the latest register only on reopening', async () => {
  const service = { id: 'existing', total_attendance: 0 };
  const onsave = vi.fn();
  const message = 'This service changed. Cancel and reopen the service to review the latest check-ins and totals before trying again.';
  services.record.mockResolvedValueOnce({ error: { data: message } });
  services.getForEdit.mockResolvedValueOnce(snapshot({ total_attendance: 0 }))
    .mockResolvedValueOnce(snapshot({ total_attendance: 6 }, [{ person_id: 'other' }], 'fresh'));
  const view = render(ServiceForm, { isOpen: true, service, onsave });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /3 Review & save/ }));
  await fireEvent.input(await view.findByLabelText('Total Attendance'), { target: { value: '5' } });
  await fireEvent.click(view.getByRole('button', { name: 'Save service record' }));
  expect(await view.findByRole('alert')).toHaveTextContent(message);
  expect(view.getByLabelText('Total Attendance')).toHaveValue(5);
  expect(onsave).not.toHaveBeenCalled();
  expect(services.getForEdit).toHaveBeenCalledTimes(1);
  expect(services.record).toHaveBeenCalledWith(expect.objectContaining({ expectedRegisterVersion: 'original', total_attendance: 5 }));
  expect(services.record.mock.calls[0][0]).not.toHaveProperty('request_id');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalled();
  } finally {
    confirm.mockRestore();
  }
  await view.rerender({ isOpen: true, service, onsave });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /3 Review & save/ }));
  expect(await view.findByLabelText('Total Attendance')).toHaveValue(6);
  await fireEvent.click(view.getByRole('button', { name: 'Save service record' }));
  await waitFor(() => expect(services.record).toHaveBeenLastCalledWith(expect.objectContaining({
    expectedRegisterVersion: 'fresh', total_attendance: 6, attendanceData: [expect.objectContaining({ person_id: 'other' })],
  })));
});

it('keeps a merged selection and draft totals visible until the editor corrects attendance', async () => {
  const onsave = vi.fn();
  const message = 'The profile for Other Member was merged. Go back to Attendance, untick the old profile and select the current one before saving.';
  services.record.mockResolvedValueOnce({ error: { data: message } });
  services.getForEdit.mockResolvedValue(snapshot({ total_attendance: 2 }, [{ person_id: 'usual', gave_tithe: true }]));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing' }, onsave });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  await fireEvent.click(await view.findByRole('button', { name: 'Other Member Member' }));
  await fireEvent.click(view.getByRole('button', { name: 'Review service' }));
  await fireEvent.input(view.getByLabelText('Total Attendance'), { target: { value: '5' } });
  await fireEvent.click(view.getByRole('button', { name: 'Save service record' }));
  expect(await view.findByRole('alert')).toHaveTextContent(message);
  expect(view.getByLabelText('Total Attendance')).toHaveValue(5);
  expect(onsave).not.toHaveBeenCalled();

  await fireEvent.click(view.getByRole('button', { name: 'Back' }));
  const duplicate = view.getByRole('button', { name: 'Other Member Member' });
  expect(duplicate).toHaveAttribute('aria-pressed', 'true');
  await fireEvent.click(duplicate);
  await fireEvent.click(view.getByRole('button', { name: 'Review service' }));
  await fireEvent.click(view.getByRole('button', { name: 'Save service record' }));
  await waitFor(() => expect(onsave).toHaveBeenCalledTimes(1));
  expect(services.getForEdit).toHaveBeenCalledTimes(1);
  expect(services.record).toHaveBeenLastCalledWith(expect.objectContaining({
    expectedRegisterVersion: 'original', total_attendance: 5,
    attendanceData: [expect.objectContaining({ person_id: 'usual', gave_tithe: true })],
  }));
});

it('asks before discarding an attendance-only edit and keeps the selection if declined', async () => {
  services.getForEdit.mockResolvedValue(snapshot({ total_attendance: 2 }, [{ person_id: 'other' }]));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing' } });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  const person = await view.findByRole('button', { name: 'Other Member Member' });
  await fireEvent.click(person);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    await fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalled();
    expect(person).toHaveAttribute('aria-pressed', 'false');
    expect(services.record).not.toHaveBeenCalled();
  } finally {
    confirm.mockRestore();
  }
});

it('blocks an incomplete snapshot and ignores a late response for an earlier service', async () => {
  const first = Promise.withResolvers();
  services.getForEdit.mockReturnValueOnce(first.promise).mockResolvedValueOnce(snapshot({ _id: 'second' }, [], ''));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing' } });
  await waitFor(() => expect(services.getForEdit).toHaveBeenCalledWith('existing'));
  await view.rerender({ isOpen: true, service: { id: 'second' } });
  await view.findByRole('button', { name: 'Retry attendance' });
  first.resolve(snapshot());
  await fireEvent.click(view.getByRole('button', { name: /3 Review & save/ }));
  expect(view.getByRole('button', { name: 'Continue to attendance' })).toBeDisabled();
  expect(view.queryByLabelText(/Service Date/)).not.toBeInTheDocument();
  expect(services.record).not.toHaveBeenCalled();
});

it('reloads confirmations for a changed Sunday and clears the earlier draft selection', async () => {
  followUpCrm.getDashboard.mockResolvedValueOnce({ data: { attendance_forecast: { expected_person_ids: ['usual'] } } }).mockResolvedValueOnce({ data: { attendance_forecast: { expected_person_ids: ['other'] } } });
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByRole('button', { name: 'Usual Guest Non-member profile' })).toHaveAttribute('aria-pressed', 'true');
  await fireEvent.click(view.getByRole('button', { name: /Setup/ }));
  await fireEvent.input(view.getByLabelText(/Service Date/), { target: { value: '2026-10-04' } });
  await fireEvent.change(view.getByLabelText(/Service Date/));
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
  expect(followUpCrm.getDashboard).toHaveBeenLastCalledWith({ serviceDate: '2026-10-04' });
  await fireEvent.click(view.getByRole('button', { name: 'Everyone', exact: true }));
  expect(view.getByRole('button', { name: 'Usual Guest Non-member profile' })).toHaveAttribute('aria-pressed', 'false');
});

it('reports a confirmation failure and leaves an unselected directory for manual recording', async () => {
  followUpCrm.getDashboard.mockResolvedValue({ error: new Error('offline') });
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByText('Sunday confirmations could not be loaded. No one has been preselected.')).toBeInTheDocument();
  expect(view.getByRole('button', { name: 'Usual Guest Non-member profile' })).toHaveAttribute('aria-pressed', 'false');
});

it('waits for the confirmation checklist before allowing review and save', async () => {
  let finish;
  followUpCrm.getDashboard.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  await waitFor(() => expect(followUpCrm.getDashboard).toHaveBeenCalled());
  expect(view.getByRole('button', { name: 'Review service', exact: true })).toBeDisabled();
  await fireEvent.click(view.getByRole('button', { name: /3 Review & save/ }));
  expect(view.queryByRole('button', { name: 'Record service', exact: true })).not.toBeInTheDocument();
  finish({ data: { attendance_forecast: { expected_person_ids: ['other'] } } });
  expect(await view.findByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
});

it('blocks saving when existing attendance fails to load and supports retry', async () => {
  services.getForEdit.mockResolvedValueOnce({ error: new Error('offline') })
    .mockResolvedValueOnce(snapshot({}, [{ person_id: 'other' }]));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing', service_date: '2026-10-11' } });
  await fireEvent.click(view.getByRole('button', { name: /3 Review & save/ }));
  expect(await view.findByRole('button', { name: 'Retry attendance' })).toBeInTheDocument();
  expect(view.queryByRole('button', { name: 'Save service record' })).not.toBeInTheDocument();
  expect(services.record).not.toHaveBeenCalled();
  await fireEvent.click(view.getByRole('button', { name: 'Retry attendance' }));
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  expect(await view.findByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
});

async function openAttendance() {
  const view = render(ServiceForm, { isOpen: true });
  await waitFor(() => expect(view.queryByText('Loading Sunday defaults…')).not.toBeInTheDocument());
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  await waitFor(() => expect(view.getByRole('button', { name: 'Review service', exact: true })).toBeEnabled());
  return view;
}

it('finds guests across filters and clears a previous search when adding a first-name-only guest', async () => {
  peopleService.create.mockResolvedValue({ data: { id: 'new', first_name: 'Nia', last_name: '', member_status: 'guest' } });
  const view = await openAttendance();
  await fireEvent.click(view.getByRole('button', { name: 'Members', exact: true }));
  await fireEvent.input(view.getByLabelText('Search all people'), { target: { value: 'Usual' } });
  expect(view.getByRole('button', { name: 'Usual Guest Non-member profile' })).toBeInTheDocument();
  await fireEvent.click(view.getByRole('button', { name: '+ Add first timer', exact: true }));
  expect(view.getByLabelText('Last Name (optional)')).not.toBeRequired();
  await fireEvent.input(view.getByLabelText(/First Name/), { target: { value: 'Nia' } });
  await fireEvent.click(view.getByRole('button', { name: 'Add and check in', exact: true }));
  expect(await view.findByRole('button', { name: 'Nia Non-member profile' })).toHaveAttribute('aria-pressed', 'true');
  expect(view.getByLabelText('Search all people')).toHaveValue('');
  expect(peopleService.create).toHaveBeenCalledWith(expect.objectContaining({ first_name: 'Nia', last_name: '', surname_status: 'missing' }));
  expect(services.record).not.toHaveBeenCalled();
});

it('brings an older named invitation onto the checklist without recording attendance or losing selections', async () => {
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: ['other'] }, guest_invitations: [{ _id: 'invite', version: '0:stamp', first_name: 'Ama', name_unknown: false, state: 'coming' }] } });
  followUpCrm.saveExpectedGuest.mockResolvedValue({ data: { _id: 'invite', person_id: 'linked', first_name: 'Ama', state: 'coming' } });
  const view = await openAttendance();
  await fireEvent.click(view.getByRole('button', { name: 'Guests from Follow-up (1)' }));
  await fireEvent.click(view.getByRole('button', { name: 'Add to checklist' }));
  await fireEvent.click(view.getByRole('button', { name: 'Add and check in', exact: true }));
  expect(await view.findByRole('button', { name: 'Ama Non-member profile' })).toHaveAttribute('aria-pressed', 'true');
  expect(view.getByRole('button', { name: 'Other Member Member' })).toHaveAttribute('aria-pressed', 'true');
  expect(followUpCrm.saveExpectedGuest).toHaveBeenCalledWith('link', expect.objectContaining({ invitationId: 'invite', expectedVersion: '0:stamp', createPerson: true }));
  expect(services.record).not.toHaveBeenCalled();
});

it('retains an invitation linking failure for retry without a duplicate creation or check-in', async () => {
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: [] }, guest_invitations: [{ _id: 'invite', version: '0:stamp', first_name: 'Ama', name_unknown: false, state: 'tentative' }] } });
  followUpCrm.saveExpectedGuest.mockResolvedValue({ error: new Error('Invitation changed. Reload before saving') });
  const view = await openAttendance();
  await fireEvent.click(view.getByRole('button', { name: 'Add to checklist' }));
  await fireEvent.click(view.getByRole('button', { name: 'Add and check in', exact: true }));
  expect(await view.findByRole('alert')).toHaveTextContent('Invitation changed');
  expect(peopleService.create).not.toHaveBeenCalled();
  expect(services.record).not.toHaveBeenCalled();
});

it('shows tentative guests for the chosen Sunday without preselecting them', async () => {
  followUpCrm.getDashboard.mockResolvedValue({ data: { attendance_forecast: { expected_person_ids: [] }, guest_invitations: [{ _id: 'tentative', person_id: 'usual', state: 'tentative' }] } });
  const view = await openAttendance();
  expect(view.getByRole('button', { name: 'Guests from Follow-up (1)' })).toBeInTheDocument();
  expect(view.getByRole('button', { name: 'Usual Guest Non-member profile' })).toHaveAttribute('aria-pressed', 'false');
});

it('loads saved attendance even when the directory returns no people', async () => {
  peopleService.getAll.mockResolvedValueOnce({ data: [] });
  services.getForEdit.mockResolvedValue(snapshot({}, [{ person_id: 'saved-person' }]));
  const view = render(ServiceForm, { isOpen: true, service: { id: 'existing', service_date: '2026-10-11' } });
  await view.findByLabelText(/Service Date/);
  await fireEvent.click(view.getByRole('button', { name: /2 Attendance/ }));
  await waitFor(() => expect(view.getByRole('button', { name: 'Review service', exact: true })).toBeEnabled());
  expect(services.getForEdit).toHaveBeenCalledWith('existing');
  await fireEvent.click(view.getByRole('button', { name: 'Review service', exact: true }));
  await fireEvent.click(view.getByRole('button', { name: 'Save service record', exact: true }));
  await waitFor(() => expect(services.record).toHaveBeenCalledWith(expect.objectContaining({ attendanceData: [expect.objectContaining({ person_id: 'saved-person' })] })));
});
