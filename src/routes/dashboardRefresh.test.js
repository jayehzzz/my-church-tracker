import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { writable } from 'svelte/store';
import { getDashboardData } from '$lib/services/dashboardService.js';
import * as services from '$lib/services/servicesService.js';
import Page from './+page.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), replaceState: vi.fn(), beforeNavigate: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('svelte/transition', () => ({ fade: () => ({}), fly: () => ({}), scale: () => ({}) }));
vi.mock('$lib/components/layout/DashboardLayout.svelte', async () => ({ default: (await import('./pipeline/TestLayout.svelte')).default }));
vi.mock('$lib/stores/filterStore.js', async importOriginal => ({
  ...(await importOriginal()),
  dateRange: writable({ label: 'September', startDate: '2026-09-01', endDate: '2026-09-30' }),
}));
vi.mock('$lib/auth/session.js', () => ({ session: writable({ status: 'authenticated', user: { role: 'owner' } }) }));
vi.mock('$lib/services/followUpCrmService.js', () => ({
  getDashboard: async () => ({ data: {} }),
  getJourneyOverview: async () => ({ data: { first_timers: [] } }),
}));
vi.mock('$lib/services/servicesService.js', () => ({
  getByDateRange: vi.fn(async () => ({ data: [] })),
  getAll: vi.fn(),
}));
vi.mock('$lib/services/attendanceService.js', () => ({ getAll: async () => ({ data: [] }) }));
vi.mock('$lib/services/peopleService.js', () => ({ getAll: async () => ({ data: [] }) }));
vi.mock('$lib/services/evangelismService.js', () => ({ getAll: async () => ({ data: [] }) }));
vi.mock('$lib/services/visitationsService.js', () => ({ getAll: async () => ({ data: [] }) }));
vi.mock('$lib/services/meetingsService.js', () => ({ getAll: async () => ({ data: [] }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const previous = { id: 'old', name: 'Earlier Sunday', service_date: '2025-08-03', service_type: 'sunday_service', total_attendance: 9 };

it('shares one services read between recent activity and the empty-period chart', async () => {
  services.getAll.mockResolvedValue({ data: [previous] });
  const view = render(Page);
  expect(await view.findByText('Earlier Sunday conducted')).toBeInTheDocument();
  expect(view.getByRole('button', { name: 'View 2025-08-03 details' })).toBeInTheDocument();
  expect(services.getAll).toHaveBeenCalledOnce();
});

it('reports a failed fallback and reads services afresh on retry', async () => {
  services.getAll.mockResolvedValueOnce({ data: null, error: new Error('Unavailable') })
    .mockResolvedValue({ data: [previous] });
  const view = render(Page);
  expect(await view.findByText('The dashboard could not be refreshed.')).toBeInTheDocument();
  await fireEvent.click(view.getByRole('button', { name: 'Try again' }));
  expect(await view.findByText('Earlier Sunday conducted')).toBeInTheDocument();
  expect(services.getAll).toHaveBeenCalledTimes(2);
});

it('keeps overlapping refreshes independent even for the same empty period', async () => {
  const range = { startDate: '2026-09-01', endDate: '2026-09-30' };
  services.getAll.mockResolvedValueOnce({ data: [previous] })
    .mockResolvedValueOnce({ data: [{ ...previous, id: 'new' }] });

  const [first, second] = await Promise.all([getDashboardData(range), getDashboardData(range)]);
  expect(services.getAll).toHaveBeenCalledTimes(2);
  expect(first.chart.data[0].id).toBe('old');
  expect(first.activities[0].id).toBe('service-old');
  expect(second.chart.data[0].id).toBe('new');
  expect(second.activities[0].id).toBe('service-new');
});
