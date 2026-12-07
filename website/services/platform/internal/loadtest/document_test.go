package loadtest

import (
	"bytes"
	"context"
	"os"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
)

func TestBaseDocumentIsTheCorpusCopy(t *testing.T) {
	want, err := os.ReadFile("../../../../testdata/documents/valid/empty.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(baseDocument, want) {
		t.Fatal("document.json differs from website/testdata/documents/valid/empty.json; copy it again")
	}
}

func TestDocumentIsValid(t *testing.T) {
	v, err := docschema.New(docschema.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{0, 4096, 64 << 10} {
		doc, err := document("tag", size)
		if err != nil {
			t.Fatal(err)
		}
		if len(doc) < size || len(doc) > size+16 && size > 0 {
			t.Errorf("document(%d) is %d bytes", size, len(doc))
		}
		r, err := v.Check(context.Background(), doc)
		if err != nil || !r.OK() {
			t.Errorf("document(%d) refused: %v %+v", size, err, r.Issues)
		}
	}
}
