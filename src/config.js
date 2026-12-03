/**
 * Application Configuration (Zero Supabase / Zero hardcoded secrets)
 */

export const APP_CONFIG = window.APP_CONFIG || {
  APP_TITLE: 'NEW GAZIABAD RESULTS'
};

export function getAppConfig() {
  if (window.APP_CONFIG) {
    return window.APP_CONFIG;
  }
  return APP_CONFIG;
}
