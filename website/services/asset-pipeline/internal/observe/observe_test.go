package observe

import (
	"context"
	"strings"
	"testing"
)

func TestWriteText(t *testing.T) {
	r := &Registry{}
	requests := r.NewCounterVec("t_requests_total", "Requests.", "route", "status")
	latency := r.NewHistogramVec("t_latency_seconds", "Latency\nin seconds.", []float64{0.1, 1}, "route")
	r.NewGaugeFunc("t_queue", "Queue depth.", func() float64 { return 3 })
	requests.Inc("GET /files/{name}", "200")
	requests.Inc("GET /files/{name}", "200")
	requests.Inc(`odd"route\`, "404")
	latency.Observe(0.05, "a")
	latency.Observe(0.1, "a")
	latency.Observe(5, "a")

	var out strings.Builder
	r.WriteText(&out)
	want := `# HELP t_latency_seconds Latency\nin seconds.
# TYPE t_latency_seconds histogram
t_latency_seconds_bucket{route="a",le="0.1"} 2
t_latency_seconds_bucket{route="a",le="1"} 2
t_latency_seconds_bucket{route="a",le="+Inf"} 3
t_latency_seconds_sum{route="a"} 5.15
t_latency_seconds_count{route="a"} 3
# HELP t_queue Queue depth.
# TYPE t_queue gauge
t_queue 3
# HELP t_requests_total Requests.
# TYPE t_requests_total counter
t_requests_total{route="GET /files/{name}",status="200"} 2
t_requests_total{route="odd\"route\\",status="404"} 1
`
	if out.String() != want {
		t.Errorf("got\n%s\nwant\n%s", out.String(), want)
	}
}

func TestWriteTextEscapes(t *testing.T) {
	r := &Registry{}
	// A real newline and the two characters `\` `n` must come out different: `\n` and `\\n`.
	c := r.NewCounterVec("t_total", "C:\\dir\\n and \"quoted\"\nnext line.", "value")
	c.Inc("back\\slash \"quote\" new\nline literal\\n end\\")
	c.Inc(`\"`)

	var out strings.Builder
	r.WriteText(&out)
	want := `# HELP t_total C:\\dir\\n and "quoted"\nnext line.
# TYPE t_total counter
t_total{value="\\\""} 1
t_total{value="back\\slash \"quote\" new\nline literal\\n end\\"} 1
`
	if out.String() != want {
		t.Errorf("got\n%s\nwant\n%s", out.String(), want)
	}
}

func TestRequestID(t *testing.T) {
	for _, id := range []string{"abc-123", "req_1.2:3/4", strings.Repeat("a", 128)} {
		if got := RequestID(id); got != id {
			t.Errorf("RequestID(%q) = %q, want it kept", id, got)
		}
	}
	for _, id := range []string{"", "has space", "new\nline", "quote\"", strings.Repeat("a", 129), "é"} {
		got := RequestID(id)
		if got == id || len(got) != 32 || !validRequestID(got) {
			t.Errorf("RequestID(%q) = %q, want a new ID", id, got)
		}
	}
	if newRequestID() == newRequestID() {
		t.Error("two new IDs are the same")
	}
	ctx := WithRequestID(context.Background(), "x1")
	if RequestIDFrom(ctx) != "x1" || RequestIDFrom(context.Background()) != "" {
		t.Error("the context does not carry the ID")
	}
}
