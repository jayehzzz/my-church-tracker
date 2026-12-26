import { writable, derived } from 'svelte/store';
import { getDateRange } from '$lib/utils/dateUtils';

// Initial state
const initialState = {
    type: 'thisMonth', // thisYear, thisMonth, last30Days, thisQuarter, specificYear, specificMonth, specificQuarter, customRange
    year: new Date().getFullYear(),
    month: new Date().getMonth(),
    quarter: null,
    customStart: null,
    customEnd: null
};

// Only these fields identify a period. Relative choices are evaluated by getDateRange.
const fields = {
    thisMonth: [], thisYear: [], thisQuarter: [], lastMonth: [], last30Days: [],
    last3Months: [], last6Months: [], last12Months: [],
    specificYear: ['year'],
    specificMonth: ['year', 'month'],
    specificQuarter: ['year', 'quarter'],
    customRange: ['customStart', 'customEnd']
};
const periodKeys = [...new Set(Object.values(fields).flat())];

function validDate(value) {
    return /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

// Validate links and stored preferences alike. Never coerce a missing month to January.
function parsePeriod(type, read) {
    if (typeof type !== 'string' || !Object.hasOwn(fields, type)) return null;
    const period = { type };
    for (const key of fields[type]) {
        const value = read(key);
        if (key === 'year' || key === 'month') {
            const pattern = key === 'year' ? /^[1-9]\d{3}$/ : /^(?:[0-9]|1[01])$/;
            if (!['number', 'string'].includes(typeof value) || !pattern.test(value)) return null;
            period[key] = Number(value);
        } else {
            if (typeof value !== 'string') return null;
            if (key === 'quarter' ? !/^Q[1-4]$/.test(value) : !validDate(value)) return null;
            period[key] = value;
        }
    }
    if (type === 'customRange' && period.customStart > period.customEnd) return null;
    return period;
}

function storedPeriod() {
    try {
        const stored = JSON.parse(localStorage.getItem('filterState'));
        return parsePeriod(stored?.type, key => stored[key]);
    } catch {
        return null;
    }
}

export function periodURL(current, period) {
    const url = new URL(current);
    url.searchParams.set('filterType', period.type);
    for (const key of periodKeys) {
        if (fields[period.type].includes(key)) url.searchParams.set(key, String(period[key]));
        else url.searchParams.delete(key);
    }
    return url;
}

function createFilterStore() {
    const { subscribe, set, update } = writable(initialState);

    return {
        subscribe,

        // Quick Filters
        setThisYear: () => update(s => ({
            ...s,
            type: 'thisYear',
            year: new Date().getFullYear(),
            month: null,
            quarter: null
        })),

        setThisMonth: () => update(s => ({
            ...s,
            type: 'thisMonth',
            year: new Date().getFullYear(),
            month: new Date().getMonth(),
            quarter: null
        })),

        setLast30Days: () => update(s => ({
            ...s,
            type: 'last30Days',
            month: null,
            quarter: null
        })),

        setThisQuarter: () => {
            const today = new Date();
            const q = Math.floor(today.getMonth() / 3) + 1;
            update(s => ({
                ...s,
                type: 'thisQuarter',
                year: today.getFullYear(),
                quarter: `Q${q}`,
                month: null
            }));
        },

        // Relative Selectors
        setLastMonth: () => update(s => ({
            ...s,
            type: 'lastMonth',
            month: null,
            quarter: null
        })),

        setLast3Months: () => update(s => ({
            ...s,
            type: 'last3Months',
            month: null,
            quarter: null
        })),

        setLast6Months: () => update(s => ({
            ...s,
            type: 'last6Months',
            month: null,
            quarter: null
        })),

        setLast12Months: () => update(s => ({
            ...s,
            type: 'last12Months',
            month: null,
            quarter: null
        })),

        // Explicit Selectors
        setYear: (year) => update(s => ({
            ...s,
            type: 'specificYear',
            year,
            month: null,
            quarter: null
        })),

        setMonth: (year, month) => update(s => ({
            ...s,
            type: 'specificMonth',
            year,
            month,
            quarter: null
        })),

        setQuarter: (year, quarter) => update(s => ({
            ...s,
            type: 'specificQuarter',
            year,
            quarter,
            month: null
        })),

        // Custom Range
        setCustomRange: (start, end) => update(s => ({
            ...s,
            type: 'customRange',
            customStart: start,
            customEnd: end,
            year: null,
            month: null,
            quarter: null
        })),

        // Reset
        reset: () => set(initialState),

        // No explicit period on internal navigation means keep the current selection.
        initialize: ({ useStorage = true } = {}) => {
            const params = new URLSearchParams(window.location.search);
            // A partial link must not silently fall back to the saved selection.
            if (params.has('filterType') || periodKeys.some(key => params.has(key))) {
                const single = key => params.getAll(key).length === 1 ? params.get(key) : null;
                const period = parsePeriod(single('filterType'), single);
                if (!period) return false;
                set(period);
            } else if (useStorage) {
                set(storedPeriod() ?? initialState);
            }
            return true;
        },
        saveToStorage: period => {
            try {
                localStorage.setItem('filterState', JSON.stringify(period));
            } catch {
                // Storage can be blocked. The current link still works.
            }
        }
    };
}

export const filterStore = createFilterStore();

// Derived store that outputs the actual date range strings and label
export const dateRange = derived(filterStore, ($store) => {
    return getDateRange($store);
});
