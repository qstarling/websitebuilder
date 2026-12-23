package storetest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Run is the conformance suite: every store passes all of it.
func Run(t *testing.T, open func(testing.TB) TestStore) {
	tests := []struct {
		name string
		fn   func(*testing.T, TestStore)
	}{
		{"Users", testUsers},
		{"Credentials", testCredentials},
		{"RecoveryCodes", testRecoveryCodes},
		{"Ceremonies", testCeremonies},
		{"Sessions", testSessions},
		{"Invites", testInvites},
		{"SitesAndMembers", testSites},
		{"SiteDomains", testSiteDomains},
		{"ProjectAccessAndCursor", testProjects},
		{"BlobsAreDeduplicatedPerProject", testBlobs},
		{"RevisionsAndIdempotencyKeys", testRevisions},
		{"RevisionsAreAppendOnly", testAppendOnly},
		{"Configurations", testConfigurations},
		{"Transactions", testTransactions},
		{"ConcurrentAdvance", testConcurrentAdvance},
		{"LockKeySerializes", testLockKey},
		{"HoldAssetRefs", testHoldAssetRefs},
		{"Audit", testAudit},
		{"APITokens", testAPITokens},
		{"CLILogins", testCLILogins},
		{"Operations", testOperations},
		{"RestoredCredentials", testRestoredCredentials},
		{"RetentionQueries", testRetentionQueries},
		{"Trash", testTrash},
		{"AssetGCQueries", testAssetGCQueries},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			tc.fn(t, open(t))
		})
	}
}

var ctx = context.Background()

// base is a fixed time with microseconds, to check they survive.
var base = time.Date(2026, 11, 2, 10, 30, 0, 123456000, time.UTC)

func at(minutes int) time.Time { return base.Add(time.Duration(minutes) * time.Minute) }

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantErr(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("got %v, want %v", err, want)
	}
}

// User creates a user with a username.
func User(t *testing.T, s store.Queries, username string) store.User {
	t.Helper()
	u := store.User{
		ID: store.NewID(store.PrefixUser), Username: username, DisplayName: "User " + username,
		WebAuthnHandle: []byte("handle-" + username), QuotaBytes: 1 << 20, CreatedAt: base,
	}
	must(t, s.CreateUser(ctx, u))
	return u
}

// Project creates a project with a first revision and its main configuration.
func Project(t *testing.T, s store.Store, owner store.User, siteID string, created time.Time) (store.Project, store.Revision, store.Configuration) {
	t.Helper()
	p := store.Project{ID: store.NewID(store.PrefixProject), OwnerID: owner.ID, SiteID: siteID, Name: "p", CreatedAt: created, UpdatedAt: created}
	doc := []byte(`{"schemaVersion":9}`)
	sum := Sum(doc)
	cfg := store.Configuration{ID: store.NewID(store.PrefixConfiguration), ProjectID: p.ID, Name: store.MainConfiguration, UpdatedBy: owner.ID, UpdatedAt: created}
	rev := store.Revision{
		ID: store.NewID(store.PrefixRevision), ProjectID: p.ID, ConfigurationID: cfg.ID, BlobSHA256: sum, Size: int64(len(doc)),
		SchemaVersion: 9, AuthorID: owner.ID, Kind: store.KindImport, CreatedAt: created,
	}
	cfg.RevisionID = rev.ID
	must(t, s.Tx(ctx, func(q store.Queries) error {
		if err := q.CreateProject(ctx, p); err != nil {
			return err
		}
		if _, err := q.PutBlob(ctx, store.Blob{ProjectID: p.ID, SHA256: sum, Bytes: doc, Size: int64(len(doc))}); err != nil {
			return err
		}
		if err := q.CreateRevision(ctx, rev); err != nil {
			return err
		}
		return q.CreateConfiguration(ctx, cfg)
	}))
	return p, rev, cfg
}

// Sum is the SHA-256 of a document, as blobs are keyed.
func Sum(doc []byte) []byte {
	sum := sha256.Sum256(doc)
	return sum[:]
}

