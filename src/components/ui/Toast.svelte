<script>
  import { fly, fade } from 'svelte/transition';
  import { toasts } from '../../stores/toast.js';
</script>

<div class="toast-container" aria-live="polite">
  {#each $toasts as toast (toast.id)}
    <div
      class="toast toast--{toast.type}"
      in:fly={{ y: 20, duration: 240 }}
      out:fade={{ duration: 160 }}
    >
      {#if toast.type === 'success'}
        <span class="material-symbols-rounded toast-icon">check_circle</span>
      {:else if toast.type === 'error'}
        <span class="material-symbols-rounded toast-icon">error</span>
      {/if}
      <span class="toast-msg">{toast.message}</span>
    </div>
  {/each}
</div>

<style>
  .toast-container {
    position: fixed;
    /* Above the tab bar and any page bar on it (App's bottom dock): the
       Diary's holds the day's calories (#235). */
    bottom: calc(max(var(--nav-h) + var(--safe-bottom), var(--dock-h, 0px)) + 12px);
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 8px;
    /* Above the Trace panel (450) and dialogs (600), as in NoteTrace: a
       message from Trace has to show while Trace is open on a phone. */
    z-index: 900;
    pointer-events: none;
    /* As wide as the longest message, up to the screen; longer ones wrap. */
    width: max-content;
    max-width: calc(100vw - 32px);
  }
  .toast {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 18px;
    border-radius: var(--radius-lg);
    background: var(--surface-3);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    font-size: 14px;
    font-weight: 500;
    color: var(--text-1);
    overflow-wrap: anywhere;
    -webkit-backdrop-filter: var(--backdrop-blur);
    backdrop-filter: var(--backdrop-blur);
  }
  .toast--success { border-color: rgba(79,255,176,0.25); }
  .toast--error   { border-color: rgba(255,92,92,0.25); }
  .toast-icon { font-size: 18px; flex-shrink: 0; }
  .toast--success .toast-icon { color: var(--success); }
  .toast--error   .toast-icon { color: var(--danger); }
  .toast-msg { flex: 1; }
</style>
