package model

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

// sharedImages is a model with n images that all point at one PNG.
func sharedImages(t *testing.T, n, side int) []byte {
	t.Helper()
	doc := modeltest.Sphere(t, 4)
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, side, side))
	for range n - 1 {
		doc.Images = append(doc.Images, &gltf.Image{BufferView: doc.Images[0].BufferView, MimeType: "image/png"})
		doc.Textures = append(doc.Textures, &gltf.Texture{Source: gltf.Index(len(doc.Images) - 1)})
	}
	return modeltest.GLB(t, doc)
}

// 64 images of one PNG are decoded and encoded once, and stored once.
func TestProcessReencodesEachDistinctImageOnce(t *testing.T) {
	p, err := Check(sharedImages(t, 64, 256), DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	for i, src := range p.SameAs {
		if src != 0 {
			t.Fatalf("image %d is the same as %d", i, src)
		}
	}
	pr := newProcessor(t, nil)
	textures, err := pr.reencodeTextures(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	glb, err := normalise(p, textures, false)
	if err != nil {
		t.Fatal(err)
	}
	out, err := Check(glb, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	for i, img := range out.Doc.Images {
		if *img.BufferView != *out.Doc.Images[0].BufferView {
			t.Fatalf("image %d is stored again", i)
		}
	}
}

func TestProcessStopsWhenCancelled(t *testing.T) {
	pr := newProcessor(t, nil)
	data := modeltest.GLB(t, texturedSphere(t, 4))
	p, err := Check(data, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := pr.Process(ctx, p, data, "x.glb"); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
}

func TestCheckCapsTexturePixels(t *testing.T) {
	doc := modeltest.Sphere(t, 4)
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, 2048, 1024))
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, 1024, 2048))
	limits := DefaultLimits
	limits.MaxTexturePixels = 3 << 20
	if _, err := Check(modeltest.GLB(t, doc), limits); !errors.Is(err, ErrTooComplex) || !strings.Contains(err.Error(), "pixels together") {
		t.Fatalf("two 2M-pixel textures under a 3M cap: %v", err)
	}
	// One image used many times counts once.
	if _, err := Check(sharedImages(t, 10, 1024), limits); err != nil {
		t.Fatal(err)
	}
	big := withDoc(t, func(d *gltf.Document) {
		d.Images[0].BufferView = nil
		d.Images[0].URI = "data:image/png;base64," + base64.StdEncoding.EncodeToString(hugePNG(t, 4097, 4096))
	})
	if _, err := Check(big, DefaultLimits); !errors.Is(err, ErrTooComplex) {
		t.Fatalf("a texture over 4096²: %v", err)
	}
}
