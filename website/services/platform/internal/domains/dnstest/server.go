// Package dnstest is a DNS server on 127.0.0.1 for tests, so the real
// resolver's path is tested without a network: it answers TXT queries with
// the records a test sets, NXDOMAIN for any other name, and SERVFAIL or
// nothing at all for the names a test makes fail.
package dnstest

import (
	"net"
	"strings"
	"sync"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

// Failure is how a name's queries fail.
type Failure int

const (
	// ServFail answers SERVFAIL.
	ServFail Failure = iota + 1
	// Drop answers nothing, so the query times out.
	Drop
)

// Server answers DNS queries over UDP at Addr until its test ends.
type Server struct {
	Addr string
	conn net.PacketConn

	mu       sync.Mutex
	txt      map[string][]string
	failures map[string]Failure
}

// Start starts a server, stopped when t ends.
func Start(t testing.TB) *Server {
	t.Helper()
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Addr: conn.LocalAddr().String(), conn: conn, txt: map[string][]string{}, failures: map[string]Failure{}}
	t.Cleanup(func() { conn.Close() })
	go s.serve()
	return s
}

// SetTXT sets name's TXT records; none leaves the name with no TXT record.
func (s *Server) SetTXT(name string, values ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.txt[key(name)] = values
}

// Fail makes name's queries fail.
func (s *Server) Fail(name string, f Failure) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failures[key(name)] = f
}

func key(name string) string { return strings.TrimSuffix(strings.ToLower(name), ".") }

func (s *Server) serve() {
	buf := make([]byte, 1232)
	for {
		n, from, err := s.conn.ReadFrom(buf)
		if err != nil {
			return
		}
		if reply, ok := s.answer(buf[:n]); ok {
			_, _ = s.conn.WriteTo(reply, from)
		}
	}
}

// answer is the reply to a query, or false for none.
func (s *Server) answer(query []byte) ([]byte, bool) {
	var p dnsmessage.Parser
	h, err := p.Start(query)
	if err != nil {
		return nil, false
	}
	q, err := p.Question()
	if err != nil {
		return nil, false
	}
	s.mu.Lock()
	records, known := s.txt[key(q.Name.String())]
	failure := s.failures[key(q.Name.String())]
	s.mu.Unlock()
	reply := dnsmessage.Header{ID: h.ID, Response: true, Authoritative: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true}
	switch {
	case failure == Drop:
		return nil, false
	case failure == ServFail:
		reply.RCode = dnsmessage.RCodeServerFailure
	case !known:
		reply.RCode = dnsmessage.RCodeNameError
	}
	b := dnsmessage.NewBuilder(nil, reply)
	_ = b.StartQuestions()
	_ = b.Question(q)
	_ = b.StartAnswers()
	if reply.RCode == dnsmessage.RCodeSuccess && q.Type == dnsmessage.TypeTXT {
		for _, v := range records {
			rh := dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeTXT, Class: dnsmessage.ClassINET, TTL: 60}
			_ = b.TXTResource(rh, dnsmessage.TXTResource{TXT: []string{v}})
		}
	}
	out, err := b.Finish()
	return out, err == nil
}
