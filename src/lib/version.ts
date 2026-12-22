// Baked-in app version. MUST equal public/sw.js CACHE version and the
// Worker's LATEST_APP_VERSION at deploy time. The database
// (platform_settings.app_version, served as settings.latestAppVersion)
// is the registry clients compare against: APP_VERSION < latest =>
// "New features available" reload modal (Layout).
export const APP_VERSION = 112
