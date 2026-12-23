package assetgc

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// Modes of -assets-gc.
const (
	ModeOff    = "off"
	ModeDryRun = "dry-run"
	ModeOn     = "on"
)

// InstanceKey is the setting holding this database's id, which pb-assets
// pins on its first mark: a staging pb-api, with its own database, cannot
// collect production's assets.
const InstanceKey = "assets-gc-instance"

// SecondPass is how far before a scan began the second pass looks for new
// revisions: a push in a transaction that began earlier may land behind the
// scan's cursor.
const SecondPass = 10 * time.Minute

const blobPage = 100

// AuditKind is the kind of a mark's audit events.
const AuditKind = "assets-gc"

// MarkWindow is the longest a real mark may hold pushes back, and its token's
// life. DeadlineMargin is how long before the first of its holds ends (this
// window, or pb-host's) pb-assets must stop: room for the clocks of pb-api's
// and pb-assets' hosts to differ (they should run NTP), and for the step
// pb-assets is in to end.
const (
	MarkWindow     = 5 * time.Minute
	DeadlineMargin = 30 * time.Second
)

// hostHold is how long pb-host holds deploys back, when its answer does not say.
const hostHold = 5 * time.Minute

// hostTokenLife is how long the token pb-host's linked files are read, held
// and released with lasts: one run's last look, mark and release.
const hostTokenLife = MarkWindow + time.Minute

// Runner computes the live set and sends it to pb-assets.
type Runner struct {
	Store  store.Store
	Signer *tokens.Signer
	// AssetsURL is pb-assets' origin as pb-api reaches it.
	AssetsURL string
	// HostURL is pb-host's, or "" without one. Its linked-files routes take a
	// gc token Signer signs for pb-host, one per run.
	HostURL string
	Client  *http.Client
	// Log, when set, is told of a pb-host hold that could not be released.
	Log *slog.Logger
	// Now is when the mark's token is issued; store.Now when nil. The scan
	// may take minutes, so the token's time is not the scan's.
	Now func() time.Time
	// Margin is DeadlineMargin, when zero.
	Margin time.Duration
}

// Mark is what pb-assets takes: POST /v1/admin/gc.
type Mark struct {
	Instance    string    `json:"instance"`
	GeneratedAt time.Time `json:"generatedAt"`
	Live        Live      `json:"live"`
	DryRun      bool      `json:"dryRun"`
	Force       bool      `json:"force,omitempty"`
}

// Report is what pb-assets did with a mark, or would do.
type Report struct {
	DryRun      bool     `json:"dryRun"`
	Owned       int      `json:"owned"`
	Live        int      `json:"live"`
	Candidates  int      `json:"candidates"`
	Quarantined []string `json:"quarantined"`
	Deleted     []string `json:"deleted"`
	// Restored are quarantined assets the mark named, which pb-assets put back.
	Restored []string `json:"restored"`
}

func (r Report) String() string {
	return fmt.Sprintf("owned %d, live %d, candidates %d, quarantined %d, deleted %d, restored %d",
		r.Owned, r.Live, r.Candidates, len(r.Quarantined), len(r.Deleted), len(r.Restored))
}

// Refusal is pb-assets refusing a mark: an empty live set, another pb-api,
// or too many assets at once.
type Refusal struct {
	Status        int
	Code, Message string
}

func (e *Refusal) Error() string {
	return fmt.Sprintf("pb-assets refused the mark (%d %s): %s", e.Status, e.Code, e.Message)
}

// Live computes the live set at now, holding nothing: for a dry run, or to
// look at. Without pb-host's linked files, when it has a pb-host, there is no
// live set: a partial one is never sent.
func (r *Runner) Live(ctx context.Context, now time.Time) (Live, error) {
	set, err := r.scan(ctx)
	if err != nil {
		return Live{}, err
	}
	release, _, err := r.lastLook(ctx, r.Store, set, now, false)
	release()
	return set.live(), err
}

// scan reads every unpruned document, holding nothing: it is most of the
// work, and the last look (lastLook) sees what lands behind its cursor.
func (r *Runner) scan(ctx context.Context) (liveSet, error) {
	set := newLiveSet()
	var after string
	var sha []byte
	for {
		page, err := r.Store.ListBlobsPage(ctx, after, sha, blobPage)
		if err != nil {
			return set, fmt.Errorf("list documents: %w", err)
		}
		for _, b := range page {
			if b.PrunedAt == nil {
				set.scan(b.Bytes)
			}
		}
		if len(page) < blobPage {
			return set, nil
		}
		after, sha = page[len(page)-1].ProjectID, page[len(page)-1].SHA256
	}
}

