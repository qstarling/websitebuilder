package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// checkInterval is the least time between two checks of one domain.
const checkInterval = 10 * time.Second

// DomainTarget is what owners are told to point their domains at.
type DomainTarget struct {
	CNAME     string   `json:"cname,omitempty"`
	Addresses []string `json:"addresses,omitempty"`
}

type txtRecordView struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type domainView struct {
	Domain        string `json:"domain"`
	DisplayDomain string `json:"displayDomain"`
	// Status is pending, verified or lapsed.
	Status string `json:"status"`
	// Primary is the site's first verified domain, which pb-host names it by.
	Primary      bool          `json:"primary"`
	TXT          txtRecordView `json:"txt"`
	Target       DomainTarget  `json:"target"`
	CreatedAt    time.Time     `json:"createdAt"`
	VerifiedAt   *time.Time    `json:"verifiedAt"`
	CheckedAt    *time.Time    `json:"checkedAt"`
	FailingSince *time.Time    `json:"failingSince"`
	LapsedAt     *time.Time    `json:"lapsedAt"`
	// Problem is why the last check failed, or null.
	Problem *string `json:"problem"`
}

func (s *Server) viewDomain(d store.SiteDomain, primary bool) domainView {
	// A stored domain is an A-label Normalize made, so it converts back.
	_, display, _ := domains.Normalize(d.Domain)
	v := domainView{
		Domain: d.Domain, DisplayDomain: display, Status: "pending", Primary: primary,
		TXT:    txtRecordView{Name: domains.RecordName(d.Domain), Value: domains.RecordValue(d.Token)},
		Target: s.cfg.DomainTarget, CreatedAt: d.CreatedAt, VerifiedAt: d.VerifiedAt, CheckedAt: d.CheckedAt,
		FailingSince: d.FailingSince, LapsedAt: d.LapsedAt,
	}
	switch {
	case d.VerifiedAt != nil:
		v.Status = "verified"
	case d.LapsedAt != nil:
		v.Status = "lapsed"
	}
	if d.Problem != "" {
		v.Problem = &d.Problem
	}
	return v
}

// primaryDomain is the ID of a site's earliest verified domain, or "": the
// one the domain map lists first.
func primaryDomain(list []store.SiteDomain) string {
	id, first := "", store.SiteDomain{}
	for _, d := range list {
		if d.VerifiedAt != nil && (id == "" || d.VerifiedAt.Before(*first.VerifiedAt) ||
			d.VerifiedAt.Equal(*first.VerifiedAt) && d.Domain < first.Domain) {
			id, first = d.ID, d
		}
	}
	return id
}

// siteDomainViews are a site's domains as the API shows them.
func (s *Server) siteDomainViews(ctx context.Context, siteID string) ([]domainView, error) {
	list, err := s.store.ListSiteDomains(ctx, siteID)
	if err != nil {
		return nil, err
	}
	primary := primaryDomain(list)
	views := make([]domainView, len(list))
	for i, d := range list {
		views[i] = s.viewDomain(d, d.ID == primary)
	}
	return views, nil
}

// domainsOn answers 503 unless custom domains are configured.
func (s *Server) domainsOn(w http.ResponseWriter) bool {
	if s.cfg.DomainPolicy == nil {
		writeError(w, http.StatusServiceUnavailable, "not-configured", "Custom domains are off on this server: it needs -sites-url.")
		return false
	}
	return true
}

func (s *Server) listDomains(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.domainsOn(w) {
		return
	}
	views, err := s.siteDomainViews(r.Context(), rq.res.Site.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, list[domainView]{Items: views})
}

