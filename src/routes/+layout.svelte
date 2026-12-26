<!--
  Root Layout Component
  =====================
  
  This is the root layout for the Church Tracker Dashboard application.
  It wraps all pages and provides:
  - Global CSS imports
  - Dark mode wrapper
  - Base HTML structure
  - Filter state initialization and persistence
  
  SvelteKit automatically wraps all routes with this layout.
  Child routes are rendered in the {@render children()} slot.
  
  @see https://kit.svelte.dev/docs/routing#layout
-->

<script>
  /**
   * Import global styles
   * This imports our Tailwind CSS configuration and custom design tokens
   */
  import "@fontsource/inter";
  import "../app.css";
  import AuthGate from "$lib/auth/AuthGate.svelte";
  import RehearsalBanner from "$lib/components/layout/RehearsalBanner.svelte";

  /**
   * Import filter store for initialization and persistence
   */
  import { filterStore, periodURL } from "$lib/stores/filterStore";
  import { onDestroy } from "svelte";
  import { browser } from "$app/environment";
  import { page } from '$app/state';
  import { afterNavigate, goto, replaceState } from '$app/navigation';
  import { session } from '$lib/auth/session.js';

  /**
   * Svelte 5: Props with children snippet for slot replacement
   */
  let { children } = $props();

  const periodRoutes = new Set(['/', '/reports', '/services', '/meetings', '/visitation', '/evangelism']);
  let invalidPeriod = $state(false);
  let firstPeriodPage = true;
  let stopSync;

  function syncPeriod() {
    firstPeriodPage = false;
    stopSync = filterStore.subscribe(period => {
      filterStore.saveToStorage(period);
      const url = periodURL(window.location.href, period);
      if (url.href !== window.location.href) void replaceState(url, page.state);
    });
  }

  // Read the visible history entry (including shallow replacements) before subscribing.
  // replaceState itself does not trigger afterNavigate.
  afterNavigate(() => {
    stopSync?.();
    invalidPeriod = false;
    if (!periodRoutes.has(page.route.id)) return;
    invalidPeriod = !filterStore.initialize({ useStorage: firstPeriodPage });
    if (!invalidPeriod) syncPeriod();
  });
  onDestroy(() => stopSync?.());

  function useThisMonth() {
    filterStore.reset();
    invalidPeriod = false;
    syncPeriod();
  }

  const leaderRouteAllowed = $derived(
    page.url.pathname === '/my-bacenta'
    || page.url.pathname.startsWith('/meetings/programmes/')
    || /^\/people\/[^/]+$/.test(page.url.pathname)
  );
  $effect(() => {
    if (browser && $session.status === 'authenticated' && $session.user?.role === 'leader' && !leaderRouteAllowed) {
      void goto('/my-bacenta', { replaceState: true });
    }
  });
</script>

<!--
  HTML Head Configuration
  -----------------------
  Sets up viewport, theme color, and other meta tags for the app
-->
<svelte:head>
  <!-- Ensure proper scaling on mobile devices -->
  <meta name="viewport" content="width=device-width, initial-scale=1" />

  <!-- Theme color for browser chrome (matches our dark background) -->
  <meta name="theme-color" content="#1a1a1a" />

  <!-- Prevent light mode flash on page load -->
  <meta name="color-scheme" content="dark" />
</svelte:head>

<!--
  Main Application Wrapper
  ------------------------
  Provides the dark mode container for the entire application.
  
  Classes:
  - min-h-screen: Ensures the app fills at least the full viewport height
  - bg-background: Uses our design system background color (#1a1a1a)
  - text-foreground: Uses our design system text color (#f5f5f5)
  - antialiased: Improves font rendering on modern displays
-->
<div class="min-h-screen bg-background text-foreground antialiased">
  <RehearsalBanner />
  <!--
    Render child route content
    This is where page components will be inserted
  -->
  <AuthGate>
    {#if $session.status === 'authenticated' && $session.user?.role === 'leader' && !leaderRouteAllowed}
      <main class="p-6 text-sm text-muted-foreground" role="status">Opening My Bacenta…</main>
    {:else if invalidPeriod}
      <main class="mx-auto max-w-lg p-6">
        <p role="alert">This link has an incomplete or invalid date range. Open this month, then choose the period you need.</p>
        <button class="mt-4 rounded-lg bg-primary px-4 py-2 text-primary-foreground" onclick={useThisMonth}>Open this month</button>
      </main>
    {:else}
      {@render children?.()}
    {/if}
  </AuthGate>
</div>
