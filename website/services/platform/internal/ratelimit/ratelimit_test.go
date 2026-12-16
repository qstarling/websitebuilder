package ratelimit

import (
	"fmt"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
)

func TestBuckets(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	limits := config.DefaultLimits()
	l := New(Config{Limits: limits, MaxKeys: 3, Now: func() time.Time { return now }})

	// Five registrations an hour per IP: the sixth waits about 12 minutes.
	for i := range 5 {
		if ok, _ := l.Allow(Register, "192.0.2.1"); !ok {
			t.Fatalf("registration %d refused", i+1)
		}
	}
	ok, wait := l.Allow(Register, "192.0.2.1")
	if ok || wait < 11*time.Minute || wait > 13*time.Minute {
		t.Errorf("sixth: %v, wait %v", ok, wait)
	}
	// Another key has its own bucket; time refills this one.
	if ok, _ := l.Allow(Register, "192.0.2.2"); !ok {
		t.Error("another IP was refused")
	}
	now = now.Add(12 * time.Minute)
	if ok, _ := l.Allow(Register, "192.0.2.1"); !ok {
		t.Error("not refilled")
	}
	// A refused request does not use up a token.
	if ok, _ := l.Allow(Register, "192.0.2.1"); ok {
		t.Error("allowed past the limit")
	}
	now = now.Add(12 * time.Minute)
	if ok, _ := l.Allow(Register, "192.0.2.1"); !ok {
		t.Error("refusals consumed tokens")
	}
}

func TestKeysAreBounded(t *testing.T) {
	now := time.Now()
	l := New(Config{Limits: config.DefaultLimits(), MaxKeys: 3, Now: func() time.Time { return now }})
	for i := range 100 {
		l.Allow(User, fmt.Sprint(i))
	}
	b := l.buckets[User]
	if len(b.keys) != 3 || b.order.Len() != 3 {
		t.Errorf("%d keys kept", len(b.keys))
	}
	if _, ok := b.keys["99"]; !ok {
		t.Error("the newest key was dropped")
	}
}

func TestEveryBucketExists(t *testing.T) {
	l := New(Config{Limits: config.DefaultLimits()})
	names := []string{Register, Login, RecoverIP, RecoverUser, User, ProjectPush, DeployToken, UploadToken, CLILogin, CLIPoll, CLICode, Domain, SiteMember}
	limits := config.DefaultLimits()
	if len(limits.Buckets()) != len(names) {
		t.Errorf("config has %d buckets, ratelimit %d names", len(limits.Buckets()), len(names))
	}
	for _, name := range names {
		if ok, _ := l.Allow(name, "k"); !ok {
			t.Errorf("%s refused its first request", name)
		}
	}
	defer func() {
		if recover() == nil {
			t.Error("an unknown bucket did not panic")
		}
	}()
	l.Allow("nonsense", "k")
}
