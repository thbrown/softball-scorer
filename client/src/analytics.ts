import config from './config';
import routes from 'routes';

declare global {
  interface Window {
    dataLayer?: unknown[];
  }
}

let routeWords: Set<string> | undefined;
let lastPage: string | undefined;

function gtag(..._args: unknown[]) {
  // Google's script only accepts the arguments object, not an array
  // eslint-disable-next-line prefer-rest-params
  window.dataLayer?.push(arguments);
}

/** Only keeps words that are in our routes. The rest are ids, or secrets like the token of a password reset. */
export function getAnonymousPath(path: string) {
  routeWords ??= new Set(
    Object.keys(routes)
      .flatMap((route) => route.split('/'))
      .filter((word) => !word.startsWith(':'))
  );
  return path
    .split(/[?#]/)[0]
    .split('/')
    .map((word) => (routeWords!.has(word) ? word : '<id>'))
    .join('/');
}

export function startAnalytics(
  id: string | undefined = config.analytics?.trackingId
) {
  if (!id || window.dataLayer) {
    return;
  }
  window.dataLayer = [];
  gtag('js', new Date());
  setPage(window.location.pathname, document.referrer);
  // This sends the first page view
  gtag('config', id);

  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;
  document.head.appendChild(script);
}

/** Call this when the page changes. It does nothing if analytics is off. */
export function trackPage(path: string) {
  if (window.dataLayer && setPage(path, lastPage)) {
    gtag('event', 'page_view');
  }
}

/** This applies to everything that Google's script sends from now on, instead of the real address */
function setPage(path: string, referrer?: string) {
  const page = window.location.origin + getAnonymousPath(path);
  if (page === lastPage) {
    return false;
  }
  lastPage = page;
  gtag('set', { page_location: page, page_referrer: referrer });
  return true;
}