// push adds a revision on top of cfg's head and advances it.
func push(t *testing.T, s store.Queries, cfg *store.Configuration, author string, created time.Time, key string) store.Revision {
	t.Helper()
	head, err := s.GetRevision(ctx, cfg.ProjectID, cfg.RevisionID)
	must(t, err)
	r := store.Revision{
		ID: store.NewID(store.PrefixRevision), ProjectID: cfg.ProjectID, ParentID: head.ID, ConfigurationID: cfg.ID,
		BlobSHA256: head.BlobSHA256, Size: head.Size, SchemaVersion: 9, AuthorID: author, Kind: store.KindAutosave,
		IdempotencyKey: key, CreatedAt: created,
	}
	must(t, s.CreateRevision(ctx, r))
	must(t, s.AdvanceConfiguration(ctx, cfg.ID, head.ID, r.ID, author, created))
	cfg.RevisionID = r.ID
	return r
}

func testUsers(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	dup := alice
	dup.ID, dup.WebAuthnHandle = store.NewID(store.PrefixUser), []byte("other")
	wantErr(t, s.CreateUser(ctx, dup), store.ErrConflict)
	dup.Username, dup.WebAuthnHandle = "alice2", alice.WebAuthnHandle
	wantErr(t, s.CreateUser(ctx, dup), store.ErrConflict)

	for _, get := range []func() (store.User, error){
		func() (store.User, error) { return s.GetUser(ctx, alice.ID) },
		func() (store.User, error) { return s.GetUserByUsername(ctx, "alice") },
		func() (store.User, error) { return s.GetUserByHandle(ctx, alice.WebAuthnHandle) },
	} {
		got, err := get()
		must(t, err)
		if !got.CreatedAt.Equal(base) || got.CreatedAt.Location() != time.UTC || got.DisabledAt != nil || got.Username != "alice" {
			t.Errorf("got %+v", got)
		}
	}
	_, err := s.GetUser(ctx, "usr_missing")
	wantErr(t, err, store.ErrNotFound)
	n, err := s.CountUsers(ctx)
	must(t, err)
	if n != 1 {
		t.Errorf("%d users", n)
	}
	must(t, s.UpdateUserDisplayName(ctx, alice.ID, "Alice A."))
	must(t, s.DisableUser(ctx, alice.ID, at(1)))
	got, err := s.GetUser(ctx, alice.ID)
	must(t, err)
	if got.DisplayName != "Alice A." || got.DisabledAt == nil || !got.DisabledAt.Equal(at(1)) {
		t.Errorf("got %+v", got)
	}
	wantErr(t, s.UpdateUserDisplayName(ctx, "usr_missing", "x"), store.ErrNotFound)
}

func testCredentials(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	c := store.Credential{
		ID: []byte{1, 2, 3}, UserID: alice.ID, PublicKey: []byte("pk"), SignCount: 7, AAGUID: make([]byte, 16),
		Transports: []string{"internal", "hybrid"}, BackupEligible: true, AttestationFmt: "none", Name: "Laptop", CreatedAt: base,
	}
	must(t, s.CreateCredential(ctx, c))
	dup := c
	dup.UserID = bob.ID
	wantErr(t, s.CreateCredential(ctx, dup), store.ErrConflict)

	must(t, s.UpdateCredentialUse(ctx, c.ID, 9, true, at(2)))
	got, err := s.GetCredential(ctx, c.ID)
	must(t, err)
	if got.SignCount != 9 || !got.BackupState || !got.BackupEligible || got.LastUsedAt == nil || !got.LastUsedAt.Equal(at(2)) ||
		!slices.Equal(got.Transports, c.Transports) {
		t.Errorf("got %+v", got)
	}
	// Bob cannot rename or delete Alice's credential.
	wantErr(t, s.RenameCredential(ctx, bob.ID, c.ID, "mine"), store.ErrNotFound)
	wantErr(t, s.DeleteCredential(ctx, bob.ID, c.ID), store.ErrNotFound)
	must(t, s.RenameCredential(ctx, alice.ID, c.ID, "Phone"))
	list, err := s.ListCredentials(ctx, alice.ID)
	must(t, err)
	if len(list) != 1 || list[0].Name != "Phone" {
		t.Errorf("list %+v", list)
	}
	n, err := s.CountCredentials(ctx, alice.ID)
	must(t, err)
	must(t, s.DeleteCredential(ctx, alice.ID, c.ID))
	if n != 1 {
		t.Errorf("count %d", n)
	}
	_, err = s.GetCredential(ctx, c.ID)
	wantErr(t, err, store.ErrNotFound)
}