// lastLook adds to set the documents of the revisions pushed since a little
// before now (SecondPass), read with q, and pb-host's linked files. With hold,
// pb-host holds deploys back from finishing until the returned function
// releases them, or its own timeout does, at the latest at the time returned
// (zero without a hold); call it in any case.
func (r *Runner) lastLook(ctx context.Context, q store.Queries, set liveSet, now time.Time, hold bool) (func(), time.Time, error) {
	release := func() {}
	recent, err := q.ListLiveBlobsOfRevisionsSince(ctx, now.Add(-SecondPass))
	if err != nil {
		return release, time.Time{}, fmt.Errorf("list recent documents: %w", err)
	}
	for _, b := range recent {
		set.scan(b.Bytes)
	}
	var until time.Time
	if r.HostURL != "" {
		// pb-host's hold begins once it has the request, so it ends after this.
		asked := r.clock()
		token, err := r.hostToken(asked)
		if err != nil {
			return release, until, err
		}
		linked, holdID, holdFor, err := r.linkedFiles(ctx, token, hold)
		if holdID != "" {
			release = func() { r.releaseHost(token, holdID) }
			until = asked.Add(holdFor)
		}
		if err != nil {
			return release, until, fmt.Errorf("pb-host's linked files (%s): %w", r.HostURL, err)
		}
		if err := scopeLinked(ctx, q, set, linked); err != nil {
			return release, until, err
		}
	}
	return release, until, nil
}

// linked is pb-host's answer: the files its deploys link, in all and by site.
type linked struct {
	Files []string             `json:"files"`
	Sites map[string]siteLinks `json:"sites"`
}

// siteLinks are the files a site's kept deploys link, the users who made
// those that link any (their deploy tokens' sub), and those of its deploys with no such user
// (the legacy token's, or made before pb-host recorded one). ByDeployer has
// each user's kept deploys linking any (deployLinks); a pb-host before it
// sends none.
type siteLinks struct {
	Files      []string                   `json:"files"`
	Deployers  []string                   `json:"deployers"`
	Unscoped   []string                   `json:"unscoped"`
	ByDeployer map[string]json.RawMessage `json:"byDeployer"`
}

// deployLinks is a kept deploy: when it was made, when its deploy token was
// issued (nil when pb-host did not record it), and the files it links that
// none of its deployer's before it does (nil when the shape is unknown).
type deployLinks struct {
	At       time.Time  `json:"at"`
	IssuedAt *time.Time `json:"issuedAt"`
	Files    *[]string  `json:"files"`
}

// scopeLinked adds pb-host's linked files to set, each site's for the assets
// of its members and of the users who made its kept deploys linking any alone, so an old
// deploy keeps its maker's assets after they leave. A deploy with no maker,
// and a site pb-api does not know (deployed with pb-host's legacy token, or
// deleted since), keep their files for everyone's: no deploy token of a user
// made them, or none is on record. So do the deploys made to the site's name
// before this site was made (pb-host keeps the deploys of a name deleted and
// taken again): they were for another site, and give their makers no say over
// this one's unless they have deployed to it since.
func scopeLinked(ctx context.Context, q store.Queries, set liveSet, l linked) error {
	for site, links := range l.Sites {
		for _, f := range links.Unscoped {
			set.files[f] = true
		}
		s, err := q.GetSiteByName(ctx, site)
		if errors.Is(err, store.ErrNotFound) {
			for _, f := range links.Files {
				set.files[f] = true
			}
			continue
		}
		if err != nil {
			return fmt.Errorf("site %s: %w", site, err)
		}
		members, err := q.ListSiteMembers(ctx, s.ID)
		if err != nil {
			return fmt.Errorf("site %s's members: %w", site, err)
		}
		scoped := Scoped{Files: slices.Sorted(slices.Values(links.Files)), Users: deployersOf(s, links, set)}
		for _, m := range members {
			scoped.Users = append(scoped.Users, m.UserID)
		}
		slices.Sort(scoped.Users)
		scoped.Users = slices.Compact(scoped.Users)
		if len(scoped.Users) > 0 && len(scoped.Files) > 0 {
			set.scoped[site] = scoped
		}
	}
	return nil
}

