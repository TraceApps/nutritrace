<script>
  import { _ } from 'svelte-i18n';
  import { setNativeMode, setServerUrl, setAuthToken, resolveAssetUrl, iconUrl, explainConnectError } from '../lib/platform.js';
  import { providerLogo } from '../lib/provider-logo.js';
  import { checkServer, checkPagesCanRead, discoverSignIn, optionsErrorText, passwordSignIn, openSsoSignIn, keepSsoLogoutHint } from '../lib/server-signin.js';
  import { showError, showSuccess } from '../stores/toast.js';
  import { DB } from '../lib/db.js';
  import { serverAddressCheck, confirmPlainHttp } from '../lib/plain-http.js';
  import { askPlainHttp } from '../stores/plainHttp.js';
  import TwoStepChallenge from '../components/two-step/TwoStepChallenge.svelte';

  // State machine:
  //   'choose'      → pick local vs server
  //   'server-url'  → enter URL, click Next → validate + discover auth methods
  //   'server-auth' → show password form + OIDC buttons per what the server supports
  //   'connecting'  → in-flight (transient during network calls)
  //
  // The two-step split (server-url → server-auth) is what unlocks OIDC-only
  // servers (#110): the old single form demanded username+password to submit,
  // so users of Authentik-backed / OIDC-only NT servers couldn't get past
  // this screen on a fresh install. Now the URL is validated first, then we
  // ask the server /api/auth/status which auth methods to render.
  let step = 'choose';
  let serverUrl = '';
  let validatedUrl = '';        // set after successful step-1 validation
  let providers = [];            // OIDC providers array from /api/auth/status
  let passwordLoginEnabled = true;
  let optionsError = '';         // why the sign-in options couldn't be read (#36): said, with Retry
  let corsProblem = '';          // the app's pages can't read this server (notetrace#48), shown under the address
  let username = '';
  let password = '';
  let showPw = false;
  let connecting = false;

  async function chooseLocal() {
    setNativeMode('local');
    setServerUrl(null);
    // Data made from here on is the phone's own (lib/local-account.js).
    try {
      const { setLocalOwner } = await import('../lib/local-account.js');
      await setLocalOwner();
    } catch {}
    // Reload — SQLite will initialize naturally when NtApiNative is first called
    window.location.reload();
  }

  function chooseServer() {
    step = 'server-url';
  }

  // Step 1 → step 2: validate server reachability + discover which auth
  // methods the server supports. Uses CapacitorHttp to bypass WebView CORS.
  async function validateAndNext() {
    if (!serverUrl.trim()) { showError($_('native_setup.errors.server_url_required')); return; }
    const url = serverUrl.trim().replace(/\/$/, '');
    // Plain http:// (#194): refused unless the server is on your own network,
    // and then only after the warning. Nothing is sent before this.
    const plain = serverAddressCheck(url);
    if (plain === 'invalid') { showError($_('plain_http.invalid_address')); return; }
    if (plain === 'refuse') { await askPlainHttp(url, { kind: 'refuse' }); return; }
    if (plain === 'ask') {
      if (!(await askPlainHttp(url))) return;
      confirmPlainHttp(url);
    }
    connecting = true;
    corsProblem = '';
    try {
      // The server is there, set up, and is NutriTrace: a fresh install, or
      // a web page in its place (a sign-in proxy, #36), stops here and says so.
      await checkServer(url);
      // The app's pages read the server too, after sign-in: a proxy that
      // strips CORS is said here, before anyone signs in (notetrace#48).
      await checkPagesCanRead(url);
      validatedUrl = url;
      await loadSignInOptions();
      step = 'server-auth';
    } catch (e) {
      if (e?.cors) corsProblem = e.message;
      else showError(explainConnectError(e, url, $_));
    } finally {
      connecting = false;
    }
  }

  // Step 2 (password branch): traditional username+password sign-in. Unchanged
  // in behaviour from the pre-fix single-form flow — only reached when the
  // server actually has password login enabled.
  async function loginWithPassword() {
    if (!username.trim() || !password.trim()) { showError($_('native_setup.errors.credentials_required')); return; }
    connecting = true;
    try {
      const loginData = await passwordSignIn(validatedUrl, username.trim(), password);
      passwordSignedIn(loginData);
    } catch (e) {
      // Two-step sign-in (#222): the code, or its setup, comes next.
      if (e?.twoStep) { challenge = e.twoStep; return; }
      showError(explainConnectError(e, validatedUrl, $_));
    } finally {
      connecting = false;
    }
  }

  // The password (and the code, when asked) was right: connected.
  function passwordSignedIn(loginData) {
    keepSsoLogoutHint(null); // signed in by password: no SSO session to end
    setServerUrl(validatedUrl);
    setAuthToken(loginData.token);
    setNativeMode('server');
    DB.setSetting('setupComplete', true);
    showSuccess($_('native_setup.errors.connected'));
    window.location.reload();
  }

  // Two-step sign-in's second step, while it's open.
  let challenge = null;
  function twoStepRestart(e) {
    challenge = null;
    password = '';
    if (e.detail?.message) showError(e.detail.message);
  }

  // Which ways the server offers to sign in (/api/auth/status). When they
  // can't be read, the sign-in step says so with Retry, and keeps the
  // password form: the server may well take one (#36).
  async function loadSignInOptions() {
    try {
      const found = await discoverSignIn(validatedUrl);
      providers = found.providers;
      passwordLoginEnabled = found.passwordLoginEnabled;
      optionsError = '';
    } catch (e) {
      console.warn('[setup] sign-in options:', e?.status || e?.message);
      providers = [];
      passwordLoginEnabled = true;
      optionsError = optionsErrorText(e);
    }
  }

  async function retryOptions() {
    connecting = true;
    try { await loadSignInOptions(); } finally { connecting = false; }
  }

  // Step 2 (OIDC branch): opens the Authentik/Keycloak/etc. sign-in flow in
  // the Capacitor browser. Server URL + native mode + setupComplete are
  // persisted BEFORE opening the browser because the deep-link callback
  // (App.svelte appUrlOpen handler) sets only the auth token — it relies on
  // the app already knowing which server to talk to. If the user cancels
  // mid-OIDC (backs out of the browser), the app is in a "URL known, no
  // token" state and next launch lands on Login.svelte which correctly
  // renders the OIDC button now that getServerUrl() is populated.
  async function loginWithOidc(providerId) {
    // One sign-in at a time: a second tap would open another browser and
    // replace the code's secret, so the first one's hand-off would fail.
    if (connecting) return;
    connecting = true;
    setServerUrl(validatedUrl);
    setNativeMode('server');
    DB.setSetting('setupComplete', true);
    try {
      await openSsoSignIn(validatedUrl, providerId);
      // Deep-link callback (nutritrace://oidc-callback?token=…) handled by
      // App.svelte's appUrlOpen listener — it sets the token, calls
      // loadAuthState, redirects to '#/', and the main app renders.
    } catch (e) {
      showError($_('native_setup.errors.browser_open_failed'));
    } finally {
      connecting = false;
    }
  }

  function backToChoose() {
    step = 'choose';
    corsProblem = '';
    serverUrl = '';
    validatedUrl = '';
    providers = [];
    passwordLoginEnabled = true;
    optionsError = '';
    username = '';
    password = '';
  }

  function backToServerUrl() {
    step = 'server-url';
    validatedUrl = '';
    providers = [];
    passwordLoginEnabled = true;
    optionsError = '';
    username = '';
    password = '';
  }
