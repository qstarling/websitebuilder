package model

import (
	"bytes"
	"encoding/json"
	"image"
	"image/jpeg"
	"slices"
	"strconv"
	"testing"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

func jpegTexture(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewGray(image.Rect(0, 0, w, h)), nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// mapsModel has a base colour JPEG, a normal map, and a clearcoat roughness
// map in an extension.
func mapsModel(t *testing.T, normal []byte, normalType string) []byte {
	t.Helper()
	doc := modeltest.Sphere(t, 4)
	modeltest.AddTexture(t, doc, "image/jpeg", jpegTexture(t, 32, 32))
	doc.Materials[0].NormalTexture = &gltf.NormalTexture{Index: gltf.Index(modeltest.Texture(t, doc, normalType, normal))}
	rough := modeltest.Texture(t, doc, "image/png", modeltest.PNG(t, 16, 16))
	doc.Materials[0].Extensions = gltf.Extensions{
		"KHR_materials_clearcoat": json.RawMessage(`{"clearcoatRoughnessTexture":{"index":` + strconv.Itoa(rough) + `}}`),
	}
	return modeltest.GLB(t, doc)
}

// imageTypes processes data and returns the type of each output image, by
// the texture slot it is in: base colour, normal, clearcoat roughness.
func imageTypes(t *testing.T, pr *Processor, data []byte) (colour, normal, rough imaging.Format, out *Parsed) {
	t.Helper()
	_, glb, err := process(t, pr, data, "x.glb")
	if err != nil {
		t.Fatal(err)
	}
	if out, err = Check(glb, DefaultLimits); err != nil {
		t.Fatal(err)
	}
	format := func(slot string) imaging.Format {
		slots, _ := textureSlots(out.Doc.Materials[0], len(out.Doc.Textures))
		for _, s := range slots {
			if s.name == slot {
				tex := out.Doc.Textures[s.texture]
				src := tex.Source
				if w := webpSource(tex); w != nil {
					src = w
				}
				f, _ := imaging.Sniff(out.Images[*src])
				return f
			}
		}
		t.Fatalf("no %s", slot)
		return ""
	}
	return format("baseColorTexture"), format("normalTexture"), format("clearcoatRoughnessTexture"), out
}

func TestDataMapsStayLossless(t *testing.T) {
	pr := newProcessor(t, nil)
	colour, normal, rough, _ := imageTypes(t, pr, mapsModel(t, modeltest.PNG(t, 32, 32), "image/png"))
	if colour != imaging.JPEG || normal != imaging.PNG || rough != imaging.PNG {
		t.Fatalf("colour %s, normal %s, clearcoat roughness %s", colour, normal, rough)
	}
}

// A JPEG data map is not compressed again: its image data is kept, without
// its metadata.
func TestJPEGDataMapKeepsItsImageData(t *testing.T) {
	pr := newProcessor(t, nil)
	normalJPEG := jpegTexture(t, 64, 64)
	_, normal, _, out := imageTypes(t, pr, mapsModel(t, normalJPEG, "image/jpeg"))
	if normal != imaging.JPEG {
		t.Fatalf("normal map is %s", normal)
	}
	stripped, _ := imaging.StripJPEGMetadata(normalJPEG)
	found := false
	for _, img := range out.Images {
		found = found || bytes.Equal(img, stripped)
	}
	if !found {
		t.Fatal("the normal map's JPEG data was re-encoded")
	}
}

// With WebP, a kept JPEG data map sits next to WebP textures: each texture
// names its image the way its format needs.
func TestWebPWithAKeptJPEGDataMap(t *testing.T) {
	pr := newProcessor(t, func(o *Options) { o.WebP = true })
	colour, normal, _, out := imageTypes(t, pr, mapsModel(t, jpegTexture(t, 64, 64), "image/jpeg"))
	if colour != imaging.WebP || normal != imaging.JPEG || !slices.Contains(out.Doc.ExtensionsRequired, extWebP) {
		t.Fatalf("colour %s, normal %s, required %v", colour, normal, out.Doc.ExtensionsRequired)
	}
}

func TestDataMapsAreLosslessWebP(t *testing.T) {
	pr := newProcessor(t, func(o *Options) { o.WebP = true })
	colour, normal, rough, out := imageTypes(t, pr, mapsModel(t, modeltest.PNG(t, 32, 32), "image/png"))
	if colour != imaging.WebP || normal != imaging.WebP || rough != imaging.WebP {
		t.Fatalf("colour %s, normal %s, clearcoat roughness %s", colour, normal, rough)
	}
	slots, _ := textureSlots(out.Doc.Materials[0], len(out.Doc.Textures))
	for _, s := range slots {
		src := webpSource(out.Doc.Textures[s.texture])
		// A lossless WebP's bitstream is VP8L; a lossy one's is "VP8 ".
		lossless := bytes.Equal(out.Images[*src][12:16], []byte("VP8L"))
		if lossless != (s.name != "baseColorTexture") {
			t.Errorf("%s: lossless %v", s.name, lossless)
		}
	}
}
