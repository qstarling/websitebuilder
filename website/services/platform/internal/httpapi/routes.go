package httpapi

import (
	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
)

// Policies used by the route table.
var (
	public = authz.Policy{Auth: authz.Public}
	// preSession is for sign-up, sign-in and recovery, and for the routes that
	// check a bearer token of their own: no session cookie or API token is read.
	preSession = authz.Policy{Auth: authz.Public, IgnoreSession: true}
	signedIn   = authz.Policy{Auth: authz.Session}
	anySession = authz.Policy{Auth: authz.Session, Recovery: true}
	sudo       = authz.Policy{Auth: authz.Sudo}
	sudoAny    = authz.Policy{Auth: authz.Sudo, Recovery: true}
	projectUse = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Use}
	projectOwn = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Own}
	siteMember = authz.Policy{Auth: authz.Session, Resource: authz.Site, Need: authz.Use}
	siteOwner  = authz.Policy{Auth: authz.Session, Resource: authz.Site, Need: authz.Own}
	// projectRestore is for a project in the trash, which only its owner reaches.
	projectRestore = authz.Policy{Auth: authz.Session, Resource: authz.TrashedProject, Need: authz.Own}

	// API tokens reach only the routes whose policy names a scope they have.
	signedInOrToken = authz.Policy{Auth: authz.Session, Token: authz.AnyToken}
	tokenOnly       = authz.Policy{Auth: authz.Session, Token: authz.AnyToken, TokenOnly: true}
	readProjects    = authz.Policy{Auth: authz.Session, Token: authz.ScopeProjectsRead}
	projectRead     = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Use, Token: authz.ScopeProjectsRead}
	projectWrite    = authz.Policy{Auth: authz.Session, Resource: authz.Project, Need: authz.Use, Token: authz.ScopeProjectsWrite}
	siteDeploy      = authz.Policy{Auth: authz.Session, Resource: authz.Site, Need: authz.Use, Token: authz.ScopeDeploy}
	uploads         = authz.Policy{Auth: authz.Session, Token: authz.ScopeDeploy}
	// cliPreSession is for the CLI's device flow: no session, no Origin.
	cliPreSession = authz.Policy{Auth: authz.Public, IgnoreSession: true, AnyOrigin: true}
)

const api = "/api/v1"

