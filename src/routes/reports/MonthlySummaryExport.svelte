<script>
    import Button from '$lib/components/ui/Button.svelte';
    import { session } from '$lib/auth/session.js';
    import { isDemoMode } from '$lib/convex.js';
    import { getJourneyOverview } from '$lib/services/followUpCrmService.js';
    import { getByDateRange } from '$lib/services/servicesService.js';
    import { exportToCSV } from '$lib/utils/exportUtils.js';
    import { monthlySummaryColumns, monthlySummaryRows } from '$lib/utils/monthlySummary.js';
    import { todayDate } from '$lib/utils/reportingMetrics.js';

    let { range } = $props();
    let busy = $state(false);
    let error = $state('');
    const canExport = $derived(isDemoMode() || ['owner', 'admin'].includes($session.user?.role));
    const futureOnly = $derived(range.startDate > todayDate());

    async function download() {
        if (busy || !canExport || futureOnly) return;
        busy = true;
        error = '';
        const { startDate, endDate } = range;
        try {
            const [services, journey] = await Promise.all([
                getByDateRange(startDate, endDate),
                getJourneyOverview(),
            ]);
            if (!canExport || range.startDate !== startDate || range.endDate !== endDate) {
                error = 'The selection changed. Try again with the new dates.';
                return;
            }
            if (services.error || journey.error || !Array.isArray(services.data) || !Array.isArray(journey.data?.first_timers)) {
                error = 'Could not load attendance and first visits. No file was created. Please try again.';
                return;
            }
            const rows = monthlySummaryRows(services.data, journey.data.first_timers, { startDate, endDate });
            if (!rows.length) {
                error = 'Choose a date range that includes today or an earlier date.';
                return;
            }
            const filename = `monthly-summary-${startDate}-to-${rows.at(-1).endDate}`;
            await exportToCSV(rows, filename, monthlySummaryColumns);
        } catch {
            error = 'Could not download the monthly summary. Please try again.';
        } finally {
            busy = false;
        }
    }
</script>

{#if canExport}
    <div class="mt-4 flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
            <h3 class="text-sm font-semibold text-foreground">Monthly service summary</h3>
            <p class="mt-1 text-sm text-muted-foreground">
                Attendance visits and distinct first-timers across all service types. One row per month in the selected period, up to today. No personal details.
            </p>
            {#if futureOnly}
                <p class="mt-1 text-sm text-muted-foreground">Choose a period starting today or earlier.</p>
            {:else if error}
                <p role="alert" class="mt-1 text-sm text-destructive">{error}</p>
            {/if}
        </div>
        <div class="sm:shrink-0">
            <Button variant="secondary" fullWidth onclick={download} loading={busy} disabled={futureOnly}>
                Download monthly summary CSV
            </Button>
        </div>
    </div>
{/if}
