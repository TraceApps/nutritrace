<script>
  import { location } from '../../lib/router.js';
  import { goTab } from '../../lib/tab-nav.js';
  import { _ } from 'svelte-i18n';
  import { wellnessEnabled, fitbitEnabled, withingsEnabled, garminEnabled, googleHealthEnabled, healthConnectEnabled } from '../../stores/settings.js';
  import WellnessIcon from '../icons/WellnessIcon.svelte';
  import { updateAvailable } from '../../lib/updates.js';
  import { coachingBadge } from '../../stores/coaching.js';
  import { pwaUpdateReady } from '../../lib/pwa-update.js';

  $: BASE_TABS = [
    { path: '/',            icon: 'book',          label: $_('nav.diary')      },
    { path: '/foods',       icon: 'restaurant',    label: $_('nav.foods')      },
    { path: '/statistics',  icon: 'bar_chart',     label: $_('nav.statistics') },
    { path: '/goals',       icon: 'flag',          label: $_('nav.goals')      },
    { path: '/settings',    icon: 'settings',      label: $_('nav.settings')   },
  ];

  $: WELLNESS_TAB = { path: '/wellness', customIcon: WellnessIcon, label: $_('nav.wellness') };

  // Wellness tab inserted after Foods (where Water used to be) when the feature is enabled
  $: showWellness = $wellnessEnabled && ($fitbitEnabled || $withingsEnabled || $garminEnabled || $googleHealthEnabled || $healthConnectEnabled);
  $: tabs = showWellness
    ? [...BASE_TABS.slice(0, 2), WELLNESS_TAB, ...BASE_TABS.slice(2)]
    : BASE_TABS;

  // Prefix-match so nested routes (/settings/appearance,
  // /foods/edit/123, etc.) still light up the parent tab. Root '/'
  // is exact-match only — otherwise every route would trigger it.
  $: activeIdx = (() => {
    const base = $location.split('?')[0];
    let idx = tabs.findIndex(t => t.path !== '/' && (base === t.path || base.startsWith(t.path + '/')));
    if (idx < 0) idx = tabs.findIndex(t => t.path === base);
    return idx >= 0 ? idx : 0;
  })();

  function go(path) { goTab(path); }
</script>

<nav class="bottom-nav" role="navigation" aria-label="Main navigation">
  <!-- Sliding pill indicator -->
  <div
    class="nav-pill"
    style="left: calc({(activeIdx / tabs.length * 100).toFixed(2)}%); width: calc(100% / {tabs.length})"
  ></div>

  {#each tabs as tab, i}
    <button
      class="nav-tab"
      class:active={i === activeIdx}
      on:click={() => go(tab.path)}
      aria-label={tab.label}
      aria-current={i === activeIdx ? 'page' : undefined}
    >
      {#if tab.customIcon}
        <span class="nav-icon custom-icon"><svelte:component this={tab.customIcon} /></span>
      {:else}
        <span class="material-symbols-rounded nav-icon">
          {tab.icon}
          {#if tab.path === '/goals' && $coachingBadge}
            <span class="nav-update-dot" aria-label={$_('coaching.badge')}></span>
          {/if}
          {#if tab.path === '/settings' && ($updateAvailable.available || $pwaUpdateReady)}
            <span class="nav-update-dot" aria-label="Update available"></span>
          {/if}
        </span>
      {/if}
      <span class="nav-label">{tab.label}</span>
    </button>
  {/each}
</nav>

<style>
  .bottom-nav {
    /* Lives in App's bottom dock, which does the fixed positioning. */
    position: relative;
    height: calc(var(--nav-h) + var(--safe-bottom));
    padding-bottom: var(--safe-bottom);
    background: var(--glass-surface);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
    border-top: 1px solid var(--border);
    display: flex;
    align-items: stretch;
  }

  /* Sliding highlight pill */
  .nav-pill {
    position: absolute;
    top: 6px;
    left: 0; /* overridden by inline style */
    /* width overridden by inline style */
    height: calc(100% - 12px - var(--safe-bottom));
    background: linear-gradient(135deg, var(--accent-dim), rgba(79,255,176,0.22));
    border-radius: var(--radius-md);
    box-shadow: 0 0 16px var(--accent-dim);
    transition: left var(--dur-base) var(--ease-inout);
    pointer-events: none;
  }

  .nav-tab {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    background: none;
    border: none;
    cursor: pointer;
    padding: 8px 0 4px;
    position: relative;
    transition: color var(--dur-fast) var(--ease-out);
    color: var(--text-3);
    -webkit-tap-highlight-color: transparent;
  }
  .nav-tab.active  { color: var(--accent); }
  .nav-tab:active  { transform: scale(0.92); }

  .nav-icon {
    font-size: 22px;
    transition: transform var(--dur-fast) var(--ease-spring);
    position: relative;
  }
  /* Update-available dot, same accent tint as the sidebar/banner. */
  .nav-update-dot {
    position: absolute;
    top: -1px;
    right: -3px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 2px var(--surface-1);
  }
  .nav-tab.active .nav-icon { transform: scale(1.1); }
  /* Custom SVG icon: match material symbols display size */
  .nav-icon.custom-icon {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .nav-label {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
</style>
