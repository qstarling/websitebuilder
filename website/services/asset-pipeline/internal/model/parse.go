package model

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"slices"
	"strings"

	"github.com/qmuntal/gltf"
)

// Format is a container format the pipeline accepts.
type Format string

const (
	// GLB is binary glTF: a header, a JSON chunk and an optional binary chunk.
	GLB Format = "glb"
	// GLTF is a .gltf JSON file.
	GLTF Format = "gltf"
)

const (
	glbHeaderSize = 12
	chunkHeader   = 8
	chunkJSON     = 0x4E4F534A // "JSON"
	chunkBIN      = 0x004E4942 // "BIN\0"
)

// Sniff identifies a model from its first bytes, ignoring any name or declared
// content type: the GLB magic, or a JSON object. It reports false for anything
// else, which may still be an image.
func Sniff(data []byte) (Format, bool) {
	if bytes.HasPrefix(data, []byte("glTF")) {
		return GLB, true
	}
	head := bytes.TrimLeft(bytes.TrimPrefix(data, []byte("\xEF\xBB\xBF")), " \t\r\n")
	if bytes.HasPrefix(head, []byte("{")) {
		return GLTF, true
	}
	return "", false
}

// container is an upload split into its JSON and its GLB binary chunk.
type container struct {
	json []byte
	bin  []byte // nil for a .gltf, or a GLB without a binary chunk
}

func split(data []byte, limits Limits) (container, error) {
	if len(data) > limits.MaxBytes {
		return container{}, ErrTooLarge
	}
	format, ok := Sniff(data)
	if !ok {
		return container{}, corrupt("it is not a glTF or GLB file")
	}
	if format == GLTF {
		return container{json: data}, nil
	}
	c, err := splitGLB(data)
	if err == nil && len(c.json) > limits.MaxJSONBytes {
		err = tooComplex("its JSON is larger than %d MB", limits.MaxJSONBytes>>20)
	}
	return c, err
}

// splitGLB reads a GLB's header and chunks. Every length must agree with the
// file: the header's total is the file's size, and the JSON chunk and the
// optional binary chunk fill it exactly.
func splitGLB(data []byte) (container, error) {
	if len(data) < glbHeaderSize+chunkHeader {
		return container{}, corrupt("the GLB file is cut short")
	}
	le := binary.LittleEndian
	if v := le.Uint32(data[4:]); v != 2 {
		return container{}, corrupt("it is GLB version %d; only glTF 2.0 is supported", v)
	}
	if total := le.Uint32(data[8:]); uint64(total) != uint64(len(data)) {
		return container{}, corrupt("the GLB header says %d bytes, but the file has %d", total, len(data))
	}
	jsonChunk, rest, err := readChunk(data[glbHeaderSize:], chunkJSON)
	if err != nil {
		return container{}, err
	}
	if len(rest) == 0 {
		return container{json: jsonChunk}, nil
	}
	bin, rest, err := readChunk(rest, chunkBIN)
	if err != nil {
		return container{}, err
	}
	if len(rest) != 0 {
		return container{}, corrupt("the GLB file has %d bytes after its binary chunk", len(rest))
	}
	return container{json: jsonChunk, bin: bin}, nil
}

func readChunk(data []byte, want uint32) (chunk, rest []byte, err error) {
	if len(data) < chunkHeader {
		return nil, nil, corrupt("a GLB chunk header is cut short")
	}
	length := uint64(binary.LittleEndian.Uint32(data))
	if kind := binary.LittleEndian.Uint32(data[4:]); kind != want {
		return nil, nil, corrupt("unexpected GLB chunk type %#x", kind)
	}
	if length > uint64(len(data)-chunkHeader) {
		return nil, nil, corrupt("a GLB chunk claims %d bytes, more than the file holds", length)
	}
	end := chunkHeader + int(length)
	return data[chunkHeader:end], data[end:], nil
}

// checkDepth refuses JSON nested deeper than max, without decoding it.
func checkDepth(data []byte, max int) error {
	depth := 0
	inString, escaped := false, false
	for _, c := range data {
		switch {
		case inString && escaped:
			escaped = false
		case inString && c == '\\':
			escaped = true
		case inString:
			inString = c != '"'
		case c == '"':
			inString = true
		case c == '{' || c == '[':
			if depth++; depth > max {
				return tooComplex("its JSON nests deeper than %d levels", max)
			}
		case c == '}' || c == ']':
			depth--
		}
	}
	return nil
}

