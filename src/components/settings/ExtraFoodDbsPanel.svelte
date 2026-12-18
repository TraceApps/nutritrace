<script>
  import { _ } from 'svelte-i18n';
  import ConnectionStatus from './ConnectionStatus.svelte';
  import { ExtraFoodDbs } from '../../lib/api.js';
  import { envLocks } from '../../stores/settings.js';

  let status = null;
  let scanning = false;

  function fmtSize(bytes) {
    if (bytes == null) return '';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }

  function fmtAge(mtimeMs) {
    if (!mtimeMs) return '';
    const hours = (Date.now() - mtimeMs) / (60 * 60 * 1000);
    if (hours < 1) return $_('settings.connected_services.off.updated_recent');
    if (hours < 23.5) return $_('settings.connected_services.off.updated_hours', { values: { count: Math.round(hours) } });
    return $_('settings.connected_services.off.updated_days', { values: { count: Math.max(1, Math.round(hours / 24)) } });
  }

  async function load() {
    if (scanning) return;
    scanning = true;
    try {
      const res = await ExtraFoodDbs.listSources();
      if (res) status = res;
    } finally {
      scanning = false;
    }
  }

  $: if ($envLocks?.extra_food_dbs) load();

  $: sources = status?.sources || [];
  $: readySources = sources.filter(s => s.status === 'ready');
  $: errorSources = sources.filter(s => s.status === 'error');
  $: dirMissing = !!status?.dir_missing;

  $: bannerStatus = (!status || scanning) ? 'testing'
    : (dirMissing || (sources.length > 0 && readySources.length === 0)) ? 'fail'
    : (sources.length === 0 || errorSources.length > 0) ? 'warn'
    : 'ok';

  $: badge = sources.length > 0
    ? $_('settings.connected_services.extra_dbs.badge_count', { values: { ready: readySources.length, total: sources.length } })
    : '';

  $: subtext = !status
    ? ''
    : dirMissing
      ? $_('settings.connected_services.extra_dbs.dir_missing')
      : sources.length === 0
        ? $_('settings.connected_services.extra_dbs.empty_dir')
        : errorSources.length > 0 && readySources.length === 0
          ? $_('settings.connected_services.extra_dbs.all_failed')
          : errorSources.length > 0
            ? $_('settings.connected_services.extra_dbs.some_failed', { values: { ready: readySources.length, failed: errorSources.length } })
            : $_('settings.connected_services.extra_dbs.ready_summary', { values: { count: readySources.length } });
</script>

{#if $envLocks?.extra_food_dbs}
  <ConnectionStatus
    status={bannerStatus}
    okLabel={$_('settings.connected_services.extra_dbs.status_label')}
    failLabel={$_('settings.connected_services.extra_dbs.status_label')}
    connectedAs={badge}
    {subtext}
    testingLabel={$_('settings.connected_services.extra_dbs.scanning_short')}
    error=""
    onRetest={load}
    retestDisabled={scanning}
    retestLabel={$_('settings.connected_services.extra_dbs.rescan')}
  />

  {#if status?.dir}
    <div class="setting-divider"></div>
    <div class="setting-row">
      <div>
        <span class="setting-label">{$_('settings.connected_services.extra_dbs.folder')}</span>
        <div class="setting-desc"><code>{status.dir}</code></div>
      </div>
    </div>
  {/if}

  {#each sources as src}
    <div class="setting-divider"></div>
    <div class="setting-row">
      <div>
        <span class="setting-label">{src.name}</span>
        <div class="setting-desc">
          {#if src.status === 'error'}
            {$_('settings.connected_services.extra_dbs.file_error', { values: { error: src.error || $_('settings.connected_services.off.unknown_error') } })}
          {:else}
            {[fmtSize(src.size_bytes), fmtAge(src.mtime_ms)].filter(Boolean).join(' · ')}
          {/if}
        </div>
      </div>
      <span class="extra-db-pill" class:extra-db-pill-err={src.status === 'error'}>
        {$_(src.status === 'error' ? 'settings.connected_services.extra_dbs.state_error' : 'settings.connected_services.extra_dbs.state_ready')}
      </span>
    </div>
  {/each}

  <div class="setting-divider"></div>
  <div style="padding:10px 16px">
    <div class="setting-desc" style="margin:0">{$_('settings.connected_services.extra_dbs.host_note')}</div>
  </div>
{/if}

<style>
  .extra-db-pill {
    flex-shrink: 0;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: color-mix(in srgb, var(--accent, #22c55e) 14%, transparent);
    color: var(--accent, #22c55e);
  }
  .extra-db-pill-err {
    background: color-mix(in srgb, var(--danger, #ef4444) 14%, transparent);
    color: var(--danger, #ef4444);
  }
</style>
