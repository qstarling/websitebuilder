package model

import (
	"bytes"
	"context"
	"errors"
	"image"
	"math"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

func newProcessor(t *testing.T, mutate func(*Options)) *Processor {
	t.Helper()
	opts := DefaultOptions()
	if mutate != nil {
		mutate(&opts)
	}
	pr, err := NewProcessor(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pr.Close(context.Background()) })
	return pr
}

func process(t *testing.T, pr *Processor, data []byte, name string) (pipeline.Asset, []byte, error) {
	t.Helper()
	p, err := Check(data, pr.Options().Limits)
	if err != nil {
		t.Fatal(err)
	}
	asset, files, err := pr.Process(context.Background(), p, data, name)
	if err != nil {
		return asset, nil, err
	}
	if len(files) != 1 || files[0].Name != asset.File || files[0].MimeType != MimeType {
		t.Fatalf("files %+v for %+v", files, asset)
	}
	return asset, files[0].Data, nil
}

func near(a, b float64) bool { return math.Abs(a-b) < 0.01 }

func TestProcessRoundTrip(t *testing.T) {
	pr := newProcessor(t, nil)
	doc := modeltest.Sphere(t, 24)
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, 3000, 1000))
	doc.Nodes[0].Translation = [3]float64{10, 0, 0}
	data := modeltest.GLB(t, doc)

	asset, glb, err := process(t, pr, data, "Chair Model.glb")
	if err != nil {
		t.Fatal(err)
	}
	m := asset.Model
	if asset.ID != pipeline.ModelIDFor(data) || asset.Type != pipeline.TypeModel || !pipeline.IDPattern.MatchString(asset.ID) {
		t.Errorf("id %q type %q", asset.ID, asset.Type)
	}
	if !strings.HasPrefix(asset.File, "chair-model.") || !pipeline.ModelFilePattern.MatchString(asset.File) || m.File != asset.File {
		t.Errorf("file %q", asset.File)
	}
	if m.Bytes != len(glb) || m.SHA256 != pipeline.FileHash(glb) || !strings.Contains(asset.File, m.SHA256[:12]) {
		t.Errorf("bytes %d sha %s for %d bytes", m.Bytes, m.SHA256, len(glb))
	}
	if m.Triangles != 2*24*24 || m.Vertices == 0 || m.Textures != 1 {
		t.Errorf("%d triangles, %d vertices, %d textures", m.Triangles, m.Vertices, m.Textures)
	}
	for _, ext := range []string{extMeshopt, extQuantization} {
		if !slices.Contains(m.Extensions, ext) {
			t.Errorf("extensions %v lack %s", m.Extensions, ext)
		}
	}
	// Quantisation moves the scale into node transforms; the bounds must see through it.
	want := pipeline.Bounds{Min: [3]float64{9, -1, -1}, Max: [3]float64{11, 1, 1}}
	for i := range 3 {
		if !near(m.Bounds.Min[i], want.Min[i]) || !near(m.Bounds.Max[i], want.Max[i]) {
			t.Fatalf("bounds %+v, want %+v", m.Bounds, want)
		}
	}

	out, err := Check(glb, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(out.Images[0]))
	if err != nil || cfg.Width != MaxTextureSide || cfg.Height != 683 {
		t.Fatalf("texture %dx%d: %v", cfg.Width, cfg.Height, err)
	}
	if f, _ := imaging.Sniff(out.Images[0]); f != imaging.JPEG || out.Doc.Images[0].MimeType != "image/jpeg" {
		t.Errorf("an opaque texture is %s", f)
	}
	if !slices.ContainsFunc(out.Doc.Nodes, func(n *gltf.Node) bool { return n.Name == "ball" }) {
		t.Errorf("the named node was not kept")
	}
}

func TestProcessGLTFWithEmbeddedData(t *testing.T) {
	pr := newProcessor(t, nil)
	asset, glb, err := process(t, pr, modeltest.JSON(t, texturedSphere(t, 8)), "scene.gltf")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(glb, []byte("glTF")) || asset.OriginalFormat != "gltf" || asset.OriginalName != "scene.gltf" {
		t.Fatalf("%+v", asset)
	}
}

