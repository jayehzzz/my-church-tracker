import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { accessErrorCode } from './auth/errors.js';

const environment = import.meta.env?.VITE_APP_ENV || (import.meta.env?.DEV ? "development" : "production");
const hostingEnvironment = import.meta.env?.HOSTING_ENV || "";
const requestedMode = import.meta.env?.VITE_APP_MODE || "live";
const appVariant = import.meta.env?.VITE_APP_VARIANT?.trim().toLowerCase() || "";
const convexUrl = import.meta.env?.VITE_CONVEX_URL?.trim();
const validEnvironments = new Set(["development", "staging", "production"]);
// Existing installations keep their original safety pins until both custom
// deployment origins are supplied. Never infer a pin from the selected target.
const defaultPractice = "https://standing-mongoose-699.convex.cloud";
const defaultLive = "https://elated-bee-284.convex.cloud";
const practicePin = import.meta.env?.VITE_REHEARSAL_CONVEX_URL?.trim();
const livePin = import.meta.env?.VITE_LIVE_CONVEX_URL?.trim();
const customPins = Boolean(practicePin || livePin);

// Accept an optional trailing slash, but no path, credentials, query, or alternate host.
function deploymentUrl(value, allowLocal = false) {
  try {
    const url = new URL(value);
    const local = allowLocal && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || local) && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch {
    return null;
  }
}

const configuredDeployment = deploymentUrl(convexUrl, environment === "development" && !hostingEnvironment);
const rehearsalConvexUrl = deploymentUrl(customPins ? practicePin : defaultPractice);
const liveConvexUrl = deploymentUrl(customPins ? livePin : defaultLive);
function host(origin) {
  return origin ? new URL(origin).hostname.replace(/\.$/, "") : null;
}
const configuredHost = host(configuredDeployment);

let configurationError = null;
if (!validEnvironments.has(environment)) {
  configurationError = `VITE_APP_ENV must be development, staging, or production (received "${environment}").`;
} else if (!["live", "demo"].includes(requestedMode)) {
  configurationError = 'VITE_APP_MODE must be "live" or "demo".';
} else if (requestedMode === "demo" && environment !== "development") {
  configurationError = "Demo mode is allowed only in the development environment.";
} else if (requestedMode === "live" && (!rehearsalConvexUrl || !liveConvexUrl ||
  host(rehearsalConvexUrl) === host(liveConvexUrl))) {
  configurationError = "Set VITE_REHEARSAL_CONVEX_URL and VITE_LIVE_CONVEX_URL to separate HTTPS deployment origins.";
} else if (hostingEnvironment === "production" && (environment !== "production" || requestedMode !== "live")) {
  configurationError = "Vercel Production requires the production environment and live mode.";
} else if (hostingEnvironment === "preview" &&
  (environment !== "staging" || requestedMode !== "live" || appVariant !== "rehearsal" || configuredDeployment !== rehearsalConvexUrl)) {
  configurationError = "Vercel Preview requires explicit staging Practice configuration on the pinned Practice deployment.";
} else if (hostingEnvironment === "development" && environment === "production") {
  configurationError = "Vercel Development cannot use a production app environment.";
} else if (appVariant === "rehearsal" &&
  (requestedMode !== "live" || environment === "production" || configuredDeployment !== rehearsalConvexUrl)) {
  configurationError = "Practice requires live mode, a non-production environment, and the pinned Practice Convex deployment.";
} else if (requestedMode === "live" && !convexUrl) {
  configurationError = "No Convex deployment is configured. Set VITE_CONVEX_URL for this environment, or explicitly start local demo mode.";
} else if (requestedMode === "live" && !configuredDeployment) {
  configurationError = "VITE_CONVEX_URL must be an HTTPS deployment origin.";
} else if (environment !== "production" && [host(liveConvexUrl), host(defaultLive)].includes(configuredHost)) {
  configurationError = "The live Convex deployment cannot be used in development or staging.";
} else if ([host(rehearsalConvexUrl), host(defaultPractice)].includes(configuredHost) &&
  (environment === "production" || configuredDeployment !== rehearsalConvexUrl)) {
  configurationError = "The Practice Convex deployment requires a non-production environment and its pinned URL.";
} else if (environment === "production" && customPins && configuredDeployment !== liveConvexUrl) {
  configurationError = "Production requires the pinned live Convex deployment.";
}

/** Demo is intentionally local-only and never creates a Convex client. */
export const isDemoMode = () => requestedMode === "demo" && !configurationError;
export const isRehearsalMode = () =>
  !configurationError && requestedMode === "live" && environment !== "production" &&
  configuredDeployment === rehearsalConvexUrl;
export const isConvexConfigured = () => !configurationError && !isDemoMode() && Boolean(convexUrl);
export const getConfigurationError = () => configurationError;
export const getDataSource = () => (isDemoMode() ? "demo" : isConvexConfigured() ? "convex" : "unavailable");

export function unavailableError() {
  return new Error(configurationError || "The configured Convex backend is unavailable.");
}

let httpClient = null;
let browserClient = null;
let fetchToken = async () => null;
let sessionGeneration = 0;
let onAccessLost = () => {};

export function configureConvexAuth(tokenFetcher, accessLost = () => {}) {
  fetchToken = tokenFetcher;
  onAccessLost = accessLost;
  sessionGeneration++;
  if (browserClient) browserClient.setAuth(fetchToken);
}

export function clearConvexAuth() {
  fetchToken = async () => null;
  sessionGeneration++;
  // ConvexClient has no clearAuth() method. Closing removes subscriptions and
  // cached results immediately; the next session gets a fresh client.
  const previous = browserClient;
  browserClient = null;
  if (previous) void previous.close().catch(() => {});
}

async function authenticatedRequest(method, args) {
  const generation = sessionGeneration;
  const token = await fetchToken({ forceRefreshToken: false });
  if (!token || generation !== sessionGeneration) throw new Error('UNAUTHENTICATED');
  // A request owns its client/token so a pending request cannot reuse a token
  // from an account that subsequently signed in on this browser.
  const client = new ConvexHttpClient(convexUrl);
  client.setAuth(token);
  try {
    const result = await client[method](...args);
    if (generation !== sessionGeneration) throw new Error('SESSION_CHANGED');
    return result;
  } catch (error) {
    if (generation === sessionGeneration && accessErrorCode(error)) onAccessLost(error);
    throw error;
  }
}

/** All HTTP services share this single, validated deployment selection. */
export function getConvexHttpClient() {
  if (!isConvexConfigured()) return null;
  if (!httpClient) httpClient = Object.fromEntries(['query', 'mutation', 'action'].map(method =>
    [method, (...args) => authenticatedRequest(method, args)]));
  return httpClient;
}

export async function getConvexClient() {
  if (!isConvexConfigured()) return null;
  if (!browserClient) {
    browserClient = new ConvexClient(convexUrl, { initialAuthTokenReuse: true });
    browserClient.setAuth(fetchToken);
  }
  return browserClient;
}

export const convex = null;