func testRecoveryCodes(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	for i := range 3 {
		must(t, s.CreateRecoveryCode(ctx, store.RecoveryCode{ID: store.NewID(store.PrefixRecoveryCode), UserID: alice.ID, CodeHash: []byte{byte(i)}}))
	}
	codes, err := s.ListUnusedRecoveryCodes(ctx, alice.ID)
	must(t, err)
	if len(codes) != 3 {
		t.Fatalf("%d codes", len(codes))
	}
	must(t, s.UseRecoveryCode(ctx, codes[0].ID, at(1)))
	wantErr(t, s.UseRecoveryCode(ctx, codes[0].ID, at(2)), store.ErrNotFound)
	codes, err = s.ListUnusedRecoveryCodes(ctx, alice.ID)
	must(t, err)
	if len(codes) != 2 {
		t.Errorf("%d unused codes", len(codes))
	}
	must(t, s.DeleteRecoveryCodes(ctx, alice.ID))
	codes, err = s.ListUnusedRecoveryCodes(ctx, alice.ID)
	must(t, err)
	if len(codes) != 0 {
		t.Errorf("%d codes left", len(codes))
	}
}

func testCeremonies(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	open := store.Ceremony{ID: store.NewID(store.PrefixCeremony), Kind: "login", SessionData: []byte("{}"), IP: "192.0.2.1", ExpiresAt: at(5)}
	expired := store.Ceremony{ID: store.NewID(store.PrefixCeremony), Kind: "reauth", UserID: alice.ID, SessionData: []byte("{}"), IP: "192.0.2.1", ExpiresAt: at(-1)}
	must(t, s.CreateCeremony(ctx, open))
	must(t, s.CreateCeremony(ctx, expired))
	n, err := s.CountOpenCeremonies(ctx, "192.0.2.1", base)
	must(t, err)
	if n != 1 {
		t.Errorf("%d open ceremonies", n)
	}
	got, err := s.TakeCeremony(ctx, expired.ID)
	must(t, err)
	if got.UserID != alice.ID || !got.ExpiresAt.Equal(at(-1)) || got.Kind != "reauth" {
		t.Errorf("got %+v", got)
	}
	_, err = s.TakeCeremony(ctx, expired.ID)
	wantErr(t, err, store.ErrNotFound)
	must(t, s.DeleteExpiredCeremonies(ctx, at(10)))
	_, err = s.TakeCeremony(ctx, open.ID)
	wantErr(t, err, store.ErrNotFound)
}

func testSessions(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	mk := func(id string, idle, abs time.Time) store.Session {
		ses := store.Session{
			IDHash: []byte(id), UserID: alice.ID, CreatedAt: base, LastSeenAt: base, IdleExpiresAt: idle, ExpiresAt: abs,
			AuthenticatedAt: base, UserAgent: "test", IPPrefix: "192.0.2.0/24",
		}
		must(t, s.CreateSession(ctx, ses))
		return ses
	}
	live := mk("live", at(60), at(120))
	mk("idle", at(-1), at(120))
	mk("old", at(60), at(-1))
	list, err := s.ListSessions(ctx, alice.ID, base)
	must(t, err)
	if len(list) != 1 || !bytes.Equal(list[0].IDHash, live.IDHash) {
		t.Errorf("live sessions %+v", list)
	}
	must(t, s.TouchSession(ctx, live.IDHash, at(5), at(90)))
	got, err := s.GetSession(ctx, live.IDHash)
	must(t, err)
	if !got.LastSeenAt.Equal(at(5)) || !got.IdleExpiresAt.Equal(at(90)) || got.Recovery {
		t.Errorf("got %+v", got)
	}
	must(t, s.DeleteExpiredSessions(ctx, base))
	mk("other", at(60), at(120))
	must(t, s.DeleteOtherSessions(ctx, alice.ID, live.IDHash))
	list, err = s.ListSessions(ctx, alice.ID, base)
	must(t, err)
	if len(list) != 1 {
		t.Errorf("%d sessions after deleting the others", len(list))
	}
	must(t, s.DeleteUserSessions(ctx, alice.ID))
	_, err = s.GetSession(ctx, live.IDHash)
	wantErr(t, err, store.ErrNotFound)
}

func testInvites(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	must(t, s.CreateInvite(ctx, store.Invite{CodeHash: []byte("good"), CreatedBy: alice.ID, ExpiresAt: at(60)}))
	must(t, s.CreateInvite(ctx, store.Invite{CodeHash: []byte("stale"), ExpiresAt: at(-1)}))
	wantErr(t, s.UseInvite(ctx, []byte("stale"), bob.ID, base), store.ErrNotFound)
	must(t, s.UseInvite(ctx, []byte("good"), bob.ID, base))
	wantErr(t, s.UseInvite(ctx, []byte("good"), bob.ID, base), store.ErrNotFound)
	got, err := s.GetInvite(ctx, []byte("good"))
	must(t, err)
	if got.UsedBy != bob.ID || got.CreatedBy != alice.ID || got.UsedAt == nil {
		t.Errorf("got %+v", got)
	}
}

