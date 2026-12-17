// Package authz decides who may do what. It is the only place tenant checks
// live: every route declares a Policy, the HTTP layer enforces it before the
// handler runs, and the resources a policy names (a project, a site) reach
// the handler only through Check, already checked.
//
// A resource the actor may not see is ErrHidden, answered 404 exactly like
// one that does not exist, so IDs and names cannot be probed. A resource the
// actor can see but not change in that way is ErrForbidden (403).
package authz

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Errors a check can return.
var (
	ErrUnauthenticated = errors.New("authz: sign in first")
	ErrHidden          = errors.New("authz: not found")
	ErrForbidden       = errors.New("authz: forbidden")
	// ErrRecoverySession is returned when a recovery session tries anything
	// but managing passkeys and recovery codes.
	ErrRecoverySession = errors.New("authz: a recovery session can only add a passkey")
	ErrReauthRequired  = errors.New("authz: authenticate again first")
	// ErrTokenNotAllowed is returned when an API token is used on a route
	// that only a signed-in browser session may use.
	ErrTokenNotAllowed = errors.New("authz: API tokens cannot use this route")
	// ErrInsufficientScope is returned when an API token lacks the scope a route needs.
	ErrInsufficientScope = errors.New("authz: the API token lacks the scope this needs")
	// ErrTokenRequired is returned when a route is only for API tokens.
	ErrTokenRequired = errors.New("authz: only an API token can use this route")
)

// API token scopes.
const (
	ScopeDeploy       = "deploy"
	ScopePromote      = "promote"
	ScopeProjectsRead = "projects:read"
	// ScopeProjectsWrite lets a token push revisions, of kind import only.
	ScopeProjectsWrite = "projects:write"
	// AnyToken, as a route's Token, admits every API token.
	AnyToken = "*"
)

// Scopes are the scopes a token may have.
var Scopes = []string{ScopeDeploy, ScopePromote, ScopeProjectsRead, ScopeProjectsWrite}

// SudoWindow is how recently a session must have authenticated for a Sudo policy.
const SudoWindow = 15 * time.Minute

// Actor is who is making a request: a signed-in user and their session, a
// user's API token, or nobody (the zero Actor).
type Actor struct {
	User    store.User
	Session store.Session
	// Token is set when the request carried an API token instead of a session.
	Token *store.APIToken
}

// Reaches reports whether the actor's token, if any, extends to siteID ("" is
// no site: a project of the user's own). A session reaches everything its
// user does; a token only its sites, unless it has all of them.
func (a Actor) Reaches(siteID string) bool {
	if a.Token == nil || a.Token.AllSites {
		return true
	}
	return siteID != "" && slices.ContainsFunc(a.Token.Sites, func(s store.SiteRef) bool { return s.ID == siteID })
}

// SignedIn reports whether there is a user.
func (a Actor) SignedIn() bool { return a.User.ID != "" }

// Auth is how signed in a route needs the actor to be.
type Auth int

const (
	// Public routes need nothing. Pre-session routes (sign up, sign in,
	// recover) do not even look at a session cookie.
	Public Auth = iota
	// Session routes need a full session.
	Session
	// Sudo routes need a session that authenticated within SudoWindow.
	Sudo
)

// Resource is what a route's path names, which the actor must be allowed to reach.
type Resource int

const (
	NoResource Resource = iota
	// Project is the project {id}: its owner and the members of its site reach it.
	Project
	// Site is the site {site}, by name: its members reach it.
	Site
	// TrashedProject is the deleted project {id}: only its owner reaches it.
	TrashedProject
)

// Need is what the actor must be able to do to the resource.
type Need int

const (
	// Read and change contents: any role that reaches the resource.
	Use Need = iota
	// Own: a project's owner, or a site member with the owner role.
	Own
)

