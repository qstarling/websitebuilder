// Package observe is what the service reports about itself: Prometheus
// metrics in the text exposition format, and request IDs.
//
// The metrics are written by hand rather than with the Prometheus client
// library. The service needs counters, gauges read at scrape time and one
// kind of histogram, which fit in this file, while the client library would
// add a dozen modules (protobuf among them) to a service that keeps its
// dependencies to the image and model code it cannot do without.
package observe

import (
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultBuckets are latency buckets in seconds, from a cached file (about a
// millisecond) to a large model (tens of seconds).
var DefaultBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120}

// Registry holds a service's metrics and writes them for a scrape. It is
// safe for concurrent use.
type Registry struct {
	mu      sync.Mutex
	metrics []metric
}

type metric interface {
	name() string
	write(w io.Writer)
}

func (r *Registry) add(m metric) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.metrics = append(r.metrics, m)
}

// WriteText writes every metric in the Prometheus text format, version 0.0.4,
// sorted by name.
func (r *Registry) WriteText(w io.Writer) {
	r.mu.Lock()
	metrics := slices.Clone(r.metrics)
	r.mu.Unlock()
	slices.SortFunc(metrics, func(a, b metric) int { return strings.Compare(a.name(), b.name()) })
	for _, m := range metrics {
		m.write(w)
	}
}

// ContentType is the media type of WriteText's output.
const ContentType = "text/plain; version=0.0.4; charset=utf-8"

type desc struct {
	metricName, help string
	labels           []string
}

func (d desc) name() string { return d.metricName }

func (d desc) header(w io.Writer, kind string) {
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n", d.metricName, escapeHelp(d.help), d.metricName, kind)
}

// labelKey joins label values into a map key; \xff cannot appear in UTF-8.
func labelKey(values []string) string { return strings.Join(values, "\xff") }

// labelText is `{a="x",b="y"}` for names and values, plus extra pairs.
func labelText(names, values []string, extra ...string) string {
	if len(names) == 0 && len(extra) == 0 {
		return ""
	}
	parts := make([]string, 0, len(names)+len(extra)/2)
	for i, n := range names {
		parts = append(parts, n+`="`+escapeLabel(values[i])+`"`)
	}
	for i := 0; i+1 < len(extra); i += 2 {
		parts = append(parts, extra[i]+`="`+escapeLabel(extra[i+1])+`"`)
	}
	return "{" + strings.Join(parts, ",") + "}"
}

var (
	labelEscaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)
	helpEscaper  = strings.NewReplacer(`\`, `\\`, "\n", `\n`)
)

func escapeLabel(s string) string { return labelEscaper.Replace(s) }
func escapeHelp(s string) string  { return helpEscaper.Replace(s) }

func formatFloat(v float64) string {
	switch {
	case math.IsInf(v, 1):
		return "+Inf"
	case math.IsInf(v, -1):
		return "-Inf"
	case math.IsNaN(v):
		return "NaN"
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

// sortedKeys returns m's keys in order, so a scrape is stable.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// CounterVec counts events by label values.
type CounterVec struct {
	desc
	mu     sync.Mutex
	values map[string]float64
	labels map[string][]string
}

// NewCounterVec registers a counter with the given label names.
func (r *Registry) NewCounterVec(name, help string, labels ...string) *CounterVec {
	c := &CounterVec{desc: desc{name, help, labels}, values: map[string]float64{}, labels: map[string][]string{}}
	r.add(c)
	return c
}

// Inc adds one for the label values, given in the order of the label names.
func (c *CounterVec) Inc(values ...string) {
	key := labelKey(values)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.values[key]++
	c.labels[key] = values
}

func (c *CounterVec) write(w io.Writer) {
	c.header(w, "counter")
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range sortedKeys(c.values) {
		fmt.Fprintf(w, "%s%s %s\n", c.metricName, labelText(c.desc.labels, c.labels[key]), formatFloat(c.values[key]))
	}
}

// HistogramVec observes values (durations, in seconds) into buckets, by label values.
type HistogramVec struct {
	desc
	buckets []float64
	mu      sync.Mutex
	series  map[string]*histogram
}

type histogram struct {
	labels []string
	counts []uint64 // per bucket, not cumulative; the last is +Inf
	sum    float64
	count  uint64
}

// NewHistogramVec registers a histogram with the given upper bounds (sorted)
// and label names.
func (r *Registry) NewHistogramVec(name, help string, buckets []float64, labels ...string) *HistogramVec {
	h := &HistogramVec{desc: desc{name, help, labels}, buckets: buckets, series: map[string]*histogram{}}
	r.add(h)
	return h
}

// Observe records v for the label values.
func (h *HistogramVec) Observe(v float64, values ...string) {
	key := labelKey(values)
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.series[key]
	if s == nil {
		s = &histogram{labels: values, counts: make([]uint64, len(h.buckets)+1)}
		h.series[key] = s
	}
	i, _ := slices.BinarySearch(h.buckets, v)
	s.counts[i]++
	s.sum += v
	s.count++
}

// ObserveSince records the seconds since start.
func (h *HistogramVec) ObserveSince(start time.Time, values ...string) {
	h.Observe(time.Since(start).Seconds(), values...)
}

func (h *HistogramVec) write(w io.Writer) {
	h.header(w, "histogram")
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, key := range sortedKeys(h.series) {
		s := h.series[key]
		var cumulative uint64
		for i, count := range s.counts {
			cumulative += count
			le := math.Inf(1)
			if i < len(h.buckets) {
				le = h.buckets[i]
			}
			fmt.Fprintf(w, "%s_bucket%s %d\n", h.metricName, labelText(h.desc.labels, s.labels, "le", formatFloat(le)), cumulative)
		}
		fmt.Fprintf(w, "%s_sum%s %s\n", h.metricName, labelText(h.desc.labels, s.labels), formatFloat(s.sum))
		fmt.Fprintf(w, "%s_count%s %d\n", h.metricName, labelText(h.desc.labels, s.labels), s.count)
	}
}

// gaugeFunc is a gauge, or a counter kept elsewhere, read when scraped, so it never goes stale.
type gaugeFunc struct {
	desc
	kind string
	read func() float64
}

// NewGaugeFunc registers a gauge whose value is read at every scrape.
func (r *Registry) NewGaugeFunc(name, help string, read func() float64) {
	r.add(&gaugeFunc{desc: desc{metricName: name, help: help}, kind: "gauge", read: read})
}

// NewCounterFunc registers a counter kept elsewhere, read at every scrape.
func (r *Registry) NewCounterFunc(name, help string, read func() float64) {
	r.add(&gaugeFunc{desc: desc{metricName: name, help: help}, kind: "counter", read: read})
}

func (g *gaugeFunc) write(w io.Writer) {
	g.header(w, g.kind)
	fmt.Fprintf(w, "%s %s\n", g.metricName, formatFloat(g.read()))
}

// info is a gauge that is always 1, whose labels say something about the service.
type info struct {
	desc
	pairs []string
}

// NewInfo registers a gauge of 1 with labels, given as name, value, name, value….
func (r *Registry) NewInfo(name, help string, pairs ...string) {
	r.add(&info{desc: desc{metricName: name, help: help}, pairs: pairs})
}

func (i *info) write(w io.Writer) {
	i.header(w, "gauge")
	fmt.Fprintf(w, "%s%s 1\n", i.metricName, labelText(nil, nil, i.pairs...))
}
