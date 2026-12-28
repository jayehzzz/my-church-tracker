import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import { getConvexHttpClient, isDemoMode } from '$lib/convex.js';
import * as meetingProgramsService from './meetingProgramsService.js';

vi.mock('$lib/convex.js', () => ({
    getConvexHttpClient: vi.fn(),
    isDemoMode: vi.fn(() => false),
    unavailableError: () => new Error('Backend unavailable'),
}));

const programId = 'synthetic-program-12345';
const client = { query: vi.fn(), mutation: vi.fn() };

beforeEach(() => {
    isDemoMode.mockReturnValue(false);
    getConvexHttpClient.mockReturnValue(client);
});

afterEach(() => {
    vi.resetAllMocks();
});

describe('meetingProgramsService (PR #27 boundaries and live/demo guards)', () => {
    it('only invokes ensureDefaults on explicit addMissingDefaults and fails closed when disconnected', async () => {
        client.mutation.mockResolvedValue({ created: 2 });
        expect(await meetingProgramsService.addMissingDefaults()).toEqual({ data: { created: 2 }, error: null });
        expect(getFunctionName(client.mutation.mock.calls[0][0])).toBe('meetingPrograms:ensureDefaults');

        getConvexHttpClient.mockReturnValue(null);
        expect((await meetingProgramsService.addMissingDefaults()).error.message).toBe('Backend unavailable');
    });

    it('reads programmes once with includeArchived flag and never falls back to demo outside demo mode', async () => {
        client.query.mockResolvedValue([{ _id: programId, name: 'Midweek', active: true }]);
        const live = await meetingProgramsService.getAll({ includeArchived: true });
        expect(live.data).toEqual([{ _id: programId, id: programId, name: 'Midweek', active: true }]);
        expect(client.query).toHaveBeenCalledWith(expect.anything(), { includeArchived: true });

        getConvexHttpClient.mockReturnValue(null);
        expect((await meetingProgramsService.getAll()).error.message).toBe('Backend unavailable');

        isDemoMode.mockReturnValue(true);
        const demo = await meetingProgramsService.getAll();
        expect(demo.error).toBeNull();
        expect(demo.data.every((p) => p.active)).toBe(true);
    });

    it('updates programme details and syncs leaders/members for live Convex IDs', async () => {
        client.mutation
            .mockResolvedValueOnce({ _id: programId, name: 'Renamed' })
            .mockResolvedValueOnce({ ok: true });
        const result = await meetingProgramsService.update(programId, {
            name: 'Renamed',
            description: '',
            leader_ids: ['leader-1'],
            member_ids: ['member-1'],
        });
        expect(result.error).toBeNull();
        expect(result.data.id).toBe(programId);
        expect(client.mutation).toHaveBeenCalledTimes(2);
        expect(getFunctionName(client.mutation.mock.calls[0][0])).toBe('meetingPrograms:update');
        expect(client.mutation.mock.calls[0][1]).toEqual({ id: programId, name: 'Renamed' });
        expect(getFunctionName(client.mutation.mock.calls[1][0])).toBe('meetingPrograms:syncPeople');
        expect(client.mutation.mock.calls[1][1]).toEqual({
            programId,
            leaderIds: ['leader-1'],
            memberIds: ['member-1'],
        });
    });

    it('rejects mock programme IDs outside demo mode for update, archive and addGuest', async () => {
        expect((await meetingProgramsService.update('mp-bacenta-main', { name: 'X' })).error.message).toBe('Backend unavailable');
        expect((await meetingProgramsService.archive('mp-bacenta-main')).error.message).toBe('Backend unavailable');
        expect((await meetingProgramsService.addGuest('mp-bacenta-main', { firstName: 'A', lastName: 'B' })).error.message).toBe('Backend unavailable');
        expect(client.mutation).not.toHaveBeenCalled();
    });

    it('forwards live create, archive, restore and addGuest mutations', async () => {
        client.mutation
            .mockResolvedValueOnce({ _id: programId, name: 'Prayer Cell' })
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ _id: 'person-123456789012345', first_name: 'Nia' });

        expect((await meetingProgramsService.create({ name: 'Prayer Cell', meeting_type: 'prayer' })).data.id).toBe(programId);
        expect((await meetingProgramsService.archive(programId)).error).toBeNull();
        expect((await meetingProgramsService.restore(programId)).error).toBeNull();
        expect((await meetingProgramsService.addGuest(programId, { firstName: 'Nia', lastName: 'Mensah' })).data.id)
            .toBe('person-123456789012345');
    });
});