func testSites(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: alice.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, site))
	wantErr(t, s.CreateSite(ctx, store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: bob.ID, CreatedAt: base}), store.ErrConflict)
	must(t, s.PutSiteMember(ctx, site.ID, alice.ID, store.RoleOwner))
	must(t, s.PutSiteMember(ctx, site.ID, bob.ID, store.RoleOwner))
	must(t, s.PutSiteMember(ctx, site.ID, bob.ID, store.RoleEditor)) // a second put changes the role
	role, err := s.GetSiteRole(ctx, site.ID, bob.ID)
	must(t, err)
	owners, err := s.CountSiteOwners(ctx, site.ID)
	must(t, err)
	if role != store.RoleEditor || owners != 1 {
		t.Errorf("bob is %q, %d owners", role, owners)
	}
	members, err := s.ListSiteMembers(ctx, site.ID)
	must(t, err)
	if len(members) != 2 || members[0].Username != "alice" || members[1].Role != store.RoleEditor {
		t.Errorf("members %+v", members)
	}
	sites, err := s.ListSitesForUser(ctx, bob.ID)
	must(t, err)
	if len(sites) != 1 || sites[0].Name != "blog" || sites[0].Role != store.RoleEditor {
		t.Errorf("bob's sites %+v", sites)
	}
	if n, err := s.CountSitesCreatedBy(ctx, alice.ID); err != nil || n != 1 {
		t.Errorf("alice created %d sites (%v)", n, err)
	}
	byName, err := s.GetSiteByName(ctx, "blog")
	must(t, err)
	if byName.ID != site.ID || !byName.CreatedAt.Equal(base) {
		t.Errorf("by name %+v", byName)
	}

	// Deleting a site removes its members and takes its projects out of it.
	p, _, _ := Project(t, s, alice, site.ID, base)
	must(t, s.DeleteSiteMember(ctx, site.ID, bob.ID))
	wantErr(t, s.DeleteSiteMember(ctx, site.ID, bob.ID), store.ErrNotFound)
	must(t, s.DeleteSite(ctx, site.ID))
	_, err = s.GetSiteRole(ctx, site.ID, alice.ID)
	wantErr(t, err, store.ErrNotFound)
	got, err := s.GetProject(ctx, p.ID)
	must(t, err)
	if got.SiteID != "" {
		t.Errorf("project still in site %q", got.SiteID)
	}
}

