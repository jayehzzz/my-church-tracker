import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import ProfileHeader from './ProfileHeader.svelte';
import ProfileDetails from './ProfileDetails.svelte';
import ProfileQuickViewCard from './ProfileQuickViewCard.svelte';
import AttendanceHistory from './AttendanceHistory.svelte';
import ProfileHistoryTabs from './ProfileHistoryTabs.svelte';

import { session } from '$lib/auth/session.js';
import { get } from 'svelte/store';
const originalSession = get(session);
afterEach(() => { cleanup(); session.set(originalSession); });
const person = { id: '1', first_name: 'Anne', last_name: 'Jones', member_status: 'member', activity_status: 'regular' };

describe('people profile actions', () => {
  it('lets church status be saved and shows recorded attendance separately', async () => {
    const onUpdateStatus = vi.fn();
    const { getByLabelText, getByText, queryByLabelText } = render(ProfileHeader, { person, onUpdateStatus, sundaySummary: '2 recorded Sunday visits in the last 6 past services.' });
    await fireEvent.change(getByLabelText('Church status'), { target: { value: 'guest' } });
    expect(onUpdateStatus).toHaveBeenCalledWith('guest');
    expect(queryByLabelText('Activity status')).toBeNull();
    expect(getByText('2 recorded Sunday visits in the last 6 past services.')).toBeTruthy();
  });
  it('opens the real edit form for notes and distinguishes unknown boolean fields', async () => {
    session.set({ status: 'authenticated', user: { role: 'leader', canViewConfidential: true } });
    const onEdit = vi.fn();
    const { getByRole, getAllByText, queryByRole } = render(ProfileDetails, { person, currentAge: null, onEdit });
    await fireEvent.click(getByRole('button', { name: 'Edit notes' }));
    expect(onEdit).toHaveBeenCalledOnce();
    expect(queryByRole('textbox')).toBeNull();
    expect(getAllByText('Not recorded').length).toBeGreaterThan(3);
  });
  it('leaves status and self edits disabled and hides confidential notes without a grant', () => {
    session.set({ status: 'authenticated', user: { role: 'leader', canViewConfidential: false } });
    const view = render(ProfileHeader, { person, onUpdateStatus: null, onEdit: null });
    expect(view.getByLabelText('Church status')).toBeDisabled();
    expect(view.queryByRole('button', { name: 'Edit profile' })).toBeNull();
    const details = render(ProfileDetails, { person: { ...person, notes: 'Private' }, currentAge: null, onEdit: null });
    expect(details.queryByText('Private')).toBeNull();
    expect(details.queryByRole('button', { name: 'Edit notes' })).toBeNull();
  });
  it('shows outreach, leadership, and Basonta involvement as separate profile concepts', () => {
    const outreach = {
      ...person,
      member_status: 'contact',
      role: 'bacenta_leader',
      church_role: 'basonta',
      basontas: ['media'],
      first_visit_date: null,
    };
    const details = render(ProfileDetails, { person: outreach, currentAge: null, onEdit: vi.fn() });
    expect(details.getByText('Outreach Contact')).toBeTruthy();
    expect(details.getByText('Bacenta Leader')).toBeTruthy();
    expect(details.getByText('Basonta member')).toBeTruthy();
    expect(details.getByText('Not yet attended')).toBeTruthy();
    expect(details.getByText(/First timer and returning guest describe visits/)).toBeTruthy();
    details.unmount();

    const quickView = render(ProfileQuickViewCard, { person: outreach });
    expect(quickView.getByText('Outreach Contact')).toBeTruthy();
    expect(quickView.getByText('Leadership: Bacenta Leader')).toBeTruthy();
    expect(quickView.getByText(/Basonta \/ group involvement: media/)).toBeTruthy();
  });
  it('keeps long attendance histories manageable and service details reachable', async () => {
    const onRecordClick = vi.fn();
    const history = Array.from({ length: 20 }, (_, id) => ({ id, services: { service_date: `2026-08-${String(id + 1).padStart(2, '0')}`, service_type: 'sunday_service' } }));
    const { getByRole, getAllByRole } = render(AttendanceHistory, { attendanceHistory: history, onRecordClick });
    expect(getAllByRole('row')).toHaveLength(16);
    await fireEvent.click(getAllByRole('button', { name: /View service on/ })[0]);
    expect(onRecordClick).toHaveBeenCalledWith(history[0]);
    await fireEvent.click(getByRole('button', { name: 'Show more attendance' }));
    expect(getAllByRole('row')).toHaveLength(21);
  });
  it('does not represent unavailable history as no attendance', () => {
    const { getByText, queryByText } = render(ProfileHistoryTabs, { errors: { attendance: true }, storageKey: null });
    expect(getByText(/This history is unavailable/)).toBeDefined();
    expect(queryByText(/No attendance records found/)).toBeNull();
  });

  it('opens whole-row details from outreach and pastoral care history tabs', async () => {
    const onOutreachClick = vi.fn();
    const onVisitationClick = vi.fn();
    const outreach = [{ id: 'outreach-1', first_name: 'Sam', last_name: 'Guest', contact_date: '2026-08-20', response: 'responsive' }];
    const visitations = [{ id: 'visit-1', visit_date: '2026-08-21', interaction_type: 'phone_call', outcome: 'welcomed_encouraged', visited_by_name: 'Leader' }];
    const view = render(ProfileHistoryTabs, {
      attendanceHistory: [],
      outreachContacts: outreach,
      visitations,
      onOutreachClick,
      onVisitationClick,
      storageKey: null,
    });

    await fireEvent.click(view.getByRole('button', { name: /Outreach/ }));
    await fireEvent.click(view.getByText('Sam Guest').closest('tr'));
    expect(onOutreachClick).toHaveBeenCalledWith(outreach[0]);

    await fireEvent.click(view.getByRole('button', { name: /Pastoral Care/ }));
    await fireEvent.click(view.getByRole('button', { name: /View pastoral care details/ }));
    expect(onVisitationClick).toHaveBeenCalledWith(visitations[0]);
  });
});