// deployersOf are the users who made a site's kept deploys since it was made,
// with a deploy token issued since: a former deployer's token for the name
// may outlive the site it was issued for. The files of the other deploys are
// added to set for everyone's. A user's deploys in a shape this does not know
// add all the site's files.
func deployersOf(s store.Site, links siteLinks, set liveSet) []string {
	if links.ByDeployer == nil {
		return slices.Clone(links.Deployers)
	}
	var users []string
	for user, raw := range links.ByDeployer {
		var deploys []*deployLinks
		unknown := func(d *deployLinks) bool { return d == nil || d.Files == nil }
		if err := json.Unmarshal(raw, &deploys); err != nil || deploys == nil || slices.ContainsFunc(deploys, unknown) {
			for _, f := range links.Files {
				set.files[f] = true
			}
			continue
		}
		since := false
		for _, d := range deploys {
			if !d.At.Before(s.CreatedAt) && (d.IssuedAt == nil || !d.IssuedAt.Before(s.CreatedAt)) {
				since = true
				continue
			}
			for _, f := range *d.Files {
				set.files[f] = true
			}
		}
		if since {
			users = append(users, user)
		}
	}
	return users
}

// hostToken is a gc token for pb-host, issued at issued: pb-api's own, for no
// site, so no deploy token and no other secret reads or holds the linked files.
func (r *Runner) hostToken(issued time.Time) (string, error) {
	if r.Signer == nil {
		return "", errors.New("pb-host's linked files need pb-api's signing key")
	}
	return r.Signer.Sign(tokens.Claims{
		Iss: tokens.Issuer, Aud: tokens.AudienceHost, Sub: tokens.Issuer, Act: []string{tokens.ActGC},
		Iat: issued.Unix(), Nbf: issued.Unix(), Exp: issued.Add(hostTokenLife).Unix(), Jti: tokens.NewJTI(),
	})
}

// linkedFiles fetches pb-host's linked files with token; with hold, it has
// pb-host hold deploys back meanwhile, and returns the hold's id and longest length.
func (r *Runner) linkedFiles(ctx context.Context, token string, hold bool) (linked, string, time.Duration, error) {
	method, path := http.MethodGet, "/v1/admin/linked-files"
	if hold {
		method, path = http.MethodPost, "/v1/admin/linked-files/hold"
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(r.HostURL, "/")+path, nil)
	if err != nil {
		return linked{}, "", 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	var body struct {
		linked
		Hold string `json:"hold"`
		// HoldMs is the hold's longest length; a pb-host before it was in the answer held for hostHold.
		HoldMs int64 `json:"holdMs"`
	}
	if err := r.do(req, &body); err != nil {
		return linked{}, "", 0, err
	}
	holdFor := hostHold
	if body.HoldMs > 0 {
		holdFor = time.Duration(body.HoldMs) * time.Millisecond
	}
	if body.Files == nil || body.Sites == nil || hold && body.Hold == "" {
		return linked{}, body.Hold, holdFor, errors.New("the answer has no files by site, or no hold")
	}
	return body.linked, body.Hold, holdFor, nil
}

// releaseHost ends pb-host's hold. A release that fails leaves pb-host to end
// it by its own timeout.
func (r *Runner) releaseHost(token, id string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(r.HostURL, "/")+"/v1/admin/linked-files/release?hold="+url.QueryEscape(id), nil)
	if err == nil {
		req.Header.Set("Authorization", "Bearer "+token)
		var body struct{}
		err = r.do(req, &body)
	}
	if err != nil && r.Log != nil {
		r.Log.Warn("releasing pb-host's deploys failed; its timeout ends the hold", "error", err.Error())
	}
}

