import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import { getConvexHttpClient, isDemoMode } from '$lib/convex.js';
import * as servicesService from './servicesService.js';
import * as peopleService from './peopleService.js';

vi.mock('$lib/convex.js', () => ({
    getConvexClient: vi.fn(),
    getConvexHttpClient: vi.fn(),
    isDemoMode: vi.fn(() => false),
    unavailableError: () => new Error('Backend unavailable'),
}));

const validId = 'synthetic-record-12345';
const client = { query: vi.fn(), mutation: vi.fn() };

beforeEach(() => {
    isDemoMode.mockReturnValue(false);
    getConvexHttpClient.mockReturnValue(client);
});

afterEach(() => {
    vi.resetAllMocks();
});

describe('servicesService guards and PR #23 edit snapshot contract', () => {
    it('refuses getForEdit in demo mode, without a client, or with a non-Convex id', async () => {
        isDemoMode.mockReturnValue(true);
        expect((await servicesService.getForEdit(validId)).error.message).toBe('Backend unavailable');

        isDemoMode.mockReturnValue(false);
        expect((await servicesService.getForEdit('mock-1')).error.message).toBe('Backend unavailable');

        getConvexHttpClient.mockReturnValue(null);
        expect((await servicesService.getForEdit(validId)).error.message).toBe('Backend unavailable');
        expect(client.query).not.toHaveBeenCalled();
    });

    it('loads the edit snapshot and forwards expectedRegisterVersion on record', async () => {
        client.query.mockResolvedValue({ service: { _id: validId }, photos: [], attendanceData: [], version: 'rev-1' });
        const snap = await servicesService.getForEdit(validId);
        expect(snap).toEqual({
            data: { service: { _id: validId }, photos: [], attendanceData: [], version: 'rev-1' },
            error: null,
        });
        expect(getFunctionName(client.query.mock.calls[0][0])).toBe('services:getForEdit');

        client.mutation.mockResolvedValue({ _id: validId, service_date: '2026-09-06' });
        const saved = await servicesService.record({
            id: validId,
            expectedRegisterVersion: snap.data.version,
            service_date: '2026-09-06',
            service_type: 'sunday_service',
            notes: '',
            attendanceData: [],
        });
        expect(saved.error).toBeNull();
        expect(saved.data.id).toBe(validId);
        const [op, args] = client.mutation.mock.calls[0];
        expect(getFunctionName(op)).toBe('services:record');
        expect(args).toEqual({
            id: validId,
            expectedRegisterVersion: 'rev-1',
            service_date: '2026-09-06',
            service_type: 'sunday_service',
            attendanceData: [],
        });
    });

    it('returns query errors from getForEdit and getByDateRange without substituting demo rows', async () => {
        const failure = new Error('Forbidden');
        client.query.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
        expect(await servicesService.getForEdit(validId)).toEqual({ data: null, error: failure });
        expect(await servicesService.getByDateRange('2026-09-01', '2026-09-30')).toEqual({ data: null, error: failure });
    });

    it('fails closed for create, update, remove and getByDateRange when disconnected outside demo mode', async () => {
        getConvexHttpClient.mockReturnValue(null);
        expect((await servicesService.create({ service_date: '2026-09-06' })).error.message).toBe('Backend unavailable');
        expect((await servicesService.update(validId, { total_attendance: 10 })).error.message).toBe('Backend unavailable');
        expect((await servicesService.remove(validId)).error.message).toBe('Backend unavailable');
        expect((await servicesService.getByDateRange('2026-09-01', '2026-09-30')).error.message).toBe('Backend unavailable');
    });
});