// routeTable is every route the server answers, with its policy.
func (s *Server) routeTable() []route {
	return []route{
		{pattern: "GET /healthz", policy: public, handler: s.healthz},
		{pattern: "GET /readyz", policy: public, handler: s.readyz},
		{pattern: "GET /metrics", policy: preSession, handler: s.serveMetrics},

		// Public: signed out it answers 200 with no user, so the editor can ask without a failed request.
		{pattern: "GET " + api + "/session", policy: public, handler: s.getSession},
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

		{pattern: "GET " + api + "/account/tokens", policy: signedIn, handler: s.listAPITokens},
		{pattern: "POST " + api + "/account/tokens", policy: sudo, handler: s.createAPIToken},
		{pattern: "DELETE " + api + "/account/tokens/current", policy: tokenOnly, handler: s.deleteCurrentAPIToken},
		{pattern: "DELETE " + api + "/account/tokens/{token}", policy: signedIn, handler: s.deleteAPIToken},

		{pattern: "POST " + api + "/cli/login", policy: cliPreSession, bucket: ratelimit.CLILogin, handler: s.startCLILogin},
		{pattern: "POST " + api + "/cli/login/poll", policy: cliPreSession, bucket: ratelimit.CLIPoll, handler: s.pollCLILogin},
		{pattern: "GET " + api + "/cli/login/{code}", policy: signedIn, bucket: ratelimit.CLICode, handler: s.getCLILogin},
		{pattern: "POST " + api + "/cli/login/approve", policy: sudo, bucket: ratelimit.CLICode, handler: s.approveCLILogin},

		{pattern: "GET " + api + "/deploy-keys", policy: public, handler: s.deployKeys},
		{pattern: "POST " + api + "/sites/{site}/deploy-tokens", policy: siteDeploy, handler: s.createDeployToken},
		{pattern: "POST " + api + "/upload-tokens", policy: uploads, handler: s.createUploadToken},

		{pattern: "GET " + api + "/sites", policy: signedInOrToken, handler: s.listSites},
		{pattern: "POST " + api + "/sites", policy: signedIn, handler: s.createSite},
		{pattern: "GET " + api + "/sites/{site}", policy: siteMember, handler: s.getSite},
		{pattern: "DELETE " + api + "/sites/{site}", policy: siteOwner, handler: s.deleteSite},
		{pattern: "PUT " + api + "/sites/{site}/members/{username}", policy: siteOwner, handler: s.putMember},
		{pattern: "DELETE " + api + "/sites/{site}/members/{username}", policy: siteOwner, handler: s.deleteMember},
		// Anyone added to a site, without being asked, can take themselves out.
		{pattern: "POST " + api + "/sites/{site}/leave", policy: siteMember, handler: s.leaveSite},
		{pattern: "GET " + api + "/sites/{site}/domains", policy: siteMember, handler: s.listDomains},
		{pattern: "POST " + api + "/sites/{site}/domains", policy: siteOwner, handler: s.addDomain},
		{pattern: "POST " + api + "/sites/{site}/domains/{domain}/verify", policy: siteOwner, handler: s.verifyDomain},
		{pattern: "DELETE " + api + "/sites/{site}/domains/{domain}", policy: siteOwner, handler: s.removeDomain},
		// pb-host's domain map, with PB_API_HOST_TOKEN checked by the handler, as /metrics does.
		{pattern: "GET " + api + "/host/domains", policy: preSession, handler: s.hostDomains},

		{pattern: "GET " + api + "/projects", policy: readProjects, handler: s.listProjects},
		{pattern: "POST " + api + "/projects", policy: signedIn, handler: s.createProject},
		{pattern: "GET " + api + "/projects/deleted", policy: signedIn, handler: s.listDeletedProjects},
		{pattern: "POST " + api + "/projects/{id}/restore", policy: projectRestore, handler: s.restoreProject},
		{pattern: "GET " + api + "/projects/{id}", policy: projectRead, handler: s.getProject},
		{pattern: "PATCH " + api + "/projects/{id}", policy: projectUse, handler: s.patchProject},
		{pattern: "DELETE " + api + "/projects/{id}", policy: projectOwn, handler: s.deleteProject},
		{pattern: "GET " + api + "/projects/{id}/configurations", policy: projectRead, handler: s.listConfigurations},
		{pattern: "POST " + api + "/projects/{id}/configurations", policy: projectUse, handler: s.createConfiguration},
		{pattern: "PATCH " + api + "/projects/{id}/configurations/{name}", policy: projectUse, handler: s.renameConfiguration},
		{pattern: "DELETE " + api + "/projects/{id}/configurations/{name}", policy: projectUse, handler: s.deleteConfiguration},
		{pattern: "GET " + api + "/projects/{id}/configurations/{name}/document", policy: projectRead, handler: s.getConfigurationDocument},
		{pattern: "POST " + api + "/projects/{id}/configurations/{name}/revisions", policy: projectWrite, handler: s.pushRevision},
		{pattern: "POST " + api + "/projects/{id}/configurations/{name}/restore", policy: projectUse, handler: s.restoreRevision},
		{pattern: "GET " + api + "/projects/{id}/revisions", policy: projectRead, handler: s.listRevisions},
		{pattern: "GET " + api + "/projects/{id}/revisions/{rid}", policy: projectRead, handler: s.getRevision},
		{pattern: "GET " + api + "/projects/{id}/revisions/{rid}/document", policy: projectRead, handler: s.getRevisionDocument},
	}
}