func testProjects(t *testing.T, s TestStore) {
	alice, bob, carol := User(t, s, "alice"), User(t, s, "bob"), User(t, s, "carol")
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "team", CreatedBy: alice.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, site))
	must(t, s.PutSiteMember(ctx, site.ID, alice.ID, store.RoleOwner))
	must(t, s.PutSiteMember(ctx, site.ID, bob.ID, store.RoleEditor))

	// Five of alice's projects, two at the same instant, so the cursor's ID breaks the tie.
	var ids []string
	for i, minute := range []int{1, 2, 2, 3, 4} {
		siteID := ""
		if i == 4 {
			siteID = site.ID
		}
		p, _, _ := Project(t, s, alice, siteID, at(minute))
		ids = append(ids, p.ID)
	}
	carols, _, _ := Project(t, s, carol, "", at(5))
	deleted, _, _ := Project(t, s, alice, "", at(6))
	must(t, s.DeleteProject(ctx, deleted.ID, at(7)))
	wantErr(t, s.DeleteProject(ctx, deleted.ID, at(8)), store.ErrNotFound)
	_, err := s.GetProject(ctx, deleted.ID)
	wantErr(t, err, store.ErrNotFound)

	// Newest first, (created_at, id) descending, in pages of two.
	want := slices.Clone(ids)
	slices.SortFunc(want, func(a, b string) int {
		ia, ib := slices.Index(ids, a), slices.Index(ids, b)
		ma, mb := []int{1, 2, 2, 3, 4}[ia], []int{1, 2, 2, 3, 4}[ib]
		if ma != mb {
			return mb - ma
		}
		return bytes.Compare([]byte(b), []byte(a))
	})
	var got []string
	page := store.Page{Limit: 2}
	for {
		items, err := s.ListProjectsForUser(ctx, alice.ID, page)
		must(t, err)
		for _, it := range items {
			got = append(got, it.ID)
			if len(it.Configurations) != 1 || it.Configurations[0].Name != store.MainConfiguration ||
				it.Configurations[0].RevisionID == "" || it.Configurations[0].UpdatedAt.IsZero() {
				t.Errorf("configurations %+v", it.Configurations)
			}
		}
		if len(items) < page.Limit {
			break
		}
		last := items[len(items)-1]
		page.After = store.Cursor{CreatedAt: last.CreatedAt, ID: last.ID}
	}
	if !slices.Equal(got, want) {
		t.Errorf("alice's projects\n got %v\nwant %v", got, want)
	}

	// Bob sees only the one in the site he is a member of; carol only her own.
	bobs, err := s.ListProjectsForUser(ctx, bob.ID, store.Page{Limit: 50})
	must(t, err)
	if len(bobs) != 1 || bobs[0].ID != ids[4] {
		t.Errorf("bob's projects %+v", bobs)
	}
	carolsList, err := s.ListProjectsForUser(ctx, carol.ID, store.Page{Limit: 50})
	must(t, err)
	if len(carolsList) != 1 || carolsList[0].ID != carols.ID {
		t.Errorf("carol's projects %+v", carolsList)
	}

	n, err := s.CountOwnedProjects(ctx, alice.ID)
	must(t, err)
	if n != 5 {
		t.Errorf("alice owns %d live projects", n)
	}
	must(t, s.AddProjectBytes(ctx, ids[0], 100))
	must(t, s.AddProjectBytes(ctx, deleted.ID, 50))
	sum, err := s.SumOwnedBytes(ctx, alice.ID)
	must(t, err)
	if sum != 150 {
		t.Errorf("alice uses %d bytes, deleted projects included", sum)
	}
	p, err := s.GetProject(ctx, ids[0])
	must(t, err)
	must(t, s.MoveProject(ctx, p.ID, site.ID, at(8)))
	// Each update sets only its own column.
	must(t, s.RenameProject(ctx, p.ID, "renamed", at(9)))
	got2, err := s.GetProject(ctx, ids[0])
	must(t, err)
	if got2.Name != "renamed" || got2.SiteID != site.ID || !got2.UpdatedAt.Equal(at(9)) || got2.BytesUsed != 100 {
		t.Errorf("renamed %+v", got2)
	}
	must(t, s.MoveProject(ctx, p.ID, "", at(10)))
	must(t, s.TouchProject(ctx, p.ID, at(11)))
	got3, err := s.GetProject(ctx, ids[0])
	must(t, err)
	if got3.Name != "renamed" || got3.SiteID != "" || !got3.UpdatedAt.Equal(at(11)) {
		t.Errorf("touched %+v", got3)
	}
	wantErr(t, s.TouchProject(ctx, deleted.ID, at(12)), store.ErrNotFound)
	wantErr(t, s.RenameProject(ctx, deleted.ID, "x", at(12)), store.ErrNotFound)
}

func testBlobs(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p1, rev, _ := Project(t, s, alice, "", base)
	p2, _, _ := Project(t, s, alice, "", base)
	doc := []byte(`{"schemaVersion":9}`)
	created, err := s.PutBlob(ctx, store.Blob{ProjectID: p1.ID, SHA256: rev.BlobSHA256, Bytes: doc, Size: int64(len(doc))})
	must(t, err)
	if created {
		t.Error("the same blob in the same project was stored twice")
	}
	other := []byte(`{"other":true}`)
	sum := sha256.Sum256(other)
	created, err = s.PutBlob(ctx, store.Blob{ProjectID: p2.ID, SHA256: sum[:], Bytes: other, Size: int64(len(other))})
	must(t, err)
	if !created {
		t.Error("a new blob was not stored")
	}
	got, err := s.GetBlob(ctx, p2.ID, sum[:])
	must(t, err)
	if !bytes.Equal(got.Bytes, other) || got.Size != int64(len(other)) {
		t.Errorf("got %+v", got)
	}
	_, err = s.GetBlob(ctx, p1.ID, sum[:])
	wantErr(t, err, store.ErrNotFound)
}

