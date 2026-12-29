import { it, describe, expect, afterEach } from 'vitest';
import { getAnonymousPath, startAnalytics, trackPage } from 'analytics';

const getSent = () => window.dataLayer.map((args) => Array.from(args));

describe('Analytics', () => {
  afterEach(() => {
    document.head
      .querySelectorAll('script[src*="googletagmanager"]')
      .forEach((script) => script.remove());
    delete window.dataLayer;
  });

  it('hides ids and tokens', () => {
    expect(getAnonymousPath('/')).toEqual('/');
    expect(getAnonymousPath('/teams/4CCn1wGxVzBKyr/games/abc?x=y#z')).toEqual(
      '/teams/<id>/games/<id>'
    );
    expect(getAnonymousPath('/account/password-reset/secret')).toEqual(
      '/account/password-reset/<id>'
    );
  });

  it('does nothing without an id', () => {
    startAnalytics(undefined);
    trackPage('/teams');
    expect(window.dataLayer).toBeUndefined();
  });

  it('sends a page view when the page changes', () => {
    startAnalytics('G-TEST');
    expect(document.head.innerHTML).toContain('gtag/js?id=G-TEST');
    const before = getSent().length;
    trackPage('/teams/4CCn1wGxVzBKyr');
    trackPage('/teams/anotherTeam');
    const sent = getSent().slice(before);
    expect(sent.length).toEqual(2);
    expect(sent[0][1].page_location).toMatch(/\/teams\/<id>$/);
    expect(sent[1]).toEqual(['event', 'page_view']);
    expect(JSON.stringify(sent)).not.toContain('4CCn1wGxVzBKyr');
  });
});
