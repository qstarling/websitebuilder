import { describe, expect, it } from 'vitest';
import { DEFAULT_CSP, forHttp, readHeadersFile } from './headers.js';

const resolve = (path: string) => ({ '/': 'index.html', '/about/': 'about/index.html' } as Record<string, string>)[path];

describe('_headers', () => {
  it('keeps one policy per page, and reads names in any case and Windows line ends', () => {
    expect(readHeadersFile("/\r\n  CONTENT-SECURITY-POLICY: script-src 'self'\r\n\r\n/about/\n\tContent-Security-Policy:  img-src https:  \n", resolve)).toEqual({
      headers: { 'index.html': { csp: "script-src 'self'" }, 'about/index.html': { csp: 'img-src https:' } },
      warnings: [],
    });
  });

  it('ignores headers outside a rule, and refuses placeholders, headers without a value and control characters', () => {
    const { headers, warnings } = readHeadersFile(
      "  Content-Security-Policy: a\nContent-Security-Policy: b\n/:splat\n  Content-Security-Policy: c\n/\n  X-Nothing\n  Content-Security-Policy: d\u0007\n",
      resolve,
    );
    expect(headers).toEqual({});
    expect(warnings).toEqual([
      '_headers line 2: only exact paths are used, not "Content-Security-Policy: b".',
      '_headers line 3: only exact paths are used, not "/:splat".',
      '_headers line 6: the header "X-Nothing" is not sent; the host takes only Content-Security-Policy from _headers.',
      "_headers line 7: the Content-Security-Policy is empty, too long or not plain text, so the host's default is sent.",
    ]);
  });

  it('reads a policy line without a colon as no policy, not as its own name', () => {
    expect(readHeadersFile('/\n  Content-Security-Policy\n', resolve)).toEqual({
      headers: {},
      warnings: ["_headers line 2: the Content-Security-Policy is empty, too long or not plain text, so the host's default is sent."],
    });
  });

  it('keeps at most 20 warnings', () => {
    const { warnings } = readHeadersFile('/\n'.concat('  Set-Cookie: a=1\n'.repeat(30)), resolve);
    expect(warnings).toHaveLength(21);
    expect(warnings.at(-1)).toBe('and 10 more.');
  });
});

describe('policies over plain http', () => {
  it('lose the upgrade to https, and allow http wherever they allow https', () => {
    expect(forHttp(DEFAULT_CSP)).toBe(DEFAULT_CSP.replace('; upgrade-insecure-requests', '').replaceAll(' https:', ' http: https:'));
    expect(forHttp("upgrade-insecure-requests; script-src 'self';")).toBe("script-src 'self'");
    expect(forHttp("img-src 'self' https:; connect-src https://a.example HTTPS:")).toBe("img-src 'self' http: https:; connect-src https://a.example http: https:");
  });
});
