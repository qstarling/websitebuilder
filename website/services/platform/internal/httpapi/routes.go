package httpapi

import (
	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
)

// Policies used by the route table.
var (
	public = authz.Policy{Auth: authz.Public}
	// preSession is for sign-up, sign-in and recovery: no session cookie is read.
	preSession = authz.Policy{Auth: authz.Public, IgnoreSession: true}
	signedIn   = authz.Policy{Auth: authz.Session}
	anySession = authz.Policy{Auth: authz.Session, Recovery: true}
	sudo       = authz.Policy{Auth: authz.Sudo}
	sudoAny    = authz.Policy{Auth: authz.Sudo, Recovery: true}
	projectUse = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Use}
	projectOwn = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Own}
	siteMember = authz.Policy{Auth: authz.Session, Resource: authz.Site, Need: authz.Use}
	siteOwner  = authz.Policy{Auth: authz.Session, Resource: authz.Site, Need: authz.Own}
)

const api = "/api/v1"

// routeTable is every route the server answers, with its policy.
func (s *Server) routeTable() []route {
	return []route{
		{pattern: "GET /healthz", policy: public, handler: s.healthz},
		{pattern: "GET /readyz", policy: public, handler: s.readyz},
		{pattern: "GET /metrics", policy: public, handler: s.serveMetrics},

		{pattern: "GET " + api + "/session", policy: anySession, handler: s.getSession},
		{pattern: "POST " + api + "/auth/register/begin", policy: preSession, bucket: ratelimit.Register, handler: s.registerBegin},
		{pattern: "POST " + api + "/auth/register/finish", policy: preSession, handler: s.registerFinish},
		{pattern: "POST " + api + "/auth/login/begin", policy: preSession, bucket: ratelimit.Login, handler: s.loginBegin},
		{pattern: "POST " + api + "/auth/login/finish", policy: preSession, handler: s.loginFinish},
		{pattern: "POST " + api + "/auth/reauth/begin", policy: signedIn, handler: s.reauthBegin},
		{pattern: "POST " + api + "/auth/reauth/finish", policy: signedIn, handler: s.reauthFinish},
		{pattern: "POST " + api + "/auth/recover", policy: preSession, bucket: ratelimit.RecoverIP, handler: s.recoverAccount},
		{pattern: "POST " + api + "/auth/logout", policy: anySession, handler: s.logout},

		{pattern: "GET " + api + "/account", policy: signedIn, handler: s.getAccount},
		{pattern: "PATCH " + api + "/account", policy: signedIn, handler: s.patchAccount},
		{pattern: "GET " + api + "/account/passkeys", policy: anySession, handler: s.listPasskeys},
		{pattern: "POST " + api + "/account/passkeys/begin", policy: sudoAny, handler: s.addPasskeyBegin},
		{pattern: "POST " + api + "/account/passkeys/finish", policy: sudoAny, handler: s.addPasskeyFinish},
		{pattern: "PATCH " + api + "/account/passkeys/{passkey}", policy: signedIn, handler: s.renamePasskey},
		{pattern: "DELETE " + api + "/account/passkeys/{passkey}", policy: sudoAny, handler: s.deletePasskey},
		{pattern: "POST " + api + "/account/recovery-codes", policy: sudoAny, handler: s.newRecoveryCodes},
		{pattern: "GET " + api + "/account/sessions", policy: signedIn, handler: s.listSessions},
		{pattern: "DELETE " + api + "/account/sessions", policy: signedIn, handler: s.deleteOtherSessions},
		{pattern: "DELETE " + api + "/account/sessions/{session}", policy: signedIn, handler: s.deleteSession},
	}
}
