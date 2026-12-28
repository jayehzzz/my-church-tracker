import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { createTask } from '$lib/services/followUpCrmService.js';
import CareTaskForm from './CareTaskForm.svelte';

vi.mock('$lib/services/followUpCrmService.js', () => ({
    createTask: vi.fn(),
}));

const people = [
    { id: 'p-member', first_name: 'Nia', last_name: 'Mensah', member_status: 'member' },
    { id: 'p-archived', first_name: 'Archived', last_name: 'Person', member_status: 'archived' },
    { id: 'p-leader', first_name: 'Samuel', last_name: 'Owusu', member_status: 'leader' },
];

beforeEach(() => {
    vi.setSystemTime(new Date(2026, 8, 10));
    createTask.mockResolvedValue({ data: { _id: 'task-1' }, error: null });
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe('CareTaskForm', () => {
    it('validates required selections before calling createTask', async () => {
        const view = render(CareTaskForm, { isOpen: true, people });
        await fireEvent.click(view.getByRole('button', { name: 'Schedule visit' }));
        expect(view.getByText('Choose the person who needs care')).toBeInTheDocument();
        expect(view.getByText('Assign a care leader')).toBeInTheDocument();
        expect(createTask).not.toHaveBeenCalled();
    });

    it('excludes archived people from the care picker and only lists leaders as care leaders', async () => {
        const view = render(CareTaskForm, { isOpen: true, people });
        await fireEvent.click(view.getByRole('button', { name: /Person needing care/i }));
        expect(view.getByRole('button', { name: 'Nia Mensah' })).toBeInTheDocument();
        expect(view.queryByRole('button', { name: 'Archived Person' })).not.toBeInTheDocument();

        await fireEvent.click(view.getByRole('button', { name: /Assigned care leader/i }));
        expect(view.getByRole('button', { name: 'Samuel Owusu' })).toBeInTheDocument();
        expect(view.queryByRole('button', { name: 'Nia Mensah' })).not.toBeInTheDocument();
    });

    it('prefills initialCandidate, trims reason, calls onsave and closes on success', async () => {
        const onsave = vi.fn();
        const view = render(CareTaskForm, {
            isOpen: true,
            people,
            initialCandidate: {
                person_id: 'p-member',
                assigned_leader_id: 'p-leader',
                priority: 'high',
                reason: '  Check in after illness  ',
            },
            onsave,
        });

        await fireEvent.click(view.getByRole('button', { name: 'Schedule visit' }));
        await waitFor(() => expect(createTask).toHaveBeenCalledWith({
            personId: 'p-member',
            assignedLeaderId: 'p-leader',
            dueDate: '2026-09-12',
            taskType: 'visitation',
            priority: 'high',
            reason: 'Check in after illness',
        }));
        expect(onsave).toHaveBeenCalledWith({ _id: 'task-1' });
    });

    it('surfaces submission errors without invoking onsave', async () => {
        createTask.mockResolvedValueOnce({ data: null, error: new Error('Leader permission required') });
        const onsave = vi.fn();
        const view = render(CareTaskForm, {
            isOpen: true,
            people,
            initialCandidate: { person_id: 'p-member', assigned_leader_id: 'p-leader' },
            onsave,
        });

        await fireEvent.click(view.getByRole('button', { name: 'Schedule visit' }));
        expect(await view.findByRole('alert')).toHaveTextContent('Leader permission required');
        expect(onsave).not.toHaveBeenCalled();
    });
});
