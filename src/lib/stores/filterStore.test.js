import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { monthlySummaryRows } from '$lib/utils/monthlySummary.js';
import { dateRange, filterStore, periodURL } from './filterStore.js';

beforeEach(() => {
    const items = new Map();
    vi.stubGlobal('localStorage', {
        getItem: key => items.get(key) ?? null,
        setItem: (key, value) => items.set(key, value)
    });
});

afterEach(() => {
    history.replaceState({}, '', '/');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    filterStore.reset();
});

it('opens a shared September report even when this browser last viewed August', () => {
    localStorage.setItem('filterState', JSON.stringify({ type: 'specificMonth', year: 2026, month: 7 }));
    history.replaceState({}, '', '/reports?filterType=specificMonth&year=2026&month=8');
    filterStore.initialize();
    expect(get(dateRange)).toEqual({
        label: 'September 2026', startDate: '2026-09-01', endDate: '2026-09-30'
    });
    const rows = monthlySummaryRows([
        { id: 'aug', service_date: '2026-08-02', total_attendance: 45 },
        { id: 'sep', service_date: '2026-09-06', total_attendance: 80 }
    ], [], get(dateRange), new Date(2026, 9, 15));
    expect(rows.map(row => row.attendance)).toEqual([80]);
});

it.each([
    ['setMonth', [2026, 0], 'specificMonth&year=2026&month=0', '2026-01-01', '2026-01-31'],
    ['setMonth', [2026, 11], 'specificMonth&year=2026&month=11', '2026-12-01', '2026-12-31'],
    ['setQuarter', [2026, 'Q3'], 'specificQuarter&year=2026&quarter=Q3', '2026-07-01', '2026-09-30'],
    ['setYear', [2025], 'specificYear&year=2025', '2025-01-01', '2025-12-31'],
    ['setCustomRange', ['2024-02-29', '2024-03-01'], 'customRange&customStart=2024-02-29&customEnd=2024-03-01', '2024-02-29', '2024-03-01']
])('round-trips %s %j through the visible link', (method, args, query, startDate, endDate) => {
    filterStore[method](...args);
    const link = periodURL(location.href, get(filterStore));
    expect(link.search).toBe('?filterType=' + query);
    history.replaceState({}, '', link);
    filterStore.reset();
    expect(filterStore.initialize()).toBe(true);
    expect(get(dateRange)).toMatchObject({ startDate, endDate });
});

it('removes stale period fields, preserving repeated unrelated parameters and the fragment', () => {
    const url = new URL('/meetings?programme=a&person=b&compare=false&tag=c&tag=d&filterType=specificMonth&year=2026&month=8&quarter=Q2&customStart=x&customEnd=y#list', location.href);
    filterStore.setLastMonth();
    const result = periodURL(url, get(filterStore));
    expect(result.search).toBe('?programme=a&person=b&compare=false&tag=c&tag=d&filterType=lastMonth');
    expect(result.hash).toBe('#list');
    expect(periodURL(result, get(filterStore)).href).toBe(result.href);
});

it('resolves a relative link against the day it is opened, ignoring legacy year hints', () => {
    vi.setSystemTime(new Date(2027, 0, 10));
    history.replaceState({}, '', '/reports?filterType=lastMonth&year=2025');
    expect(filterStore.initialize()).toBe(true);
    expect(get(dateRange).label).toBe('Last Month (December 2026)');
});

it.each([
    'specificMonth&year=2026', 'specificMonth&year=2026&month=', 'specificMonth&year=2026&month=12',
    'specificMonth&year=2026&month=8&month=7', 'specificYear&year=2026x', 'specificQuarter&year=2026&quarter=Q5',
    'customRange&customStart=2026-02-29&customEnd=2026-03-02',
    'customRange&customStart=2026-01-02&customEnd=2026-01-01', 'thisMonth&filterType=thisYear', 'unknown'
])('rejects explicit invalid selection %s without restoring another period', query => {
    localStorage.setItem('filterState', JSON.stringify({ type: 'specificMonth', year: 2026, month: 7 }));
    history.replaceState({}, '', '/reports?filterType=' + query);
    filterStore.setYear(2024);
    expect(filterStore.initialize()).toBe(false);
    expect(get(dateRange).label).toBe('Year 2024');
});

it('uses storage only on first entry and ignores malformed preferences', () => {
    localStorage.setItem('filterState', JSON.stringify({ type: 'specificQuarter', quarter: 'Q8' }));
    expect(filterStore.initialize()).toBe(true);
    expect(get(filterStore).type).toBe('thisMonth');
    localStorage.setItem('filterState', JSON.stringify({ type: 'specificYear', year: 2024 }));
    filterStore.initialize();
    expect(get(dateRange).label).toBe('Year 2024');
    filterStore.setYear(2025);
    filterStore.initialize({ useStorage: false });
    expect(get(dateRange).label).toBe('Year 2025');
});

it('keeps the September calendar dates and label intact west of UTC', () => {
    history.replaceState({}, '', '/reports?filterType=customRange&customStart=2026-09-01&customEnd=2026-09-30');
    expect(filterStore.initialize()).toBe(true);
    expect(get(dateRange)).toEqual({
        startDate: '2026-09-01', endDate: '2026-09-30', label: 'Sep 1 - Sep 30, 2026'
    });
});

it.each(['year=2026', 'month=8', 'quarter=Q2', 'customStart=2026-09-01', 'customEnd=2026-09-30'])(
    'rejects orphaned %s without guessing the missing filter type', query => {
        history.replaceState({}, '', '/reports?tag=one&' + query);
        expect(filterStore.initialize()).toBe(false);
    }
);
