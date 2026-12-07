// Package ratelimit is per-node token buckets, one per client key (an IP,
// a username, a user, a project) in each named bucket. Each bucket keeps at
// most MaxKeys keys, forgetting the least recently used, so a client cycling
// through keys costs bounded memory. Forgetting a key refills its bucket;
// that only ever favours a client holding many keys, which a per-key limit
// cannot stop anyway. With several nodes each enforces the limit alone.
package ratelimit

import (
	"container/list"
	"math"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
)

// Bucket names, also the rate_limited_total metric's label.
const (
	Register    = "register"
	Login       = "login"
	RecoverIP   = "recover-ip"
	RecoverUser = "recover-username"
	User        = "user"
	ProjectPush = "project-push"
	// DeployToken and UploadToken are per user; CLILogin and CLIPoll per IP.
	DeployToken = "deploy-token"
	UploadToken = "upload-token"
	CLILogin    = "cli-login"
	CLIPoll     = "cli-poll"
	// CLICode limits guesses at user codes, per IP and per user.
	CLICode = "cli-code"
)

// DefaultKeys is how many keys a bucket remembers by default.
const DefaultKeys = 10000

// minRetryWait is the shortest Retry-After given, in whole seconds as HTTP has them.
const minRetryWait = time.Second

// Config sets the buckets' rates.
type Config struct {
	Limits config.Limits
	// MaxKeys bounds each bucket's keys (default DefaultKeys).
	MaxKeys int
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// Limits holds the buckets. It is safe for concurrent use.
type Limits struct {
	buckets map[string]*bucket
	now     func() time.Time
}

// New makes the buckets.
func New(cfg Config) *Limits {
	if cfg.MaxKeys <= 0 {
		cfg.MaxKeys = DefaultKeys
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	l := cfg.Limits
	rates := map[string]config.Rate{
		Register:    l.RegisterPerIP,
		Login:       l.LoginPerIP,
		RecoverIP:   l.RecoverPerIP,
		RecoverUser: l.RecoverPerUsername,
		User:        l.PerUser,
		ProjectPush: l.PushesPerProject,
		DeployToken: l.DeployTokensPerUser,
		UploadToken: l.UploadTokensPerUser,
		CLILogin:    l.CLILoginPerIP,
		CLIPoll:     l.CLIPollPerIP,
		CLICode:     l.CLICodeLookups,
	}
	out := &Limits{buckets: map[string]*bucket{}, now: cfg.Now}
	for name, r := range rates {
		out.buckets[name] = newBucket(r, cfg.MaxKeys)
	}
	return out
}

// Allow takes a token from key's bucket. When there is none it returns
// false and how long until there will be.
func (l *Limits) Allow(name, key string) (bool, time.Duration) {
	b, ok := l.buckets[name]
	if !ok {
		panic("ratelimit: unknown bucket " + name)
	}
	return b.allow(key, l.now())
}

type bucket struct {
	limit rate.Limit
	burst int
	max   int

	mu    sync.Mutex
	keys  map[string]*list.Element
	order *list.List // front: most recently used
}

type entry struct {
	key     string
	limiter *rate.Limiter
}

func newBucket(r config.Rate, maxKeys int) *bucket {
	limit := rate.Inf
	if r.N > 0 && r.Per > 0 {
		limit = rate.Every(r.Per / time.Duration(r.N))
	}
	return &bucket{limit: limit, burst: max(r.N, 1), max: maxKeys, keys: map[string]*list.Element{}, order: list.New()}
}

func (b *bucket) allow(key string, now time.Time) (bool, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	lim := b.limiter(key)
	r := lim.ReserveN(now, 1)
	if !r.OK() {
		return false, time.Duration(math.MaxInt64)
	}
	if wait := r.DelayFrom(now); wait > 0 {
		r.CancelAt(now)
		return false, max(wait, minRetryWait)
	}
	return true, 0
}

// limiter is key's limiter, made or moved to the front of the LRU list.
func (b *bucket) limiter(key string) *rate.Limiter {
	if el, ok := b.keys[key]; ok {
		b.order.MoveToFront(el)
		return el.Value.(*entry).limiter
	}
	if b.order.Len() >= b.max {
		oldest := b.order.Back()
		b.order.Remove(oldest)
		delete(b.keys, oldest.Value.(*entry).key)
	}
	e := &entry{key: key, limiter: rate.NewLimiter(b.limit, b.burst)}
	b.keys[key] = b.order.PushFront(e)
	return e.limiter
}
