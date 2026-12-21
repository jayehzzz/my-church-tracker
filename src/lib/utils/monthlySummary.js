import { completeMonthlySeries } from './comparisonMetrics.js';
import { getMonthRange } from './dateUtils.js';
import { isCompletedService, isWithinReportingRange, todayDate } from './reportingMetrics.js';

export const monthlySummaryColumns = [
    { key: 'startDate', label: 'Start' },
    { key: 'endDate', label: 'End' },
    { key: 'scope', label: 'Service scope' },
    { key: 'attendance', label: 'Attendance visits' },
    { key: 'firstTimers', label: 'Distinct first timers' },
];

export function monthlySummaryRows(services, firstTimers, range, now = new Date()) {
    const today = todayDate(now);
    if (!range.startDate || !range.endDate || range.startDate > today || range.startDate > range.endDate) return [];
    const months = new Map();
    for (const { year, month } of completeMonthlySeries([], range, today)) {
        const dates = getMonthRange(year, Number(month) - 1);
        months.set(dates.startDate.slice(0, 7), {
            startDate: dates.startDate < range.startDate ? range.startDate : dates.startDate,
            endDate: [dates.endDate, range.endDate, today].sort()[0],
            attendance: 0,
            people: new Set(),
        });
    }

    // Events link people to services. Guest headcounts also include return visits.
    const byService = new Map();
    for (const service of services) {
        if (!isCompletedService(service, now) || !isWithinReportingRange(service.service_date, range)) continue;
        const month = months.get(service.service_date.slice(0, 7));
        month.attendance += Number(service.total_attendance) || 0;
        byService.set(service._id || service.id, month);
    }
    for (const { person, events } of firstTimers) {
        for (const event of events) byService.get(event.id)?.people.add(person.id);
    }
    return Array.from(months.values(), ({ people, ...row }) => ({
        ...row, scope: 'All service types', firstTimers: people.size,
    }));
}