describe('peopleService guards and PR #22 merge contract', () => {
    it('maps date_of_birth to birthday and preserves empty last_name when surname_status is missing', () => {
        expect(peopleService.preparePersonPayload({
            first_name: 'Nia',
            last_name: '',
            surname_status: 'missing',
            date_of_birth: '1999-05-01',
            phone: '',
        }, { forUpdate: true })).toEqual({
            first_name: 'Nia',
            last_name: '',
            surname_status: 'missing',
            birthday: '1999-05-01',
            clear_fields: ['phone'],
        });
    });

    it('requires a connected database for getMergePreview and mergeReviewed', async () => {
        getConvexHttpClient.mockReturnValue(null);
        expect((await peopleService.getMergePreview('a', 'b')).error.message).toMatch(/connected church database/i);
        expect((await peopleService.mergeReviewed({
            source: { id: 'a' }, target: { id: 'b' }, sourceUpdatedAt: 't1', targetUpdatedAt: 't2',
        })).error.message).toMatch(/connected church database/i);
    });

    it('calls getMergePreview and omits expectedRelationshipCounts when legacy preview has none', async () => {
        client.query.mockResolvedValue({ canMerge: true, conflictReasons: [] });
        expect((await peopleService.getMergePreview('src-1', 'tgt-1')).error).toBeNull();
        expect(getFunctionName(client.query.mock.calls[0][0])).toBe('people:getMergePreview');

        client.mutation.mockResolvedValue({ merged: true });
        const result = await peopleService.mergeReviewed({
            source: { id: 'src-1' },
            target: { id: 'tgt-1' },
            sourceUpdatedAt: '2026-09-01',
            targetUpdatedAt: '2026-09-02',
        });
        expect(result.error).toBeNull();
        expect(client.mutation).toHaveBeenCalledWith(expect.anything(), {
            sourceId: 'src-1',
            targetId: 'tgt-1',
            sourceUpdatedAt: '2026-09-01',
            targetUpdatedAt: '2026-09-02',
            expectedRelationshipCounts: undefined,
        });
    });

    it('rejects invalid IDs for getCollectors and setCollectors and forwards valid live calls', async () => {
        expect((await peopleService.getCollectors('mock-short')).error.message).toBe('Invalid person ID');
        expect((await peopleService.setCollectors('mock-short', [])).error.message).toBe('Invalid person ID');
        expect(client.query).not.toHaveBeenCalled();

        client.query.mockResolvedValue([{ id: validId }]);
        client.mutation.mockResolvedValue({ updated: true });
        expect((await peopleService.getCollectors(validId)).data).toEqual([{ id: validId }]);
        expect((await peopleService.setCollectors(validId, [validId])).data).toEqual({ updated: true });
    });

    it('trims discipleship review fields and submits to live backend', async () => {
        client.mutation.mockResolvedValue({ _id: validId, member_status: 'visitor' });
        const res = await peopleService.addDiscipleshipReview(validId, {
            focus: 'Prayer',
            understanding: '  Growing steadily  ',
            next_step: '  Join midweek group  ',
            conversation_date: '2026-09-10',
            next_review_date: '2026-10-10',
        });
        expect(res.error).toBeNull();
        expect(res.data.member_status).toBe('guest');
        expect(client.mutation).toHaveBeenCalledWith(expect.anything(), {
            id: validId,
            focus: 'Prayer',
            understanding: 'Growing steadily',
            next_step: 'Join midweek group',
            conversation_date: '2026-09-10',
            next_review_date: '2026-10-10',
        });
    });

    it('archives and searches through live backend and fails closed when disconnected', async () => {
        client.mutation.mockResolvedValue({ _id: validId, member_status: 'archived' });
        expect((await peopleService.archive(validId)).data.member_status).toBe('archived');

        client.query.mockResolvedValue([{ _id: validId, first_name: 'Nia', member_status: 'visitor' }]);
        expect((await peopleService.search('Nia')).data[0].member_status).toBe('guest');

        getConvexHttpClient.mockReturnValue(null);
        expect((await peopleService.getAll()).error.message).toBe('Backend unavailable');
        expect((await peopleService.getByStatus('member')).error.message).toBe('Backend unavailable');
        expect((await peopleService.search('Nia')).error.message).toBe('Backend unavailable');
        expect(await peopleService.findDuplicates({ email: 'a@b.test' })).toEqual({ data: [], error: null });
    });
});
