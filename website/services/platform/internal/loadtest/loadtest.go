// Package loadtest drives pb-api the way editors do: each virtual user signs
// up with a software passkey (softauthn), creates a project, then pushes
// autosaves, reading the document, paging through the history and, when
// asked, getting deploy tokens between them. TestLoadSmoke runs it in CI
// against an in-process server on both databases; cmd/pb-load runs it
// against a running one.
package loadtest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// Target is the server: its URL, the browser origin its users come from
// (its -public-url), and the client to reach it with.
type Target struct {
	BaseURL string // e.g. https://builder.example.com, without /api/v1
	Origin  string
	Client  *http.Client
}

// Scenario is the load.
type Scenario struct {
	Users    int
	Duration time.Duration
	// PushEvery is the pause between a user's pushes (0: none).
	PushEvery time.Duration
	// DocBytes is about the size of each pushed document.
	DocBytes int
	// Invite is an invite code for servers with -signup invite; one code
	// signs up one user, so it suits Users: 1.
	Invite string
	// DeployTokens has each user create a site and get a deploy token for
	// it every 20th push (the server needs a signing key and -host-url).
	DeployTokens bool
}

// UserResult is what one virtual user did.
type UserResult struct {
	ProjectID string
	// Pushes is the pushes that made a revision; Revisions is the
	// revisions the project lists at the end, its first one included.
	Pushes, Revisions int
	// HeadMoved counts 412 head-moved answers, which one user alone never causes.
	HeadMoved int
	// Err is why the user stopped early, if it did.
	Err error
}

// Result is the run's measurements.
type Result struct {
	Routes  []RouteStats
	Users   []UserResult
	Elapsed time.Duration
}

// Pushes is the pushes every user made.
func (r Result) Pushes() int {
	n := 0
	for _, u := range r.Users {
		n += u.Pushes
	}
	return n
}

// Run runs the scenario: the users start together, push until Duration is
// up, then count their revisions.
func Run(ctx context.Context, t Target, sc Scenario) (Result, error) {
	if sc.Users < 1 || sc.Duration <= 0 || t.Client == nil {
		return Result{}, errors.New("loadtest: a scenario needs users, a duration and a client")
	}
	st := newStats()
	run := fmt.Sprintf("%x", time.Now().UnixNano()&0xffffffff)
	users := make([]UserResult, sc.Users)
	start := time.Now()
	deadline := start.Add(sc.Duration)
	var wg sync.WaitGroup
	for i := range users {
		wg.Add(1)
		go func() {
			defer wg.Done()
			u := newUser(t, st, fmt.Sprintf("lt-%s-%d", run, i))
			users[i] = u.run(ctx, sc, deadline)
		}()
	}
	wg.Wait()
	return Result{Routes: st.routes(), Users: users, Elapsed: time.Since(start)}, nil
}