// Policy is a route's access rule.
type Policy struct {
	Auth Auth
	// IgnoreSession makes a Public route treat every request as anonymous,
	// as the pre-session ceremonies must: a login mints a new session
	// whatever cookie arrives.
	IgnoreSession bool
	// Recovery lets a recovery session use the route.
	Recovery bool
	Resource Resource
	Need     Need
	// Token is the scope that admits API tokens (AnyToken for any); "" refuses them.
	Token string
	// TokenOnly routes are only for API tokens.
	TokenOnly bool
	// AnyOrigin lets requests without a browser's Origin through the CSRF
	// check: the CLI's pre-session routes, which carry no credentials.
	AnyOrigin bool
}

// Resources are what Check loaded for a request.
type Resources struct {
	Project store.Project
	// ProjectOwner is set when the actor owns Project.
	ProjectOwner bool
	Site         store.Site
	SiteRole     string
}

// Check applies p to the actor and loads the resource the path names (id is
// the {id} or {site} path value). now is the request's time, for Sudo.
func Check(ctx context.Context, q store.Queries, p Policy, a Actor, id string, now time.Time) (Resources, error) {
	if err := checkAuth(p, a, now); err != nil {
		return Resources{}, err
	}
	switch p.Resource {
	case Project:
		return checkProject(ctx, q, a, id, p.Need)
	case Site:
		return checkSite(ctx, q, a, id, p.Need)
	case TrashedProject:
		return checkTrashed(ctx, q, a, id)
	}
	return Resources{}, nil
}

// CheckTx is Check run again inside a write's transaction, holding the locks
// that make its answer still true when the write commits: the project's
// (writes to it and moves of it take it) and its site's (membership changes
// take it). Check alone, before the transaction, could be answered for a
// member who is removed before the write lands. Locks are taken project
// first, then site, then user (quota.NewProject), everywhere, so they cannot
// deadlock. sites are other sites the write will lock, such as a move's
// destination: they are locked with the project's own, in ID order, so two
// moves between the same sites in opposite directions cannot deadlock.
func CheckTx(ctx context.Context, q store.Queries, p Policy, a Actor, id string, now time.Time, sites ...string) (Resources, error) {
	if err := checkAuth(p, a, now); err != nil {
		return Resources{}, err
	}
	switch p.Resource {
	case Project:
		if err := lockProject(ctx, q, id, q.GetProject, sites); err != nil {
			return Resources{}, err
		}
		return checkProject(ctx, q, a, id, p.Need)
	case TrashedProject:
		if err := lockProject(ctx, q, id, q.GetDeletedProject, nil); err != nil {
			return Resources{}, err
		}
		return checkTrashed(ctx, q, a, id)
	case Site:
		site, err := q.GetSiteByName(ctx, id)
		if err != nil {
			return Resources{}, hidden(err)
		}
		if err := q.LockKey(ctx, store.LockSite(site.ID)); err != nil {
			return Resources{}, err
		}
		return checkSite(ctx, q, a, id, p.Need)
	}
	return Resources{}, nil
}

// lockProject takes the locks of project id, which get reads, and then of
// its site and the other sites.
func lockProject(ctx context.Context, q store.Queries, id string, get func(context.Context, string) (store.Project, error), sites []string) error {
	if !store.IsID(store.PrefixProject, id) {
		return ErrHidden
	}
	if err := q.LockKey(ctx, store.LockProject(id)); err != nil {
		return err
	}
	project, err := get(ctx, id)
	if err != nil {
		return hidden(err)
	}
	sites = slices.Compact(slices.Sorted(slices.Values(append([]string{project.SiteID}, sites...))))
	for _, site := range sites {
		if site == "" {
			continue
		}
		if err := q.LockKey(ctx, store.LockSite(site)); err != nil {
			return err
		}
	}
	return nil
}

// hidden is ErrHidden for a missing row, and err otherwise.
func hidden(err error) error {
	if errors.Is(err, store.ErrNotFound) {
		return ErrHidden
	}
	return err
}