// Mark computes the live set at now and sends it to pb-assets, then records
// it in the audit log, with the token's jti, which pb-assets logs with the
// mark: what it did, what it refused, or that it failed, since a mark that
// fails part way may have changed some assets. got, when set, is given the
// live set before it is sent.
//
// The audit log is append-only, so a real mark has two events of its own, with
// the same jti, both committed while pushes are held: "started" (the mark is
// not sent when it cannot be), and its outcome, "not sent" when the last look
// failed. A started mark without an outcome is one pb-api lost track of (it
// crashed, or the second write failed): pb-assets' log of that jti says what
// it did, and pushes, and other real marks, are refused until its deadline
// (LostMarks).
//
// A mark that is not a dry run takes its last look at the documents and
// pb-host's deploys, and sends the mark, with pushes held back
// (store.HoldAssetRefs) and deploys too (pb-host's hold), until pb-assets
// answers: no reference pb-assets could act on unseen lands meanwhile. A dry
// run changes nothing, so it holds nothing.
//
// The holds have a deadline: MarkWindow from the started event, or pb-host's
// hold, whichever ends first, less the margin. It is the token's expiry, and
// pb-assets stops a real mark there; when pb-assets does not answer (the
// request failed, timed out or was cancelled) the holds stay until it has
// passed, as the mark may still be under way. The lock on pushes stays even
// when ctx is cancelled.
func (r *Runner) Mark(ctx context.Context, now time.Time, dryRun, force bool, got func(Live) error) (Report, error) {
	set, err := r.scan(ctx)
	if err != nil {
		return Report{}, err
	}
	instance, err := r.Store.Setting(ctx, InstanceKey, store.NewID("inst_"))
	if err != nil {
		return Report{}, fmt.Errorf("the instance id: %w", err)
	}
	var report Report
	jti := tokens.NewJTI()
	var sendErr error
	sent := false
	// started is no later than the started event: pushes are refused, after a
	// crash, until that event's time plus MarkWindow.
	var started time.Time
	send := func(q store.Queries, hold bool) error {
		var deadline time.Time
		if hold {
			deadline = started.Add(MarkWindow)
		}
		release, until, err := r.lastLook(ctx, q, set, now, hold)
		defer release()
		if err != nil {
			return err
		}
		if !until.IsZero() && until.Before(deadline) {
			deadline = until
		}
		if hold {
			deadline = deadline.Add(-r.margin())
		}
		live := set.live()
		if got != nil {
			if err := got(live); err != nil {
				return err
			}
		}
		if hold && !r.clock().Before(deadline) {
			return errors.New("the holds ran out before the mark was sent")
		}
		sent = true
		report, sendErr = r.send(ctx, Mark{Instance: instance, GeneratedAt: now, Live: live, DryRun: dryRun, Force: force}, jti, deadline)
		if refusal := (*Refusal)(nil); sendErr != nil && !errors.As(sendErr, &refusal) {
			sendErr = fmt.Errorf("pb-assets (%s): %w", r.AssetsURL, sendErr)
		}
		if hold && errors.As(sendErr, new(noAnswer)) {
			// pb-assets may still be marking: it stops at the deadline.
			time.Sleep(deadline.Sub(r.clock()))
		}
		return nil
	}
	audit := func(q store.Queries, target string) error {
		return q.CreateAuditEvent(context.WithoutCancel(ctx), store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: AuditKind, Target: target + ", mark " + jti, CreatedAt: r.clock()})
	}
	outcome := func(err error) string {
		switch refusal := (*Refusal)(nil); {
		case !sent:
			return fmt.Sprintf("dry-run false: not sent, %.200s", err)
		case errors.As(sendErr, &refusal):
			return fmt.Sprintf("dry-run %v: refused, %s", dryRun, refusal.Code)
		case sendErr != nil:
			return fmt.Sprintf("dry-run %v: failed, %.200s", dryRun, sendErr)
		}
		return fmt.Sprintf("dry-run %v: %s", dryRun, report)
	}
	// audited is the outcome audited, or not to be: a dry run not sent, or a
	// mark whose started event failed, has none.
	audited := false
	if dryRun {
		err = send(r.Store, false)
		audited = !sent
	} else {
		// With q, the hold's own connection, which may be the pool's only one:
		// a push, which waits for the hold, sees both events or neither.
		err = r.Store.HoldAssetRefs(context.WithoutCancel(ctx), func(q store.Queries) error {
			// A mark pb-api lost track of may still be under way, with pb-host
			// holding deploys for it: this one does not start, nor ask pb-host
			// for a hold that would replace that one's.
			if _, until, err := LostMarks(ctx, q, r.clock()); err != nil {
				audited = true
				return err
			} else if !until.IsZero() {
				audited = true
				return fmt.Errorf("an asset garbage collection mark pb-api lost track of may still be under way; try again after %s", until.Format(time.RFC3339))
			}
			started = r.clock()
			if err := audit(q, auditStarted); err != nil {
				audited = true
				return fmt.Errorf("audit the mark before sending it: %w", err)
			}
			err := send(q, true)
			audited = audit(q, outcome(err)) == nil
			return err
		})
	}
	if !audited {
		err = errors.Join(err, audit(r.Store, outcome(err)))
	}
	if !sent {
		return Report{}, err
	}
	return report, errors.Join(sendErr, err)
}

