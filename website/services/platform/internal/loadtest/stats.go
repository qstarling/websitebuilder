package loadtest

import (
	"fmt"
	"io"
	"maps"
	"slices"
	"sync"
	"time"
)

// RouteStats is one route's requests: how many, how long, and their statuses.
type RouteStats struct {
	Route         string
	Count         int
	P50, P95, P99 time.Duration
	// Statuses counts the answers by HTTP status (0 for a request that got none).
	Statuses map[int]int
}

// stats collects every request's latency and status, by route.
type stats struct {
	mu       sync.Mutex
	latency  map[string][]time.Duration
	statuses map[string]map[int]int
}

func newStats() *stats {
	return &stats{latency: map[string][]time.Duration{}, statuses: map[string]map[int]int{}}
}

func (s *stats) record(route string, status int, took time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.latency[route] = append(s.latency[route], took)
	if s.statuses[route] == nil {
		s.statuses[route] = map[int]int{}
	}
	s.statuses[route][status]++
}

// routes is the statistics of every route, by name.
func (s *stats) routes() []RouteStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []RouteStats
	for _, route := range slices.Sorted(maps.Keys(s.latency)) {
		d := slices.Clone(s.latency[route])
		slices.Sort(d)
		out = append(out, RouteStats{
			Route: route, Count: len(d), P50: quantile(d, 0.50), P95: quantile(d, 0.95), P99: quantile(d, 0.99),
			Statuses: maps.Clone(s.statuses[route]),
		})
	}
	return out
}

// quantile is the q-quantile of sorted durations (nearest rank).
func quantile(sorted []time.Duration, q float64) time.Duration {
	if len(sorted) == 0 {
		return 0
	}
	return sorted[int(q*float64(len(sorted)-1)+0.5)]
}

// Count is how many answers had a status for which match is true, over every route.
func (r Result) Count(match func(status int) bool) int {
	n := 0
	for _, rs := range r.Routes {
		for status, c := range rs.Statuses {
			if match(status) {
				n += c
			}
		}
	}
	return n
}

// Write prints the result as a table: a row per route, then the totals.
func (r Result) Write(w io.Writer) {
	fmt.Fprintf(w, "%-16s %7s %9s %9s %9s  %s\n", "route", "count", "p50", "p95", "p99", "statuses")
	for _, rs := range r.Routes {
		fmt.Fprintf(w, "%-16s %7d %9s %9s %9s  %s\n", rs.Route, rs.Count, ms(rs.P50), ms(rs.P95), ms(rs.P99), statusList(rs.Statuses))
	}
	fmt.Fprintf(w, "%d users in %s: %d pushes, %d 4xx (%d of them 429), %d 5xx, %d failed requests\n",
		len(r.Users), r.Elapsed.Round(time.Second), r.Pushes(), r.Count(between(400, 499)),
		r.Count(func(s int) bool { return s == 429 }), r.Count(between(500, 599)), r.Count(func(s int) bool { return s == 0 }))
}

func between(lo, hi int) func(int) bool { return func(s int) bool { return s >= lo && s <= hi } }

func ms(d time.Duration) string { return fmt.Sprintf("%.1fms", float64(d)/float64(time.Millisecond)) }

func statusList(m map[int]int) string {
	out := ""
	for _, status := range slices.Sorted(maps.Keys(m)) {
		out += fmt.Sprintf("%d×%d ", status, m[status])
	}
	return out
}