func checkAuth(p Policy, a Actor, now time.Time) error {
	if p.Auth == Public {
		return nil
	}
	if !a.SignedIn() {
		return ErrUnauthenticated
	}
	if a.Token != nil {
		switch {
		case p.Token == "":
			return ErrTokenNotAllowed
		case p.Token != AnyToken && !slices.Contains(a.Token.Scopes, p.Token):
			return ErrInsufficientScope
		}
		return nil
	}
	if p.TokenOnly {
		return ErrTokenRequired
	}
	if a.Session.Recovery && !p.Recovery {
		return ErrRecoverySession
	}
	if p.Auth == Sudo && now.Sub(a.Session.AuthenticatedAt) > SudoWindow {
		return ErrReauthRequired
	}
	return nil
}

func checkProject(ctx context.Context, q store.Queries, a Actor, id string, need Need) (Resources, error) {
	if !store.IsID(store.PrefixProject, id) {
		return Resources{}, ErrHidden
	}
	p, err := q.GetProject(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return Resources{}, ErrHidden
	}
	if err != nil {
		return Resources{}, err
	}
	if !a.Reaches(p.SiteID) {
		return Resources{}, ErrHidden
	}
	owner := p.OwnerID == a.User.ID
	if !owner {
		member, err := IsSiteMember(ctx, q, a, p.SiteID)
		if err != nil {
			return Resources{}, err
		}
		if !member {
			return Resources{}, ErrHidden
		}
		if need == Own {
			return Resources{}, ErrForbidden
		}
	}
	return Resources{Project: p, ProjectOwner: owner}, nil
}

// checkTrashed hides a deleted project from all but its owner: as with
// deleting it, its site's members have no say.
func checkTrashed(ctx context.Context, q store.Queries, a Actor, id string) (Resources, error) {
	if !store.IsID(store.PrefixProject, id) {
		return Resources{}, ErrHidden
	}
	p, err := q.GetDeletedProject(ctx, id)
	if err != nil {
		return Resources{}, hidden(err)
	}
	if p.OwnerID != a.User.ID || !a.Reaches(p.SiteID) {
		return Resources{}, ErrHidden
	}
	return Resources{Project: p, ProjectOwner: true}, nil
}

func checkSite(ctx context.Context, q store.Queries, a Actor, name string, need Need) (Resources, error) {
	s, err := q.GetSiteByName(ctx, name)
	if errors.Is(err, store.ErrNotFound) {
		return Resources{}, ErrHidden
	}
	if err != nil {
		return Resources{}, err
	}
	if !a.Reaches(s.ID) {
		return Resources{}, ErrHidden
	}
	role, err := q.GetSiteRole(ctx, s.ID, a.User.ID)
	if errors.Is(err, store.ErrNotFound) {
		return Resources{}, ErrHidden
	}
	if err != nil {
		return Resources{}, err
	}
	if need == Own && role != store.RoleOwner {
		return Resources{}, ErrForbidden
	}
	return Resources{Site: s, SiteRole: role}, nil
}

// IsSiteMember reports whether the actor has any role in a site ("" is no site).
func IsSiteMember(ctx context.Context, q store.Queries, a Actor, siteID string) (bool, error) {
	if siteID == "" || !a.SignedIn() {
		return false, nil
	}
	_, err := q.GetSiteRole(ctx, siteID, a.User.ID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

// SiteForProject checks that the actor may put a project in the named site:
// they must be a member. A site they are not in is ErrHidden. Call it in the
// transaction that writes the project: it takes the site's lock, so the
// membership cannot be removed before the write commits.
func SiteForProject(ctx context.Context, q store.Queries, a Actor, siteID string) error {
	if !store.IsID(store.PrefixSite, siteID) {
		return ErrHidden
	}
	if err := q.LockKey(ctx, store.LockSite(siteID)); err != nil {
		return err
	}
	member, err := IsSiteMember(ctx, q, a, siteID)
	if err != nil {
		return err
	}
	if !member {
		return ErrHidden
	}
	return nil
}