func decodeDocument(c container, limits Limits) (*gltf.Document, error) {
	if err := checkDepth(c.json, limits.MaxDepth); err != nil {
		return nil, err
	}
	var doc gltf.Document
	if err := json.Unmarshal(c.json, &doc); err != nil {
		return nil, corrupt("its JSON is invalid: %v", err)
	}
	if !strings.HasPrefix(doc.Asset.Version, "2.") {
		return nil, corrupt("it is glTF version %q; only glTF 2.0 is supported", doc.Asset.Version)
	}
	if n := len(c.json) - embeddedBytes(&doc); n > limits.MaxJSONBytes {
		return nil, tooComplex("its JSON is larger than %d MB, not counting embedded data", limits.MaxJSONBytes>>20)
	}
	return &doc, nil
}

// embeddedBytes is the length of every data: URI in doc.
func embeddedBytes(doc *gltf.Document) int {
	n := 0
	for _, b := range doc.Buffers {
		n += len(b.URI)
	}
	for _, img := range doc.Images {
		n += len(img.URI)
	}
	return n
}

// loadBuffers gives every buffer its bytes: a GLB's binary chunk for the first
// buffer without a URI, or a decoded data: URI. A buffer that only stands in
// for EXT_meshopt_compression data has none. Any other URI names a file that
// was not uploaded, so the model is refused.
func loadBuffers(doc *gltf.Document, bin []byte, limits Limits) error {
	for i, b := range doc.Buffers {
		if b.ByteLength <= 0 || b.ByteLength > limits.MaxBytes {
			return corrupt("buffer %d has an impossible length %d", i, b.ByteLength)
		}
		var data []byte
		var err error
		switch {
		case b.URI == "" && i == 0 && bin != nil:
			data, err = binChunk(bin, b.ByteLength)
		case b.URI == "" && isFallback(b.Extensions):
		case b.URI == "":
			err = corrupt("buffer %d has no data", i)
		default:
			data, err = decodeDataURI(b.URI, b.ByteLength, "application/octet-stream", "application/gltf-buffer")
		}
		if err != nil {
			return err
		}
		b.Data = data
	}
	return nil
}

func binChunk(bin []byte, byteLength int) ([]byte, error) {
	// The chunk is padded to 4 bytes.
	if len(bin) < byteLength || len(bin) > byteLength+3 {
		return nil, corrupt("the binary chunk has %d bytes, but its buffer says %d", len(bin), byteLength)
	}
	return bin[:byteLength], nil
}

// isFallback reports whether a buffer's extensions mark it as
// EXT_meshopt_compression's fallback, which needs no data.
func isFallback(ext gltf.Extensions) bool {
	var meshopt struct {
		Fallback bool `json:"fallback"`
	}
	return decodeExtension(ext, extMeshopt, &meshopt) && meshopt.Fallback
}

// decodeExtension decodes extension name of ext into v, reporting whether it is there and well formed.
func decodeExtension(ext gltf.Extensions, name string, v any) bool {
	raw, ok := ext[name].(json.RawMessage)
	return ok && json.Unmarshal(raw, v) == nil
}

// decodeDataURI decodes a base64 data: URI of one of the given types, which
// must hold at least minBytes; anything longer is cut to minBytes when it is
// positive. A URI that is not data: names an external file, which is refused.
func decodeDataURI(uri string, minBytes int, types ...string) ([]byte, error) {
	rest, ok := strings.CutPrefix(uri, "data:")
	if !ok {
		return nil, corrupt("it refers to the file %q; upload a .glb, or a .gltf with its buffers and images embedded",
			truncate(uri, 64))
	}
	mimeType, payload, ok := strings.Cut(rest, ";base64,")
	if !ok || !slices.Contains(types, mimeType) {
		return nil, corrupt("it has a data: URI that is not base64 %s", strings.Join(types, " or "))
	}
	// Checked before decoding, so a URI cannot claim more than it holds.
	if base64.StdEncoding.DecodedLen(len(payload)) < minBytes {
		return nil, corrupt("a data: URI holds less than the %d bytes it claims", minBytes)
	}
	data, err := base64.StdEncoding.DecodeString(payload)
	if err != nil || len(data) < minBytes {
		return nil, corrupt("a data: URI is not valid base64 of its length")
	}
	if minBytes > 0 {
		data = data[:minBytes]
	}
	return data, nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
