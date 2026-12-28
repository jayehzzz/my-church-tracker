import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConvexHttpClient, isDemoMode } from '$lib/convex.js';
import {
    dataToCSV,
    escapeCSV,
    exportColumns,
    exportToCSV,
    formatBooleanForExport,
    formatDateForExport,
} from './exportUtils.js';

vi.mock('$lib/convex.js', () => ({
    isDemoMode: vi.fn(() => false),
    getConvexHttpClient: vi.fn(),
}));

describe('escapeCSV', () => {
    it('returns empty string for nullish values', () => {
        expect(escapeCSV(null)).toBe('');
        expect(escapeCSV(undefined)).toBe('');
    });

    it('neutralizes spreadsheet formula prefixes', () => {
        for (const formula of ['=SUM(A1:A2)', '+1234', '-42', '@cmd', '\tleading', '\rcr']) {
            expect(escapeCSV(formula).replace(/^"/, '')).toMatch(/^'/);
        }
    });

    it('preserves phone identifiers as text without double-prefixing', () => {
        expect(escapeCSV('07700 123456', { preserveAsText: true })).toBe("'07700 123456");
        expect(escapeCSV('+44 7700 123456', { preserveAsText: true })).toBe("'+44 7700 123456");
        expect(escapeCSV("'already", { preserveAsText: true })).toBe("'already");
    });

    it('wraps values containing commas, quotes or newlines and escapes internal quotes', () => {
        expect(escapeCSV('Hello, "Church"\nLine 2')).toBe('"Hello, ""Church""\nLine 2"');
    });
});

describe('dataToCSV and export formatters', () => {
    it('returns header-only CSV when data is empty', () => {
        expect(dataToCSV([], [{ key: 'a', label: 'Col A' }, { key: 'b', label: 'Col, B' }]))
            .toBe('Col A,"Col, B"\n');
    });

    it('applies custom formatters and text preservation per column', () => {
        const csv = dataToCSV(
            [{ name: 'Nia', phone: '07700111222', active: true }],
            [
                { key: 'name', label: 'Name' },
                { key: 'phone', label: 'Phone', type: 'text' },
                { key: 'active', label: 'Active', format: (v) => formatBooleanForExport(v) },
            ],
        );
        expect(csv).toBe("Name,Phone,Active\nNia,'07700111222,Yes");
    });

    it('formats valid calendar dates and returns empty string for invalid dates', () => {
        expect(formatDateForExport('2026-09-06')).toBe('09/06/2026');
        expect(formatDateForExport('')).toBe('');
        expect(formatDateForExport(null)).toBe('');
        expect(formatDateForExport('not-a-date')).toBe('');
    });

    it('formats boolean labels with defaults and custom labels', () => {
        expect(formatBooleanForExport(true)).toBe('Yes');
        expect(formatBooleanForExport(false)).toBe('No');
        expect(formatBooleanForExport(true, 'Active', 'Closed')).toBe('Active');
        expect(formatBooleanForExport(false, 'Active', 'Closed')).toBe('Closed');
    });

    it('handles canonical and legacy evangelism export column fallbacks', () => {
        const csv = dataToCSV([
            {
                first_name: 'Legacy',
                last_name: 'Contact',
                phone: '07700000001',
                contact_date: '2026-09-01',
                salvation_decision: true,
                converted: true,
                conversion_date: '2026-09-15',
            },
            {
                first_name: 'Canonical',
                last_name: 'Member',
                phone: '+447700000002',
                contact_date: '2026-09-02',
                outreach_salvation_decision: false,
                member_status: 'leader',
                membership_date: '2026-09-20',
            },
        ], exportColumns.evangelismContacts);
        const lines = csv.split('\n');
        expect(lines).toHaveLength(3);
        expect(lines[1]).toContain("'07700000001");
        expect(lines[1]).toContain(',Yes,09/01/2026,Yes,09/15/2026');
        expect(lines[2]).toContain("'+447700000002");
        expect(lines[2]).toContain(',No,,Yes,09/20/2026');
    });
});

describe('exportToCSV authorization and download', () => {
    beforeEach(() => {
        isDemoMode.mockReturnValue(false);
        vi.stubGlobal('alert', vi.fn());
        vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:csv'), revokeObjectURL: vi.fn() });
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    it('blocks download and alerts when live client is unavailable', async () => {
        getConvexHttpClient.mockReturnValue(null);
        expect(await exportToCSV([{ a: 1 }], 'report', [{ key: 'a', label: 'A' }])).toBe(false);
        expect(window.alert).toHaveBeenCalledWith(expect.stringMatching(/owner or administrator/i));
        expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('blocks download and alerts when backend authorization rejects', async () => {
        getConvexHttpClient.mockReturnValue({ query: vi.fn().mockRejectedValue(new Error('FORBIDDEN')) });
        expect(await exportToCSV([{ a: 1 }], 'report', [{ key: 'a', label: 'A' }])).toBe(false);
        expect(window.alert).toHaveBeenCalledOnce();
        expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    });

    it('downloads directly in demo mode without querying backend authorization', async () => {
        isDemoMode.mockReturnValue(true);
        await exportToCSV([{ a: 1 }], 'demo-summary', [{ key: 'a', label: 'A' }]);
        expect(getConvexHttpClient).not.toHaveBeenCalled();
        expect(URL.createObjectURL).toHaveBeenCalledOnce();
        expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:csv');
    });
});
