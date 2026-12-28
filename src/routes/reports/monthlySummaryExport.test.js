import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { writable } from 'svelte/store';
import { session } from '$lib/auth/session.js';
import { getByDateRange } from '$lib/services/servicesService.js';
import { getJourneyOverview } from '$lib/services/followUpCrmService.js';
import { getConvexHttpClient } from '$lib/convex.js';
import MonthlySummaryExport from './MonthlySummaryExport.svelte';

vi.mock('$lib/auth/session.js', () => ({ session: writable(null) }));
vi.mock('$lib/services/servicesService.js', () => ({ getByDateRange: vi.fn() }));
vi.mock('$lib/services/followUpCrmService.js', () => ({ getJourneyOverview: vi.fn() }));
vi.mock('$lib/convex.js', () => ({ isDemoMode: () => false, getConvexHttpClient: vi.fn() }));

const range = { startDate: '2026-09-01', endDate: '2026-09-30' };
const button = { name: 'Download monthly summary CSV' };
const authorize = vi.fn();
beforeEach(() => {
    vi.setSystemTime(new Date(2026, 9, 12));
    session.set({ status: 'authenticated', user: { role: 'admin' } });
    getByDateRange.mockResolvedValue({ data: [] });
    getJourneyOverview.mockResolvedValue({ data: { first_timers: [] } });
    getConvexHttpClient.mockReturnValue({ query: authorize });
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

it('keeps the summary unavailable to a viewer and skips data requests', () => {
    session.set({ status: 'authenticated', user: { role: 'viewer' } });
    const view = render(MonthlySummaryExport, { range });
    expect(view.queryByRole('button', button)).toBeNull();
    expect(getJourneyOverview).not.toHaveBeenCalled();
});

it('stops before creating a file if the server rejects export permission', async () => {
    authorize.mockRejectedValueOnce(new Error('denied'));
    const view = render(MonthlySummaryExport, { range });
    await fireEvent.click(view.getByRole('button', button));
    await waitFor(() => expect(window.alert).toHaveBeenCalled());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('lets the user retry missing first-visit data without exporting a false zero', async () => {
    getJourneyOverview.mockResolvedValueOnce({ data: null, error: new Error('unavailable') });
    const view = render(MonthlySummaryExport, { range });
    await fireEvent.click(view.getByRole('button', button));
    expect(await view.findByRole('alert')).toHaveTextContent(/try again/i);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await fireEvent.click(view.getByRole('button', button));
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
    expect(view.queryByRole('alert')).toBeNull();
});

it('does not start a second download while the first request is in progress', async () => {
    const pending = Promise.withResolvers();
    getByDateRange.mockReturnValueOnce(pending.promise);
    const view = render(MonthlySummaryExport, { range });
    const download = view.getByRole('button', button);
    await fireEvent.click(download);
    expect(download).toBeDisabled();
    await fireEvent.click(download);
    expect(getByDateRange).toHaveBeenCalledOnce();
    pending.resolve({ data: [] });
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
});

it('disables export with guidance for a future-only reporting range', () => {
    const view = render(MonthlySummaryExport, { range: { startDate: '2026-10-15', endDate: '2026-10-31' } });
    expect(view.getByRole('button', button)).toBeDisabled();
    expect(view.getByText(/Choose a period starting today or earlier/i)).toBeInTheDocument();
});

it('withholds the file when service totals fail to load', async () => {
    getByDateRange.mockResolvedValueOnce({ data: null, error: new Error('services offline') });
    const view = render(MonthlySummaryExport, { range });
    await fireEvent.click(view.getByRole('button', button));
    expect(await view.findByRole('alert')).toHaveTextContent(/No file was created/i);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('aborts export cleanly if the reporting range changes mid-flight', async () => {
    const pending = Promise.withResolvers();
    getByDateRange.mockReturnValueOnce(pending.promise);
    const view = render(MonthlySummaryExport, { range });
    await fireEvent.click(view.getByRole('button', button));
    await view.rerender({ range: { startDate: '2026-08-01', endDate: '2026-08-31' } });
    pending.resolve({ data: [] });
    expect(await view.findByRole('alert')).toHaveTextContent(/selection changed/i);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('recovers from an unexpected rejection and re-enables the button', async () => {
    getByDateRange.mockRejectedValueOnce(new Error('network reset'));
    const view = render(MonthlySummaryExport, { range });
    await fireEvent.click(view.getByRole('button', button));
    expect(await view.findByRole('alert')).toHaveTextContent(/Could not download/i);
    expect(view.getByRole('button', button)).toBeEnabled();
});
