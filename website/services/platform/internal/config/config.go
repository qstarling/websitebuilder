// Package config reads pb-api's flags and secrets and checks them before
// anything starts, so a misconfigured server refuses to run instead of
// running insecurely.
//
// Settings that are not secret are flags. Secrets (the database URL, which
// may carry a password, the signing secret, and the metrics and host tokens) come only
// from the environment or a file, so they never show up in a process listing.
package config

import (
	"cmp"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// Environment variables holding secrets.
const (
	EnvDatabaseURL  = "PB_API_DATABASE_URL"
	EnvSecret       = "PB_API_SECRET"
	EnvSecretFile   = "PB_API_SECRET_FILE"
	EnvMetricsToken = "PB_API_METRICS_TOKEN"
	// EnvHostToken is the bearer token pb-host reads the domain map with.
	EnvHostToken = "PB_API_HOST_TOKEN"
	// EnvSigningKeyFile names the Ed25519 key (PKCS #8 PEM) that signs deploy and upload tokens.
	EnvSigningKeyFile = "PB_API_SIGNING_KEY_FILE"
)

// DefaultAddr is where serve listens unless -addr says otherwise.
const DefaultAddr = "127.0.0.1:8791"

// DefaultDatabaseURL is a SQLite file next to where the server runs.
const DefaultDatabaseURL = "sqlite:./pb-api.db"

// SecretSize is the length of PB_API_SECRET once decoded.
const SecretSize = 32

// Signup modes.
const (
	SignupOpen   = "open"
	SignupInvite = "invite"
	SignupClosed = "closed"
)

// Config is everything `pb-api serve` needs, checked.
type Config struct {
	Addr string
	// PublicURL is the origin the editor and API are reached at, without a path.
	PublicURL *url.URL
	RPID      string
	RPName    string
	// AllowedOrigins are the origins browsers may call the API from: PublicURL's
	// origin first, then the -allow-origin ones (a development server's).
	AllowedOrigins []string
	// SitesURL is where published sites live, if set; see checkSameSite.
	SitesURL *url.URL
	Signup   string

	Limits Limits
	// Retention is the policy for old autosaves and deleted projects.
	Retention retention.Policy
	// AssetsGC is how pb-api tells pb-assets which assets are in use.
	AssetsGC AssetsGC
	// DBMaxConns bounds PostgreSQL's connection pool.
	DBMaxConns int

	TrustedProxies []netip.Prefix
	EditorDir      string
	// AssetsURL and HostURL are pb-assets' and pb-host's origins, which the
	// served editor's CSP lets it reach.
	AssetsURL string
	HostURL   string
	// DNSResolver is the DNS server (host:port) domain checks ask; "" is the system's.
	DNSResolver string
	// DomainCNAME and DomainAddresses are what owners are told to point their
	// domains at; pb-api does not check those records.
	DomainCNAME     string
	DomainAddresses []netip.Addr

	Migrate            bool
	Dev                bool
	AllowSameSiteSites bool

	LogFormat string
	LogLevel  string

	DatabaseURL  string
	Secret       []byte
	MetricsToken string
	HostToken    string
	// SigningKey signs deploy and upload tokens; nil when none is configured.
	SigningKey ed25519.PrivateKey
	// PublishKeys are public keys of the next or retiring signing key, listed
	// at /deploy-keys after the active one (-publish-keys).
	PublishKeys []tokens.PublicKey
}

// Limits are the rate limits and quotas. -limit sets the rates (see
// Buckets); tests change the rest directly.
type Limits struct {
	MaxDocumentBytes int64
	QuotaBytes       int64
	MaxProjects      int
	MaxConfigs       int
	MaxSites         int
	MaxPasskeys      int
	// MaxDomainsPerSite counts a site's pending, verified and lapsed domains.
	MaxDomainsPerSite int

	RegisterPerIP       Rate
	LoginPerIP          Rate
	MaxOpenCeremonies   int
	RecoverPerUsername  Rate
	RecoverPerIP        Rate
	PerUser             Rate
	PushesPerProject    Rate
	MaxAPITokens        int
	DeployTokensPerUser Rate
	UploadTokensPerUser Rate
	CLILoginPerIP       Rate
	CLIPollPerIP        Rate
	// CLICodeLookups bounds looking up or answering CLI logins by user code, per IP and per user.
	CLICodeLookups Rate
	// DomainChecksPerUser bounds adding and checking domains, which ask DNS.
	DomainChecksPerUser Rate
	// SiteMembersPerUser bounds adding site members, which says whether a username exists.
	SiteMembersPerUser Rate
}

// Rate is N events per Per.
type Rate struct {
	N   int
	Per time.Duration
}

// DefaultLimits are the limits the spec sets.
func DefaultLimits() Limits {
	return Limits{
		MaxDocumentBytes:    2 << 20,
		QuotaBytes:          500 << 20,
		MaxProjects:         100,
		MaxConfigs:          20,
		MaxSites:            10,
		MaxPasskeys:         20,
		MaxDomainsPerSite:   5,
		RegisterPerIP:       Rate{5, time.Hour},
		LoginPerIP:          Rate{30, time.Minute},
		MaxOpenCeremonies:   20,
		RecoverPerUsername:  Rate{5, 15 * time.Minute},
		RecoverPerIP:        Rate{20, time.Hour},
		PerUser:             Rate{600, time.Minute},
		PushesPerProject:    Rate{360, time.Hour}, // the editor pushes at most every 10 s
		MaxAPITokens:        20,
		DeployTokensPerUser: Rate{60, time.Hour},
		UploadTokensPerUser: Rate{60, time.Hour},
		CLILoginPerIP:       Rate{10, time.Hour},
		CLIPollPerIP:        Rate{60, time.Minute},
		CLICodeLookups:      Rate{30, time.Hour},
		DomainChecksPerUser: Rate{30, time.Hour},
		SiteMembersPerUser:  Rate{60, time.Hour},
	}
}

// Parse reads the serve flags in args and the secrets from getenv. Problems
// are returned as one error naming every one of them.
func Parse(args []string, getenv func(string) string, output io.Writer) (*Config, error) {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(output)
	f := registerFlags(fs)
	fs.Usage = func() {
		fmt.Fprintf(output, "Usage: pb-api serve [flags]\n\nSecrets come from $%s, $%s (or $%s), $%s, $%s and $%s.\n\n",
			EnvDatabaseURL, EnvSecret, EnvSecretFile, EnvMetricsToken, EnvHostToken, EnvSigningKeyFile)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if fs.NArg() > 0 {
		return nil, fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}
	return f.build(getenv)
}

// flags holds the raw flag values until build checks them.
type flags struct {
	addr, publicURL, rpID, rpName, sitesURL, signup *string
	maxDocumentMB, quotaMB, maxProjects, dbMaxConns *int
	editorDir, assetsURL, hostURL, logFormat        *string
	logLevel, publishKeys, dnsResolver, domainCNAME *string
	migrate, dev, allowSameSite                     *bool
	origins, proxies, limits, domainAddresses       listFlag
	retention                                       *RetentionFlags
	assetsGC, assetsGCAssets, assetsGCHost          *string
	assetsGCEvery                                   *time.Duration
}

func registerFlags(fs *flag.FlagSet) *flags {
	f := &flags{
		addr:          fs.String("addr", DefaultAddr, "address to listen on"),
		publicURL:     fs.String("public-url", "", "origin the editor and API are reached at, e.g. https://builder.example.com (default http://localhost:<port> with -dev)"),
		rpID:          fs.String("rp-id", "", "WebAuthn relying party ID (default -public-url's host)"),
		rpName:        fs.String("rp-name", "Portfolio Builder", "WebAuthn relying party name shown by authenticators"),
		sitesURL:      fs.String("sites-url", "", "address published sites are served under, e.g. https://example-sites.net"),
		signup:        fs.String("signup", SignupInvite, "who may create an account: open, invite or closed (the first account is always allowed)"),
		maxDocumentMB: fs.Int("max-document-mb", 2, "largest site document accepted, in MiB"),
		quotaMB:       fs.Int("quota-mb", 500, "storage quota of a new account, in MiB"),
		maxProjects:   fs.Int("max-projects", 100, "projects an account may own"),
		dbMaxConns:    fs.Int("db-max-conns", 20, "most connections to PostgreSQL (per node)"),
		editorDir:     fs.String("editor-dir", "", "folder with the built editor to serve at /"),
		assetsURL:     fs.String("assets-url", "", "pb-assets' origin, which the served editor uploads to and loads images from"),
		hostURL:       fs.String("host-url", "", "pb-host's origin, which the served editor deploys to"),
		logFormat:     fs.String("log-format", "json", "log format: json or text"),
		logLevel:      fs.String("log-level", "info", "log level: debug, info, warn or error"),
		publishKeys:   fs.String("publish-keys", "", "a JSON public key list (pb-api keys public) of the next or retiring signing keys, listed at /deploy-keys after the active one"),
		migrate:       fs.Bool("migrate", false, "apply pending database migrations before serving"),
		dev:           fs.Bool("dev", false, "development mode: allows an http:// localhost public URL and a non-Secure cookie"),
		allowSameSite: fs.Bool("allow-same-site-sites", false, "allow -sites-url on the same site as -public-url (unsafe: published sites' scripts become same-site with the editor)"),
		dnsResolver:   fs.String("dns-resolver", "", "DNS server (host:port) that domain checks ask for TXT records (default the system's)"),
		domainCNAME:   fs.String("domain-cname", "", "host owners should point a custom domain's CNAME at, shown with each domain"),
	}
	fs.Var(&f.origins, "allow-origin", "extra browser origin allowed to use the API and passkeys, e.g. a development server (repeatable)")
	fs.Var(&f.proxies, "trusted-proxy", "CIDR of a reverse proxy whose X-Forwarded-For is believed (repeatable, or comma-separated)")
	fs.Var(&f.domainAddresses, "domain-address", "IP address owners should point a custom apex domain's A or AAAA record at (repeatable)")
	fs.Var(&f.limits, "limit", "a rate limit, <bucket>=<N>/<s|m|h>, e.g. project-push=360/h (repeatable; see OPERATIONS.md for the buckets)")
	f.retention = RegisterRetentionFlags(fs)
	f.assetsGC = fs.String("assets-gc", assetgc.ModeDryRun, "send pb-assets the assets in use, so it collects the rest: off, dry-run (it only reports) or on")
	f.assetsGCEvery = fs.Duration("assets-gc-every", 24*time.Hour, "how often to send pb-assets the assets in use")
	f.assetsGCAssets = fs.String("assets-gc-assets-url", "", "pb-assets' address as pb-api reaches it, e.g. http://pb-assets:8787 (default -assets-url)")
	f.assetsGCHost = fs.String("assets-gc-host-url", "", "pb-host's address as pb-api reaches it, e.g. http://pb-host:8790 (default -host-url)")
	return f
}

func (f *flags) build(getenv func(string) string) (*Config, error) {
	c := &Config{
		Addr:               *f.addr,
		RPName:             *f.rpName,
		Signup:             *f.signup,
		EditorDir:          *f.editorDir,
		Migrate:            *f.migrate,
		Dev:                *f.dev,
		AllowSameSiteSites: *f.allowSameSite,
		LogFormat:          *f.logFormat,
		LogLevel:           *f.logLevel,
		Limits:             DefaultLimits(),
		DBMaxConns:         *f.dbMaxConns,
	}
	var errs []error
	check := func(err error) {
		if err != nil {
			errs = append(errs, err)
		}
	}
	check(c.setPublicURL(*f.publicURL))
	check(c.setRPID(*f.rpID))
	check(c.setOrigins(f.origins))
	check(c.setSitesURL(*f.sitesURL))
	check(c.setServiceURLs(*f.assetsURL, *f.hostURL))
	check(c.setDomainFlags(*f.dnsResolver, *f.domainCNAME, f.domainAddresses))
	check(c.setLimits(*f.maxDocumentMB, *f.quotaMB, *f.maxProjects))
	check(c.Limits.setRates(f.limits))
	var err error
	c.Retention, err = f.retention.Policy()
	check(err)
	check(c.setProxies(f.proxies))
	check(c.checkChoices())
	check(c.readSecrets(getenv))
	check(c.readPublishKeys(*f.publishKeys))
	check(c.setAssetsGC(*f.assetsGC, *f.assetsGCEvery, *f.assetsGCAssets, *f.assetsGCHost))
	if len(errs) > 0 {
		return nil, errors.Join(errs...)
	}
	return c, nil
}

func (c *Config) setPublicURL(raw string) error {
	if raw == "" {
		if !c.Dev {
			return errors.New("-public-url is required (or pass -dev for http://localhost)")
		}
		_, port, err := net.SplitHostPort(c.Addr)
		if err != nil {
			return fmt.Errorf("-addr %q: %w", c.Addr, err)
		}
		raw = "http://localhost:" + port
	}
	u, err := parseOrigin(raw)
	if err != nil {
		return fmt.Errorf("-public-url: %w", err)
	}
	if u.Scheme == "http" && !(c.Dev && isLoopbackHost(u.Hostname())) {
		return errors.New("-public-url must be https:// (http:// is allowed only for localhost with -dev)")
	}
	c.PublicURL = u
	c.AllowedOrigins = []string{u.String()}
	return nil
}

func (c *Config) setRPID(rpID string) error {
	if c.PublicURL == nil {
		return nil
	}
	host := c.PublicURL.Hostname()
	if rpID == "" {
		rpID = host
	}
	rpID = strings.ToLower(rpID)
	// WebAuthn needs the RP ID to be the origin's host or a registrable suffix of it.
	if host != rpID && !strings.HasSuffix(host, "."+rpID) {
		return fmt.Errorf("-rp-id %q must be -public-url's host %q or a parent domain of it", rpID, host)
	}
	if net.ParseIP(rpID) != nil {
		return fmt.Errorf("-rp-id %q is an IP address; passkeys need a domain name such as localhost", rpID)
	}
	c.RPID = rpID
	return nil
}

func (c *Config) setOrigins(origins []string) error {
	for _, raw := range origins {
		u, err := parseOrigin(raw)
		if err != nil {
			return fmt.Errorf("-allow-origin: %w", err)
		}
		if u.Scheme == "http" && !isLoopbackHost(u.Hostname()) {
			return fmt.Errorf("-allow-origin %q: http:// is allowed only for localhost", raw)
		}
		c.AllowedOrigins = append(c.AllowedOrigins, u.String())
	}
	return nil
}

func (c *Config) setSitesURL(raw string) error {
	if raw == "" {
		return nil
	}
	u, err := parseOrigin(raw)
	if err != nil {
		return fmt.Errorf("-sites-url: %w", err)
	}
	c.SitesURL = u
	if c.PublicURL == nil || c.AllowSameSiteSites {
		return nil
	}
	return checkSameSite(c.PublicURL.Hostname(), u.Hostname())
}

// checkSameSite refuses published sites on the same site (eTLD+1) as the
// editor. A published site runs its author's scripts; on the same site they
// could set cookies for the editor's domain and their requests would count
// as same-site, so SameSite=Lax would no longer keep them out.
func checkSameSite(publicHost, sitesHost string) error {
	if domains.Registrable(publicHost) == domains.Registrable(sitesHost) {
		return fmt.Errorf("-sites-url %q is on the same site as -public-url %q: published sites could attack the editor's "+
			"session; serve them under another registrable domain, or pass -allow-same-site-sites", sitesHost, publicHost)
	}
	return nil
}

// setServiceURLs reads the other services' origins for the editor's CSP.
// The editor sends deploy and upload tokens to them, so they must be https,
// but for localhost with -dev.
func (c *Config) setServiceURLs(assets, host string) error {
	for _, v := range []struct {
		flag, raw string
		dst       *string
	}{{"-assets-url", assets, &c.AssetsURL}, {"-host-url", host, &c.HostURL}} {
		if v.raw == "" {
			continue
		}
		u, err := parseOrigin(v.raw)
		if err != nil {
			return fmt.Errorf("%s: %w", v.flag, err)
		}
		if u.Scheme == "http" && !(c.Dev && isLoopbackHost(u.Hostname())) {
			return fmt.Errorf("%s must be https:// (http:// is allowed only for localhost with -dev)", v.flag)
		}
		*v.dst = u.String()
	}
	return nil
}

// setDomainFlags reads where domain checks ask, and what owners point their domains at.
func (c *Config) setDomainFlags(resolver, cname string, addresses []string) error {
	if resolver != "" {
		if host, port, err := net.SplitHostPort(resolver); err != nil || host == "" || port == "" {
			return fmt.Errorf("-dns-resolver %q must be host:port, e.g. 127.0.0.1:53", resolver)
		}
		c.DNSResolver = resolver
	}
	if cname != "" {
		ascii, _, err := domains.Normalize(cname)
		if err != nil {
			return fmt.Errorf("-domain-cname %q: %w", cname, err)
		}
		c.DomainCNAME = ascii
	}
	for _, raw := range addresses {
		addr, err := netip.ParseAddr(raw)
		if err != nil {
			return fmt.Errorf("-domain-address %q is not an IP address", raw)
		}
		c.DomainAddresses = append(c.DomainAddresses, addr)
	}
	return nil
}

// DomainPolicy is which custom domains may be claimed, or nil when domains
// are off: the policy needs -sites-url to keep the sites' own hosts out.
func (c *Config) DomainPolicy() *domains.Policy {
	if c.SitesURL == nil {
		return nil
	}
	p := &domains.Policy{EditorHost: c.PublicURL.Hostname(), AllowSameSite: c.AllowSameSiteSites}
	for _, origin := range []string{c.PublicURL.String(), c.SitesURL.String(), c.HostURL, c.AssetsURL} {
		if u, err := url.Parse(origin); err == nil && u.Hostname() != "" {
			p.PlatformHosts = append(p.PlatformHosts, strings.TrimSuffix(u.Hostname(), "."))
		}
	}
	return p
}

func (c *Config) setLimits(maxDocumentMB, quotaMB, maxProjects int) error {
	if maxDocumentMB < 1 || maxDocumentMB > 64 || quotaMB < 1 || maxProjects < 1 || c.DBMaxConns < 1 {
		return errors.New("-max-document-mb must be 1 to 64, and -quota-mb, -max-projects and -db-max-conns positive")
	}
	c.Limits.MaxDocumentBytes = int64(maxDocumentMB) << 20
	c.Limits.QuotaBytes = int64(quotaMB) << 20
	c.Limits.MaxProjects = maxProjects
	return nil
}

func (c *Config) setProxies(values []string) error {
	for _, v := range values {
		for part := range strings.SplitSeq(v, ",") {
			if part = strings.TrimSpace(part); part == "" {
				continue
			}
			p, err := netip.ParsePrefix(part)
			if err != nil {
				return fmt.Errorf("-trusted-proxy %q is not a CIDR", part)
			}
			c.TrustedProxies = append(c.TrustedProxies, p.Masked())
		}
	}
	return nil
}

func (c *Config) checkChoices() error {
	var errs []error
	switch c.Signup {
	case SignupOpen, SignupInvite, SignupClosed:
	default:
		errs = append(errs, fmt.Errorf("-signup %q must be open, invite or closed", c.Signup))
	}
	if c.LogFormat != "json" && c.LogFormat != "text" {
		errs = append(errs, fmt.Errorf("-log-format %q must be json or text", c.LogFormat))
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		errs = append(errs, fmt.Errorf("-log-level %q must be debug, info, warn or error", c.LogLevel))
	}
	return errors.Join(errs...)
}

func (c *Config) readSecrets(getenv func(string) string) error {
	c.DatabaseURL = getenv(EnvDatabaseURL)
	if c.DatabaseURL == "" {
		c.DatabaseURL = DefaultDatabaseURL
	}
	c.MetricsToken = getenv(EnvMetricsToken)
	c.HostToken = getenv(EnvHostToken)
	secret, err := readSecret(getenv)
	if err != nil {
		return err
	}
	c.Secret = secret
	if file := getenv(EnvSigningKeyFile); file != "" {
		data, err := os.ReadFile(file)
		if err == nil {
			c.SigningKey, err = tokens.ParsePrivateKey(data)
		}
		if err != nil {
			return fmt.Errorf("$%s: %w", EnvSigningKeyFile, err)
		}
	}
	return nil
}

// readPublishKeys reads -publish-keys, refusing the active key in it: it is
// listed already, and would be listed twice.
func (c *Config) readPublishKeys(file string) error {
	if file == "" {
		return nil
	}
	data, err := os.ReadFile(file)
	if err == nil {
		c.PublishKeys, err = tokens.ParseKeyList(data)
	}
	if err != nil {
		return fmt.Errorf("-publish-keys: %w", err)
	}
	if c.SigningKey == nil {
		return nil
	}
	active := tokens.NewSigner(c.SigningKey).Kid()
	if slices.ContainsFunc(c.PublishKeys, func(k tokens.PublicKey) bool { return k.Kid == active }) {
		return fmt.Errorf("-publish-keys lists the active signing key %s, which /deploy-keys lists already", active)
	}
	return nil
}

// readSecret decodes PB_API_SECRET, or the file PB_API_SECRET_FILE names: 32
// bytes as 64 hex digits or in base64.
func readSecret(getenv func(string) string) ([]byte, error) {
	value, file := getenv(EnvSecret), getenv(EnvSecretFile)
	switch {
	case value != "" && file != "":
		return nil, fmt.Errorf("set $%s or $%s, not both", EnvSecret, EnvSecretFile)
	case file != "":
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, fmt.Errorf("$%s: %w", EnvSecretFile, err)
		}
		value = strings.TrimSpace(string(data))
	case value == "":
		return nil, fmt.Errorf("$%s (or $%s) is required: %d random bytes as hex or base64, e.g. from `openssl rand -hex %d`",
			EnvSecret, EnvSecretFile, SecretSize, SecretSize)
	}
	if secret, err := DecodeSecret(value); err == nil {
		return secret, nil
	}
	// The value itself stays out of the message: it is a secret even when malformed.
	return nil, fmt.Errorf("$%s must be %d bytes as 64 hex digits or base64", EnvSecret, SecretSize)
}

// DecodeSecret reads a 32-byte secret written as hex or base64.
func DecodeSecret(s string) ([]byte, error) {
	for _, decode := range []func(string) ([]byte, error){
		hex.DecodeString, base64.StdEncoding.DecodeString, base64.RawStdEncoding.DecodeString,
		base64.URLEncoding.DecodeString, base64.RawURLEncoding.DecodeString,
	} {
		if b, err := decode(s); err == nil && len(b) == SecretSize {
			return b, nil
		}
	}
	return nil, errors.New("not a 32-byte secret")
}

// parseOrigin parses scheme://host[:port] with nothing after it, and returns
// it lowercased, as browsers send it in Origin.
func parseOrigin(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil {
		return nil, fmt.Errorf("%q is not a URL", raw)
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Path != "" || u.RawQuery != "" ||
		u.Fragment != "" || u.User != nil {
		return nil, fmt.Errorf("%q must be an origin: http(s)://host[:port] with no path", raw)
	}
	// Browsers send Origin with the punycode form of a host, and the
	// same-site guard compares registrable domains as ASCII, so a Unicode
	// host would match nothing and could slip past the guard.
	for _, r := range u.Host {
		if r >= 0x80 {
			return nil, fmt.Errorf("%q has a non-ASCII host: use its punycode form (xn--...)", raw)
		}
	}
	u.Host = strings.ToLower(u.Host)
	return &url.URL{Scheme: u.Scheme, Host: u.Host}, nil
}

// CheckServiceURL checks the address pb-api reaches another service at, for
// its garbage collection: https://, or plain http:// only on the deployment's
// own network (a name without a dot, such as compose's pb-host, or a loopback
// or private address), since the request carries a bearer token.
func CheckServiceURL(flag, raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("%s %q must be an http:// or https:// address", flag, raw)
	}
	if u.Scheme == "http" && !isInternalHost(u.Hostname()) {
		return fmt.Errorf("%s %q: plain http only reaches a service on the deployment's own network "+
			"(a name without a dot, or a loopback or private address); use https://", flag, raw)
	}
	return nil
}

func isInternalHost(host string) bool {
	if isLoopbackHost(host) {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.IsPrivate()
	}
	return host != "" && !strings.Contains(host, ".")
}

func isLoopbackHost(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

// CookieSecure reports whether the session cookie is the __Host- Secure one.
// Only -dev with an http:// localhost public URL uses a plain cookie.
func (c *Config) CookieSecure() bool { return c.PublicURL.Scheme == "https" }

// listFlag collects a repeatable flag.
type listFlag []string

func (l *listFlag) String() string     { return strings.Join(*l, ",") }
func (l *listFlag) Set(v string) error { *l = append(*l, v); return nil }

// AssetsGC is the asset garbage collection's settings.
type AssetsGC struct {
	// Mode is assetgc.ModeOff, ModeDryRun or ModeOn.
	Mode  string
	Every time.Duration
	// AssetsURL and HostURL are pb-assets' and pb-host's addresses as pb-api reaches them.
	AssetsURL, HostURL string
	// Missing says why a dry run cannot run ("" when it can): it is skipped,
	// where -assets-gc on refuses to start.
	Missing string
}

func (c *Config) setAssetsGC(mode string, every time.Duration, assets, host string) error {
	if mode != assetgc.ModeOff && mode != assetgc.ModeDryRun && mode != assetgc.ModeOn {
		return fmt.Errorf("-assets-gc %q must be off, dry-run or on", mode)
	}
	if every < time.Minute {
		return fmt.Errorf("-assets-gc-every %s is shorter than a minute", every)
	}
	c.AssetsGC = AssetsGC{Mode: mode, Every: every, AssetsURL: cmp.Or(assets, c.AssetsURL), HostURL: cmp.Or(host, c.HostURL)}
	for flag, raw := range map[string]string{"-assets-gc-assets-url": assets, "-assets-gc-host-url": host} {
		if raw != "" {
			if err := CheckServiceURL(flag, raw); err != nil {
				return err
			}
		}
	}
	switch {
	case c.AssetsGC.AssetsURL == "":
		c.AssetsGC.Missing = "no -assets-url"
	case c.SigningKey == nil:
		c.AssetsGC.Missing = "no signing key ($" + EnvSigningKeyFile + ")"
	case c.AssetsGC.HostURL != "" && c.HostToken == "":
		c.AssetsGC.Missing = "-host-url without $" + EnvHostToken + ", which pb-host's linked files need"
	}
	if mode == assetgc.ModeOn && c.AssetsGC.Missing != "" {
		return fmt.Errorf("-assets-gc on: %s", c.AssetsGC.Missing)
	}
	return nil
}
