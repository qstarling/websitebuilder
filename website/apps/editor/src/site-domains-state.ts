/** What the domains dialog (SiteDomainsDialog.tsx) says about a domain, and how it reads what is typed. */

import type { DomainProblem, DomainView } from './api/site-domains';

/**
 * The host of a pasted address (`https://user@www.Example.org:8443/blog` → `www.example.org`), lowercased and without
 * a final dot; anything else is left for pb-api, which is strict, to judge.
 */
export function cleanDomainInput(raw: string): string {
  return raw.trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/([^/?#@]*@)?/, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

const PROBLEMS: Record<DomainProblem, string> = {
  'txt-missing': 'none was found yet.',
  'txt-mismatch': 'one was found, but its value does not match.',
  'dns-unavailable': 'DNS could not be asked just now. Try again in a minute.',
  'in-use': 'another site is published at this domain.',
};

const day = (iso: string) => new Date(iso).toLocaleDateString();

/** A domain's state in words, never in colour alone. */
export function statusText(view: DomainView): string {
  if (view.status === 'lapsed') {
    return `Lapsed: the TXT record has not been found since ${day(view.failingSince ?? view.lapsedAt!)}, so the domain is no longer served. ` +
      'Put the record back, then check again.';
  }
  if (view.status === 'verified') {
    return view.failingSince === null
      ? `Verified: the site is served at https://${view.domain}.`
      : `Verified, but the TXT record has not been found since ${day(view.failingSince)}. Put it back, or the domain stops being served 3 days after that.`;
  }
  return view.problem === null ? 'Waiting for the TXT record.' : `Waiting for the TXT record: ${PROBLEMS[view.problem]}`;
}

/** What to point the domain at, as the server says; null when it does not say. */
export function pointingText(view: DomainView): string | null {
  const { cname, addresses = [] } = view.target;
  const ways = [
    ...(cname ? [`${cname} with a CNAME record`] : []),
    ...(addresses.length > 0 ? [`${addresses.join(' and ')} with A or AAAA records`] : []),
  ];
  return ways.length === 0 ? null : `Point ${view.domain} at ${ways.join(', or at ')}.`;
}

/**
 * `www.` and a registered name (`example.org`, or `example.co.uk` under a country's second level), to offer adding
 * as well; null for anything else. A guess without the public suffix list: offering it is all it does.
 */
export function wwwSuggestion(raw: string): string | null {
  const name = cleanDomainInput(raw);
  const labels = name.split('.');
  const registered = labels.length === 2 || (labels.length === 3 && labels[2]!.length === 2 && labels[1]!.length <= 3);
  return registered && labels[0] !== 'www' && labels.every((label) => label !== '') ? `www.${name}` : null;
}

/** The domain to move to once `domain` is removed from `list`: the next one, else the one before; null when none is left. */
export function neighbourAfter(list: readonly DomainView[], domain: string): string | null {
  const at = list.findIndex((view) => view.domain === domain);
  return (list[at + 1] ?? list[at - 1])?.domain ?? null;
}
