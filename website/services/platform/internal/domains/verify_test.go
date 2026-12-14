package domains

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains/dnstest"
)

// fakeResolver answers from records, failing with errs. It refuses a
// relative name, which a resolver would also try under its search domains.
type fakeResolver struct {
	records map[string][]string
	errs    map[string]error
}

func (f fakeResolver) LookupTXT(_ context.Context, name string) ([]string, error) {
	name, absolute := strings.CutSuffix(name, ".")
	if !absolute {
		return nil, errors.New("relative name " + name)
	}
	if err := f.errs[name]; err != nil {
		return nil, err
	}
	return f.records[name], nil
}

func TestRecord(t *testing.T) {
	if got := RecordName("www.example.com"); got != "_pb-verify.www.example.com" {
		t.Errorf("name %q", got)
	}
	token := NewToken()
	if len(token) != 26 || NewToken() == token {
		t.Errorf("token %q", token)
	}
	if got := RecordValue(token); got != "pb-verify="+token {
		t.Errorf("value %q", got)
	}
}

func TestCheck(t *testing.T) {
	const token = "abcdefghijklmnopqrstuvwxyz"
	value := RecordValue(token)
	v := NewVerifier(fakeResolver{
		records: map[string][]string{
			"_pb-verify.ok.example":    {"v=spf1 -all", value},
			"_pb-verify.other.example": {"pb-verify=someone-else", value + " "},
			"_pb-verify.empty.example": nil,
		},
		errs: map[string]error{
			"_pb-verify.nx.example":       &net.DNSError{Err: "no such host", IsNotFound: true},
			"_pb-verify.servfail.example": &net.DNSError{Err: "server misbehaving", IsTemporary: true},
			"_pb-verify.timeout.example":  &net.DNSError{Err: "i/o timeout", IsTimeout: true},
			"_pb-verify.odd.example":      errors.New("something else"),
		},
	})
	for domain, want := range map[string]Outcome{
		"ok.example":       {OK: true, Definite: true},
		"other.example":    {Definite: true, Problem: ProblemTXTMismatch},
		"empty.example":    {Definite: true, Problem: ProblemTXTMissing},
		"nx.example":       {Definite: true, Problem: ProblemTXTMissing},
		"servfail.example": {Problem: ProblemDNSUnavailable},
		"timeout.example":  {Problem: ProblemDNSUnavailable},
		"odd.example":      {Problem: ProblemDNSUnavailable},
	} {
		if got := v.Check(context.Background(), domain, token); got != want {
			t.Errorf("%s: %+v, want %+v", domain, got, want)
		}
	}
}

// blockingResolver counts the lookups running at once, which wait for release.
type blockingResolver struct {
	mu            sync.Mutex
	running, most int
	release       chan struct{}
}

func (b *blockingResolver) LookupTXT(context.Context, string) ([]string, error) {
	b.mu.Lock()
	b.running++
	b.most = max(b.most, b.running)
	b.mu.Unlock()
	<-b.release
	b.mu.Lock()
	b.running--
	b.mu.Unlock()
	return nil, nil
}

func (b *blockingResolver) runningNow() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.running
}

func TestCheckLimitsConcurrentLookups(t *testing.T) {
	r := &blockingResolver{release: make(chan struct{})}
	v := NewVerifier(r)
	done := make(chan Outcome)
	for range MaxLookups + 4 {
		go func() { done <- v.Check(context.Background(), "a.example", "t") }()
	}
	for r.runningNow() < MaxLookups {
		time.Sleep(time.Millisecond)
	}
	// One more waits for a turn, and gives up when its context ends.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if got := v.Check(ctx, "a.example", "t"); got.Problem != ProblemDNSUnavailable {
		t.Errorf("waiting check: %+v", got)
	}
	close(r.release)
	for range MaxLookups + 4 {
		<-done
	}
	if r.most != MaxLookups {
		t.Errorf("%d lookups at once, want %d", r.most, MaxLookups)
	}
}

// The real resolver's path, against a DNS server on 127.0.0.1.
func TestCheckWithResolver(t *testing.T) {
	dns := dnstest.Start(t)
	token := NewToken()
	dns.SetTXT(RecordName("ok.example.com"), "unrelated", RecordValue(token))
	dns.SetTXT(RecordName("wrong.example.com"), RecordValue(NewToken()))
	dns.SetTXT(RecordName("none.example.com"))
	dns.Fail(RecordName("broken.example.com"), dnstest.ServFail)
	dns.Fail(RecordName("silent.example.com"), dnstest.Drop)
	v := NewVerifier(NewResolver(dns.Addr))
	for domain, want := range map[string]Outcome{
		"ok.example.com":      {OK: true, Definite: true},
		"wrong.example.com":   {Definite: true, Problem: ProblemTXTMismatch},
		"none.example.com":    {Definite: true, Problem: ProblemTXTMissing},
		"missing.example.com": {Definite: true, Problem: ProblemTXTMissing},
		"broken.example.com":  {Problem: ProblemDNSUnavailable},
		"silent.example.com":  {Problem: ProblemDNSUnavailable},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		if got := v.Check(ctx, domain, token); got != want {
			t.Errorf("%s: %+v, want %+v", domain, got, want)
		}
		cancel()
	}
}
