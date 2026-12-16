<script>
  // The local Open Food Facts mirror's status, Refresh Now and Auto-Refresh,
  // shown at the top of the Open Food Facts card when the server has
  // OFF_LOCAL_DB set. The same file in NutriTrace and CookTrace (nutritrace#22,
  // #363); keep the two copies identical.
  import { onDestroy } from 'svelte';
  import { _ } from 'svelte-i18n';
  import ConnectionStatus from './ConnectionStatus.svelte';
  import { NtApi } from '../../lib/api.js';
  import { offCountryTagToName } from '../../lib/off-country-flag.js';
  import { showError } from '../../stores/toast.js';
  import { envLocks } from '../../stores/settings.js';
  import { currentUser } from '../../stores/auth.js';

  /** This app's LICENSES.md, for the ODbL note. */
  export let licensesUrl = '';

  let status = null;
  let poll = null;
  let saving = false;
  let cadence = 30000;
  // Set on leaving the page: a status request still on its way must not
  // start the next poll after that.
  let destroyed = false;

  function fmtSize(bytes) {
    if (bytes == null) return '';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }
  function fmtAge(mtimeMs) {
    if (!mtimeMs) return '';
    const hours = (Date.now() - mtimeMs) / (60 * 60 * 1000);
    if (hours < 1) return $_('settings.connected_services.off.updated_recent');
    if (hours < 23.5) return $_('settings.connected_services.off.updated_hours', { values: { count: Math.round(hours) } });
    return $_('settings.connected_services.off.updated_days', { values: { count: Math.max(1, Math.round(hours / 24)) } });
  }
  const busy = (s) => ['downloading', 'filtering'].includes(s?.refresh?.state);

  async function load() {
    try {
      status = await NtApi.get('/api/off-local/status');
    } catch { /* keep the last status so the banner doesn't flicker on a blip */ }
  }
  function scheduleNext() {
    if (poll) { clearTimeout(poll); poll = null; }
    if (destroyed || !$envLocks?.off_local) return;
    poll = setTimeout(async () => {
      await load();
      cadence = busy(status) ? 2000 : 30000;
      scheduleNext();
    }, cadence);
  }
  function start() {
    if (destroyed || poll || !$envLocks?.off_local) return;
    load().then(() => { cadence = busy(status) ? 2000 : 30000; scheduleNext(); });
  }
  async function refreshNow() {
    try {
      await NtApi.post('/api/off-local/refresh', {});
      await load();
      cadence = 2000;
      scheduleNext();
    } catch (e) {
      showError(e.message || $_('settings.connected_services.off.refresh_error'));
    }
  }
  async function setInterval_(value) {
    saving = true;
    try {
      await NtApi.put('/api/off-local/schedule', { interval: value });
      await load();
    } catch (e) {
      showError(e.message || $_('settings.connected_services.off.interval_error'));
    } finally {
      saving = false;
    }
  }
  // Reactive, so it also starts when envLocks arrives after mount.
  $: if ($envLocks?.off_local) start();
  onDestroy(() => { destroyed = true; if (poll) clearTimeout(poll); poll = null; });

  $: refresh = status?.refresh || null;
  // A regional mirror (OFF_LOCAL_COUNTRIES) filters after downloading.
  $: filtering = refresh?.state === 'filtering';
  $: downloading = refresh?.state === 'downloading' || filtering;
  // The countries the file holds; the setting's own only after a refresh.
  $: region = (status?.regional_countries || []).map(offCountryTagToName).join(', ');
  $: regionWanted = (status?.regional_wanted || []).map(offCountryTagToName).join(', ');
  $: regionPending = !!status && regionWanted !== region;
  $: failed = refresh?.state === 'failed';
  $: intervalMs = ({ off: null, daily: 86_400_000, weekly: 604_800_000, monthly: 2_592_000_000 })[status?.refresh_interval || 'weekly'];
  $: stale = !downloading && !failed && status?.mtime_ms != null && intervalMs != null
             && (Date.now() - status.mtime_ms) > intervalMs;
  $: ready = status?.size_bytes != null;
  // The file is there but won't open (a bad file, a missing DuckDB part).
  $: cantOpen = !downloading && !!status?.disabled && ready;
  $: bannerStatus = downloading ? 'testing'
                  : cantOpen ? 'fail'
                  : (failed && !ready) ? 'fail'
                  : failed ? 'warn'
                  : stale ? 'warn'
                  : ready ? 'ok'
                  : 'testing';
  $: badge = [
       $envLocks?.off_local_only ? $_('settings.connected_services.off.badge_air_gap') : '',
       cantOpen ? '' : (failed && ready) ? $_('settings.connected_services.off.badge_refresh_failed') : stale ? $_('settings.connected_services.off.badge_stale') : '',
     ].filter(Boolean).join(' · ');
  $: progress = {
       percent: Math.round((refresh?.progress || 0) * 100),
       done: fmtSize(refresh?.bytes_done),
       total: refresh?.bytes_total ? fmtSize(refresh.bytes_total) : '?',
     };
  $: subtext = filtering
      ? $_('settings.connected_services.off.regional_filtering', { values: { countries: regionWanted } })
    : downloading
      ? $_(ready ? 'settings.connected_services.off.downloading_update' : 'settings.connected_services.off.first_download', { values: progress })
    : cantOpen
      ? $_($envLocks?.off_local_only ? 'settings.connected_services.off.open_failed_air_gap' : 'settings.connected_services.off.open_failed', { values: { error: status?.open_error || $_('settings.connected_services.off.unknown_error') } })
    : failed
      ? (ready
          ? $_('settings.connected_services.off.refresh_failed_serving', { values: { error: refresh?.last_error || $_('settings.connected_services.off.unknown_error'), size: fmtSize(status.size_bytes) } })
          : $_('settings.connected_services.off.refresh_failed', { values: { error: refresh?.last_error || $_('settings.connected_services.off.unknown_error') } }))
    : ready
      ? [
          fmtSize(status?.size_bytes),
          fmtAge(status?.mtime_ms),
          !stale && region ? $_('settings.connected_services.off.regional_ready', { values: { countries: region } }) : '',
          !stale && regionPending ? (regionWanted ? $_('settings.connected_services.off.regional_next', { values: { countries: regionWanted } }) : $_('settings.connected_services.off.regional_next_world')) : '',
          !stale && $envLocks?.off_local_only ? $_('settings.connected_services.off.remote_disabled') : '',
        ].filter(Boolean).join(' · ')
      : $envLocks?.off_local_only ? $_('settings.connected_services.off.not_ready_air_gap') : $_('settings.connected_services.off.not_ready');
  $: testingLabel = filtering ? $_('settings.connected_services.off.regional_filtering_short')
    : (!ready && downloading) ? $_('settings.connected_services.off.downloading_short') : $_('settings.connected_services.off.syncing_short');
  $: isAdmin = $currentUser?.role === 'admin';

  // The ODbL note with its two links, from one translatable sentence.
  const MARK = '\u0000';
  $: odblParts = $_('settings.connected_services.off.odbl_note', { values: { license: `${MARK}license${MARK}`, licenses: `${MARK}licenses${MARK}` } }).split(MARK);