func TestProcessWebPTextures(t *testing.T) {
	pr := newProcessor(t, func(o *Options) { o.WebP = true })
	asset, glb, err := process(t, pr, modeltest.GLB(t, texturedSphere(t, 8)), "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	out, err := Check(glb, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	f, _ := imaging.Sniff(out.Images[0])
	if f != imaging.WebP || !slices.Contains(out.Doc.ExtensionsRequired, extWebP) || !slices.Contains(asset.Model.Extensions, extWebP) {
		t.Fatalf("format %s, required %v", f, out.Doc.ExtensionsRequired)
	}
	if src := webpSource(out.Doc.Textures[0]); src == nil || out.Doc.Textures[0].Source != nil {
		t.Fatalf("texture %+v", out.Doc.Textures[0])
	}
	if pr.Options().Fingerprint() == DefaultOptions().Fingerprint() {
		t.Error("the fingerprint ignores WebP")
	}
}

func TestProcessTransparentTextureStaysPNG(t *testing.T) {
	pr := newProcessor(t, nil)
	doc := modeltest.Sphere(t, 4)
	img := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	modeltest.AddTexture(t, doc, "image/png", encodePNG(t, img))
	_, glb, err := process(t, pr, modeltest.GLB(t, doc), "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	out, _ := Check(glb, DefaultLimits)
	if f, _ := imaging.Sniff(out.Images[0]); f != imaging.PNG {
		t.Fatalf("a transparent texture is %s", f)
	}
}

func encodePNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	data, err := imaging.Encode(img, imaging.OutPNG, imaging.DefaultQuality)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestProcessSimplifies(t *testing.T) {
	pr := newProcessor(t, func(o *Options) { o.Simplify = 0.25 })
	asset, _, err := process(t, pr, modeltest.GLB(t, modeltest.Sphere(t, 64)), "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	if asset.Model.Triangles >= 2*64*64/2 {
		t.Fatalf("%d triangles after simplifying %d", asset.Model.Triangles, 2*64*64)
	}
}

// Its own output, with meshopt-compressed buffer views and a fallback buffer
// without data, is valid input.
func TestProcessItsOwnOutput(t *testing.T) {
	pr := newProcessor(t, nil)
	first, glb, err := process(t, pr, modeltest.GLB(t, texturedSphere(t, 16)), "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := process(t, pr, glb, "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	if second.Model.Triangles != first.Model.Triangles || second.Model.Textures != 1 {
		t.Fatalf("first %+v, second %+v", first.Model, second.Model)
	}
}

// gltfpack keeps one mesh shown by many nodes as one mesh. If a later
// gltfpack baked each instance into its own copy, a model under the drawn
// cap could exceed the stored cap after packing and be refused; this fails
// first.
func TestProcessKeepsInstancesShared(t *testing.T) {
	pr := newProcessor(t, nil)
	asset, _, err := process(t, pr, instances(t, 100, 15), "x.glb") // 20,000 triangles, 15 nodes
	if err != nil {
		t.Fatal(err)
	}
	if asset.Model.Triangles > 2*100*100 {
		t.Fatalf("%d triangles stored for one mesh of %d", asset.Model.Triangles, 2*100*100)
	}
}

func TestProcessTimeoutIsTooComplex(t *testing.T) {
	pr := newProcessor(t, func(o *Options) { o.Pack.Timeout = time.Millisecond })
	_, _, err := process(t, pr, modeltest.GLB(t, modeltest.Sphere(t, 300)), "x.glb")
	if !errors.Is(err, ErrTooComplex) {
		t.Fatalf("got %v", err)
	}
}

func TestOptionsValidate(t *testing.T) {
	for _, s := range []float64{0, -1, 1.5, math.NaN()} {
		opts := DefaultOptions()
		opts.Simplify = s
		if opts.Validate() == nil {
			t.Errorf("simplify %g accepted", s)
		}
	}
	if err := DefaultOptions().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestSceneBoundsFollowsTheHierarchy(t *testing.T) {
	doc := modeltest.Sphere(t, 4)
	doc.Nodes = []*gltf.Node{
		{Children: []int{1}, Scale: [3]float64{2, 2, 2}, Rotation: [4]float64{0, 0, 0, 1}, Matrix: identity},
		{Mesh: gltf.Index(0), Translation: [3]float64{0, 5, 0}, Scale: [3]float64{1, 1, 1}, Rotation: [4]float64{0, 0, 0, 1}, Matrix: identity},
	}
	doc.Scenes[0].Nodes = []int{0}
	b, err := sceneBounds(doc)
	if err != nil {
		t.Fatal(err)
	}
	if !near(b.Min[1], 8) || !near(b.Max[1], 12) || !near(b.Min[0], -2) || !near(b.Max[2], 2) {
		t.Fatalf("bounds %+v", b)
	}
	doc.Nodes[0].Scale = [3]float64{1e7, 1, 1}
	if _, err := sceneBounds(doc); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("huge coordinates: %v", err)
	}
}
