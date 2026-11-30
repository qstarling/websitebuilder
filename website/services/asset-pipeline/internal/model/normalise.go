package model

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

// normalise rewrites a checked model as one self-contained GLB: every buffer
// with data is packed into the binary chunk (buffers that only stand in for
// EXT_meshopt_compression data stay as they are), and every image is replaced
// by its re-encoded texture, stored in the binary chunk too. It changes p.Doc.
func normalise(p *Parsed, textures []texture) ([]byte, error) {
	doc := p.Doc
	var bin []byte
	offset := make([]int, len(doc.Buffers))
	index := make([]int, len(doc.Buffers))
	buffers := []*gltf.Buffer{nil} // the binary chunk's buffer goes first
	for i, b := range doc.Buffers {
		if b.Data == nil {
			index[i] = len(buffers)
			buffers = append(buffers, b)
			continue
		}
		bin = pad4(bin)
		offset[i] = len(bin)
		bin = append(bin, b.Data...)
	}
	for _, v := range doc.BufferViews {
		v.ByteOffset += offset[v.Buffer]
		v.Buffer = index[v.Buffer]
		if err := moveMeshopt(v, offset, index); err != nil {
			return nil, err
		}
	}
	view := make([]int, len(doc.Images))
	for i, img := range doc.Images {
		if src := p.SameAs[i]; src != i {
			view[i] = view[src] // the same bytes are stored once
		} else {
			bin = pad4(bin)
			doc.BufferViews = append(doc.BufferViews, &gltf.BufferView{ByteOffset: len(bin), ByteLength: len(textures[i].data)})
			bin = append(bin, textures[i].data...)
			view[i] = len(doc.BufferViews) - 1
		}
		img.BufferView, img.URI, img.MimeType = gltf.Index(view[i]), "", textures[i].mimeType
	}
	bin = pad4(bin)
	if len(bin) == 0 {
		bin = make([]byte, 4) // a buffer cannot be empty
	}
	buffers[0] = &gltf.Buffer{ByteLength: len(bin), Data: bin}
	doc.Buffers = buffers
	if err := pointTextures(doc); err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err := gltf.NewEncoder(&out).Encode(doc); err != nil {
		return nil, fmt.Errorf("writing the GLB: %w", err)
	}
	return out.Bytes(), nil
}

func pad4(b []byte) []byte {
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

// moveMeshopt points a buffer view's compressed EXT_meshopt_compression data
// at where its buffer now is.
func moveMeshopt(v *gltf.BufferView, offset, index []int) error {
	if _, ok := v.Extensions[extMeshopt]; !ok {
		return nil
	}
	var ext map[string]any
	if !decodeExtension(v.Extensions, extMeshopt, &ext) {
		return corrupt("a bufferView has an invalid %s", extMeshopt)
	}
	// Checked by checkBufferView, so buffer is in range (a missing one is 0).
	b, _ := ext["buffer"].(float64)
	start, _ := ext["byteOffset"].(float64)
	buffer := int(b)
	ext["buffer"] = index[buffer]
	ext["byteOffset"] = int(start) + offset[buffer]
	return setExtension(&v.Extensions, extMeshopt, ext)
}

// pointTextures makes every texture show its image through EXT_texture_webp
// when the image is WebP, or else as a plain source, and lists the extension
// as used and required when any texture needs it.
func pointTextures(doc *gltf.Document) error {
	webp := false
	for _, t := range doc.Textures {
		source := t.Source
		if s := webpSource(t); s != nil {
			source = s
		}
		delete(t.Extensions, extWebP)
		t.Source = source
		if source != nil && doc.Images[*source].MimeType == imaging.OutWebP.MimeType() {
			webp = true
			t.Source = nil
			if err := setExtension(&t.Extensions, extWebP, map[string]int{"source": *source}); err != nil {
				return err
			}
		}
	}
	doc.ExtensionsUsed = slices.DeleteFunc(doc.ExtensionsUsed, isWebP)
	doc.ExtensionsRequired = slices.DeleteFunc(doc.ExtensionsRequired, isWebP)
	if webp {
		doc.ExtensionsUsed = append(doc.ExtensionsUsed, extWebP)
		doc.ExtensionsRequired = append(doc.ExtensionsRequired, extWebP)
	}
	return nil
}

func isWebP(ext string) bool { return ext == extWebP }

func setExtension(ext *gltf.Extensions, name string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if *ext == nil {
		*ext = gltf.Extensions{}
	}
	(*ext)[name] = json.RawMessage(raw)
	return nil
}
