// Package assetgc tells pb-assets which assets are still in use, so it can
// collect the rest: every asset id, upload hash and file name in any kept
// document of any project not yet purged (trashed ones included), and every
// file pb-host's deploys link, each site's for the assets of its members and
// its deployers alone. The set is a deliberate superset; pb-assets applies the grace
// period, the quarantine and the breakers (services/asset-pipeline/internal/gc).
package assetgc

import (
	"bytes"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
)

// Live is a mark's live set, as pb-assets reads it.
type Live struct {
	IDs    []string `json:"ids"`
	Hashes []string `json:"hashes"`
	Files  []string `json:"files"`
	// Scoped are files that keep an asset only when one of Users holds it in
	// the ledger: a site's deploys', for its members and the users who made
	// them, so text one site publishes does not keep another user's asset.
	Scoped []Scoped `json:"scoped,omitempty"`
}

// Scoped are files that count for some users' assets alone.
type Scoped struct {
	Users []string `json:"users"`
	Files []string `json:"files"`
}

// What a document can name an asset by. Documents are scanned as text, not
// parsed: whatever field an id, hash or file name is in, and however the
// rest of the document is shaped, it counts. Matches are unanchored: text run
// into a name (`2fhero-640w.….webp` from `%2fhero-…`) gives a longer one, and
// pb-assets matches file names by their content hash and extension alone.
var (
	assetID   = regexp.MustCompile(`(?:img|mdl)-[0-9a-f]{16}`)
	assetHash = regexp.MustCompile(`sha256:[0-9a-f]{64}`)
	// linkedFile is pb-assets' FilePattern and ModelFilePattern, unanchored,
	// as pb-host's LINKED_FILE (checked against both by the asset pipeline's tests).
	linkedFile = regexp.MustCompile(`[a-z0-9][a-z0-9-]{0,47}(?:-[0-9]{1,5}w\.[0-9a-f]{12}\.(?:avif|webp|jpg|png)|\.[0-9a-f]{12}\.glb)`)
)

// liveSet collects a Live without repeats; scoped are the sites' files, by site.
type liveSet struct {
	ids, hashes, files map[string]bool
	scoped             map[string]Scoped
}

func newLiveSet() liveSet {
	return liveSet{ids: map[string]bool{}, hashes: map[string]bool{}, files: map[string]bool{}, scoped: map[string]Scoped{}}
}

// scan adds every asset id, hash and file name in a document. A document
// with a JSON escape (`img\u002d…` is `img-…` to whatever reads it) is also
// scanned string by string, decoded, keys included.
func (s liveSet) scan(doc []byte) {
	s.scanText(doc)
	if !bytes.Contains(doc, []byte(`\u`)) {
		return
	}
	dec := json.NewDecoder(bytes.NewReader(doc))
	// A number too large for a float64 would end the scan there.
	dec.UseNumber()
	for {
		token, err := dec.Token()
		if err != nil {
			// The end, or a document that is not JSON, which the raw scan above covers.
			return
		}
		if text, ok := token.(string); ok {
			s.scanText([]byte(text))
		}
	}
}

func (s liveSet) scanText(text []byte) {
	for pattern, set := range map[*regexp.Regexp]map[string]bool{assetID: s.ids, assetHash: s.hashes, linkedFile: s.files} {
		for _, m := range pattern.FindAll(text, -1) {
			set[string(m)] = true
		}
	}
}

func (s liveSet) live() Live {
	sorted := func(set map[string]bool) []string {
		list := make([]string, 0, len(set))
		for v := range set {
			list = append(list, v)
		}
		slices.Sort(list)
		return list
	}
	var scoped []Scoped
	for _, site := range slices.Sorted(maps.Keys(s.scoped)) {
		scoped = append(scoped, s.scoped[site])
	}
	return Live{IDs: sorted(s.ids), Hashes: sorted(s.hashes), Files: sorted(s.files), Scoped: scoped}
}