func testRevisions(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p, first, cfg := Project(t, s, alice, "", base)
	p2, _, cfg2 := Project(t, s, alice, "", base)
	r1 := push(t, s, &cfg, alice.ID, at(1), "key-1")
	push(t, s, &cfg2, alice.ID, at(1), "key-1") // the same key in another project is fine

	dup := r1
	dup.ID = store.NewID(store.PrefixRevision)
	wantErr(t, s.CreateRevision(ctx, dup), store.ErrConflict)

	got, err := s.GetRevisionByIdempotencyKey(ctx, p.ID, "key-1")
	must(t, err)
	if got.ID != r1.ID || got.ParentID != first.ID || got.IdempotencyKey != "key-1" || !got.CreatedAt.Equal(at(1)) {
		t.Errorf("by key %+v", got)
	}
	_, err = s.GetRevisionByIdempotencyKey(ctx, p.ID, "key-2")
	wantErr(t, err, store.ErrNotFound)
	_, err = s.GetRevision(ctx, p2.ID, r1.ID)
	wantErr(t, err, store.ErrNotFound)

	// A project's creation is found by the key of its first revision.
	p3 := store.Project{ID: store.NewID(store.PrefixProject), OwnerID: alice.ID, Name: "keyed", CreatedAt: base, UpdatedAt: base}
	must(t, s.CreateProject(ctx, p3))
	_, err = s.PutBlob(ctx, store.Blob{ProjectID: p3.ID, SHA256: first.BlobSHA256, Bytes: []byte(`{"schemaVersion":9}`), Size: 19})
	must(t, err)
	creation := store.Revision{ID: store.NewID(store.PrefixRevision), ProjectID: p3.ID, ConfigurationID: "cfg_x",
		BlobSHA256: first.BlobSHA256, Size: 19, SchemaVersion: 9, AuthorID: alice.ID, Kind: store.KindImport,
		IdempotencyKey: "create-1", CreatedAt: base}
	must(t, s.CreateRevision(ctx, creation))
	byCreation, err := s.GetCreationByIdempotencyKey(ctx, alice.ID, "create-1")
	must(t, err)
	if byCreation.ProjectID != p3.ID {
		t.Errorf("creation %+v", byCreation)
	}
	_, err = s.GetCreationByIdempotencyKey(ctx, alice.ID, "key-1") // not a first revision
	wantErr(t, err, store.ErrNotFound)

	// Listing: newest first, paged, optionally by configuration.
	other := store.Configuration{ID: store.NewID(store.PrefixConfiguration), ProjectID: p.ID, Name: "draft", RevisionID: first.ID, UpdatedBy: alice.ID, UpdatedAt: base}
	must(t, s.CreateConfiguration(ctx, other))
	r2 := push(t, s, &cfg, alice.ID, at(2), "")
	r3 := push(t, s, &other, alice.ID, at(3), "")
	all, err := s.ListRevisions(ctx, p.ID, "", store.Page{Limit: 10})
	must(t, err)
	if ids := revisionIDs(all); !slices.Equal(ids, []string{r3.ID, r2.ID, r1.ID, first.ID}) {
		t.Errorf("all revisions %v", ids)
	}
	mains, err := s.ListRevisions(ctx, p.ID, cfg.ID, store.Page{Limit: 2})
	must(t, err)
	if ids := revisionIDs(mains); !slices.Equal(ids, []string{r2.ID, r1.ID}) {
		t.Errorf("main's first page %v", ids)
	}
	rest, err := s.ListRevisions(ctx, p.ID, cfg.ID, store.Page{Limit: 2, After: store.Cursor{CreatedAt: r1.CreatedAt, ID: r1.ID}})
	must(t, err)
	if ids := revisionIDs(rest); !slices.Equal(ids, []string{first.ID}) {
		t.Errorf("main's second page %v", ids)
	}
}

func revisionIDs(rs []store.Revision) []string {
	ids := make([]string, len(rs))
	for i, r := range rs {
		ids[i] = r.ID
	}
	return ids
}

func testAppendOnly(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	_, rev, _ := Project(t, s, alice, "", base)
	for _, stmt := range []string{
		"UPDATE revisions SET message = 'rewritten' WHERE id = '%s'",
		"UPDATE revisions SET kind = 'checkpoint' WHERE id = '%s'",
	} {
		_, err := s.DB().ExecContext(ctx, fmt.Sprintf(stmt, rev.ID))
		if err == nil {
			t.Errorf("%q was allowed", stmt)
		}
	}
	got, err := s.GetRevision(ctx, rev.ProjectID, rev.ID)
	must(t, err)
	if got.Message != "" || got.Kind != store.KindImport {
		t.Errorf("revision changed: %+v", got)
	}
}

