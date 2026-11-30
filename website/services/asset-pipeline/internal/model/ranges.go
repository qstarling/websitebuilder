package model

import "github.com/qmuntal/gltf"

// checkRanges checks that every buffer view lies inside its buffer and every
// accessor inside its buffer view, in 64-bit arithmetic so no length can wrap.
func checkRanges(doc *gltf.Document, limits Limits) error {
	for i, v := range doc.BufferViews {
		if err := checkBufferView(doc, i, v); err != nil {
			return err
		}
	}
	for i, a := range doc.Accessors {
		if err := checkAccessor(doc, i, a, limits); err != nil {
			return err
		}
	}
	return nil
}

func checkBufferView(doc *gltf.Document, i int, v *gltf.BufferView) error {
	if err := index("buffer", v.Buffer, len(doc.Buffers)); err != nil {
		return err
	}
	if v.ByteOffset < 0 || v.ByteLength <= 0 || int64(v.ByteOffset)+int64(v.ByteLength) > int64(doc.Buffers[v.Buffer].ByteLength) {
		return corrupt("bufferView %d does not fit in its buffer", i)
	}
	if s := v.ByteStride; s != 0 && (s < 4 || s > 252 || s%4 != 0) {
		return corrupt("bufferView %d has an invalid byteStride %d", i, s)
	}
	var meshopt struct {
		Buffer     int   `json:"buffer"`
		ByteOffset int64 `json:"byteOffset"`
		ByteLength int64 `json:"byteLength"`
		ByteStride int64 `json:"byteStride"`
		Count      int64 `json:"count"`
	}
	if _, ok := v.Extensions[extMeshopt]; !ok {
		return nil
	}
	if !decodeExtension(v.Extensions, extMeshopt, &meshopt) {
		return corrupt("bufferView %d has an invalid %s", i, extMeshopt)
	}
	if err := index("buffer", meshopt.Buffer, len(doc.Buffers)); err != nil {
		return err
	}
	data := doc.Buffers[meshopt.Buffer].Data
	if meshopt.ByteOffset < 0 || meshopt.ByteLength <= 0 || meshopt.ByteOffset+meshopt.ByteLength > int64(len(data)) {
		return corrupt("bufferView %d's compressed data does not fit in its buffer", i)
	}
	if meshopt.ByteStride <= 0 || meshopt.Count <= 0 || meshopt.ByteStride*meshopt.Count != int64(v.ByteLength) {
		return corrupt("bufferView %d's compressed data does not match its length", i)
	}
	return nil
}

func checkAccessor(doc *gltf.Document, i int, a *gltf.Accessor, limits Limits) error {
	size := int64(elementSize(a.ComponentType, a.Type))
	if size == 0 {
		return corrupt("accessor %d has an unknown type", i)
	}
	if a.Count <= 0 || int64(a.Count)*size > int64(limits.MaxBytes) {
		return corrupt("accessor %d has an impossible count %d", i, a.Count)
	}
	if a.BufferView != nil {
		if err := index("bufferView", *a.BufferView, len(doc.BufferViews)); err != nil {
			return err
		}
		v := doc.BufferViews[*a.BufferView]
		stride := int64(v.ByteStride)
		if stride == 0 {
			stride = size
		}
		end := int64(a.ByteOffset) + stride*int64(a.Count-1) + size
		if a.ByteOffset < 0 || a.ByteOffset%a.ComponentType.ByteSize() != 0 || stride < size || end > int64(v.ByteLength) {
			return corrupt("accessor %d does not fit in its bufferView", i)
		}
	}
	if a.Sparse != nil {
		return checkSparse(doc, i, a, size)
	}
	return nil
}

func checkSparse(doc *gltf.Document, i int, a *gltf.Accessor, size int64) error {
	s := a.Sparse
	if s.Count <= 0 || s.Count > a.Count {
		return corrupt("accessor %d has an impossible sparse count %d", i, s.Count)
	}
	switch s.Indices.ComponentType {
	case gltf.ComponentUbyte, gltf.ComponentUshort, gltf.ComponentUint:
	default:
		return corrupt("accessor %d's sparse indices are not unsigned integers", i)
	}
	parts := []struct {
		view, offset int
		size         int64
	}{
		{s.Indices.BufferView, s.Indices.ByteOffset, int64(s.Indices.ComponentType.ByteSize())},
		{s.Values.BufferView, s.Values.ByteOffset, size},
	}
	for _, part := range parts {
		if err := index("bufferView", part.view, len(doc.BufferViews)); err != nil {
			return err
		}
		if part.offset < 0 || int64(part.offset)+int64(s.Count)*part.size > int64(doc.BufferViews[part.view].ByteLength) {
			return corrupt("accessor %d's sparse data does not fit in its bufferView", i)
		}
	}
	return nil
}

// elementSize is the bytes one element of an accessor takes, with the padding
// glTF puts after each column of a matrix of 1- or 2-byte components.
func elementSize(c gltf.ComponentType, t gltf.AccessorType) int {
	comp := c.ByteSize()
	switch {
	case t == gltf.AccessorMat2 && comp == 1:
		return 8
	case t == gltf.AccessorMat3 && comp <= 2:
		return 12 * comp
	}
	return comp * t.Components()
}
