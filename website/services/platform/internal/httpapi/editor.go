package httpapi

import (
	"errors"
	"net/http"
	"os"
	"path"
	"strings"
)

// EditorConfig serves the built editor (apps/editor's dist) at /.
type EditorConfig struct {
	Dir string
	// AssetsURL and HostURL are pb-assets' and pb-host's origins, which the
	// editor calls and loads images from; Dev also allows any localhost port.
	AssetsURL string
	HostURL   string
	Dev       bool
}

// editorHandler serves the editor's files with a CSP built for it. The API's
// own answers have CSP default-src 'none', which would stop the editor running.
type editorHandler struct {
	files http.Handler
	csp   string
}

func newEditorHandler(cfg EditorConfig) (*editorHandler, error) {
	info, err := os.Stat(cfg.Dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("-editor-dir is not a folder")
	}
	return &editorHandler{files: http.FileServer(http.Dir(cfg.Dir)), csp: EditorCSP(cfg)}, nil
}

// EditorCSP is the editor's Content-Security-Policy. The canvas preview is a
// srcdoc iframe, which inherits this policy, so the images and fonts a
// rendered page loads are allowed here too.
func EditorCSP(cfg EditorConfig) string {
	connect := []string{"'self'", "data:", "blob:"}
	media := []string{"'self'", "https:", "data:", "blob:"}
	for _, origin := range []string{cfg.AssetsURL, cfg.HostURL} {
		if origin != "" {
			connect = append(connect, origin)
		}
	}
	if cfg.AssetsURL != "" {
		media = append(media, cfg.AssetsURL)
	}
	if cfg.Dev {
		local := []string{"http://localhost:*", "http://127.0.0.1:*"}
		connect = append(connect, local...)
		media = append(media, local...)
	}
	return strings.Join([]string{
		"default-src 'self'",
		// The layout solver's Wasm is compiled from an inlined module.
		"script-src 'self' 'wasm-unsafe-eval'",
		// The preview frame is filled with inline style elements.
		"style-src 'self' 'unsafe-inline'",
		"connect-src " + strings.Join(connect, " "),
		"img-src " + strings.Join(media, " "),
		"media-src " + strings.Join(media, " "),
		"font-src " + strings.Join(media, " "),
		"frame-src 'self' blob:",
		"worker-src 'self' blob:",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	}, "; ")
}

func (e *editorHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Security-Policy", e.csp)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	// Revalidate rather than store nothing: the files change only on a deploy.
	h.Set("Cache-Control", "no-cache")
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		writeError(w, http.StatusMethodNotAllowed, "method-not-allowed", "The editor's files can only be read.")
		return
	}
	// A path without a file extension is a route of the single-page editor.
	if path.Ext(r.URL.Path) == "" {
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/"
		e.files.ServeHTTP(w, r2)
		return
	}
	e.files.ServeHTTP(w, r)
}
