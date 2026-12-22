// Baked-in app version. MUST equal public/sw.js CACHE version and the
// Worker's LATEST_APP_VERSION at deploy time. The database
// (platform_settings.app_version, served as settings.latestAppVersion)
// is the registry clients compare against: APP_VERSION < latest =>
// "New features available" reload modal (Layout).
//
// Internal version is an integer; each update adds +1. Display version
// is internal / 10 with one decimal (owner's format, 2026-12-23):
// 121 -> "12.1", 122 -> "12.2", so every update shows +0.1.
export const APP_VERSION = 124
export const formatAppVersion = (v: number) => (v / 10).toFixed(1)
export const APP_VERSION_LABEL = formatAppVersion(APP_VERSION)
