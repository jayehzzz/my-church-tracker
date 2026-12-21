import { expect, it } from 'vitest';
import { dataToCSV } from './exportUtils.js';
import { monthlySummaryRows, monthlySummaryColumns } from './monthlySummary.js';

const range = { startDate: '2026-09-01', endDate: '2026-09-30' };
const now = new Date(2026, 10, 12);
const services = [
    { id: 'sun', service_date: '2026-09-06', service_type: 'sunday_service', total_attendance: 8, guests_count: 4 },
    { _id: 'special', service_date: '2026-09-13', service_type: 'special_service', total_attendance: 10, guests_count: 5 },
];
const firstTimers = [
    { person: { id: 'a', first_name: 'Private' }, events: [{ id: 'sun' }, { id: 'special' }] },
    { person: { id: 'b' }, events: [{ id: 'special' }] },
];

it('exports service visits and distinct first-timers without names or individual records', () => {
    const rows = monthlySummaryRows(services, firstTimers, range, now);
    expect(dataToCSV(rows, monthlySummaryColumns)).toBe(
        'Start,End,Service scope,Attendance visits,Distinct first timers\n' +
        '2026-09-01,2026-09-30,All service types,18,2'
    );
});

it('clips the first and last month, includes empty months and excludes future and cancelled services', () => {
    const rows = monthlySummaryRows([
        ...services,
        { id: 'off', service_date: '2026-10-01', total_attendance: 9, status: 'cancelled' },
        { id: 'today', service_date: '2026-11-12', total_attendance: 3 },
        { id: 'future', service_date: '2026-11-13', total_attendance: 7 },
    ], [...firstTimers, { person: { id: 'c' }, events: [{ id: 'off' }, { id: 'future' }] }],
    { startDate: '2026-09-13', endDate: '2026-12-31' }, now);
    expect(rows.map(row => [row.startDate, row.endDate, row.attendance, row.firstTimers])).toEqual([
        ['2026-09-13', '2026-09-30', 10, 2],
        ['2026-10-01', '2026-10-31', 0, 0],
        ['2026-11-01', '2026-11-12', 3, 0],
    ]);
});

it('never reports a zero for a future-only period, even during the current month', () => {
    expect(monthlySummaryRows([], [], { startDate: '2026-11-15', endDate: '2026-11-30' }, now)).toEqual([]);
});

it('keeps CSV fields intact when text includes commas, quotes and line breaks', () => {
    const csv = dataToCSV([{ scope: 'All, "special"\nand Sunday' }], [{ key: 'scope', label: 'Service scope' }]);
    expect(csv).toBe('Service scope\n"All, ""special""\nand Sunday"');
});

it('keeps a partial month across a year boundary and ignores events outside the selected services', () => {
    const rows = monthlySummaryRows([
        { id: 's1', service_date: '2025-12-31', total_attendance: 8 },
        { id: 's2', service_date: '2026-01-02', total_attendance: 6 },
        { id: 's3', service_date: '2026-01-03', total_attendance: 2 },
    ], [{ person: { id: 'p' }, events: [{ id: 's1' }, { id: 's1' }, { id: 's3' }] }],
    { startDate: '2025-12-31', endDate: '2026-01-02' }, now);
    expect(dataToCSV(rows, monthlySummaryColumns).split('\n').slice(1)).toEqual([
        '2025-12-31,2025-12-31,All service types,8,1',
        '2026-01-01,2026-01-02,All service types,6,0',
    ]);
});