</script>

{#if $envLocks.off_local}
  <ConnectionStatus
    status={bannerStatus}
    okLabel={$_('settings.connected_services.off.mirror_label')}
    failLabel={$_('settings.connected_services.off.mirror_label')}
    connectedAs={badge}
    {subtext}
    {testingLabel}
    error=""
    onRetest={isAdmin ? refreshNow : null}
    retestDisabled={downloading}
    retestLabel={failed || cantOpen ? $_('settings.connected_services.off.retry') : $_('settings.connected_services.off.refresh_now')}
  />
  <!-- ODbL note for the operator, shown to admins only: share-alike
       obligations fall on whoever serves other people from this instance.
       See LICENSES.md. -->
  {#if isAdmin}
    <div style="padding:12px 16px;display:flex;gap:10px;align-items:flex-start;background:color-mix(in srgb,#3b82f6 6%,transparent);border-left:3px solid #3b82f6">
      <span class="material-symbols-rounded" style="font-size:18px;color:#3b82f6;flex-shrink:0;margin-top:2px">info</span>
      <div class="setting-desc" style="margin:0;line-height:1.5">
        {#each odblParts as part}{#if part === 'license'}<a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noopener" class="about-link">{$_('settings.connected_services.off.odbl_license')}</a>{:else if part === 'licenses'}<a href={licensesUrl} target="_blank" rel="noopener" class="about-link">LICENSES.md</a>{:else}{part}{/if}{/each}
      </div>
    </div>
    <div class="setting-divider"></div>
    <div class="setting-row">
      <div>
        <span class="setting-label">{$_('settings.connected_services.off.auto_refresh')}</span>
        <div class="setting-desc">{$_('settings.connected_services.off.auto_refresh_desc')}</div>
      </div>
      <div class="select-wrap" style="width:130px">
        <select class="select sel-sm"
                value={status?.refresh_interval || 'weekly'}
                disabled={saving}
                on:change={e => setInterval_(e.currentTarget.value)}>
          <option value="off">{$_('settings.connected_services.off.auto_refresh_off')}</option>
          <option value="daily">{$_('settings.connected_services.off.auto_refresh_daily')}</option>
          <option value="weekly">{$_('settings.connected_services.off.auto_refresh_weekly')}</option>
          <option value="monthly">{$_('settings.connected_services.off.auto_refresh_monthly')}</option>
        </select>
      </div>
    </div>
    <div class="setting-divider"></div>
  {/if}
{/if}