// addDomain claims a domain for the site. The claim is pending until its
// TXT record is found; any number of sites may claim a domain until then.
func (s *Server) addDomain(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Domain string `json:"domain"`
	}
	if !s.domainsOn(w) || !decode(w, r, &body) {
		return
	}
	ascii, _, err := domains.Normalize(body.Domain)
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	if err := s.cfg.DomainPolicy.Check(ascii); err != nil {
		writeError(w, http.StatusUnprocessableEntity, "domain-not-allowed", err.Error())
		return
	}
	if !s.spend(w, ratelimit.Domain, rq.actor.User.ID) {
		return
	}
	ctx := r.Context()
	d := store.SiteDomain{
		ID: store.NewID(store.PrefixDomain), Domain: ascii, Token: domains.NewToken(), CreatedBy: rq.actor.User.ID, CreatedAt: rq.now,
	}
	err = s.writeTx(r, rq, func(q store.Queries) error {
		d.SiteID = rq.res.Site.ID
		if err := quota.NewDomain(ctx, q, s.cfg.Limits, d.SiteID); err != nil {
			return err
		}
		if v, err := q.GetVerifiedSiteDomain(ctx, ascii); err == nil && v.SiteID != d.SiteID {
			return errDomainInUse
		} else if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if err := q.CreateSiteDomain(ctx, d); !errors.Is(err, store.ErrConflict) {
			return err
		}
		return answer(http.StatusConflict, "domain-taken", "This site has that domain already.")
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.audit(ctx, rq, "domain-add", rq.actor.User.ID, ascii)
	writeJSON(w, http.StatusCreated, s.viewDomain(d, false))
}

var errDomainInUse = answer(http.StatusConflict, "domain-in-use", "Another site is published at this domain.")

// pathDomain is the domain the path names, which must be its A-label.
func pathDomain(w http.ResponseWriter, r *http.Request) (string, bool) {
	raw := r.PathValue("domain")
	if ascii, _, err := domains.Normalize(raw); err != nil || ascii != raw {
		writeError(w, http.StatusNotFound, "not-found", "There is nothing at this address.")
		return "", false
	}
	return raw, true
}

// verifyDomain looks for the domain's TXT record now, outside any
// transaction, and records what it found.
func (s *Server) verifyDomain(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.domainsOn(w) {
		return
	}
	ascii, ok := pathDomain(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	d, err := s.store.GetSiteDomain(ctx, rq.res.Site.ID, ascii)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !s.spend(w, ratelimit.Domain, rq.actor.User.ID) {
		return
	}
	if err := s.store.SetSiteDomainChecked(ctx, d.ID, rq.now, rq.now.Add(-checkInterval)); errors.Is(err, store.ErrNotFound) {
		// A check that raced this one may have come after d was read.
		wait := checkInterval
		if d.CheckedAt != nil {
			wait -= rq.now.Sub(*d.CheckedAt)
		}
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(max(wait, time.Second).Seconds()))))
		writeError(w, http.StatusTooManyRequests, "checked-recently", "This domain was checked moments ago; try again in a few seconds.")
		return
	} else if err != nil {
		s.fail(w, r, err)
		return
	}
	outcome := s.verifier.Check(ctx, d.Domain, d.Token)
	s.metrics.domainChecks.Inc(outcome.Label())
	var lapsed bool
	err = s.writeTx(r, rq, func(q store.Queries) (err error) {
		lapsed, err = domains.Record(ctx, q, d, rq.now, outcome)
		if errors.Is(err, store.ErrConflict) {
			return errDomainInUse
		}
		return err
	})
	// When a later check has been recorded since, the answer is what it found.
	superseded := errors.Is(err, store.ErrNotFound)
	switch {
	case superseded:
	case err != nil:
		s.failTx(w, r, err)
		return
	case lapsed:
		s.lapsed(d)
	case outcome.OK && d.VerifiedAt == nil:
		s.audit(ctx, rq, "domain-verify", rq.actor.User.ID, ascii)
	}
	views, err := s.siteDomainViews(ctx, d.SiteID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	for _, v := range views {
		if v.Domain == ascii {
			writeJSON(w, http.StatusOK, v)
			return
		}
	}
	s.fail(w, r, store.ErrNotFound)
}

func (s *Server) removeDomain(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.domainsOn(w) {
		return
	}
	ascii, ok := pathDomain(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	err := s.writeTx(r, rq, func(q store.Queries) error { return q.DeleteSiteDomain(ctx, rq.res.Site.ID, ascii) })
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "domain-remove", rq.actor.User.ID, ascii)
	w.WriteHeader(http.StatusNoContent)
}

type domainMapEntryView struct {
	Domain string `json:"domain"`
	Site   string `json:"site"`
}

// hostDomains is the map pb-host serves custom domains from: every verified
// domain, a site's primary first. Its ETag lets pb-host poll it cheaply.
func (s *Server) hostDomains(w http.ResponseWriter, r *http.Request, _ *request) {
	if !bearerAllowed(w, r, s.cfg.HostToken, "pb-api host", "The domain map is off: set PB_API_HOST_TOKEN.", "The domain map needs the host token.") {
		return
	}
	entries, err := s.store.ListVerifiedDomainMap(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]domainMapEntryView, len(entries))
	for i, e := range entries {
		items[i] = domainMapEntryView(e)
	}
	body, err := json.Marshal(list[domainMapEntryView]{Items: items})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	sum := sha256.Sum256(body)
	if notModified(w, r, `"`+hex.EncodeToString(sum[:])+`"`) {
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(body)
}

// RecheckDomains rechecks the next verified domains and counts the outcomes.
func (s *Server) RecheckDomains(ctx context.Context, now time.Time) (domains.RecheckResult, error) {
	res, err := s.rechecker.Step(ctx, now)
	for label, n := range res.Checks {
		s.metrics.domainChecks.Add(float64(n), label)
	}
	for _, d := range res.Lapsed {
		s.lapsed(d)
	}
	return res, err
}

// lapsed counts and logs a domain a check has lapsed.
func (s *Server) lapsed(d store.SiteDomain) {
	s.metrics.domainsLapsed.Inc()
	s.log.Warn("custom domain lapsed: its TXT record was missing for the grace period", "domain", d.Domain, "siteId", d.SiteID)
}