func testConfigurations(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p, first, cfg := Project(t, s, alice, "", base)
	draft := store.Configuration{ID: store.NewID(store.PrefixConfiguration), ProjectID: p.ID, Name: "draft", RevisionID: first.ID, UpdatedBy: alice.ID, UpdatedAt: base}
	must(t, s.CreateConfiguration(ctx, draft))
	dup := draft
	dup.ID = store.NewID(store.PrefixConfiguration)
	wantErr(t, s.CreateConfiguration(ctx, dup), store.ErrConflict)

	r := push(t, s, &cfg, alice.ID, at(1), "")
	// Advancing from a head that has moved is a conflict.
	wantErr(t, s.AdvanceConfiguration(ctx, cfg.ID, first.ID, r.ID, alice.ID, at(2)), store.ErrConflict)
	got, err := s.GetConfiguration(ctx, p.ID, store.MainConfiguration)
	must(t, err)
	if got.RevisionID != r.ID || !got.UpdatedAt.Equal(at(1)) {
		t.Errorf("main %+v", got)
	}
	n, err := s.CountConfigurations(ctx, p.ID)
	must(t, err)
	if n != 2 {
		t.Errorf("%d configurations", n)
	}
	wantErr(t, s.RenameConfiguration(ctx, draft.ID, store.MainConfiguration, at(3)), store.ErrConflict)
	must(t, s.RenameConfiguration(ctx, draft.ID, "staging", at(3)))
	list, err := s.ListConfigurations(ctx, p.ID)
	must(t, err)
	if len(list) != 2 || list[0].Name != store.MainConfiguration || list[1].Name != "staging" {
		t.Errorf("list %+v", list)
	}
	must(t, s.DeleteConfiguration(ctx, draft.ID))
	_, err = s.GetConfiguration(ctx, p.ID, "staging")
	wantErr(t, err, store.ErrNotFound)
	// The revisions it pointed at stay.
	if _, err := s.GetRevision(ctx, p.ID, first.ID); err != nil {
		t.Error(err)
	}
}

func testTransactions(t *testing.T, s TestStore) {
	boom := errors.New("boom")
	err := s.Tx(ctx, func(q store.Queries) error {
		User(t, q, "rolledback")
		return boom
	})
	wantErr(t, err, boom)
	_, err = s.GetUserByUsername(ctx, "rolledback")
	wantErr(t, err, store.ErrNotFound)

	func() {
		defer func() { _ = recover() }()
		_ = s.Tx(ctx, func(q store.Queries) error {
			User(t, q, "panicked")
			panic("in the middle")
		})
	}()
	_, err = s.GetUserByUsername(ctx, "panicked")
	wantErr(t, err, store.ErrNotFound)

	must(t, s.Tx(ctx, func(q store.Queries) error {
		User(t, q, "committed")
		// The transaction sees its own write.
		_, err := q.GetUserByUsername(ctx, "committed")
		return err
	}))
	if _, err := s.GetUserByUsername(ctx, "committed"); err != nil {
		t.Error(err)
	}
}

// testConcurrentAdvance races transactions that all advance main from the same
// head: exactly one wins, as two pushes with the same If-Match must.
func testConcurrentAdvance(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p, first, cfg := Project(t, s, alice, "", base)
	const racers = 8
	var wg sync.WaitGroup
	errs := make([]error, racers)
	for i := range racers {
		wg.Go(func() {
			errs[i] = s.Tx(ctx, func(q store.Queries) error {
				head, err := q.GetConfiguration(ctx, p.ID, store.MainConfiguration)
				if err != nil {
					return err
				}
				if head.RevisionID != first.ID {
					return store.ErrConflict
				}
				r := store.Revision{ID: store.NewID(store.PrefixRevision), ProjectID: p.ID, ParentID: first.ID, ConfigurationID: cfg.ID,
					BlobSHA256: first.BlobSHA256, Size: first.Size, SchemaVersion: 9, AuthorID: alice.ID, Kind: store.KindAutosave, CreatedAt: at(i)}
				if err := q.CreateRevision(ctx, r); err != nil {
					return err
				}
				return q.AdvanceConfiguration(ctx, cfg.ID, first.ID, r.ID, alice.ID, at(i))
			})
		})
	}
	wg.Wait()
	won := 0
	for _, err := range errs {
		switch {
		case err == nil:
			won++
		case !errors.Is(err, store.ErrConflict):
			t.Errorf("unexpected error %v", err)
		}
	}
	revs, err := s.ListRevisions(ctx, p.ID, "", store.Page{Limit: 50})
	must(t, err)
	if won != 1 || len(revs) != 2 {
		t.Errorf("%d transactions won, %d revisions", won, len(revs))
	}
}