</script>

<div class="setup-wrap">
  <div class="setup-inner">
    <!-- Logo / branding -->
    <div class="setup-brand">
      <img src={iconUrl('/icons/icon-192.png')} alt="NutriTrace" class="setup-logo" />
      <h1 class="setup-title">NutriTrace</h1>
      <p class="setup-subtitle">{$_('native_setup.subtitle')}</p>
    </div>

    {#if step === 'choose'}
      <div class="setup-cards">
        <button class="setup-card" on:click={chooseLocal}>
          <span class="material-symbols-rounded setup-card-icon">smartphone</span>
          <div class="setup-card-title">{$_('native_setup.use_locally')}</div>
          <p class="setup-card-desc">{$_('native_setup.use_locally_desc')}</p>
        </button>

        <button class="setup-card" on:click={chooseServer}>
          <span class="material-symbols-rounded setup-card-icon">cloud_sync</span>
          <div class="setup-card-title">{$_('native_setup.connect_to_server')}</div>
          <p class="setup-card-desc">{$_('native_setup.connect_to_server_desc')}</p>
        </button>
      </div>

    {:else if step === 'server-url'}
      <div class="setup-form">
        <div class="form-group">
          <label class="form-label">{$_('native_setup.server_url')}</label>
          <input
            class="input"
            type="url"
            placeholder={$_('native_setup.server_url_placeholder')}
            bind:value={serverUrl}
            on:input={() => corsProblem = ''}
            autocapitalize="off"
            autocorrect="off"
          />
          <p class="form-hint">{$_('native_setup.server_url_hint')}</p>
        </div>

        {#if corsProblem}
          <div class="no-auth-warning" role="alert">
            <span class="material-symbols-rounded">warning</span>
            <div>{corsProblem}</div>
          </div>
        {/if}

        <div class="setup-form-actions">
          <button class="btn btn-ghost" on:click={backToChoose} disabled={connecting}>
            {$_('native_setup.back')}
          </button>
          <button class="btn btn-primary" on:click={validateAndNext} disabled={connecting}>
            {connecting ? $_('native_setup.checking') : $_('native_setup.next')}
          </button>
        </div>
      </div>

    {:else if step === 'server-auth' && challenge}
      <div class="setup-form">
        <TwoStepChallenge {challenge} serverUrl={validatedUrl} account={username.trim()}
          on:done={(e) => passwordSignedIn(e.detail)} on:restart={twoStepRestart} />
      </div>

    {:else if step === 'server-auth'}
      <div class="setup-form">
        <p class="server-line">
          <span class="material-symbols-rounded server-icon">cloud_done</span>
          <span class="server-url">{validatedUrl}</span>
        </p>

        <!-- The sign-in options couldn't be loaded: said, never a silent
             password-only form (#36). The password form stays offered. -->
        {#if optionsError}
          <div class="options-failed" role="alert">
            <span class="material-symbols-rounded">warning</span>
            <div>{optionsError}</div>
            <button class="btn btn-secondary options-retry" on:click={retryOptions} disabled={connecting}>{$_('server_signin.retry')}</button>
          </div>
        {/if}

        <!-- OIDC providers first — for OIDC-only servers this is the only
             option; for mixed servers it's the recommended flow anyway. -->
        {#if providers.length}
          <div class="oidc-list">
            {#each providers as p (p.id)}
              <button class="btn btn-primary oidc-btn" on:click={() => loginWithOidc(p.id)} disabled={connecting}>
                <!-- Provider logo when the admin configured a logo_url on this
                     OIDC provider (populated from PROVIDER_PRESETS in
                     SettingsAuth.svelte for known IdPs — Authentik, Keycloak,
                     Authelia, Google, Pocket ID, Auth0). Falls back to the
                     generic material 'login' icon when no logo is set (Custom
                     providers) or the image fails to load. Same pattern
                     Login.svelte uses for consistency. -->
                {#if p.logo_url}
                  <img src={providerLogo(validatedUrl, p.logo_url)} alt="" class="oidc-logo" on:error={e => e.target.style.display='none'} />
                {:else}
                  <span class="material-symbols-rounded" style="font-size:20px">login</span>
                {/if}
                {$_('native_setup.oidc_sign_in_with', { values: { name: p.display_name || p.name || p.id } })}
              </button>
            {/each}
          </div>
        {/if}

        <!-- Password form only when the server has it enabled. Divider only
             shown when both auth methods are available. -->
        {#if passwordLoginEnabled && providers.length}
          <div class="auth-divider"><span>{$_('native_setup.or')}</span></div>
        {/if}
        {#if passwordLoginEnabled}
          <div class="form-group">
            <label class="form-label">{$_('native_setup.username')}</label>
            <input
              class="input"
              type="text"
              placeholder={$_('native_setup.username_placeholder')}
              bind:value={username}
              autocapitalize="off"
              autocorrect="off"
            />
          </div>
          <div class="form-group">
            <label class="form-label">{$_('native_setup.password')}</label>
            <div style="position:relative">
              {#if showPw}
                <input class="input" type="text" placeholder={$_('native_setup.password_placeholder')} bind:value={password} style="padding-right:40px" />
              {:else}
                <input class="input" type="password" placeholder={$_('native_setup.password_placeholder')} bind:value={password} style="padding-right:40px" />
              {/if}
              <button type="button" class="pw-toggle" on:click={() => showPw = !showPw}>
                <span class="material-symbols-rounded" style="font-size:20px">{showPw ? 'visibility_off' : 'visibility'}</span>
              </button>
            </div>
          </div>
        {/if}

        <!-- Edge case: server has neither password nor OIDC configured.
             Should be rare (server is misconfigured) but rendering a helpful
             message beats a blank form. -->
        {#if !providers.length && !passwordLoginEnabled}
          <div class="no-auth-warning">
            <span class="material-symbols-rounded">warning</span>
            <div>{$_('native_setup.no_auth_warning')}</div>
          </div>
        {/if}

        <div class="setup-form-actions">
          <button class="btn btn-ghost" on:click={backToServerUrl} disabled={connecting}>
            {$_('native_setup.back')}
          </button>
          {#if passwordLoginEnabled}
            <button class="btn btn-primary" on:click={loginWithPassword} disabled={connecting}>
              {connecting ? $_('native_setup.signing_in') : $_('native_setup.sign_in')}
            </button>
          {/if}
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .setup-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100dvh;
    padding: 24px;
    background: var(--bg, #0A0B0F);
  }
  .setup-inner {
    width: 100%;
    max-width: 420px;
    display: flex;
    flex-direction: column;
    gap: 32px;
  }
  .setup-brand {
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }
  .setup-logo {
    width: 80px;
    height: 80px;
    border-radius: 20px;
  }
  .setup-title {
    font-size: 28px;
    font-weight: 700;
    color: var(--text-1);
    margin: 0;
  }
  .setup-subtitle {
    font-size: 14px;
    color: var(--text-3);
    margin: 0;
  }
  .setup-cards {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .setup-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 24px 20px;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 16px);
    cursor: pointer;
    text-align: center;
    transition: background 0.15s, border-color 0.15s, transform 0.1s;
  }
  .setup-card:hover {
    background: var(--surface-2);
    border-color: var(--accent, #3b82f6);
  }
  .setup-card:active {
    transform: scale(0.98);
  }
  .setup-card-icon {
    font-size: 40px;
    color: var(--accent, #3b82f6);
  }
  .setup-card-title {
    font-size: 18px;
    font-weight: 600;
    color: var(--text-1);
  }
  .setup-card-desc {
    font-size: 13px;
    color: var(--text-3);
    margin: 0;
    line-height: 1.5;
  }
  .setup-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .form-hint {
    font-size: 12px;
    color: var(--text-3);
    margin: 6px 0 0;
    line-height: 1.5;
  }
  .setup-form-actions {
    display: flex;
    gap: 12px;
    margin-top: 8px;
  }
  .setup-form-actions .btn {
    flex: 1;
  }
  .pw-toggle {
    position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
    background: none; border: none; cursor: pointer; color: var(--text-3); padding: 4px;
  }
  .server-line {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 10px 12px;
    background: var(--surface-2);
    border-radius: 8px;
    font-size: 13px;
    color: var(--text-2);
  }
  .server-icon { font-size: 18px; color: var(--accent, #3b82f6); }
  .server-url {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
  }
  .oidc-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .oidc-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
  }
  .oidc-logo {
    width: 20px;
    height: 20px;
    object-fit: contain;
  }
  .auth-divider {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--text-3);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .auth-divider::before,
  .auth-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .no-auth-warning {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 12px 14px;
    background: color-mix(in srgb, #f59e0b 8%, transparent);
    border-left: 3px solid #f59e0b;
    border-radius: 4px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .options-failed {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
    padding: 12px 14px;
    background: color-mix(in srgb, #f59e0b 8%, transparent);
    border-left: 3px solid #f59e0b;
    border-radius: 4px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .options-failed > div { flex: 1; min-width: 160px; }
  .options-failed .material-symbols-rounded { font-size: 20px; color: #f59e0b; flex-shrink: 0; }
  .options-retry { height: 32px; font-size: 12px; padding: 0 12px; }
  .no-auth-warning .material-symbols-rounded {
    font-size: 20px;
    color: #f59e0b;
    flex-shrink: 0;
  }
</style>
