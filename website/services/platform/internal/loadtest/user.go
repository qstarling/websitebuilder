package loadtest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth/softauthn"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/httpapi"
)

const api = "/api/v1"

// errLimited is a 429: the user pauses for limitPause and goes on.
var errLimited = errors.New("rate limited")

const limitPause = time.Second

// user is one virtual editor: a browser with a cookie jar and a passkey.
type user struct {
	name    string
	target  Target
	client  *http.Client
	authn   *softauthn.Authenticator
	stats   *stats
	csrf    string
	project string
	head    string
}

func newUser(t Target, st *stats, name string) *user {
	jar, _ := cookiejar.New(nil) // never fails without options
	client := *t.Client
	client.Jar = jar
	return &user{name: name, target: t, client: &client, authn: softauthn.New(t.Origin), stats: st}
}

// answer is a response's status, ETag and body.
type answer struct {
	status int
	etag   string
	body   []byte
}

// do sends a JSON request as the user and records it under route.
func (u *user) do(ctx context.Context, route, method, path string, body any, header map[string]string) (answer, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return answer{}, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.target.BaseURL+api+path, reader)
	if err != nil {
		return answer{}, err
	}
	req.Header.Set("Origin", u.target.Origin)
	req.Header.Set("Content-Type", "application/json")
	if u.csrf != "" {
		req.Header.Set(httpapi.CSRFHeader, u.csrf)
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	start := time.Now()
	res, err := u.client.Do(req)
	if err != nil {
		u.stats.record(route, 0, time.Since(start))
		return answer{}, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	u.stats.record(route, res.StatusCode, time.Since(start))
	return answer{status: res.StatusCode, etag: res.Header.Get("ETag"), body: data}, err
}

// expect sends a request that must answer want, decoding the body into out.
func (u *user) expect(ctx context.Context, route, method, path string, body any, want int, out any) error {
	a, err := u.do(ctx, route, method, path, body, nil)
	if err != nil {
		return err
	}
	if a.status == http.StatusTooManyRequests {
		return errLimited
	}
	if a.status != want {
		return unexpected(route, a)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(a.body, out)
}

// register signs the user up with a new passkey.
func (u *user) register(ctx context.Context, invite string) error {
	var begun struct {
		CeremonyID string          `json:"ceremonyId"`
		Options    json.RawMessage `json:"options"`
	}
	body := map[string]string{"username": u.name, "displayName": "Load " + u.name}
	if invite != "" {
		body["invite"] = invite
	}
	if err := u.expect(ctx, "register-begin", "POST", "/auth/register/begin", body, http.StatusOK, &begun); err != nil {
		return err
	}
	cred, err := u.authn.Create(begun.Options)
	if err != nil {
		return err
	}
	var session struct {
		CSRFToken string `json:"csrfToken"`
	}
	finish := map[string]any{"ceremonyId": begun.CeremonyID, "credential": json.RawMessage(cred)}
	if err := u.expect(ctx, "register-finish", "POST", "/auth/register/finish", finish, http.StatusCreated, &session); err != nil {
		return err
	}
	u.csrf = session.CSRFToken
	return nil
}

// createProject makes the user's project, in a new site when siteName is set.
func (u *user) createProject(ctx context.Context, doc []byte, siteName string) error {
	body := map[string]any{"name": "Load " + u.name, "document": json.RawMessage(doc)}
	if siteName != "" {
		var site struct {
			ID string `json:"id"`
		}
		if err := u.expect(ctx, "create-site", "POST", "/sites", map[string]string{"name": siteName}, http.StatusCreated, &site); err != nil {
			return err
		}
		body["siteId"] = site.ID
	}
	var created struct {
		Project  struct{ ID string } `json:"project"`
		Revision struct{ ID string } `json:"revision"`
	}
	if err := u.expect(ctx, "create-project", "POST", "/projects", body, http.StatusCreated, &created); err != nil {
		return err
	}
	u.project, u.head = created.Project.ID, created.Revision.ID
	return nil
}

// push sends an autosave on the user's head. It reports whether it made a
// revision, and whether the head had moved.
func (u *user) push(ctx context.Context, doc []byte) (pushed, moved bool, err error) {
	body := map[string]any{"document": json.RawMessage(doc), "kind": "autosave"}
	a, err := u.do(ctx, "push", "POST", u.projectPath()+"/configurations/main/revisions", body,
		map[string]string{"If-Match": `"` + u.head + `"`})
	if err != nil {
		return false, false, err
	}
	switch a.status {
	case http.StatusCreated:
		u.head = unquote(a.etag)
		return true, false, nil
	case http.StatusPreconditionFailed:
		var moved struct {
			Head struct{ ID string } `json:"head"`
		}
		err := json.Unmarshal(a.body, &moved)
		u.head = moved.Head.ID
		return false, true, err
	}
	if a.status == http.StatusTooManyRequests {
		return false, false, errLimited
	}
	return false, false, unexpected("push", a)
}

// unexpected describes an answer the user did not expect. Only an error's
// body is shown: a success's can hold a token.
func unexpected(route string, a answer) error {
	if a.status < 400 {
		return fmt.Errorf("%s: unexpected %d", route, a.status)
	}
	return fmt.Errorf("%s: %d %s", route, a.status, a.body)
}

func (u *user) projectPath() string { return "/projects/" + url.PathEscape(u.project) }

func unquote(etag string) string {
	if len(etag) >= 2 && etag[0] == '"' {
		return etag[1 : len(etag)-1]
	}
	return etag
}

// countRevisions pages through the project's history, at most pages pages of
// limit (0: all of them), and returns how many revisions it saw.
func (u *user) countRevisions(ctx context.Context, limit, pages int) (int, error) {
	n, cursor := 0, ""
	for page := 0; pages == 0 || page < pages; page++ {
		var list struct {
			Items      []json.RawMessage `json:"items"`
			NextCursor string            `json:"nextCursor"`
		}
		path := fmt.Sprintf("%s/revisions?limit=%d&cursor=%s", u.projectPath(), limit, url.QueryEscape(cursor))
		if err := u.expect(ctx, "list-revisions", "GET", path, nil, http.StatusOK, &list); err != nil {
			return n, err
		}
		n += len(list.Items)
		if cursor = list.NextCursor; cursor == "" {
			break
		}
	}
	return n, nil
}

// run signs up, makes the project, then works until the deadline.
func (u *user) run(ctx context.Context, sc Scenario, deadline time.Time) UserResult {
	var res UserResult
	res.Err = u.work(ctx, sc, deadline, &res)
	res.ProjectID = u.project
	if u.project != "" {
		n, err := u.countRevisions(ctx, 200, 0)
		res.Revisions = n
		if res.Err == nil {
			res.Err = err
		}
	}
	return res
}

func (u *user) work(ctx context.Context, sc Scenario, deadline time.Time, res *UserResult) error {
	if err := u.register(ctx, sc.Invite); err != nil {
		return fmt.Errorf("sign up: %w", err)
	}
	doc, err := document(u.name+"-0", sc.DocBytes)
	if err != nil {
		return err
	}
	site := ""
	if sc.DeployTokens {
		site = u.name
	}
	if err := u.createProject(ctx, doc, site); err != nil {
		return fmt.Errorf("create the project: %w", err)
	}
	for i := 1; time.Now().Before(deadline) && ctx.Err() == nil; i++ {
		err := u.step(ctx, sc, i, site, res)
		switch {
		case errors.Is(err, errLimited):
			pause(ctx, limitPause)
		case err != nil:
			return err
		}
		pause(ctx, sc.PushEvery)
	}
	return nil
}

// step is one push, with the reads and tokens that go between pushes.
func (u *user) step(ctx context.Context, sc Scenario, i int, site string, res *UserResult) error {
	doc, err := document(fmt.Sprintf("%s-%d", u.name, i), sc.DocBytes)
	if err != nil {
		return err
	}
	pushed, moved, err := u.push(ctx, doc)
	if err != nil {
		return err
	}
	if pushed {
		res.Pushes++
	}
	if moved {
		res.HeadMoved++
	}
	switch {
	case i%5 == 0:
		err = u.expect(ctx, "get-document", "GET", u.projectPath()+"/configurations/main/document", nil, http.StatusOK, nil)
	case i%10 == 1 && i > 1:
		_, err = u.countRevisions(ctx, 20, 3)
	}
	if err == nil && site != "" && i%20 == 0 {
		err = u.expect(ctx, "deploy-token", "POST", "/sites/"+url.PathEscape(site)+"/deploy-tokens", map[string]string{}, http.StatusCreated, nil)
	}
	return err
}

func pause(ctx context.Context, d time.Duration) {
	if d <= 0 {
		return
	}
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
