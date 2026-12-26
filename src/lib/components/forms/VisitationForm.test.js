import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import VisitationForm from './VisitationForm.svelte';

const create = vi.fn();
const update = vi.fn();

vi.mock('$lib/services/visitationsService.js', () => ({
  create,
  update,
}));
vi.mock('svelte/transition', () => ({ fade: () => ({}), fly: () => ({}), scale: () => ({}) }));

afterEach(() => {
  cleanup();
  update.mockReset();
  create.mockReset();
});

const people = [
  { id: 'person-1', first_name: 'Care', last_name: 'Person', member_status: 'member' },
  { id: 'leader-1', first_name: 'Care', last_name: 'Leader', member_status: 'leader' },
];

it('rejects a next action due before the interaction date before saving', async () => {
  const { getByLabelText, getByRole, getByText } = render(VisitationForm, {
    isOpen: true,
    people,
    visitation: {
      id: 'visit-1',
      person_id: 'person-1',
      visited_by_id: 'leader-1',
      visit_date: '2026-08-03',
      outcome: 'welcomed_encouraged',
      follow_up_required: true,
      follow_up_date: '2026-08-04',
    },
  });

  await waitFor(() => expect(getByLabelText(/Interaction date/)).toHaveValue('2026-08-03'));
  expect(getByLabelText(/Next action due/)).toHaveAttribute('min', '2026-08-03');

  await fireEvent.input(getByLabelText(/Next action due/), { target: { value: '2026-08-02' } });
  await fireEvent.click(getByRole('button', { name: 'Save changes' }));

  expect(getByText('The next action must be on or after the care date')).toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();
});

it('keeps the draft open when a retry returns the old note, then clears it after confirmation', async () => {
  const onsave = vi.fn();
  const { getByLabelText, getByRole, getByText } = render(VisitationForm, {
    isOpen: true, people, initialPersonId: 'person-1', initialLeaderId: 'leader-1', onsave,
  });
  create.mockResolvedValueOnce({ error: new DOMException('Timeout', 'TimeoutError') })
    .mockImplementationOnce(async ({request_id}) => ({ data: { request_id, notes: 'Original' } }))
    .mockImplementationOnce(async payload => ({ data: payload }));
  const notes = getByLabelText('Care notes');
  await fireEvent.input(notes, { target: { value: 'Original' } });
  await fireEvent.click(getByRole('button', { name: 'Log care' }));
  await waitFor(() => expect(getByText(/Save timed out/)).toBeVisible());
  expect(getByLabelText(/Interaction date/)).toBeDisabled();
  await fireEvent.input(notes, { target: { value: '' } });
  await fireEvent.click(getByRole('button', { name: 'Retry save' }));
  await waitFor(() => expect(getByText(/saved visit differs/)).toBeVisible());
  expect(onsave).not.toHaveBeenCalled();
  expect(notes).toHaveValue('');
  expect(create.mock.calls[1][0]).toMatchObject({
    request_id: create.mock.calls[0][0].request_id, notes: '', retry: { notes: 'Original' },
  });
  await fireEvent.click(getByRole('button', { name: 'Retry save' }));
  await waitFor(() => expect(onsave).toHaveBeenCalledTimes(1));
  expect(update).not.toHaveBeenCalled();
});
