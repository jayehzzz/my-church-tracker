import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { get, writable } from 'svelte/store';
import { tick } from 'svelte';
import { afterNavigate, replaceState } from '$app/navigation';
import { page } from '$app/state';
import { dateRange, filterStore } from '$lib/stores/filterStore.js';
import Layout from './+layout.svelte';

vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), goto: vi.fn(), replaceState: vi.fn() }));
vi.mock('$app/state', () => ({ page: { route: { id: '/reports' }, state: { returnTo: 'list' }, url: new URL(location.href) } }));
vi.mock('$lib/auth/session.js', () => ({ session: writable({ status: 'demo' }) }));
vi.mock('$lib/auth/AuthGate.svelte', () => import('./pipeline/TestLayout.svelte'));
vi.mock('$lib/convex.js', () => ({ isRehearsalMode: () => false }));

afterEach(() => {
    cleanup();
    history.replaceState({}, '', '/');
    filterStore.reset();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it('restores visible history entries, preserves route state and leaves Development alone', async () => {
    vi.stubGlobal('localStorage', { setItem: vi.fn() });
    const view = render(Layout);
    const navigate = afterNavigate.mock.calls[0][0];
    async function enter(path) {
        history.replaceState({}, '', path);
        page.route.id = location.pathname;
        navigate();
        await tick();
    }
    const september = '/reports?filterType=specificMonth&year=2026&month=8';
    await enter(september);
    expect(get(dateRange).label).toBe('September 2026');
    expect(replaceState).not.toHaveBeenCalled();
    await enter('/');
    expect(replaceState).toHaveBeenCalledWith(new URL(september.replace('/reports', '/'), location.href), page.state);
    filterStore.setMonth(2026, 0);
    await enter(september);
    expect(get(dateRange).label).toBe('September 2026');
    expect(replaceState).toHaveBeenCalledTimes(2);

    await enter('/development?period=custom&from=2026-01-01&to=2026-01-31');
    expect(replaceState).toHaveBeenCalledTimes(2);
    await enter('/reports?filterType=specificMonth&year=2026');
    expect(view.getByRole('alert')).toHaveTextContent('incomplete or invalid');
    await enter('/reports?month=8&tag=one#summary');
    expect(view.getByRole('alert')).toHaveTextContent('incomplete or invalid');
    expect(replaceState).toHaveBeenCalledTimes(2);
    await fireEvent.click(view.getByRole('button', { name: 'Open this month' }));
    expect(view.queryByRole('alert')).toBeNull();
    expect(replaceState).toHaveBeenLastCalledWith(new URL('/reports?tag=one&filterType=thisMonth#summary', location.href), page.state);
});