// send posts m to pb-assets with a token issued now, with jti, that expires
// at deadline, or in MarkWindow when it is zero.
func (r *Runner) send(ctx context.Context, m Mark, jti string, deadline time.Time) (Report, error) {
	issued := r.clock()
	if deadline.IsZero() {
		deadline = issued.Add(MarkWindow)
	}
	token, err := r.Signer.Sign(tokens.Claims{
		Iss: tokens.Issuer, Aud: tokens.AudienceAssets, Sub: tokens.Issuer, Act: []string{tokens.ActGC},
		Iat: issued.Unix(), Nbf: issued.Unix(), Exp: deadline.Unix(), Jti: jti,
	})
	if err != nil {
		return Report{}, err
	}
	var body bytes.Buffer
	zw := gzip.NewWriter(&body)
	err = json.NewEncoder(zw).Encode(m)
	if err = errors.Join(err, zw.Close()); err != nil {
		return Report{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(r.AssetsURL, "/")+"/v1/admin/gc", &body)
	if err != nil {
		return Report{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "gzip")
	var report Report
	err = r.do(req, &report)
	return report, err
}

func (r *Runner) clock() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return store.Now()
}

func (r *Runner) margin() time.Duration {
	if r.Margin > 0 {
		return r.Margin
	}
	return DeadlineMargin
}

const (
	auditStarted   = "dry-run false: started"
	auditAbandoned = "dry-run false: abandoned"
)

// LostMarks are the real marks pb-api lost track of, ones with a started
// event and no other (pb-api crashed during them), that may still be under way
// at pb-assets, and when the last of them ends: MarkWindow after its started
// event, past its deadline. Each write that may name assets (store.RefTx) is
// refused until then, on every node. A mark under way commits both its events
// while it holds references, so a RefTx, which waits for it, never counts it.
func LostMarks(ctx context.Context, q store.Queries, now time.Time) (lost []string, until time.Time, err error) {
	events, err := q.ListAuditEventsOfKindSince(ctx, AuditKind, now.Add(-MarkWindow))
	if err != nil {
		return nil, until, fmt.Errorf("the asset garbage collection's audit events: %w", err)
	}
	jti := func(e store.AuditEvent) string {
		_, id, _ := strings.Cut(e.Target, ", mark ")
		return id
	}
	count := map[string]int{}
	for _, e := range events {
		count[jti(e)]++
	}
	for _, e := range events {
		if strings.HasPrefix(e.Target, auditStarted+",") && count[jti(e)] == 1 && e.CreatedAt.Add(MarkWindow).After(now) {
			lost = append(lost, jti(e))
			until = e.CreatedAt.Add(MarkWindow)
		}
	}
	return lost, until, nil
}

// AbandonLostMarks audits each of LostMarks abandoned once it has ended, so
// that the audit log shows its end. ended is closed once they are audited,
// or ctx is done.
func AbandonLostMarks(ctx context.Context, st store.Store, now func() time.Time, log *slog.Logger) (ended <-chan struct{}, err error) {
	done := make(chan struct{})
	lost, until, err := LostMarks(ctx, st, now())
	if err != nil || len(lost) == 0 {
		close(done)
		return done, err
	}
	log.Info("refusing pushes until the deadline of an asset garbage collection mark pb-api lost track of", "until", until, "marks", lost)
	go func() {
		defer close(done)
		select {
		case <-ctx.Done():
			return
		case <-time.After(until.Sub(now())):
		}
		var err error
		for _, id := range lost {
			err = errors.Join(err, st.CreateAuditEvent(context.WithoutCancel(ctx), store.AuditEvent{ID: store.NewID(store.PrefixAudit),
				Kind: AuditKind, Target: auditAbandoned + ", mark " + id, CreatedAt: now()}))
		}
		if err != nil {
			log.Warn("auditing lost asset garbage collection marks failed", "error", err.Error())
		}
	}()
	return done, nil
}

// noAnswer is a request sent that got no answer: the other side may still act on it.
type noAnswer struct{ error }

func (e noAnswer) Unwrap() error { return e.error }

// Run computes the live set and sends it.
func (r *Runner) Run(ctx context.Context, now time.Time, dryRun bool) (Report, error) {
	return r.Mark(ctx, now, dryRun, false, nil)
}

// do sends req and decodes a 200's JSON into v; other answers are errors.
func (r *Runner) do(req *http.Request, v any) error {
	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	resp, err := client.Do(req)
	if dial := (*net.OpError)(nil); errors.As(err, &dial) && dial.Op == "dial" {
		return err // never sent
	} else if err != nil {
		return noAnswer{err}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error struct{ Code, Message string }
		}
		_ = json.Unmarshal(data, &e)
		if resp.StatusCode == http.StatusConflict {
			return &Refusal{Status: resp.StatusCode, Code: e.Error.Code, Message: e.Error.Message}
		}
		return fmt.Errorf("%s: %s %s", resp.Status, e.Error.Code, e.Error.Message)
	}
	return json.Unmarshal(data, v)
}
