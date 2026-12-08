package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// TestConcurrentFirstSignups races registrations on an empty server whose
// signup is closed (or needs an invite). Only the first account gets in
// without one, so exactly one finish may succeed, and it is the only admin.
func TestConcurrentFirstSignups(t *testing.T) {
	const racers = 8
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		for mode, refusal := range map[string]string{config.SignupClosed: "signup-closed", config.SignupInvite: "invite-invalid"} {
			t.Run(mode, func(t *testing.T) {
				h := newHarness(t, open(t), func(c *Config) { c.Signup = mode })
				// Every begin sees an empty server, so every one may start.
				clients := make([]*client, racers)
				finishes := make([]map[string]any, racers)
				for i := range racers {
					c := h.anonymous()
					id, opts := c.ceremony(api+"/auth/register/begin",
						map[string]any{"username": "racer" + strconv.Itoa(i), "displayName": "R"})
					cred, err := c.authn.Create(opts)
					if err != nil {
						t.Fatal(err)
					}
					clients[i], finishes[i] = c, map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)}
				}
				start := make(chan struct{})
				results := make([]response, racers)
				var wg sync.WaitGroup
				for i := range racers {
					wg.Go(func() {
						<-start
						results[i] = clients[i].do("POST", api+"/auth/register/finish", finishes[i])
					})
				}
				close(start)
				wg.Wait()
				created := 0
				for _, r := range results {
					switch {
					case r.status == http.StatusCreated:
						created++
						var out registeredView
						r.decode(t, &out)
						if !out.User.IsAdmin {
							t.Errorf("the one account is not the admin: %+v", out.User)
						}
					case r.status != http.StatusForbidden || r.code() != refusal:
						t.Errorf("got %d %s, want 403 %s", r.status, r.body, refusal)
					}
				}
				if n, err := h.store.CountUsers(ctxT); created != 1 || err != nil || n != 1 {
					t.Errorf("%d accounts created, %d users (%v)", created, n, err)
				}
			})
		}
	})
}
