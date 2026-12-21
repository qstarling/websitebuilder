package assetgc

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

// Runner computes the live set and sends it to pb-assets.
type Runner struct {
	Store  store.Store
	Signer *tokens.Signer
	// AssetsURL is pb-assets' origin as pb-api reaches it.
	AssetsURL string
	// HostURL is pb-host's, or "" without one; HostToken is the secret its
	// linked-files route takes.
	HostURL, HostToken string
	Client             *http.Client
	// Now is when the mark's token is issued; store.Now when nil. The scan
	// may take minutes, so the token's time is not the scan's.
	Now func() time.Time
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

// Live computes the live set at now. Without pb-host's linked files, when
// it has a pb-host, there is no live set: a partial one is never sent.
func (r *Runner) Live(ctx context.Context, now time.Time) (Live, error) {
	set := newLiveSet()
	var after string
	var sha []byte
	for {
		page, err := r.Store.ListBlobsPage(ctx, after, sha, blobPage)
		if err != nil {
			return Live{}, fmt.Errorf("list documents: %w", err)
		}
		for _, b := range page {
			if b.PrunedAt == nil {
				set.scan(b.Bytes)
			}
		}
		if len(page) < blobPage {
			break
		}
		after, sha = page[len(page)-1].ProjectID, page[len(page)-1].SHA256
	}
	recent, err := r.Store.ListLiveBlobsOfRevisionsSince(ctx, now.Add(-SecondPass))
	if err != nil {
		return Live{}, fmt.Errorf("list recent documents: %w", err)
	}
	for _, b := range recent {
		set.scan(b.Bytes)
	}
	if r.HostURL != "" {
		files, err := r.linkedFiles(ctx)
		if err != nil {
			return Live{}, fmt.Errorf("pb-host's linked files (%s): %w", r.HostURL, err)
		}
		for _, f := range files {
			set.files[f] = true
		}
	}
	return set.live(), nil
}

func (r *Runner) linkedFiles(ctx context.Context) ([]string, error) {
	if r.HostToken == "" {
		return nil, errors.New("$PB_API_HOST_TOKEN is not set")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(r.HostURL, "/")+"/v1/admin/linked-files", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.HostToken)
	var body struct {
		Files []string `json:"files"`
	}
	if err := r.do(req, &body); err != nil {
		return nil, err
	}
	if body.Files == nil {
		return nil, errors.New("the answer has no files")
	}
	return body.Files, nil
}

// Send posts a mark of live, computed at now, to pb-assets, and records it in
// the audit log, with the token's jti, which pb-assets logs with the mark:
// what it did, what it refused, or that it failed, since a mark that fails
// part way may have changed some assets.
func (r *Runner) Send(ctx context.Context, live Live, now time.Time, dryRun, force bool) (Report, error) {
	instance, err := r.Store.Setting(ctx, InstanceKey, store.NewID("inst_"))
	if err != nil {
		return Report{}, fmt.Errorf("the instance id: %w", err)
	}
	issued := store.Now()
	if r.Now != nil {
		issued = r.Now()
	}
	jti := tokens.NewJTI()
	token, err := r.Signer.Sign(tokens.Claims{
		Iss: tokens.Issuer, Aud: tokens.AudienceAssets, Sub: tokens.Issuer, Act: []string{tokens.ActGC},
		Iat: issued.Unix(), Nbf: issued.Unix(), Exp: issued.Add(5 * time.Minute).Unix(), Jti: jti,
	})
	if err != nil {
		return Report{}, err
	}
	var body bytes.Buffer
	zw := gzip.NewWriter(&body)
	err = json.NewEncoder(zw).Encode(Mark{Instance: instance, GeneratedAt: now, Live: live, DryRun: dryRun, Force: force})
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
	target := fmt.Sprintf("dry-run %v: %s", dryRun, report)
	if refusal := (*Refusal)(nil); errors.As(err, &refusal) {
		target = fmt.Sprintf("dry-run %v: refused, %s", dryRun, refusal.Code)
	} else if err != nil {
		err = fmt.Errorf("pb-assets (%s): %w", r.AssetsURL, err)
		target = fmt.Sprintf("dry-run %v: failed, %.200s", dryRun, err)
	}
	target += ", mark " + jti
	audit := r.Store.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: "assets-gc", Target: target, CreatedAt: now})
	return report, errors.Join(err, audit)
}

// Run computes the live set and sends it.
func (r *Runner) Run(ctx context.Context, now time.Time, dryRun bool) (Report, error) {
	live, err := r.Live(ctx, now)
	if err != nil {
		return Report{}, err
	}
	return r.Send(ctx, live, now, dryRun, false)
}

// do sends req and decodes a 200's JSON into v; other answers are errors.
func (r *Runner) do(req *http.Request, v any) error {
	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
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
