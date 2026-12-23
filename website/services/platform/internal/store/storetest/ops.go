package storetest

import (
	"bytes"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Credentials creates a session, a ceremony, a CLI login and an API token for u.
func Credentials(t *testing.T, s store.Queries, u store.User) {
	t.Helper()
	must(t, s.CreateSession(ctx, store.Session{IDHash: []byte("session-" + u.ID), UserID: u.ID, CreatedAt: base, LastSeenAt: base,
		IdleExpiresAt: at(60), ExpiresAt: at(120), AuthenticatedAt: base, UserAgent: "test", IPPrefix: "192.0.2.0/24"}))
	must(t, s.CreateCeremony(ctx, store.Ceremony{ID: store.NewID(store.PrefixCeremony), Kind: "login", SessionData: []byte("{}"),
		IP: "192.0.2.1", ExpiresAt: at(5)}))
	must(t, s.CreateCLILogin(ctx, store.CLILogin{DeviceCodeHash: []byte("device-" + u.ID), UserCode: "U" + u.ID[len(u.ID)-7:],
		Name: "laptop", CreatedAt: base, ExpiresAt: at(10)}))
	must(t, s.CreateAPIToken(ctx, store.APIToken{ID: "t" + u.ID[len(u.ID)-7:], UserID: u.ID, Name: "ci", SecretHash: []byte("h"),
		Scopes: []string{"deploy"}, AllSites: true, CreatedAt: base, ExpiresAt: at(60)}))
}

func testOperations(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p1, rev1, cfg1 := Project(t, s, alice, "", base)
	p2, _, _ := Project(t, s, alice, "", at(1))
	extra := []byte(`{"schemaVersion":9,"x":1}`)
	sum := Sum(extra)
	_, err := s.PutBlob(ctx, store.Blob{ProjectID: p1.ID, SHA256: sum, Bytes: extra, Size: int64(len(extra))})
	must(t, err)
	must(t, s.AddProjectBytes(ctx, p2.ID, 5))

	var blobs []store.Blob
	afterProject, afterSHA := "", []byte(nil)
	for {
		page, err := s.ListBlobsPage(ctx, afterProject, afterSHA, 2)
		must(t, err)
		if len(page) == 0 {
			break
		}
		blobs = append(blobs, page...)
		last := page[len(page)-1]
		afterProject, afterSHA = last.ProjectID, last.SHA256
	}
	if len(blobs) != 3 {
		t.Fatalf("blobs %+v", blobs)
	}
	for i := 1; i < len(blobs); i++ {
		a, b := blobs[i-1], blobs[i]
		if a.ProjectID > b.ProjectID || a.ProjectID == b.ProjectID && bytes.Compare(a.SHA256, b.SHA256) >= 0 {
			t.Fatalf("blobs out of order: %+v", blobs)
		}
	}

	heads, err := s.ListConfigurationHeads(ctx)
	must(t, err)
	if len(heads) != 2 {
		t.Fatalf("heads %+v", heads)
	}
	for _, h := range heads {
		if h.ProjectID != h.RevisionProjectID || h.Name != store.MainConfiguration ||
			h.ConfigurationID == cfg1.ID && h.RevisionID != rev1.ID {
			t.Errorf("head %+v", h)
		}
	}

	sums, err := s.SumBlobSizesByProject(ctx)
	must(t, err)
	want := map[string]store.ProjectBytes{
		p1.ID: {ProjectID: p1.ID, BlobBytes: rev1.Size + int64(len(extra))},
		p2.ID: {ProjectID: p2.ID, BytesUsed: 5, BlobBytes: rev1.Size},
	}
	if len(sums) != 2 || sums[0] != want[sums[0].ProjectID] || sums[1] != want[sums[1].ProjectID] {
		t.Fatalf("sums %+v, want %+v", sums, want)
	}

	Credentials(t, s, alice)
	must(t, s.DeleteAllSessions(ctx))
	must(t, s.DeleteAllCeremonies(ctx))
	must(t, s.DeleteAllCLILogins(ctx))
	if list, _ := s.ListSessions(ctx, alice.ID, base); len(list) != 0 {
		t.Error("a session is left")
	}
	if n, _ := s.CountOpenCeremonies(ctx, "192.0.2.1", base); n != 0 {
		t.Error("a ceremony is left")
	}
	if _, err := s.GetCLILogin(ctx, []byte("device-"+alice.ID)); err != store.ErrNotFound {
		t.Errorf("a CLI login is left: %v", err)
	}
	if n, _ := s.CountAPITokens(ctx, alice.ID, base); n != 1 {
		t.Error("the API token went with the sessions")
	}
	must(t, s.DeleteAllAPITokens(ctx))
	if n, _ := s.CountAPITokens(ctx, alice.ID, base); n != 0 {
		t.Error("an API token is left")
	}
}

func testRestoredCredentials(t *testing.T, s TestStore) {
	bob, alice := User(t, s, "bob"), User(t, s, "alice")
	for _, u := range []store.User{alice, bob} {
		must(t, s.CreateRecoveryCode(ctx, store.RecoveryCode{ID: store.NewID(store.PrefixRecoveryCode), UserID: u.ID, CodeHash: []byte("c")}))
	}
	must(t, s.CreateInvite(ctx, store.Invite{CodeHash: []byte("used"), ExpiresAt: at(60)}))
	must(t, s.CreateInvite(ctx, store.Invite{CodeHash: []byte("unused"), ExpiresAt: at(60)}))
	must(t, s.UseInvite(ctx, []byte("used"), bob.ID, base))

	users, err := s.ListUsers(ctx)
	must(t, err)
	if len(users) != 2 || users[0].ID != alice.ID || users[1].ID != bob.ID {
		t.Fatalf("users %+v", users)
	}
	must(t, s.DeleteAllRecoveryCodes(ctx))
	must(t, s.DeleteUnusedInvites(ctx))
	for _, u := range users {
		if codes, _ := s.ListUnusedRecoveryCodes(ctx, u.ID); len(codes) != 0 {
			t.Errorf("%s keeps codes", u.Username)
		}
	}
	if _, err := s.GetInvite(ctx, []byte("unused")); err != store.ErrNotFound {
		t.Errorf("the unused invite is left: %v", err)
	}
	if inv, err := s.GetInvite(ctx, []byte("used")); err != nil || inv.UsedBy != bob.ID {
		t.Errorf("the used invite went: %+v %v", inv, err)
	}
}

// Push appends doc to cfg as pb-api does, in a RefTx: it stores the document
// unless the project has it, charging its size, and advances cfg's head (cfg
// is updated).
func Push(s store.Store, cfg *store.Configuration, authorID string, doc []byte, kind string, at time.Time) (store.Revision, error) {
	rev := store.Revision{
		ID: store.NewID(store.PrefixRevision), ProjectID: cfg.ProjectID, ParentID: cfg.RevisionID, ConfigurationID: cfg.ID,
		BlobSHA256: Sum(doc), Size: int64(len(doc)), SchemaVersion: 9, AuthorID: authorID, Kind: kind, CreatedAt: at,
	}
	err := s.RefTx(ctx, func(q store.Queries) error {
		stored, err := q.PutBlob(ctx, store.Blob{ProjectID: cfg.ProjectID, SHA256: rev.BlobSHA256, Bytes: doc, Size: rev.Size})
		if err != nil {
			return err
		}
		if stored {
			if err := q.AddProjectBytes(ctx, cfg.ProjectID, rev.Size); err != nil {
				return err
			}
		}
		if err := q.CreateRevision(ctx, rev); err != nil {
			return err
		}
		return q.AdvanceConfiguration(ctx, cfg.ID, cfg.RevisionID, rev.ID, authorID, at)
	})
	if err == nil {
		cfg.RevisionID = rev.ID
	}
	return rev, err
}

func testRetentionQueries(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	p1, rev1, _ := Project(t, s, alice, "", base)
	p2, _, _ := Project(t, s, alice, "", base)
	ids, err := s.ListProjectsPage(ctx, "", 1)
	must(t, err)
	next, err := s.ListProjectsPage(ctx, ids[0], 5)
	must(t, err)
	if want := min(p1.ID, p2.ID); len(ids) != 1 || ids[0] != want || len(next) != 1 || next[0] == want {
		t.Fatalf("pages %v %v", ids, next)
	}

	meta, err := s.ListRevisionMetaForRetention(ctx, p1.ID)
	must(t, err)
	if len(meta) != 1 || meta[0].ID != rev1.ID || meta[0].Size != rev1.Size || meta[0].Pruned || !meta[0].CreatedAt.Equal(base) {
		t.Fatalf("meta %+v", meta)
	}
	pruned, err := s.PruneBlob(ctx, p1.ID, rev1.BlobSHA256, at(1))
	must(t, err)
	again, err := s.PruneBlob(ctx, p1.ID, rev1.BlobSHA256, at(2))
	must(t, err)
	b, _ := s.GetBlob(ctx, p1.ID, rev1.BlobSHA256)
	if !pruned || again || len(b.Bytes) != 0 || b.PrunedAt == nil || !b.PrunedAt.Equal(at(1)) {
		t.Fatalf("pruned %v, again %v, blob %+v", pruned, again, b)
	}
	if r, _ := s.GetRevision(ctx, p1.ID, rev1.ID); !r.Pruned {
		t.Error("GetRevision does not say pruned")
	}
	if list, _ := s.ListRevisions(ctx, p1.ID, "", store.Page{Limit: 5}); len(list) != 1 || !list[0].Pruned {
		t.Errorf("ListRevisions %+v", list)
	}
	doc := []byte(`{"schemaVersion":9}`)
	back, err := s.UnpruneBlob(ctx, store.Blob{ProjectID: p1.ID, SHA256: rev1.BlobSHA256, Bytes: doc})
	must(t, err)
	b, _ = s.GetBlob(ctx, p1.ID, rev1.BlobSHA256)
	if !back || string(b.Bytes) != string(doc) || b.PrunedAt != nil {
		t.Fatalf("unpruned %v, blob %+v", back, b)
	}
	if back, _ := s.UnpruneBlob(ctx, store.Blob{ProjectID: p1.ID, SHA256: rev1.BlobSHA256, Bytes: []byte("x")}); back {
		t.Error("unpruned a kept blob")
	}

	must(t, s.DeleteProject(ctx, p2.ID, at(5)))
	purgeable, err := s.ListPurgeableProjects(ctx, at(6), 10)
	must(t, err)
	none, err := s.ListPurgeableProjects(ctx, at(5), 10)
	must(t, err)
	if len(purgeable) != 1 || purgeable[0] != p2.ID || len(none) != 0 {
		t.Fatalf("purgeable %v %v", purgeable, none)
	}
	wantErr(t, s.Tx(ctx, func(q store.Queries) error { return q.PurgeProject(ctx, p1.ID, at(6)) }), store.ErrNotFound)
	must(t, s.Tx(ctx, func(q store.Queries) error { return q.PurgeProject(ctx, p2.ID, at(6)) }))
	if ids, _ := s.ListProjectsPage(ctx, "", 5); len(ids) != 1 || ids[0] != p1.ID {
		t.Errorf("after purging: %v", ids)
	}
}

func testAssetGCQueries(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	_, _, cfg := Project(t, s, alice, "", base)
	old, err := Push(s, &cfg, alice.ID, []byte(`{"schemaVersion":9,"n":1}`), store.KindAutosave, at(1))
	must(t, err)
	recent, err := Push(s, &cfg, alice.ID, []byte(`{"schemaVersion":9,"n":2}`), store.KindAutosave, at(10))
	must(t, err)
	_, err = Push(s, &cfg, alice.ID, []byte(`{"schemaVersion":9,"n":2}`), store.KindCheckpoint, at(11))
	must(t, err)
	pruned, err := Push(s, &cfg, alice.ID, []byte(`{"schemaVersion":9,"n":3}`), store.KindAutosave, at(12))
	must(t, err)
	_, err = s.PruneBlob(ctx, cfg.ProjectID, pruned.BlobSHA256, at(13))
	must(t, err)
	// Since minute 10: the second document once, though two revisions name it; not the pruned one, nor older ones.
	blobs, err := s.ListLiveBlobsOfRevisionsSince(ctx, at(10))
	must(t, err)
	if len(blobs) != 1 || !bytes.Equal(blobs[0].SHA256, recent.BlobSHA256) || string(blobs[0].Bytes) != `{"schemaVersion":9,"n":2}` {
		t.Fatalf("since minute 10: %+v", blobs)
	}
	if blobs, _ := s.ListLiveBlobsOfRevisionsSince(ctx, at(1)); len(blobs) != 2 || bytes.Equal(blobs[0].SHA256, old.BlobSHA256) == bytes.Equal(blobs[1].SHA256, old.BlobSHA256) {
		t.Errorf("since minute 1: %d", len(blobs))
	}

	first, err := s.Setting(ctx, "instance", "inst_a")
	must(t, err)
	second, err := s.Setting(ctx, "instance", "inst_b")
	must(t, err)
	if first != "inst_a" || second != "inst_a" {
		t.Errorf("settings %q %q", first, second)
	}
	must(t, s.DeleteSetting(ctx, "instance"))
	must(t, s.DeleteSetting(ctx, "instance"))
	if third, err := s.Setting(ctx, "instance", "inst_c"); err != nil || third != "inst_c" {
		t.Errorf("after deleting: %q %v", third, err)
	}
}
