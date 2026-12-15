import { describe, expect, it } from 'vitest';
import type { DomainView } from './api/site-domains';
import { cleanDomainInput, neighbourAfter, pointingText, statusText, wwwSuggestion } from './site-domains-state';

const since = '2026-12-01T10:00:00Z';
const day = new Date(since).toLocaleDateString();

function view(patch: Partial<DomainView> = {}): DomainView {
  return {
    domain: 'www.example.org',
    displayDomain: 'www.example.org',
    status: 'pending',
    primary: false,
    txt: { name: '_pb-verify.www.example.org', value: 'pb-verify=abc' },
    target: {},
    createdAt: since,
    verifiedAt: null,
    checkedAt: null,
    failingSince: null,
    lapsedAt: null,
    problem: null,
    ...patch,
  };
}

describe('cleanDomainInput', () => {
  it('takes the host out of a pasted address', () => {
    expect(cleanDomainInput('  https://www.Example.org:8443/blog?x=1#top ')).toBe('www.example.org');
    expect(cleanDomainInput('https://user:secret@example.org/')).toBe('example.org');
    expect(cleanDomainInput('http://example.org')).toBe('example.org');
    expect(cleanDomainInput('example.org/about')).toBe('example.org');
    expect(cleanDomainInput('example.org?q')).toBe('example.org');
  });

  it('lowercases a name and drops its final dot, leaving the rest for the server to judge', () => {
    expect(cleanDomainInput('Example.ORG.')).toBe('example.org');
    expect(cleanDomainInput('Bücher.example')).toBe('bücher.example');
    expect(cleanDomainInput('user@example')).toBe('user@example');
    expect(cleanDomainInput('')).toBe('');
  });
});

describe('statusText', () => {
  it('says a pending domain waits for its record, and why the last check failed', () => {
    expect(statusText(view())).toBe('Waiting for the TXT record.');
    expect(statusText(view({ problem: 'txt-missing' }))).toBe('Waiting for the TXT record: none was found yet.');
    expect(statusText(view({ problem: 'txt-mismatch' }))).toBe('Waiting for the TXT record: one was found, but its value does not match.');
    expect(statusText(view({ problem: 'dns-unavailable' }))).toBe('Waiting for the TXT record: DNS could not be asked just now. Try again in a minute.');
    expect(statusText(view({ problem: 'in-use' }))).toBe('Waiting for the TXT record: another site is published at this domain.');
  });

  it('says where a verified domain serves the site, and warns while its record is missing', () => {
    expect(statusText(view({ status: 'verified', verifiedAt: since }))).toBe('Verified: the site is served at https://www.example.org.');
    expect(statusText(view({ status: 'verified', verifiedAt: since, failingSince: since, problem: 'txt-missing' })))
      .toBe(`Verified, but the TXT record has not been found since ${day}. Put it back, or the domain stops being served 3 days after that.`);
  });

  it('says since when a lapsed domain has not been served', () => {
    expect(statusText(view({ status: 'lapsed', lapsedAt: '2026-12-04T10:00:00Z', failingSince: since })))
      .toBe(`Lapsed: the TXT record has not been found since ${day}, so the domain is no longer served. Put the record back, then check again.`);
    expect(statusText(view({ status: 'lapsed', lapsedAt: since })))
      .toBe(`Lapsed: the TXT record has not been found since ${day}, so the domain is no longer served. Put the record back, then check again.`);
  });
});

describe('pointingText', () => {
  it('names the CNAME target and the addresses, or nothing when the server has none', () => {
    expect(pointingText(view())).toBeNull();
    expect(pointingText(view({ target: { cname: 'sites.example.net' } }))).toBe('Point www.example.org at sites.example.net with a CNAME record.');
    expect(pointingText(view({ target: { addresses: ['192.0.2.1', '2001:db8::1'] } })))
      .toBe('Point www.example.org at 192.0.2.1 and 2001:db8::1 with A or AAAA records.');
    expect(pointingText(view({ target: { cname: 'sites.example.net', addresses: ['192.0.2.1'] } })))
      .toBe('Point www.example.org at sites.example.net with a CNAME record, or at 192.0.2.1 with A or AAAA records.');
  });
});

describe('wwwSuggestion', () => {
  it('offers www for a registered name, including under a country’s second level', () => {
    expect(wwwSuggestion('example.org')).toBe('www.example.org');
    expect(wwwSuggestion('https://example.co.uk/')).toBe('www.example.co.uk');
    expect(wwwSuggestion('Example.org.')).toBe('www.example.org');
  });

  it('offers nothing for a subdomain, a www name, or a single label', () => {
    expect(wwwSuggestion('blog.example.org')).toBeNull();
    expect(wwwSuggestion('www.example.org')).toBeNull();
    expect(wwwSuggestion('example')).toBeNull();
    expect(wwwSuggestion('')).toBeNull();
  });
});

describe('neighbourAfter', () => {
  it('is the next domain, or the one before at the end, or none', () => {
    const list = [view({ domain: 'a.org' }), view({ domain: 'b.org' }), view({ domain: 'c.org' })];
    expect(neighbourAfter(list, 'b.org')).toBe('c.org');
    expect(neighbourAfter(list, 'c.org')).toBe('b.org');
    expect(neighbourAfter([list[0]!], 'a.org')).toBeNull();
  });
});