func testAudit(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	must(t, s.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), UserID: alice.ID, Kind: "login", Target: alice.ID, IPPrefix: "192.0.2.0/24", RequestID: "r1", CreatedAt: base}))
	must(t, s.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: "login-failed", IPPrefix: "192.0.2.0/24", CreatedAt: base}))
	var n int
	must(t, s.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM audit_events").Scan(&n))
	if n != 2 {
		t.Errorf("%d audit events", n)
	}
}

// testLockKey holds a key's lock in one transaction and checks that a second
// transaction gets past its own LockKey only after the first commits. (On
// SQLite the second waits earlier, at BEGIN IMMEDIATE; the order is the same.)
func testLockKey(t *testing.T, s TestStore) {
	locked, release := make(chan struct{}), make(chan struct{})
	first := make(chan error, 1)
	go func() {
		first <- s.Tx(ctx, func(q store.Queries) error {
			if err := q.LockKey(ctx, store.LockSignup); err != nil {
				return err
			}
			close(locked)
			<-release
			return nil
		})
	}()
	<-locked
	var through atomic.Bool
	second := make(chan error, 1)
	go func() {
		second <- s.Tx(ctx, func(q store.Queries) error {
			if err := q.LockKey(ctx, store.LockSignup); err != nil {
				return err
			}
			through.Store(true)
			return nil
		})
	}()
	time.Sleep(200 * time.Millisecond) // time enough for the second to get through, were it not blocked
	if through.Load() {
		t.Fatal("a second transaction took the lock while the first held it")
	}
	close(release)
	must(t, <-first)
	must(t, <-second)
	if !through.Load() {
		t.Error("the second transaction never took the lock")
	}
}

// testHoldAssetRefs checks HoldAssetRefs against RefTx: it waits for one under
// way and then sees its document, and one that begins meanwhile waits for it;
// what it writes is committed at once.
func testHoldAssetRefs(t *testing.T, s TestStore) {
	user := User(t, s, "alice")
	_, _, cfg := Project(t, s, user, "", at(0))
	since := at(0)
	// A push under way: the hold waits for it, and then sees its document.
	pushing, finish := make(chan struct{}), make(chan struct{})
	pushed := make(chan error, 1)
	go func() {
		pushed <- s.RefTx(ctx, func(q store.Queries) error {
			close(pushing)
			<-finish
			return nil
		})
	}()
	<-pushing
	var held atomic.Bool
	holding, release := make(chan struct{}), make(chan struct{})
	hold := make(chan error, 1)
	go func() {
		hold <- s.HoldAssetRefs(ctx, func(q store.Queries) error {
			held.Store(true)
			close(holding)
			<-release
			return nil
		})
	}()
	time.Sleep(200 * time.Millisecond)
	if held.Load() {
		t.Fatal("the hold began while a push was under way")
	}
	close(finish)
	must(t, <-pushed)
	<-holding
	// A push that begins during the hold waits for it.
	var through atomic.Bool
	second := make(chan error, 1)
	go func() {
		_, err := Push(s, &cfg, user.ID, []byte(`{"schemaVersion":9,"held":1}`), store.KindCheckpoint, at(1))
		through.Store(true)
		second <- err
	}()
	time.Sleep(200 * time.Millisecond)
	if through.Load() {
		t.Fatal("a push got through the hold")
	}
	close(release)
	must(t, <-hold)
	must(t, <-second)
	// The next hold sees it.
	must(t, s.HoldAssetRefs(ctx, func(q store.Queries) error {
		blobs, err := q.ListLiveBlobsOfRevisionsSince(ctx, since)
		if err == nil && !slices.ContainsFunc(blobs, func(b store.Blob) bool { return string(b.Bytes) == `{"schemaVersion":9,"held":1}` }) {
			t.Errorf("the hold does not see the push: %d documents", len(blobs))
		}
		return err
	}))
	// What it writes is committed at once, while it holds.
	must(t, s.HoldAssetRefs(ctx, func(q store.Queries) error {
		must(t, q.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: "held", Target: "t", CreatedAt: at(2)}))
		events, err := s.ListAuditEventsOfKindSince(ctx, "held", at(2))
		if err == nil && len(events) != 1 {
			t.Errorf("the hold's write is not committed: %d events", len(events))
		}
		return err
	}))
}
