// Settings sections that need a server, or a key nobody should type into a demo.
export const HIDDEN_SETTINGS = new Set([
  'connectedServices', 'apiTokens', 'ai', 'wellness', 'notifications', 'backup', 'importExport', 'sharing', 'updates',
  'users', 'authentication', 'email', 'webhooks',
]);

export const HIDDEN_SETTINGS_NOTE = {
  text: "This demo leaves out settings that need a server, like users, backups, watch syncing and the Trace assistant. They're all in the full app.",
  link: 'See all settings',
  url: 'https://traceapps.github.io/docs/nutritrace/settings/',
};
